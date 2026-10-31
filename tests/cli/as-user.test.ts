/** CP-int-006 v0.6: console posts use existing records, never an agent's identity. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { requireFullUuid, resolveParticipant } from "../../src/core/identity.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { renderNotice } from "../../src/plugin/notice.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts"), A = "Agent-A@demo:ses_a", B = "Agent-B@demo:ses_b";
const T = "2026-10-01T00:00:00.000-05:00", U = "user@human:user";
const base = [{ seq: 1, kind: "job_open", by: A },
  { seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 },
  { seq: 3, kind: "join", by: B, groups: ["main"], start_at: 1 }];
const line = (e: object) => JSON.stringify({ ts: T, ...e }) + "\n";
let root: string, dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cu-")); dir = join(root, "demo", "j");
  await mkdir(dir, { recursive: true }); await writeFile(join(dir, "plan.md"), "");
  await writeFile(join(dir, "events.jsonl"), base.map(line).join(""));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function isc(args: string[], env: Record<string, string> = {}, cli = CLI) {
  const c = spawn(process.execPath, ["--no-env-file", "run", cli, "--root", root, ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TMP: process.env.TEMP, TMPDIR: process.env.TEMP, TZ: process.env.TZ, XDG_CONFIG_HOME: join(root, "xdg"), ...env },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (x) => { stdout += x; }); c.stderr.on("data", (x) => { stderr += x; });
  const code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
  return { code, stdout, stderr };
}
const post = (flags: string[] = [], body = "Please investigate.\nSecond line 🧭.", env = {}) => isc(["write", "--job", "demo/j", "--as-user", ...flags, body], env);
const bytes = () => readFile(join(dir, "events.jsonl"));
const state = async () => replay(await bytes());
async function append(...events: object[]) { await writeFile(join(dir, "events.jsonl"), Buffer.concat([await bytes(), Buffer.from(events.map(line).join(""))])); }
async function snapshot(at = root): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(at, { withFileTypes: true })) {
    const path = join(at, e.name); out.push(e.isDirectory() ? path + "/" : path + ":" + createHash("sha256").update(await readFile(path)).digest("hex"));
    if (e.isDirectory()) out.push(...await snapshot(path));
  }
  return out.sort();
}
async function refusal(args: string[], env = {}, code = 5, reason?: string) {
  const before = await snapshot(), r = await isc(args, env);
  expect(r.code).toBe(code); expect(r.stdout).toBe(""); if (reason) expect(r.stderr).toContain(reason);
  expect(await snapshot()).toEqual(before);
}

test("the no-write instrument distinguishes an unchanged tree from changed bytes and an empty directory", async () => {
  const before = await snapshot(); expect(await snapshot()).toEqual(before);
  await writeFile(join(dir, "plan.md"), "changed"); expect(await snapshot()).not.toEqual(before);
  const edited = await snapshot(); await mkdir(join(root, "empty")); expect(await snapshot()).not.toEqual(edited);
});

test("a console post is one triplet, enters peers' unread, addresses latest joins and renders user in notices", async () => {
  const r = await post(["--to", "Old-Label@elsewhere:ses_b"]); expect(r.code).toBe(0); expect(r.stderr).toBe("");
  const st = await state(), events = st.events.slice(3);
  expect(events.map((e) => e.kind)).toEqual(["join", "message", "leave"]); expect(events.every((e) => e.by === U)).toBe(true);
  expect(events[0]).toMatchObject({ seq: 4, groups: ["main"], start_at: 4 });
  expect(events[1]).toMatchObject({ seq: 5, group: "main", tag: "NOTE", body: "Please investigate.\nSecond line 🧭.", to: [B] });
  expect(st.warnings).toHaveLength(0); expect(st.bySession.get("user")!.active).toBe(false);
  expect(unreadFor(st, st.bySession.get("ses_a")!).map((e) => e.seq)).toEqual([5]);
  expect(unreadFor(st, st.bySession.get("ses_b")!).map((e) => e.seq)).toEqual([5]);
  const status = JSON.parse((await isc(["status", "--job", "demo/j", "--json"])).stdout);
  expect(status.participants.map((p: { by: string }) => p.by)).toEqual([A, B]);
  expect(r.stdout).toContain("wrote seq 5 (file line 5)"); expect(r.stdout).toContain("unread for 2 other active participant(s)");
  expect(r.stdout).toContain(`${B}: in job`); expect(r.stdout).toContain("wake not requested"); expect(r.stdout).not.toContain("add --wake");
  const notice = renderNotice([{ canonical: "demo/j", closed: false, lastActivity: st.lastActivityTs!, unread: unreadFor(st, st.bySession.get("ses_a")!) }], { enabled: true, maxItems: 5, maxSubjectChars: 80 });
  expect(notice).toContain("user NOTE"); expect(notice).not.toContain(U);
  expect((await post(["--tag", "answer", "--group", "main", "--subject", "Subject"], "")).code).toBe(0);
  expect((await state()).messages.at(-1)).toMatchObject({ tag: "ANSWER", subject: "Subject", body: "" });
  const reply = await isc(["write", "--job", "demo/j", "--uuid", A, "--tag", "NOTE", "--to", "user", "Reply"]);
  expect(reply.code).toBe(0); expect(reply.stdout).toContain("no agent to wake"); expect(reply.stdout).not.toContain("add --wake");
});

for (const key of ["ISC_SESSION", "OPENCODE_SESSION_ID", "ICM_SESSION_ID"]) test(`${key} refuses both console paths, including whitespace, before writes`, async () => {
  for (const value of ["ses_agent", " "]) for (const command of ["write", "leave"])
    await refusal([command, "--job", "demo/j", "--as-user", ...(command === "write" ? ["body"] : [])], { [key]: value }, 5, "refused: an agent session is present; --as-user is for the console");
});

test("console flag, body, tag, subject and addressee failures append no enrollment prefix", async () => {
  for (const flags of [["--uuid", A], ["--uuid", ""], ["--group", "build"], ["--tag", ""], ["--tag", "x".repeat(33)],
    ["--to", ""], ["--to", "ses_unknown"], ["--to", "user"], ["--to", Array(17).fill("ses_b").join(",")], ["--subject", "x".repeat(201)]])
    await refusal(["write", "--job", "demo/j", "--as-user", ...flags, "body"]);
  await refusal(["write", "--job", "demo/j", "--as-user", "🧭".repeat(8001)]);
  await refusal(["write", "--job", "demo/j", "--as-user", ""]);
  await refusal(["write", "--job", "demo/j", "--as-user"], {}, 2);
  await refusal(["write", "--job", "demo/j", "--as-user", "--wake", "body"], {}, 2, "--wake requires --to");
  await refusal(["leave", "--job", "demo/j", "--as-user", "--uuid", A]);
  await refusal(["write", "--job", "demo/j", "--uuid", A, "body"], {}, 2);
});

test("write's -- delimiter carries option-leading bodies verbatim, not as help or wake flags", async () => {
  for (const body of ["--help", "--wake", "---\nMarkdown", "--as-user", "--", "--root"]) {
    const r = await post(["--"], body); expect(r.code).toBe(0); expect(r.stdout).toContain("wrote seq");
    expect((await state()).messages.at(-1)!.body).toBe(body);
  }
  await refusal(["write", "--job", "demo/j", "--as-user", "--not-a-flag", "--", "body"], {}, 2, "put -- before a body");
  await refusal(["write", "--job", "demo/j", "--as-user", "--", "--help"], { ISC_SESSION: "ses_agent" });
  expect((await isc(["write", "--job", "demo/j", "--uuid", A, "--tag", "NOTE", "--", "--help"])).code).toBe(0);
  expect((await state()).messages.at(-1)).toMatchObject({ by: A, body: "--help" });
});

test("closed, numbered queue-family and archived jobs refuse console posts without writes", async () => {
  const queue = join(root, "global", "host-queue-1"); await cp(dir, queue, { recursive: true });
  await refusal(["write", "--job", "global/host-queue-1", "--as-user", "body"], {}, 5, "queue-family");
  for (const address of ["demo/host-queue-1", "global/ordinary"]) {
    await cp(dir, join(root, ...address.split("/")), { recursive: true });
    expect((await isc(["write", "--job", address, "--as-user", "ordinary job"])).code).toBe(0);
  }
  await append({ seq: 4, kind: "job_close", by: A });
  await refusal(["write", "--job", "demo/j", "--as-user", "body"], {}, 5, "closed");
  expect((await isc(["archive", "--job", "demo/j"])).code).toBe(0);
  await refusal(["write", "--job", "demo/j", "--as-user", "body"], {}, 3, "archive exists");
});

test("reservation covers the full-UUID enrolling paths before init, join, hold or reopen can write", async () => {
  for (const uuid of ["user@x:y", "agent@x:user", "user"]) for (const command of ["init", "join", "hold", "reopen"]) {
    const extra = command === "hold" ? ["--class", "gpu", "--eta", "1", "purpose"] : command === "reopen" ? ["--reason", "resume"] : [];
    await refusal([command, "--job", command === "init" ? "demo/new" : "demo/j", "--uuid", uuid, ...extra], {}, 5, "reserved for the console");
  }
});

test("all post-join author paths refuse user, including list and environment or bare-session resolution", async () => {
  await append({ seq: 4, kind: "join", by: U, groups: ["main"], start_at: 4 });
  for (const args of [["write", "--tag", "NOTE", "body"], ["list", "--json"], ["read", "--no-advance"], ["dismiss", "--through", "4"], ["leave"], ["close"],
    ["edit", "--file", "plan.md", "--reason", "change"], ["edit-done", "--file", "plan.md"], ["wait", "--timeout", "1"], ["release"]])
    await refusal([args[0]!, "--job", "demo/j", "--uuid", U, ...args.slice(1)], {}, 5, "reserved for the console");
  for (const env of [{ ISC_SESSION: "user" }, { OPENCODE_SESSION_ID: "user" }])
    await refusal(["write", "--job", "demo/j", "--tag", "NOTE", "body"], env, 5, "reserved for the console");
  expect((await isc(["write", "--job", "demo/j", "--uuid", A, "--tag", "NOTE", "ordinary"], { ISC_SESSION: "user" })).code).toBe(0);
  await append({ seq: 6, kind: "join", by: "user@x:ses_legacy", groups: ["main"], start_at: 6 });
  await refusal(["write", "--job", "demo/j", "--uuid", "ses_legacy", "--tag", "NOTE", "body"], {}, 5, "reserved for the console");
});

test.each(["user-agent@x:ses_1", "agent@user:ses_1"])("negative control: %s remains an ordinary identity", async (uuid) => {
  expect(requireFullUuid(uuid, "join")).toBe(uuid);
  expect((await isc(["join", "--job", "demo/j", "--uuid", uuid])).code).toBe(0);
  expect(resolveParticipant(await state(), "ses_1", null, true).by).toBe(uuid);
  expect((await isc(["write", "--job", "demo/j", "--uuid", "ses_1", "--tag", "NOTE", "ordinary"])).code).toBe(0);
});

test.each([false, true])("next post heals an interrupted post (message already written: %s) without another join", async (message) => {
  await append({ seq: 4, kind: "join", by: U, groups: ["main"], start_at: 4 });
  if (message) await append({ seq: 5, kind: "message", by: U, group: "main", tag: "NOTE", body: "prior uncertain post" });
  const before = await state(), r = await post([], "next post"); expect(r.code).toBe(0);
  const st = await state(); expect(st.events.slice(before.events.length).map((e) => e.kind)).toEqual(["message", "leave"]);
  expect(r.stdout).toContain(`wrote seq ${before.highWater + 1}`); expect(st.bySession.get("user")!.active).toBe(false);
  expect(st.events.filter((e) => e.kind === "join" && e.by === U)).toHaveLength(1);
});

test("leave --as-user heals a closed interrupted post and is idempotent afterwards", async () => {
  await append({ seq: 4, kind: "join", by: U, groups: ["main"], start_at: 4 },
    { seq: 5, kind: "message", by: U, group: "main", tag: "NOTE", body: "prior" },
    { seq: 6, kind: "message", by: A, group: "main", tag: "NOTE", body: "unread held by user" }, { seq: 7, kind: "job_close", by: A });
  expect(unreadFor(await state(), (await state()).bySession.get("user")!)).toHaveLength(1);
  expect((await isc(["leave", "--job", "demo/j", "--as-user"])).code).toBe(0);
  expect((await state()).bySession.get("user")!.active).toBe(false); const before = await bytes();
  expect((await isc(["leave", "--job", "demo/j", "--as-user"])).stdout).toContain("already departed"); expect(await bytes()).toEqual(before);
});

test("a colliding historical user session is not silently taken over as interrupted console work", async () => {
  await refusal(["leave", "--job", "demo/j", "--as-user"], {}, 3, "never joined");
  await append({ seq: 4, kind: "join", by: "agent@x:user", groups: ["main"], start_at: 4 });
  await refusal(["write", "--job", "demo/j", "--as-user", "body"], {}, 5, "different stored identity");
  await refusal(["leave", "--job", "demo/j", "--as-user"], {}, 5, "different stored identity");
});

test("two racing console posts append two whole triplets, never interleaving", async () => {
  const results = await Promise.all([post([], "first"), post([], "second")]); expect(results.map((r) => r.code)).toEqual([0, 0]);
  const st = await state(), tail = st.events.slice(3);
  expect(tail.map((e) => e.kind)).toEqual(["join", "message", "leave", "join", "message", "leave"]);
  expect(tail.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8, 9]); expect(st.warnings).toHaveLength(0);
  expect(st.messages.map((e) => e.body).sort()).toEqual(["first", "second"]); expect(st.bySession.get("user")!.active).toBe(false);
  expect(results.map((r) => Number(/wrote seq (\d+)/.exec(r.stdout)![1])).sort()).toEqual([5, 8]);
});

test("the command uses one append batch inside one append-lock hold", async () => {
  const wrapper = join(root, "trace.ts"), trace = join(root, "trace.json");
  await writeFile(wrapper, `import * as store from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/core/store.ts")).href)};
import {spyOn} from 'bun:test'; import {writeFile} from 'node:fs/promises'; const original=store.withJobLock;
let locks=0; const batches=[]; spyOn(store,'withJobLock').mockImplementation((dir,warn,fn)=>{locks++; return original(dir,warn,job=>{
const append=job.append; job.append=async(...makers)=>{batches.push(makers.length); await writeFile(${JSON.stringify(trace)},JSON.stringify({locks,batches})); return append(...makers)};
return fn(job)});}); await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
  expect((await isc(["write", "--job", "demo/j", "--as-user", "one batch"], {}, wrapper)).code).toBe(0);
  expect(JSON.parse(await readFile(trace, "utf8"))).toEqual({ locks: 1, batches: [3] });
});

test("the locked open recheck refuses a competing close without appending the user's prefix", async () => {
  const wrapper = join(root, "close-first.ts");
  await writeFile(wrapper, `import * as store from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/core/store.ts")).href)};
import {spyOn} from 'bun:test'; const original=store.withJobLock; spyOn(store,'withJobLock').mockImplementation((dir,warn,fn)=>original(dir,warn,async job=>{
await job.append(seq=>({seq,kind:'job_close',by:${JSON.stringify(A)},ts:${JSON.stringify(T)}})); return fn(job);
})); await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
  const r = await isc(["write", "--job", "demo/j", "--as-user", "not written"], {}, wrapper);
  expect(r.code).toBe(5); expect(r.stdout).toBe(""); expect(r.stderr).toContain("closed");
  expect((await state()).events.map((e) => e.kind)).toEqual(["job_open", "join", "join", "job_close"]);
});

test("deployed v0.9 preserves console membership/unread for whole posts and interrupted prefixes", async () => {
  expect((await post(["--to", "ses_b"])).code).toBe(0); expect((await post(["--tag", "USER"])).code).toBe(0);
  const old = join(root, "old"); await mkdir(old);
  for (const file of ["model", "replay"]) {
    const r = spawnSync("git", ["show", `0f5dccf:src/core/${file}.ts`], { cwd: join(import.meta.dir, "../.."), windowsHide: true });
    expect(r.status).toBe(0); await writeFile(join(old, `${file}.ts`), r.stdout);
  }
  const legacy = await import(pathToFileURL(join(old, "replay.ts")).href);
  const project = (st: ReturnType<typeof replay>, unread: typeof unreadFor) => ({
    members: st.participants.map((p) => [p.by, p.sessionId, p.active, p.groups, p.cursor, p.firstStartAt]),
    messages: st.messages.map((e) => [e.seq, e.by, e.group, e.tag, e.subject, e.body]),
    unread: st.participants.map((p) => [p.sessionId, unread(st, p).map((e) => e.seq)]),
    closed: st.closed, highWater: st.highWater,
  });
  const lines = (await bytes()).toString("utf8").trimEnd().split("\n");
  for (const cut of [0, 1]) {
    const data = Buffer.from(lines.slice(0, lines.length - cut).join("\n") + "\n"), prior = legacy.replay(data), current = replay(data);
    expect(project(prior, legacy.unreadFor)).toEqual(project(current, unreadFor));
    expect(prior.warnings.map((w: { message: string }) => w.message)).toEqual(["unknown field(s) ignored: to"]);
    expect(current.warnings).toEqual([]);
  }
});

test("console help remains identity-free and documents both flags without posting", async () => {
  const before = await snapshot();
  for (const command of ["write", "leave"]) for (const prefix of [[], ["--root", root]]) {
    const r = await isc([...prefix, command, "--as-user", "--help"], { ISC_SESSION: "ses_agent" });
    expect(r.code).toBe(0); expect(r.stdout).toContain("--as-user"); expect(r.stdout).toContain("console");
  }
  expect(await snapshot()).toEqual(before);
});
