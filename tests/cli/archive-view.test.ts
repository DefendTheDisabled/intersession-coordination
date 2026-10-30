/** CP-int-006 §5.1: read-only views, archive member safety and byte bounds. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readArchive } from "../../src/core/archive.js";
import { archivePathOf } from "../../src/core/paths.js";
import { replay, unreadFor } from "../../src/core/replay.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts");
const A = "Principal-Opus@demo:ses_a", B = "Partner-GPT@demo:ses_b";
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
async function isc(args: string[], env: Record<string, string> = {}) {
  const c = childProcess.spawn(process.execPath, ["--no-env-file", "run", CLI, "--root", root, ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, XDG_CONFIG_HOME: join(root, "xdg"), ...env },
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
  expect(doc).toEqual({ command: "view", source: "live", job: status.job, participants: status.participants, plan: PLAN, events: st.events });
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
  expect(JSON.parse(r.stdout)).toEqual({ ...live, source: "archive", archive: archivePathOf(dir) });
  expect((await view("--archive")).stdout).toBe(markdown);
  const status = JSON.parse((await isc(["status", "--archived", "--json"])).stdout);
  expect(status).toEqual({ command: "status", scope: "archived", root, jobs: [{ ...live.job, source: "archive", archive: archivePathOf(dir) }], jobCount: 1, unreadable: [] });
  expect((await isc(["status", "--archived"])).stdout).toContain(archivePathOf(dir));
  const notLive = await view("--json"); expect(notLive.code).toBe(3);
  expect(notLive.stderr).toContain("isc view --job demo/j --archive"); expect(await tree()).toEqual(before);
  expect((await isc(["restore", "--job", "demo/j"])).code).toBe(0);
  await writeFile(join(dir, "plan.md"), "changed live copy");
  expect(JSON.parse((await view("--json")).stdout).plan).toBe("changed live copy");
  expect(JSON.parse((await view("--archive", "--json")).stdout).plan).toBe(PLAN);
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
