/** CP-int-006 §5.1: read-only views, archive member safety and byte bounds. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { evaluateEligibility, readArchive } from "../../src/core/archive.js";
import { archivePathOf } from "../../src/core/paths.js";
import { isTerminal, replay, unreadFor } from "../../src/core/replay.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts");
const A = "Principal-Opus@demo:ses_a", B = "Partner-GPT@demo:ses_b", C = "Associate-Opus@demo:ses_c";
const T = "2026-10-01T00:00:00.000-05:00";
const records = [
  { seq: 1, kind: "job_open", by: A, title: "inspection" },
  { seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 },
  { seq: 3, kind: "join", by: B, groups: ["main", "side"], start_at: 1 },
  { seq: 4, kind: "message", by: A, group: "main", tag: "NEED", subject: "A question", body: "one\ntwo 🧭", to: [B] },
  { seq: 5, kind: "message", by: B, group: "main", tag: "ANSWER", body: "yes" },
  { seq: 6, kind: "read", by: A, through: 5 },
  { seq: 7, kind: "leave", by: B },
  { seq: 8, kind: "job_close", by: A, note: "done" },
].map((e) => ({ ...e, ts: T }));
const encode = (events = records) => events.map((e) => JSON.stringify(e) + "\n").join("");
const PLAN = "## Shared — plan\nOne 🧭.\n\n";
let root: string, dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cv-")); dir = join(root, "demo", "j");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), encode()); await writeFile(join(dir, "plan.md"), PLAN);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function isc(args: string[], env: Record<string, string> = {}, cli = CLI) {
  const c = childProcess.spawn(process.execPath, ["--no-env-file", "run", cli, "--root", root, ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TZ: process.env.TZ, XDG_CONFIG_HOME: join(root, "xdg"), ...env },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (b) => { stdout += b; }); c.stderr.on("data", (b) => { stderr += b; });
  const code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
  return { code, stdout, stderr };
}
const view = (...flags: string[]) => isc(["view", "--job", "demo/j", ...flags]);
async function tree(at = root): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(at, { withFileTypes: true })) {
    const path = join(at, e.name);
    out.push(e.isDirectory() ? path + "/" : path + ":" + createHash("sha256").update(await readFile(path)).digest("hex"));
    if (e.isDirectory()) out.push(...await tree(path));
  }
  return out.sort();
}
interface Member { name: string; data?: Buffer | string; type?: string; target?: string }
/** Ustar bytes make duplicate and non-regular members constructible without filesystem links. */
function tarball(entries: Member[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? ""), h = Buffer.alloc(512);
    h.write(e.name, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136);
    h.write("        ", 148); h.write(e.type ?? "0", 156); if (e.target) h.write(e.target, 157);
    h.write("ustar\0", 257); h.write("00", 263);
    h.write([...h].reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
async function archive(entries: Member[] = [{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: PLAN }]) {
  await mkdir(join(root, "demo", "_archive"), { recursive: true });
  await writeFile(archivePathOf(dir), tarball(entries));
}
async function refuses(reason: string) {
  const before = await tree(), r = await view("--archive", "--json");
  expect(r.code).toBe(5); expect(r.stdout).toBe(""); expect(JSON.parse(r.stderr.trim().split("\n").at(-1)!).error.message).toContain(reason);
  expect(await tree()).toEqual(before);
}

test("live JSON equals replay and status projections; reading neither joins nor consumes", async () => {
  const before = await tree(), r = await view("--json"); expect(r.code).toBe(0); expect(r.stderr).toBe("");
  const doc = JSON.parse(r.stdout), st = replay(await readFile(join(dir, "events.jsonl")));
  const status = JSON.parse((await isc(["status", "--job", "demo/j", "--json"])).stdout);
  expect(doc).toEqual({ command: "view", source: "live", job: status.job, participants: status.participants, plan: PLAN,
    planChanged: { source: "file", ts: expect.any(String), format: "iso" }, events: st.events });
  expect(Date.parse(doc.planChanged.ts)).toBe((await stat(join(dir, "plan.md"))).mtime.getTime());
  expect(doc.participants).toEqual(st.participants.filter((p) => p.active).map((p) => ({ by: p.by, sessionId: p.sessionId,
    groups: p.groups, cursor: p.cursor, unread: unreadFor(st, p).length, lastRecordTs: p.lastRecordTs })));
  expect(doc.events[3].to).toEqual([B]); expect(await tree()).toEqual(before);
});

test("Markdown retains the pre-change bytes, including addressed headers and multiline bodies", async () => {
  const r = await view(); expect(r.code).toBe(0);
  expect(r.stdout).toBe(`# ISC job demo/j\n\n## Plan\n\n${PLAN.trimEnd()}\n\n## Events\n\n` +
    `- [1] ${T} job_open  ${A}  inspection\n- [2] ${T} join      ${A}  groups main start_at 1\n` +
    `- [3] ${T} join      ${B}  groups main,side start_at 1\n` +
    `[4] ${T} ${A} NEED [main] to Partner-GPT\n  A question\n  one\n  two 🧭\n\n` +
    `[5] ${T} ${B} ANSWER [main]\n  yes\n\n- [6] ${T} read      ${A}  through 5\n` +
    `- [7] ${T} leave     ${B}  —\n- [8] ${T} job_close ${A}  done\n`);
});

test("JSON --out exclusively creates the document; existing or missing parents refuse", async () => {
  const file = join(root, "out.json"), r = await view("--json", "--out", file);
  expect(r.code).toBe(0); expect(r.stdout).toBe(""); expect(JSON.parse(await readFile(file, "utf8")).source).toBe("live");
  const again = await view("--json", "--out", file); expect(again.code).toBe(5); expect(again.stdout).toBe("");
  expect((await view("--json", "--out", join(root, "missing", "out"))).code).toBe(3);
});

test("real archive round trip, archive status and restored-copy precedence are read-only", async () => {
  const live = JSON.parse((await view("--json")).stdout), markdown = (await view()).stdout;
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  const before = await tree(), r = await view("--archive", "--json"); expect(r.code).toBe(0); expect(r.stderr).toBe("");
  const archived = JSON.parse(r.stdout);
  expect(archived).toEqual({ ...live, source: "archive", archive: archivePathOf(dir), planChanged: archived.planChanged });
  expect(archived.planChanged).toEqual({ source: "file", format: "tar-listing", ts: (await readArchive(dir)).planFileTime });
  expect((await view("--archive")).stdout).toBe(markdown);
  const status = JSON.parse((await isc(["status", "--archived", "--json"])).stdout);
  expect(status).toEqual({ command: "status", scope: "archived", root, jobs: [{ ...live.job, source: "archive", archive: archivePathOf(dir) }], jobCount: 1, unreadable: [] });
  expect((await isc(["status", "--archived"])).stdout).toContain(archivePathOf(dir));
  const notLive = await view("--json"); expect(notLive.code).toBe(3);
  expect(notLive.stderr).toContain("isc view --job demo/j --archive"); expect(await tree()).toEqual(before);
  const resumeHint = await isc(["write", "--job", "demo/j", "--uuid", A, "--tag", "STATUS", "resume"]);
  expect(resumeHint.code).toBe(3);
  expect(resumeHint.stderr).toContain("isc reopen --job demo/j --uuid <full>");
  expect(await tree()).toEqual(before);
  expect((await isc(["restore", "--job", "demo/j"])).code).toBe(0);
  await writeFile(join(dir, "plan.md"), "changed live copy");
  expect(JSON.parse((await view("--json")).stdout).plan).toBe("changed live copy");
  expect(JSON.parse((await view("--archive", "--json")).stdout).plan).toBe(PLAN);
});

const reopen = (by = C) => isc(["reopen", "--job", "demo/j", "--uuid", by, "--reason", "more work"]);
const logState = async () => replay(await readFile(join(dir, "events.jsonl")));
const ageLog = async () => writeFile(join(dir, "events.jsonl"), (await readFile(join(dir, "events.jsonl"), "utf8")).replace(/"ts":"[^"]+"/g, `"ts":"${T}"`));
const extra = (e: Record<string, unknown>) => JSON.stringify({ ...e, ts: T }) + "\n";

test("reopen preserves active/departed peers, enrolls its author, resumes messages and closes terminal again", async () => {
  expect((await reopen()).stdout).toBe("reopened demo/j at seq 9\n");
  let st = await logState(); expect(st.closed).toBe(false); expect(st.closeSeq).toBe(0);
  expect(st.events.slice(-2).map((e) => [e.kind, e.by])).toEqual([["reopen", C], ["join", C]]);
  expect(st.bySession.get("ses_c")).toMatchObject({ active: true, groups: ["main"], cursor: 9, firstStartAt: 10 });
  expect(st.bySession.get("ses_a")?.active).toBe(true); expect(st.bySession.get("ses_b")?.active).toBe(false);
  for (const by of [A, C]) expect((await isc(["write", "--job", "demo/j", "--uuid", by, "--tag", "STATUS", "resumed"])).code).toBe(0);
  expect((await logState()).messages.slice(-2).map((e) => e.by)).toEqual([A, C]);
  for (const by of [A, C]) expect((await isc(["read", "--job", "demo/j", "--uuid", by])).code).toBe(0);
  expect((await isc(["close", "--job", "demo/j", "--uuid", C])).code).toBe(0);
  st = await logState(); expect(isTerminal(st)).toBe(true); expect(st.closeSeq).toBe(st.events.at(-1)!.seq);
  expect(evaluateEligibility(st, 14, Date.now() + 15 * 86_400_000).eligible).toBe(true);
});

test("reopen restores/archive-cleans and can archive again", async () => {
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  expect((await reopen()).code).toBe(0); expect(await stat(archivePathOf(dir)).catch(() => null)).toBeNull();
  expect((await isc(["write", "--job", "demo/j", "--uuid", C, "--tag", "STATUS", "new"])).code).toBe(0);
  expect((await isc(["read", "--job", "demo/j", "--uuid", A])).code).toBe(0);
  expect((await isc(["close", "--job", "demo/j", "--uuid", C])).code).toBe(0);
  await ageLog(); expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  expect((await readArchive(dir)).state.events.some((e) => e.kind === "reopen")).toBe(true);
});

test("an existing live copy never authorizes deleting its possibly sole complete recovery archive", async () => {
  await writeFile(join(dir, "user-notes.txt"), "recovery content");
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  expect((await isc(["restore", "--job", "demo/j"])).code).toBe(0);
  await rm(join(dir, "user-notes.txt")); // Simulate a prior partially removed live copy.
  const before = await readFile(archivePathOf(dir)), r = await reopen(); expect(r.code).toBe(0); expect(r.stderr).toContain("retained existing archive");
  expect(r.stderr).toContain("archive refuses overwrite and automatic batches skip this job while the final archive remains");
  expect(await readFile(archivePathOf(dir))).toEqual(before);
});

test("root-wide archive skips a retained final archive and archives a later eligible job", async () => {
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  expect((await isc(["restore", "--job", "demo/j"])).code).toBe(0);
  const liveBefore = await tree(dir), archiveBefore = await readFile(archivePathOf(dir));
  const later = join(root, "demo", "later");
  await mkdir(later);
  await writeFile(join(later, "plan.md"), PLAN);
  await writeFile(join(later, "events.jsonl"), encode(records.map((e) => ({ ...e, ts: "2026-10-02T00:00:00.000-05:00" }))));
  const preview = await isc(["archive", "--check"]);
  expect(preview.code).toBe(0); expect(preview.stderr).toBe("");
  expect(preview.stdout).toContain(`demo/j: ineligible — a final archive already exists at ${archivePathOf(dir)}`);
  expect(preview.stdout).toContain("demo/later: eligible — terminal and dormant");
  const result = await isc(["archive"]);
  expect(result.code).toBe(0); expect(result.stderr).toBe("");
  expect(result.stdout).toBe(`archived ${archivePathOf(later)}\n`);
  expect(await stat(later).catch(() => null)).toBeNull();
  expect((await readArchive(later)).state.closed).toBe(true);
  expect(await tree(dir)).toEqual(liveBefore);
  expect(await readFile(archivePathOf(dir))).toEqual(archiveBefore);
});

test("reopen refusals write nothing: unknown, queue family, missing/empty/long reason and non-full identity", async () => {
  await mkdir(join(root, "global")); await cp(dir, join(root, "global", "host-queue-1"), { recursive: true });
  const cases: [number, string[]][] = [
    [3, ["--job", "demo/unknown", "--uuid", C, "--reason", "x"]],
    [5, ["--job", "global/host-queue-1", "--uuid", C, "--reason", "x"]],
    [2, ["--job", "demo/j", "--uuid", C]], [2, ["--job", "demo/j", "--reason", "x"]],
    [5, ["--job", "demo/j", "--uuid", "ses_c", "--reason", "x"]],
    ...["", "𝕏".repeat(10_000)].map((reason): [number, string[]] => [5, ["--job", "demo/j", "--uuid", C, "--reason", reason]]),
  ];
  for (const [code, args] of cases) { const before = await tree(), r = await isc(["reopen", ...args]); expect(r.code).toBe(code); expect(r.stdout).toBe(""); expect(await tree()).toEqual(before); }
  expect((await reopen(A)).code).toBe(0); expect((await logState()).events.at(-1)!.kind).toBe("reopen");
  const before = await tree(), open = await reopen(); expect(open.code).toBe(5); expect(open.stderr).toContain("already open"); expect(await tree()).toEqual(before);
});

test("concurrent reopen has one winner and one already-open refusal", async () => {
  const results = await Promise.all([reopen(A), reopen(C)]);
  expect(results.map((r) => r.code).sort()).toEqual([0, 5]);
  expect(results.find((r) => r.code === 5)!.stderr).toContain("already open");
  expect((await logState()).events.filter((e) => e.kind === "reopen")).toHaveLength(1);
});

test("reopen checks again under the append lock; competing durable reopen is not duplicated", async () => {
  const wrapper = join(root, "race.ts"), store = pathToFileURL(join(import.meta.dir, "../../src/core/store.ts")).href;
  await writeFile(wrapper, `import * as store from ${JSON.stringify(store)}; import {spyOn} from 'bun:test';
const original=store.withJobLock; spyOn(store,'withJobLock').mockImplementation((dir,warn,fn)=>original(dir,warn,async job=>{
await job.append(seq=>({seq,kind:'reopen',by:${JSON.stringify(A)},ts:${JSON.stringify(T)},reason:'competing reopen'})); return fn(job);}));
await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
  const r = await isc(["reopen", "--job", "demo/j", "--uuid", C, "--reason", "resume"], {}, wrapper);
  expect(r.code).toBe(5); expect(r.stderr).toContain("already open");
  const st = await logState(); expect(st.events.slice(-1)).toMatchObject([{ kind: "reopen", by: A }]); expect(st.bySession.has("ses_c")).toBe(false);
});

test("stale archive removal failure warns after a successful durable reopen and leaves the archive", async () => {
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  const wrapper = join(root, "rm-fails.ts");
  await writeFile(wrapper, `import * as fs from 'node:fs/promises'; import {spyOn} from 'bun:test'; const original=fs.rm;
spyOn(fs,'rm').mockImplementation((path,options)=>String(path)===${JSON.stringify(archivePathOf(dir))}?Promise.reject(new Error('simulated denial')):original(path,options));
await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
  const r = await isc(["reopen", "--job", "demo/j", "--uuid", C, "--reason", "resume"], {}, wrapper);
  expect(r.code).toBe(0); expect(r.stdout).toContain("reopened demo/j"); expect(r.stderr).toContain("could not remove stale archive");
  expect(r.stderr).toContain("archive refuses overwrite and automatic batches skip this job while the final archive remains");
  expect((await logState()).closed).toBe(false); expect((await readArchive(dir)).state.closed).toBe(true);
});

test("legacy log prefixes replay byte-identically; closed-only reopen and the old-reader rollout limit", async () => {
  const oldDir = join(root, "old"); await mkdir(oldDir);
  for (const name of ["model", "replay"]) {
    const r = childProcess.spawnSync("git", ["show", `f56897c:src/core/${name}.ts`], { cwd: join(import.meta.dir, "../.."), windowsHide: true, encoding: "utf8" });
    expect(r.status).toBe(0); await writeFile(join(oldDir, `${name}.ts`), r.stdout);
  }
  const old = await import(pathToFileURL(join(oldDir, "replay.ts")).href);
  const packed = (value: unknown) => JSON.stringify(value, (_k, v) => v instanceof Map ? [...v] : v);
  for (let i = 0; i <= records.length; i++) { const raw = encode(records.slice(0, i)); expect(packed(replay(raw))).toBe(packed(old.replay(raw))); }
  const reopenRecord = extra({ seq: 9, kind: "reopen", by: C, reason: "resume" });
  const refused = replay(encode(records.slice(0, -1)) + reopenRecord);
  expect(refused.warnings).toHaveLength(1); expect(refused.warnings[0]!.message).toContain("already open");
  const raw = encode() + reopenRecord + extra({ seq: 10, kind: "join", by: C, groups: ["main"], start_at: 10 }) + extra({ seq: 11, kind: "message", by: A, group: "main", tag: "STATUS", body: "after reopen" });
  expect(replay(raw).warnings).toEqual([]); expect(replay(raw).closed).toBe(false);
  expect(old.replay(raw).closed).toBe(true); expect(old.replay(raw).warnings).toHaveLength(3);
});

test("a failed reopen append retains the complete restored archive", async () => {
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  const wrapper = join(root, "append-fails.ts"), store = pathToFileURL(join(import.meta.dir, "../../src/core/store.ts")).href;
  await writeFile(wrapper, `import * as store from ${JSON.stringify(store)}; import {spyOn} from 'bun:test';
const original=store.withJobLock; spyOn(store,'withJobLock').mockImplementation((dir,warn,fn)=>original(dir,warn,job=>{
job.append=async()=>{throw new Error('simulated append failure')}; return fn(job);})); await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
  const before = await readFile(archivePathOf(dir)), r = await isc(["reopen", "--job", "demo/j", "--uuid", C, "--reason", "resume"], {}, wrapper);
  expect(r.code).toBe(1); expect(r.stderr).toContain("simulated append failure");
  expect(await stat(archivePathOf(dir)).catch(() => null)).not.toBeNull();
  expect(await readFile(archivePathOf(dir))).toEqual(before); expect((await logState()).closed).toBe(true);
});

test("planChanged uses the real completed EDIT record, not a claim or another file", async () => {
  expect((await reopen(A)).code).toBe(0);
  await writeFile(join(dir, "plan.md"), "");
  expect((await isc(["edit", "--job", "demo/j", "--uuid", A, "--file", "plan.md", "--reason", "update plan"])).code).toBe(0);
  await writeFile(join(dir, "plan.md"), (await readFile(join(dir, "plan.md"), "utf8")) + "## Shared — updated\n");
  expect((await isc(["edit-done", "--job", "demo/j", "--uuid", A, "--file", "plan.md"])).code).toBe(0);
  const edit = (await logState()).messages.at(-1)!;
  for (const subject of ["Editing complete: other.md", "Editing plan.md"]) expect((await isc(["write", "--job", "demo/j", "--uuid", A, "--tag", "EDIT", "--subject", subject, "control"])).code).toBe(0);
  await utimes(join(dir, "plan.md"), new Date(T), new Date(T));
  expect(JSON.parse((await view("--json")).stdout).planChanged).toEqual({ source: "edit", ts: edit.ts, by: A, seq: edit.seq });
});

test("planChanged falls back to live file time without attributing an editor", async () => {
  await utimes(join(dir, "plan.md"), new Date(T), new Date(T));
  const changed = JSON.parse((await view("--json")).stdout).planChanged;
  expect(changed).toEqual({ source: "file", ts: expect.any(String), format: "iso" }); expect(Date.parse(changed.ts)).toBe(Date.parse(T));
});

test("planChanged carries the archive member's displayed time, not the archive file's mtime", async () => {
  await archive(); await utimes(archivePathOf(dir), new Date(), new Date());
  const changed = JSON.parse((await view("--archive", "--json")).stdout).planChanged;
  expect(changed).toEqual({ source: "file", format: "tar-listing", ts: (await readArchive(dir)).planFileTime });
  expect(changed.ts).toMatch(/(?:Dec\s+31|Jan\s+1|1969-12-31|1970-01-01)/);
});

test("planChanged keeps the recorded edit and later file time as separate evidence", async () => {
  const edit = { seq: 8, kind: "message", by: A, group: "main", tag: "EDIT", subject: "Editing complete: plan.md", body: "Released." };
  await writeFile(join(dir, "events.jsonl"), encode(records.slice(0, -1)) + extra(edit) + extra({ seq: 9, kind: "job_close", by: A }));
  const later = new Date(Date.parse(T) + 60_000); await utimes(join(dir, "plan.md"), later, later);
  const changed = JSON.parse((await view("--json")).stdout).planChanged;
  expect(changed).toEqual({ source: "edit", ts: T, by: A, seq: 8, fileTime: { source: "file", ts: expect.any(String), format: "iso" } });
  expect(Date.parse(changed.fileTime.ts)).toBe(later.getTime());
});

test.each([
  ["duplicate", [{ name: "j/events.jsonl", data: encode() }, { name: "j/events.jsonl", data: encode() }], "exactly one"],
  ["symlink", [{ name: "j/events.jsonl", type: "2", target: "plan.md" }], "regular file (type l)"],
  ["hardlink", [{ name: "j/events.jsonl", type: "1", target: "j/plan.md" }], "regular file (type h)"],
  ["directory", [{ name: "j/events.jsonl/", type: "5" }], "regular file (type d)"],
  ["prefix", [{ name: "j/events.jsonl.backup", data: encode() }], "exactly one"],
  ["FIFO", [{ name: "j/events.jsonl", type: "6" }], "regular file (type p)"],
] as [string, Member[], string][])("refuses %s coordination member without writes", async (_, entries, reason) => {
  await archive([...entries, { name: "j/plan.md", data: PLAN }]); await refuses(reason);
});

test("both required files must be unique regular members; safe extra prefix members are allowed", async () => {
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: PLAN }, { name: "j/plan.md", data: PLAN }]);
  await refuses("exactly one member j/plan.md");
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", type: "6" }]); await refuses("regular file (type p)");
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/events.jsonl.backup", data: "extra" }, { name: "j/plan.md", data: PLAN }]);
  const r = await view("--archive", "--json"); expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout).events).toEqual(replay(encode()).events); expect(JSON.parse(r.stdout).plan).toBe(PLAN);
});

test.each(["events.jsonl", "plan.md"])("refuses descendants that tar would concatenate into %s", async (member) => {
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: PLAN }, { name: `j/${member}/x`, data: "extra\n" }]);
  await refuses(`j/${member} has descendant members`);
});

test("archive read retains existing member-tree and escaping-link validation", async () => {
  for (const member of [{ name: "other/file" }, { name: "j/../outside" }, { name: "j/extra", type: "2", target: "../../outside" }]) {
    await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: PLAN }, member]);
    await refuses(member.target ? "outside" : member.name.includes("..") ? "'..'" : "single");
  }
});

test.each([["events.jsonl", 64 * 1024 * 1024], ["plan.md", 1024 * 1024]])("declared %s size is preflighted", async (name, limit) => {
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: PLAN }].map((e) =>
    e.name === `j/${name}` ? { ...e, data: Buffer.alloc(Number(limit) + 1, 32) } : e));
  await refuses(`declared size ${Number(limit) + 1} exceeds byte limit ${limit}`);
});

test("draining enforces both actual byte caps even if the type listing understates sizes", async () => {
  const real = childProcess.execFile;
  for (const [name, limit] of [["plan.md", 1024 * 1024], ["events.jsonl", 64 * 1024 * 1024]] as const) {
    const data = name === "plan.md" ? Buffer.from("é".repeat(limit / 2 + 1)) : Buffer.alloc(limit + 1, 32);
    await archive([{ name: "j/events.jsonl", data: name === "events.jsonl" ? data : encode() }, { name: "j/plan.md", data: name === "plan.md" ? data : PLAN }]);
    let understated = false;
    const mock = spyOn(childProcess, "execFile").mockImplementation(((file: any, args: any, opts: any, cb: any) => {
      if (args[0] === "-tvzf") return real(file, args, opts, (err, stdout, stderr) =>
        { const changed = String(stdout).replace(new RegExp(`\\b${data.length}\\b`), "1"); understated = changed !== String(stdout); cb(err, changed, stderr); });
      return real(file, args, opts, cb);
    }) as typeof childProcess.execFile);
    try { await expect(readArchive(dir)).rejects.toThrow(`cannot read j/${name}`); expect(understated).toBe(true); } finally { mock.mockRestore(); }
  }
});

test("the exact plan cap succeeds, while a failed type listing refuses", async () => {
  await archive([{ name: "j/events.jsonl", data: encode() }, { name: "j/plan.md", data: Buffer.alloc(1024 * 1024, 32) }]);
  expect((await readArchive(dir)).plan.length).toBe(1024 * 1024);
  const real = childProcess.execFile;
  const mock = spyOn(childProcess, "execFile").mockImplementation(((file: any, args: any, opts: any, cb: any) => {
    if (args[0] === "-tvzf") { queueMicrotask(() => cb(Object.assign(new Error("type listing broke"), { code: 1 }), "", "")); return {} as any; }
    return real(file, args, opts, cb);
  }) as typeof childProcess.execFile);
  try { await expect(readArchive(dir)).rejects.toThrow("type listing failed"); } finally { mock.mockRestore(); }
});

test("invalid UTF-8 reaches byte replay unchanged: rejected line, warning and no replacement-character event", async () => {
  const invalid = Buffer.concat([Buffer.from('{"seq":9,"kind":"read","ts":"' + T + '","by":"' + A + '","through":5,"unknown":"'), Buffer.from([255]), Buffer.from('"}\n')]);
  await archive([{ name: "j/events.jsonl", data: Buffer.concat([Buffer.from(encode()), invalid]) }, { name: "j/plan.md", data: PLAN }]);
  const r = await view("--archive", "--json"); expect(r.code).toBe(0); expect(r.stderr).toContain("not valid UTF-8");
  expect(JSON.parse(r.stdout).events).toEqual(replay(encode()).events); expect(r.stdout).not.toContain("�");
  await archive([{ name: "j/events.jsonl", data: Buffer.from([255, 10]) }, { name: "j/plan.md", data: PLAN }]); await refuses("no accepted job_open");
});

test.each([
  ["not closed", records.slice(0, -1), "not closed"],
  ["no founding join", records.filter((e) => e.seq !== 2), "no accepted founding join"],
  ["creator join starts later", records.map((e) => e.seq === 2 ? { ...e, start_at: 2 } : e), "no accepted founding join"],
  ["creator join lacks main", records.map((e) => e.seq === 2 ? { ...e, groups: ["side"] } : e), "no accepted founding join"],
  ["creator session has a different full identity", records.map((e) => e.seq === 2 ? { ...e, by: "Renamed@demo:ses_a" } : e), "no accepted founding join"],
  ["no opening", records.slice(1), "no accepted job_open"],
] as [string, typeof records, string][])("refuses logical archive error: %s", async (_, events, reason) => {
  await archive([{ name: "j/events.jsonl", data: encode(events) }, { name: "j/plan.md", data: PLAN }]); await refuses(reason);
});

test("corrupt archives, missing tar and incompatible flags retain distinct errors and empty stdout", async () => {
  await archive(); await writeFile(archivePathOf(dir), "not a gzip archive"); await refuses("tar -tzf exited");
  await archive(); expect((await readArchive(dir)).state.closed).toBe(true);
  const real = childProcess.execFile;
  for (const step of ["-tzf", "-tvzf", "-xzOf"]) {
    let attempted = false;
    const mock = spyOn(childProcess, "execFile").mockImplementation(((...args: any[]) => {
      if (args[1][0] === step) {
        attempted = true; queueMicrotask(() => args.at(-1)(Object.assign(new Error("missing tar"), { code: "ENOENT" }), "", "")); return {} as any;
      }
      return (real as any)(...args);
    }) as typeof childProcess.execFile);
    try { await expect(readArchive(dir)).rejects.toMatchObject({ code: "INTERNAL" }); expect(attempted).toBe(true); }
    finally { mock.mockRestore(); }
  }
  const flags = await isc(["status", "--archived", "--job", "demo/j", "--json"]);
  expect(flags.code).toBe(5); expect(flags.stdout).toBe(""); expect(flags.stderr).toContain("cannot be combined");
});

test("explicit archive selection without an archive is NOT_FOUND even if the live job exists", async () => {
  const before = await tree(), r = await view("--archive", "--json");
  expect(r.code).toBe(3); expect(r.stdout).toBe(""); expect(r.stderr).toContain("no archive at"); expect(await tree()).toEqual(before);
});

test("archived status isolates unreadable files and warns; successes keep replay warnings on stderr", async () => {
  await archive([{ name: "j/events.jsonl", data: encode() + "broken\n" }, { name: "j/plan.md", data: PLAN }]);
  const other = join(root, "demo", "_archive", "also.tar.gz");
  await writeFile(other, tarball([{ name: "also/events.jsonl", data: encode() + "broken\n" }, { name: "also/plan.md", data: PLAN }]));
  await writeFile(join(root, "demo", "_archive", "bad.tar.gz"), "broken");
  const before = await tree(), r = await isc(["status", "--archived", "--json"]), doc = JSON.parse(r.stdout);
  expect(r.code).toBe(0); expect(r.stderr).toContain("skipped"); expect(r.stderr).toContain("excluding");
  expect(r.stderr).toContain(`${archivePathOf(dir)}:9: skipped`); expect(r.stderr).toContain(`${other}:9: skipped`);
  expect(doc.jobCount).toBe(2); expect(doc.unreadable).toHaveLength(1); expect(doc.unreadable[0].archive).toEndWith("bad.tar.gz");
  expect(doc.unreadable[0].reason).toContain("tar -tzf"); expect(await tree()).toEqual(before);
  const liveWarn = await view("--archive", "--json"); expect(liveWarn.code).toBe(0); expect(liveWarn.stderr).toContain("skipped");
  expect(JSON.parse(liveWarn.stdout).events).toHaveLength(8);
});

test("archive listing order is by instant then canonical address; absent roots are empty without creation", async () => {
  await archive(); await writeFile(join(root, "demo", "_archive", "a.tar.gz"), tarball([
    { name: "a/events.jsonl", data: encode().replaceAll(T, "2026-10-01T00:30:00.000-04:00") }, { name: "a/plan.md", data: "" },
  ]));
  const status = JSON.parse((await isc(["status", "--archived", "--json"])).stdout);
  expect(status.jobs.map((j: any) => j.id)).toEqual(["demo/j", "demo/a"]);
  const before = await tree(), r = await isc(["status", "--archived", "--root", join(root, "absent"), "--json"]);
  expect(r.code).toBe(0); expect(JSON.parse(r.stdout).jobs).toEqual([]); expect(await tree()).toEqual(before);
});
