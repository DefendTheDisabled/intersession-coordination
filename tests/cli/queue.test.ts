/** Queue public commands, real child-process cancellation, and the success-only recipe. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostExitReason, type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";
import { replay } from "../../src/core/replay.js";

const PKG = join(import.meta.dir, "../..");
const CLI = join(PKG, "src/cli/isc.ts"), FAST = join(PKG, "tests/helpers/queue-fast-cli.ts");
const ROLL = join(PKG, "tests/helpers/queue-rollover-cli.ts");
const COUNT = join(PKG, "tests/helpers/queue-reader-cli.ts");
const A = "A@demo:ses_a", B = "B@demo:ses_b", D = "Director@demo:ses_d";
const JOB = "global/host-queue-1";
let root: string, job: string, xdg: string;
const children = new Set<ChildProcessWithoutNullStreams>();
type Result = { code: number; stdout: string; stderr: string };
function start(args: string[], env: Record<string, string> = {}, script = CLI) {
  const child = spawn(process.execPath, ["--no-env-file", "run", script, "--root", root, ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(), XDG_CONFIG_HOME: xdg, ...env },
  });
  children.add(child);
  let stdout = "", stderr = "";
  child.stdout.on("data", (s) => { stdout += String(s); }); child.stderr.on("data", (s) => { stderr += String(s); });
  const done = new Promise<Result>((resolve, reject) => {
    child.on("error", reject); child.on("close", (code) => { children.delete(child); resolve({ code: code ?? -1, stdout, stderr }); });
  });
  return { child, done, output: () => stdout };
}
const run = (args: string[], env: Record<string, string> = {}, script = CLI) => start(args, env, script).done;
const log = async () => replay(await readFile(join(job, "events.jsonl")));
const json = (r: Result) => { expect(r.code).toBe(0); return JSON.parse(r.stdout); };
function error(r: Result, code: number) {
  expect(r.code).toBe(code); expect(r.stdout).toBe("");
  return JSON.parse(r.stderr.trimEnd().split("\n").at(-1)!).error;
}
const hold = (session = "ses_a", extra: string[] = [], env: Record<string, string> = {}) =>
  run(["hold", "--uuid", ({ ses_a: A, ses_b: B, ses_d: D } as Record<string, string>)[session] ?? session, "--class", "gpu", "--eta", "10", "--json", ...extra, "whole-machine work"], env);
async function until(check: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error(`child checkpoint not reached: ${label}`);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-queue-cli-")); xdg = join(root, "config");
  job = join(root, "global", "host-queue-1");
  await mkdir(job, { recursive: true }); await mkdir(xdg);
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "fixture-owner-a", kind: "queue-cli-test" }));
  const events: IscEvent[] = [
    { seq: 1, kind: "job_open", ts: nowTs(), by: A },
    ...[A, B, D].map((by, i) => ({ seq: i + 2, kind: "join" as const, ts: nowTs(), by, groups: ["main"], start_at: 1 })),
  ];
  await writeFile(join(job, "events.jsonl"), events.map((e) => serializeEvent(e) + "\n").join(""));
  await writeFile(join(job, "plan.md"), "# Queue fixture\n");
});
afterEach(async () => {
  for (const child of [...children]) {
    const closed = new Promise<void>((r) => child.once("close", () => r())); child.kill(); await closed;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

test("hold defaults to the global family; queue is identity-free, read-only and reports qualified claims", async () => {
  const h = json(await hold("ses_a", ["--director", D]));
  expect(h).toMatchObject({ command: "hold", job, claim: 5, claimRef: "host-queue-1#5", place: 1, next: expect.stringContaining("isc wait --job global/host-queue-1") });
  expect(h.holder).toMatchObject({ claim: 5, by: A, class: "gpu", eta: 10, director: D, note: "whole-machine work", state: "turn unused 0m" });
  json(await hold("ses_b"));
  const before = await readFile(join(job, "events.jsonl"));
  const q = json(await run(["queue", "--json"]));
  expect(q).toMatchObject({ command: "queue", job, recordCount: 6, rolloverDue: false, warning: null });
  expect(q.claims.map((c: { by: string }) => c.by)).toEqual([A, B]);
  expect(await readFile(join(job, "events.jsonl"))).toEqual(before);
  const human = await run(["queue"]); expect(human.code).toBe(0);
  for (const s of [A, B, D, "6 records", "gpu 10m", "not waiting", "process unknown"]) expect(human.stdout).toContain(s);
});

test("queue-reader: plain inspection uses the family snapshot, as gate does, without losing replay warnings", async () => {
  const path = join(job, "events.jsonl");
  await writeFile(path, (await readFile(path, "utf8")) + "bad line\n");
  const counts = JSON.stringify({ pathReads: 1, handleReads: 0, full: 1 });
  const gate = await run(["queue", "--gate", "--json"], {}, COUNT);
  expect(json(gate).gate).toBe("clear");
  expect(gate.stderr.trim()).toBe(counts);
  for (const selection of [[], ["--job", JOB]]) {
    const r = await run(["queue", ...selection, "--json"], {}, COUNT);
    expect(json(r).recordCount).toBe(4);
    expect(r.stderr.trim().split(/\r?\n/)).toEqual(["isc: 5: skipped: not a parseable JSON object", counts]);
  }
});

test("queue-reader: registration, unchanged refresh, changed poll and grant read only the necessary snapshots", async () => {
  json(await hold()); json(await hold("ses_b"));
  const r = await run(["wait", "--job", JOB, "--uuid", "ses_b", "--timeout", "1", "--json"], {}, COUNT);
  expect(json(r)).toMatchObject({ claim: 6, start: 10, result: "granted" });
  expect(r.stderr.trim().split(/\r?\n/).map((line) => JSON.parse(line))).toEqual([
    { pathReads: 2, handleReads: 1, full: 2 }, // preflight, lock entry, wait readback
    { pathReads: 0, handleReads: 1, full: 0 }, // recheck under lock, even without a metadata change
    { pathReads: 1, handleReads: 0, full: 0 }, // another wait: read the bytes but fold only the suffix
    { pathReads: 2, handleReads: 1, full: 0 }, // release, lock entry, accepted start readback
  ]);
  expect((await log()).warnings).toEqual([]);
});

test("queue-reader: recheck each closed predecessor's bytes but only replay the one rewritten", async () => {
  json(await hold()); json(await hold("ses_b"));
  const active = await readFile(join(job, "events.jsonl"), "utf8");
  const closed = active.split("\n").slice(0, 4).join("\n") + "\n" +
    serializeEvent({ seq: 5, kind: "job_close", ts: nowTs(), by: A, note: "past" }) + "\n";
  for (const n of [1, 2, 3]) {
    const dir = join(root, "global", `host-queue-${n}`);
    await mkdir(dir, { recursive: true }); await writeFile(join(dir, "plan.md"), "");
    await writeFile(join(dir, "events.jsonl"), n === 3 ? active : closed);
  }
  const r = await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"], { REWRITE_PREDECESSOR: "1" }, COUNT);
  expect(json(r)).toMatchObject({ claimRef: "host-queue-3#6", start: 10, result: "granted" });
  expect(r.stderr.trim().split(/\r?\n/).map((line) => JSON.parse(line))).toEqual([
    { pathReads: 6, handleReads: 1, full: 6 }, // preflight and initial locked check each see three jobs
    { pathReads: 2, handleReads: 1, full: 0 }, // unchanged predecessors, no cold replay
    { pathReads: 1, handleReads: 0, full: 0 }, // advisory poll: only the current job
    { pathReads: 4, handleReads: 1, full: 1 }, // one same-size predecessor rewrite
  ]);
  expect((await log()).events.at(-1)?.note).toBe("edit");
});

test("explicit --job addresses a non-family field queue without creating an absent one", async () => {
  const other = join(root, "demo", "field"); await mkdir(other, { recursive: true });
  await writeFile(join(other, "plan.md"), ""); await writeFile(join(other, "events.jsonl"), await readFile(join(job, "events.jsonl")));
  const h = json(await hold("ses_a", ["--job", "demo/field"])); expect(h.job).toBe(other);
  expect((await log()).claims).toHaveLength(0);
  error(await run(["hold", "--job", "demo/absent", "--uuid", A, "--class", "gpu", "--eta", "1", "--json", "x"]), 3);
});

test("default queue commands cannot open the first family job", async () => {
  await rm(join(root, "global"), { recursive: true });
  for (const args of [["hold", "--uuid", A, "--class", "gpu", "--eta", "1", "x"],
    ["wait", "--uuid", "ses_a", "--timeout", "1"], ["release", "--uuid", "ses_a"], ["queue"]]) {
    expect(error(await run([...args, "--json"]), 3).message).toBe("machine queue not open yet");
  }
  expect(await stat(join(root, "global")).catch(() => null)).toBeNull();
});

test("hold on an explicitly closed non-family field job is VALIDATION under CP3.4", async () => {
  const field = join(root, "global", "field-queue-1"); await mkdir(field);
  await writeFile(join(field, "plan.md"), ""); await writeFile(join(field, "events.jsonl"), await readFile(join(job, "events.jsonl")));
  expect((await run(["close", "--job", "global/field-queue-1", "--uuid", "ses_a"])).code).toBe(0);
  const result = await hold("ses_a", ["--job", "global/field-queue-1"]);
  expect(error(result, 5).code).toBe("VALIDATION");
  expect((await log()).claims).toEqual([]);
});

test("all four queue commands refuse multiple open family jobs without writing", async () => {
  const other = join(root, "global", "host-queue-2"); await mkdir(other);
  await writeFile(join(other, "plan.md"), "");
  const before = await readFile(join(job, "events.jsonl")); await writeFile(join(other, "events.jsonl"), before);
  for (const args of [["hold", "--uuid", A, "--class", "gpu", "--eta", "1", "x"],
    ["wait", "--uuid", "ses_a", "--timeout", "1"], ["release", "--uuid", "ses_a"], ["queue"]]) {
    const e = error(await run([...args, "--json"]), 5);
    expect(e.message).toContain("global/host-queue-1"); expect(e.message).toContain("global/host-queue-2");
    expect(e.details.jobs).toEqual(expect.arrayContaining([job, other]));
  }
  expect(await readFile(join(job, "events.jsonl"))).toEqual(before); expect(await readFile(join(other, "events.jsonl"))).toEqual(before);
});

test("hold rolls over via normal close/init, respects archived names, and emits one JSON value", async () => {
  await mkdir(join(root, "global", "_archive"));
  await writeFile(join(root, "global", "_archive", "host-queue-7.tar.gz"), "reserved name only");
  const h = json(await run(["hold", "--uuid", A, "--class", "timing", "--eta", "1", "--json", "next job"], {}, ROLL));
  expect(h).toMatchObject({ job: join(root, "global", "host-queue-8"), claim: 3, claimRef: "host-queue-8#3" });
  expect((await log()).closed).toBe(true); expect((await log()).claims).toEqual([]);
  expect((await log()).events.at(-1)?.kind).toBe("job_close");
  const fresh = replay(await readFile(join(h.job, "events.jsonl")));
  expect(fresh.warnings).toEqual([]); expect(fresh.participants.map((p) => p.by)).toEqual([A]);
  expect(fresh.claims[0]!.record.by).toBe(A);
});

test("a pending leftover-load warning keeps the next claim in the old job before a later rollover", async () => {
  const raw = await readFile(join(job, "events.jsonl"), "utf8");
  await writeFile(join(job, "events.jsonl"), raw + [
    { seq: 5, kind: "claim", ts: nowTs(), by: A, class: "gpu", eta: 1, note: "previous load", host_pid: 701 },
    { seq: 6, kind: "start", ts: nowTs(), by: A, claim: 5 },
    { seq: 7, kind: "release", ts: nowTs(), by: A, claim: 5, reason: hostExitReason(701, true) },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  const h = json(await run(["hold", "--uuid", B, "--class", "gpu", "--eta", "1", "--json", "check old load"], {}, ROLL));
  expect(h.job).toBe(job); expect((await log()).closed).toBe(false);
  const grant = json(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]));
  expect(grant.warning.claim.seq).toBe(5); expect((await log()).pendingWarning).toBeNull();
  json(await run(["release", "--uuid", "ses_b", "--json"]));
  const later = json(await run(["hold", "--uuid", A, "--class", "gpu", "--eta", "1", "--json", "later hold"], {}, ROLL));
  expect(later.job).toBe(join(root, "global", "host-queue-2")); expect((await log()).closed).toBe(true);
});

test("Q-R10 manual close refuses a pending warning without appending; a warned start and release permit a successor", async () => {
  const file = join(job, "events.jsonl"), raw = await readFile(file, "utf8");
  await writeFile(file, raw + [
    { seq: 5, kind: "claim", ts: nowTs(), by: A, class: "gpu", eta: 1, note: "previous load", host_pid: 701 },
    { seq: 6, kind: "start", ts: nowTs(), by: A, claim: 5 },
    { seq: 7, kind: "release", ts: nowTs(), by: A, claim: 5, reason: hostExitReason(701, true) },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  const before = await readFile(file);
  const refused = await run(["close", "--job", JOB, "--uuid", "ses_a"]);
  expect(refused.code, "Q-R10 pending warning close was not refused").toBe(4); expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("pending leftover-load warning"); expect(refused.stderr).toContain("a claimant must start and release first");
  expect(await readFile(file)).toEqual(before); expect((await log()).closed).toBe(false); expect((await log()).warnings).toEqual([]);
  const held = json(await hold("ses_b")); expect(held.job).toBe(job);
  const grant = json(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]));
  expect(grant.warning.claim.seq).toBe(5); expect((await log()).pendingWarning).toBeNull();
  expect((await run(["close", "--job", JOB, "--uuid", "ses_a"])).code).toBe(4); // must release the started claim too
  json(await run(["release", "--uuid", "ses_b", "--json"]));
  expect((await run(["close", "--job", JOB, "--uuid", "ses_a"])).code).toBe(0);
  const next = json(await hold()); expect(next.job).toBe(join(root, "global", "host-queue-2"));
  expect(json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"])).warning).toBeNull();
});

test("explicit inspection of a closed queue remains read-only while default, wait and release stay unavailable", async () => {
  expect((await run(["close", "--job", JOB, "--uuid", "ses_a"])).code).toBe(0);
  const before = await readFile(join(job, "events.jsonl"));
  const view = json(await run(["queue", "--job", JOB, "--json"]));
  expect(view).toMatchObject({ command: "queue", job, claims: [], warning: null, recordCount: 5 });
  expect((await run(["queue", "--job", JOB])).stdout).toContain("5 records");
  error(await run(["queue", "--json"]), 3);
  error(await run(["wait", "--job", JOB, "--uuid", "ses_a", "--timeout", "1", "--json"]), 3);
  error(await run(["release", "--job", JOB, "--uuid", "ses_a", "--json"]), 3);
  expect(await readFile(join(job, "events.jsonl"))).toEqual(before); expect((await log()).closed).toBe(true);
});

test("claim-first holds stay in the old job; close-first concurrent holds converge in the successor", async () => {
  json(await hold());
  const blocked = json(await run(["hold", "--uuid", B, "--class", "gpu", "--eta", "1", "--json", "after claim"], {}, ROLL));
  expect(blocked.job).toBe(job); expect((await log()).closed).toBe(false);
  json(await run(["release", "--uuid", "ses_a", "--json"])); json(await run(["release", "--uuid", "ses_b", "--json"]));
  const args = (uuid: string) => ["hold", "--uuid", uuid, "--class", "gpu", "--eta", "1", "--json", "close first"];
  const [a, b] = await Promise.all([run(args(A), {}, ROLL), run(args(B), {}, ROLL)]);
  const x = json(a), y = json(b);
  expect(x.job).toBe(join(root, "global", "host-queue-2")); expect(y.job).toBe(x.job); expect(y.claim).not.toBe(x.claim);
  const state = replay(await readFile(join(x.job, "events.jsonl")));
  expect(state.warnings).toEqual([]); expect(state.claims.map((c) => c.record.by).sort()).toEqual([A, B].sort());
}, 15_000);

test("a qualified old claim never releases the successor's same-numbered claim", async () => {
  const old = json(await hold()); json(await run(["release", "--uuid", "ses_a", "--json"]));
  expect((await run(["close", "--job", JOB, "--uuid", "ses_a"])).code).toBe(0);
  const next = join(root, "global", "host-queue-2"); await mkdir(next); await writeFile(join(next, "plan.md"), "");
  const original = (await log()).events.slice(0, 4);
  await writeFile(join(next, "events.jsonl"), original.map((e) => serializeEvent(e) + "\n").join("") + serializeEvent({ seq: 5, kind: "claim", by: B, ts: nowTs(), class: "gpu", eta: 1, note: "new claim five" }) + "\n");
  const before = await readFile(join(next, "events.jsonl"));
  const failed = error(await run(["release", "--uuid", "ses_d", "--claim", old.claimRef, "--force", "--reason", "old cancellation", "--json"]), 3);
  expect(failed.message).toContain("closed"); expect(await readFile(join(next, "events.jsonl"))).toEqual(before);
  error(await run(["release", "--job", "global/host-queue-2", "--uuid", "ses_d", "--claim", old.claimRef, "--force", "--reason", "conflicting target", "--json"]), 5);
  expect(json(await run(["release", "--uuid", "ses_d", "--claim", "5", "--force", "--reason", "current cancellation", "--json"])).claimRef).toBe("host-queue-2#5");
});

test("hold validates the five classes, estimate range, purpose and director with empty stdout on errors", async () => {
  for (const cls of ["gpu", "timing", "memory", "disk", "load"]) {
    const r = json(await run(["hold", "--uuid", A, "--class", cls, "--eta", "1440", "--json", "x"]));
    expect(r.holder.class).toBe(cls); json(await run(["release", "--uuid", "ses_a", "--json"]));
  }
  for (const args of [["--class", "bad", "--eta", "1", "x"], ["--class", "gpu", "--eta", "0", "x"],
    ["--class", "gpu", "--eta", "1441", "x"], ["--class", "gpu", "--eta", "1.5", "x"],
    ["--class", "gpu", "--eta", "1", ""], ["--class", "gpu", "--eta", "1", "--director", "bad id", "x"]]) {
    expect(error(await run(["hold", "--uuid", A, "--json", ...args]), 5).code).toBe("VALIDATION");
  }
  for (const args of [["--eta", "1", "x"], ["--class", "gpu", "x"], ["--class", "gpu", "--eta", "1"]]) error(await run(["hold", "--uuid", A, "--json", ...args]), 2);
  json(await run(["hold", "--uuid", A, "--class", "memory", "--eta", "1", "--json", "🦉".repeat(120)]));
  error(await hold(), 5);
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  error(await run(["hold", "--uuid", A, "--class", "memory", "--eta", "1", "--json", "🦉".repeat(121)]), 5);
});

test("hold requires full UUID and joins/reactivates; other mutations retain identity precedence", async () => {
  error(await hold("ses_never"), 5);
  error(await run(["hold", "--class", "gpu", "--eta", "1", "--json", "x"]), 2);
  error(await run(["hold", "--class", "gpu", "--eta", "1", "--json", "x"], { OPENCODE_SESSION_ID: "ses_a" }), 2);
  json(await hold());
  json(await run(["release", "--uuid", "ses_a", "--json"], { ISC_SESSION: "ses_b" }));
  json(await hold("ses_b"));
  json(await run(["release", "--json"], { ISC_SESSION: "ses_b" }));
  expect((await run(["leave", "--job", JOB, "--uuid", "ses_b"])).code).toBe(0);
  json(await hold("ses_b")); expect((await log()).bySession.get("ses_b")?.active).toBe(true);
  const joined = json(await hold("New@other:ses_new")); expect(joined.holder.by).toBe(B);
  expect((await log()).bySession.get("ses_new")?.by).toBe("New@other:ses_new");
});

test("manual fallback clears ISC_HOST_PID; failing to clear an inherited dead PID demonstrates the documented hazard", async () => {
  json(await hold("ses_a", [], { ISC_HOST_PID: "" }));
  expect((await log()).claims[0]?.record.host_pid).toBeUndefined();
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  for (const invalid of ["0", "-1", "1.5", "NaN", "9007199254740992", " 12 "]) {
    json(await hold("ses_a", [], { ISC_HOST_PID: invalid }));
    expect((await log()).claims[0]?.record.host_pid).toBeUndefined();
    json(await run(["release", "--uuid", "ses_a", "--json"]));
  }
  const dead = spawnSync(process.execPath, ["--no-env-file", "-e", "process.exit(0)"], { windowsHide: true });
  expect(dead.status).toBe(0); expect(dead.pid).toBeGreaterThan(0);
  json(await hold("ses_a", [], { ISC_HOST_PID: String(dead.pid) }));
  expect((await log()).claims[0]?.record.host_pid).toBe(dead.pid);
  // A new observer removes that coordination claim although the manual caller never established ownership of this PID.
  json(await hold("ses_b"));
  const s = await log(); expect(s.claims.map((c) => c.record.by)).toEqual([B]);
  expect(s.events.at(-2)?.reason).toBe(`host process ${dead.pid} exited`);
});

test("a new hold runs the death sweep and carries a started-death warning to the next wait", async () => {
  await mkdir(join(xdg, "opencode"));
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ message: { maxSubjectChars: 40 } }));
  const dead = spawnSync(process.execPath, ["--no-env-file", "-e", "process.exit(0)"], { windowsHide: true });
  const raw = await readFile(join(job, "events.jsonl"), "utf8");
  await writeFile(join(job, "events.jsonl"), raw + [
    { seq: 5, kind: "claim", ts: nowTs(), by: A, class: "gpu", eta: 1, note: "old work", host_pid: dead.pid },
    { seq: 6, kind: "start", ts: nowTs(), by: A, claim: 5 },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  json(await hold("ses_b"));
  const w = json(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]));
  expect(w.warning.claim.note).toBe("old work"); expect(w.warning.release.reason).toContain("leftover load");
  expect(w.warning.release.reason.length).toBeGreaterThan(40); // Generated observer reasons are exempt.
  const retry = json(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]));
  expect(retry.warning).toEqual(w.warning); expect(retry.alreadyStarted).toBe(true);
});

test("forced release requires all three flags, targets another open claim, records the reason and refuses duplicates", async () => {
  const h = json(await hold());
  for (const flags of [["--claim", String(h.claim)], ["--force"], ["--reason", "x"], ["--claim", String(h.claim), "--force"]]) {
    error(await run(["release", "--uuid", "ses_d", "--json", ...flags]), 2);
  }
  error(await run(["release", "--uuid", "ses_a", "--claim", String(h.claim), "--force", "--reason", "x", "--json"]), 5);
  error(await run(["release", "--uuid", "ses_d", "--claim", String(h.claim), "--force", "--reason", "", "--json"]), 5);
  const r = json(await run(["release", "--uuid", "ses_d", "--claim", String(h.claim), "--force", "--reason", "cancel subagent", "--json"]));
  expect(r).toMatchObject({ command: "release", claim: h.claim, by: D, reason: "cancel subagent" });
  error(await run(["release", "--uuid", "ses_d", "--claim", String(h.claim), "--force", "--reason", "again", "--json"]), 3);
  const e = error(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]), 3);
  expect(e.message).toContain(`released by ${D}: cancel subagent`);
});

test("release JSON reports started state and timestamp for own and forced releases", async () => {
  for (const forced of [false, true]) for (const started of [false, true]) {
    const h = json(await hold());
    const grant = started ? json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"])) : null;
    const args = forced ? ["--uuid", "ses_d", "--claim", String(h.claim), "--force", "--reason", "director stops work"] : ["--uuid", "ses_a"];
    const r = json(await run(["release", ...args, "--json"]));
    expect(r).toMatchObject({ command: "release", claim: h.claim, started, startedAt: grant?.startedAt ?? null });
    expect(r.by).toBe(forced ? D : A);
    expect((await log()).pendingWarning).toBeNull(); // Force is not a process-exit release.
  }
});

test("fresh wait says to hold first and labels the last release as historical", async () => {
  const help = "no open claim; run 'isc hold' first";
  expect(error(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]), 3).message).toBe(help);
  const first = json(await hold());
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  expect(error(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]), 3).message)
    .toBe(`${help}; your last claim ${first.claimRef} was released by ${A}: released`);
  const last = json(await hold());
  json(await run(["release", "--uuid", "ses_d", "--claim", String(last.claim), "--force", "--reason", "later cancellation", "--json"]));
  expect(error(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]), 3).message)
    .toBe(`${help}; your last claim ${last.claimRef} was released by ${D}: later cancellation`);
});

test("human release cautions about continuing work only for a forced started claim", async () => {
  for (const forced of [false, true]) for (const started of [false, true]) {
    const h = json(await hold());
    const grant = started ? json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"])) : null;
    const args = forced ? ["--uuid", "ses_d", "--claim", String(h.claim), "--force", "--reason", "stop subagent"] : ["--uuid", "ses_a"];
    const r = await run(["release", ...args]);
    expect(r.code).toBe(0);
    const output = JSON.parse(r.stdout.split("\n")[0]!.slice("release: ".length));
    expect(output).toMatchObject({ started, startedAt: grant?.startedAt ?? null });
    if (started) expect(r.stdout).toContain(`claim ${h.claimRef} was running since ${grant.startedAt}`);
    else expect(r.stdout).not.toContain("was running since");
    expect(r.stdout.includes("releasing does not stop its work")).toBe(forced && started);
  }
});

test("wait requires a 1..240 minute timeout and returns structured LOCKED with the queue on timeout", async () => {
  json(await hold()); json(await hold("ses_b"));
  for (const value of ["0", "241", "1.5", "x"]) error(await run(["wait", "--uuid", "ses_b", "--timeout", value, "--json"]), 5);
  error(await run(["wait", "--uuid", "ses_b", "--json"]), 2);
  const e = error(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"], {}, FAST), 4);
  expect(e).toMatchObject({ code: "LOCKED", details: { claim: 6, place: 2, recordCount: 7 } });
  expect(e.details.claims[0]).toMatchObject({ claim: 5, by: A, state: "turn unused 0m" });
});

test("close names every open claim and only succeeds after they are all released", async () => {
  json(await hold()); json(await hold("ses_b"));
  const r = await run(["close", "--job", JOB, "--uuid", "ses_a"]);
  expect(r.code).toBe(4); expect(r.stdout).toBe("");
  for (const s of ["5", "6", A, B]) expect(r.stderr).toContain(s);
  expect((await log()).closed).toBe(false);
  json(await run(["release", "--uuid", "ses_a", "--json"])); json(await run(["release", "--uuid", "ses_b", "--json"]));
  expect((await run(["close", "--job", JOB, "--uuid", "ses_a"])).code).toBe(0);
  expect((await log()).closed).toBe(true);
  const successor = json(await hold()); expect(successor.job).toBe(join(root, "global", "host-queue-2"));
});

test("list, view and watch render each new kind while message filtering and unread stay unchanged", async () => {
  const h = json(await hold()); json(await hold("ses_b"));
  error(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"], {}, FAST), 4);
  json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]));
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  const listing = json(await run(["list", "--job", JOB, "--uuid", "ses_b", "--json"]));
  expect(new Set(listing.events.map((e: IscEvent) => e.kind))).toEqual(new Set(["job_open", "join", "claim", "wait", "start", "release"]));
  expect(listing.unread).toBe(0);
  const grouped = json(await run(["list", "--job", JOB, "--uuid", "ses_b", "--group", "main", "--json"])); expect(grouped.events).toEqual([]);
  const view = await run(["view", "--job", JOB]); expect(view.code).toBe(0);
  for (const s of ["claim", "gpu 10m", "waiter pid", "start", "release", `claim ${h.claim}`]) expect(view.stdout).toContain(s);
  const watch = start(["watch", "--job", JOB]);
  await until(() => watch.output().includes("release"), "watch replays queue kinds");
  watch.child.kill(); await watch.done;
  expect(watch.output()).toContain("waiter pid");
});

test("killing a real wait before grant preserves the claim; rerun waits in the same place", async () => {
  json(await hold()); json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]));
  const b = json(await hold("ses_b"));
  const wait = start(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]);
  await until(async () => (await log()).events.some((e) => e.kind === "wait") && !(await stat(join(job, ".lock")).catch(() => null)), "waiting process has dropped its append lock");
  expect(json(await run(["queue", "--json"])).claims[1].waiting).toBe("waiting");
  wait.child.kill(); await wait.done;
  expect(json(await run(["queue", "--json"])).claims[1].waiting).toBe("not waiting");
  expect((await log()).claims[1]?.record.seq).toBe(b.claim);
  error(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"], {}, FAST), 4);
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  const granted = json(await run(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]));
  expect(granted.claim).toBe(b.claim); expect(granted.alreadyStarted).toBe(false);
});

test("killing a real child after its start but before grant output is recoverable without another append", async () => {
  const h = json(await hold());
  const child = spawn(process.execPath, ["--no-env-file", "run", join(PKG, "tests/helpers/queue-start-and-park.ts"), job, "ses_a"], { cwd: root, env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir() }, windowsHide: true });
  children.add(child);
  let output = ""; child.stdout.on("data", (s) => { output += s; });
  const done = new Promise<void>((r) => child.on("close", () => { children.delete(child); r(); }));
  await until(() => output.includes("START_RECORDED"), "start committed before output");
  child.kill(); await done;
  const before = await readFile(join(job, "events.jsonl"));
  const w = json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"]));
  expect(w).toMatchObject({ claim: h.claim, result: "granted", alreadyStarted: true });
  expect(await readFile(join(job, "events.jsonl"))).toEqual(before);
});

test("two real same-session waits converge on the same start after the holder releases", async () => {
  json(await hold()); json(await run(["wait", "--uuid", "ses_a", "--timeout", "1", "--json"])); json(await hold("ses_b"));
  const one = start(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]), two = start(["wait", "--uuid", "ses_b", "--timeout", "1", "--json"]);
  await until(async () => (await log()).events.filter((e) => e.kind === "wait").length === 2, "both waiters queued");
  json(await run(["release", "--uuid", "ses_a", "--json"]));
  const [a, b] = await Promise.all([one.done, two.done]);
  expect(json(a).start).toBe(json(b).start);
  expect((await log()).events.filter((e) => e.kind === "start" && e.by === B)).toHaveLength(1);
}, 15_000);

test("the skill's separate-call recipe requires a grant and warning inspection before work", async () => {
  const command = (session: string): Promise<Result> => {
    const argv = [process.execPath, "--no-env-file", "run", FAST, "--root", root, "wait", "--uuid", session, "--timeout", "1", "--json"];
    const quoted = argv.map((s) => `"${s.replaceAll('"', '\\"')}"`).join(" ");
    const isWindows = process.platform === "win32";
    // Encode the PowerShell script: native argv quoting is not PowerShell source quoting.
    const encoded = Buffer.from(`& ${quoted}; exit $LASTEXITCODE`, "utf16le").toString("base64");
    const child = spawn(isWindows ? "pwsh" : "/bin/sh", isWindows
      ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]
      : ["-c", quoted],
    { cwd: root, env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(), XDG_CONFIG_HOME: xdg,
      ...(isWindows ? { PATHEXT: ".COM;.EXE;.BAT;.CMD" } : {}) }, windowsHide: true }); // Without .EXE pwsh detaches natives and loses their exit codes.
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (s) => { stdout += s; }); child.stderr.on("data", (s) => { stderr += s; });
    return new Promise((resolve, reject) => {
      child.on("error", reject); child.on("close", (code) => { children.delete(child); resolve({ code: code ?? -1, stdout, stderr }); });
    });
  };
  let workCalls = 0;
  const workAfterReading = async (waited: Result, leftoverLoadChecked = false) => {
    if (waited.code !== 0) return false;
    const grant = JSON.parse(waited.stdout);
    if (grant.result !== "granted" || (grant.warning && !leftoverLoadChecked)) return false;
    // A separate process/call with its own timeout, after the returned grant is inspected.
    const work = spawn(process.execPath, ["--no-env-file", "-e", "console.log('WORK')"], { cwd: root, windowsHide: true });
    children.add(work);
    let stdout = "", stderr = "";
    work.stdout.on("data", (s) => { stdout += s; }); work.stderr.on("data", (s) => { stderr += s; });
    // Bun 1.3.14's spawnSync(timeout) spuriously ETIMEDOUT mid-file; use the same
    // settled async process path as the real CLI calls, with a separate work budget.
    const timer = setTimeout(() => work.kill(), 5000);
    let result: Result;
    try {
      result = await new Promise<Result>((resolve, reject) => {
        work.on("error", reject); work.on("close", (code) => { children.delete(work); resolve({ code: code ?? -1, stdout, stderr }); });
      });
    } finally { clearTimeout(timer); }
    expect(result.code).toBe(0); expect(result.stdout.trim()).toBe("WORK"); workCalls++;
    return true;
  };
  json(await hold()); const granted = await command("ses_a"); expect(granted.code).toBe(0);
  expect(granted.stdout).toContain('"result":"granted"'); expect(granted.stdout).not.toContain("WORK");
  expect(await workAfterReading(granted)).toBe(true);
  json(await hold("ses_b")); const queued = await command("ses_b"); expect(queued).toMatchObject({ code: 4 }); expect(queued.stdout).not.toContain("WORK");
  expect(queued.stderr).toContain("LOCKED");
  expect(await workAfterReading(queued)).toBe(false);
  const claim = (await log()).claims[1]!.record.seq;
  json(await run(["release", "--uuid", "ses_d", "--claim", String(claim), "--force", "--reason", "stop", "--json"]));
  const released = await command("ses_b"); expect(released.code).toBe(3); expect(released.stdout).not.toContain("WORK");
  expect(released.stderr).toContain("NOT_FOUND");
  expect(await workAfterReading(released)).toBe(false);
  expect(workCalls).toBe(1);

  json(await run(["release", "--uuid", "ses_a", "--json"]));
  const dead = spawnSync(process.execPath, ["--no-env-file", "-e", "process.exit(0)"], { windowsHide: true });
  expect(dead.status).toBe(0);
  const seq = (await log()).highWater + 1, path = join(job, "events.jsonl");
  const previous = await readFile(path, "utf8");
  await writeFile(path, previous + [
    { seq, kind: "claim", ts: nowTs(), by: A, class: "gpu", eta: 1, note: "warning fixture", host_pid: dead.pid },
    { seq: seq + 1, kind: "start", ts: nowTs(), by: A, claim: seq },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  json(await hold("ses_b"));
  const warned = await command("ses_b"); expect(warned.code).toBe(0);
  expect(await workAfterReading(warned)).toBe(false); expect(workCalls).toBe(1);
  const grant = JSON.parse(warned.stdout);
  expect(grant.warning.claim.host_pid).toBe(dead.pid);
  expect(grant.warning.release.reason).toContain("check for leftover load");
  // The controlled fixture child exited without launching children; the client now authorizes work.
  expect(await workAfterReading(warned, true)).toBe(true); expect(workCalls).toBe(2);
}, 15_000);

test("static skill conformance: twenty commands, success gate, manual clearing, scope and no retired tags", async () => {
  const text = await readFile(join(PKG, "src/templates/skills/sub-intersession-coordination/SKILL.md"), "utf8");
  expect(text.split("\n").length - 1).toBeLessThanOrEqual(200);
  expect(text).toContain("Twenty, plus");
  for (const command of ["init", "join", "write", "list", "read", "dismiss", "leave", "status", "view", "watch", "close", "reopen", "archive", "restore", "edit", "edit-done", "hold", "wait", "release", "queue"]) expect(text).toContain(`\`${command}`);
  for (const phrase of ["whole-machine queue", "false failures", "Run work only after wait succeeds", "LOCKED", "NOT_FOUND", "Never poll", "ISC_HOST_PID = ''", "async subagent", "leftover-load warning"]) expect(text).toContain(phrase);
  // Queue criteria: quiet or a place in line; assess memory per run, never by a size threshold.
  for (const phrase of ["Queue only work that needs the machine to itself", "installs and copies of any size",
    "in proportion to its size and what else is running", "not working set",
    "retire helper servers you no longer need as `/sub-instance-interlink` permits", "they take turns by holding `memory` claims", "a grant reserves no memory, so recheck the fit before you start",
    "it cannot exclude unclaimed runs", "check for interfering work and start arranging quiet while preparing",
    "Agree a short window with its owners before `hold`", "Let that work finish and never stop it",
    "if its length is unknown or long, ask its owner, or release and hold again later rather than keep the claim idle", "A leftover-load warning takes precedence"]) expect(text).toContain(phrase);
  // CP-int-019: what each class's turn is for, the queue check that keeps a quiet claim quiet, unclaimed load-flaky tests
  // with one quiet comparison, and idle release counted from the grant at the earliest.
  for (const phrase of ["one claim holds the turn at a time, whatever its class", "reserves no memory and stops nothing",
    "**A quiet machine:** `timing`, a measurement, including a test whose result is a time or a throughput", "**A turn only:**",
    "need no quiet machine", "These give claimed work turns, one grant at a time", "or must take turns", "builds, deletions, installs and copies of any size",
    "gets its quiet only if whoever starts other work checks the queue first", "a test run of any size",
    "run `isc queue --gate --root <root>`, naming the root your machine's shared queue lives in",
    "that the confirmed claim still has the turn on that root and has started",
    "before long or hard-to-drain work that could still be running when the turn next changes, read `isc queue --root <root>`",
    "A quiet window you agreed to holds whatever the queue shows.", "A queue you cannot read, a release it shows only as pending, or a leftover-load warning it shows clears nothing.",
    "a running agent agrees only by its own reply", "repeat the smallest equivalent run once under a `timing` claim before treating the failure as real, and weigh its result as evidence about that load, not a verdict",
    "or the owner of running work", "15 minutes have passed since its grant",
    // Each class mapping and state the section relies on, so a confusable rewrite cannot pass on the anchors above alone.
    "`timing`, a measurement, including a test whose result is a time or a throughput; `disk`, disk work whose result or effect other disk load would spoil",
    "`gpu`, GPU work; `memory`, memory-heavy runs that could each fit alone but not together; `load`, runs that would overload some other resource they share",
    "that is not itself a measurement",
    "After `wait` grants and you have inspected its warning, check again in a separate call",
    "if a known interfering run will end within minutes, you may keep the turn while it finishes and check again just before you measure or start sensitive disk work",
    "If your `wait` grant carries a **leftover-load warning**"]) expect(text).toContain(phrase);
  // The retired load-class meaning and the idle clause that ignored the grant must not return.
  for (const phrase of ["(`load`: cite that evidence in the purpose)", "Before a timing measurement or a `load` test", "may lose its claim after 15 minutes",
    "is not a measurement and runs without a claim", "After a **leftover-load warning**", "`load` for tests", "tests with recorded false failures under load (`load`"]) expect(text).not.toContain(phrase);
  // v0.17 (1.2.0): the room check comes before claim eligibility and holds claim or no claim; on Windows, free physical memory
  // first and commit headroom second; the queue is read before launching; the claimant is chosen before `hold`; Core's
  // attached-command rule; the leftover-load check judges ownership by a start-time-checked PID or a tag, never by ancestry.
  // Short anchors pin each decision without freezing the explanatory prose around it.
  const section = text.slice(text.indexOf("## Waiting for the whole machine"), text.indexOf("## Writing messages"));
  // A scarce opening can warrant a short turn; neither a long estimate nor a helper's start ends one.
  for (const phrase of ["successive quiet turns leave no usable gap", "a short `load` claim gives ready work a place in line, not permission to run between turns",
    "without a claim, even alongside `load`", "ready to start within minutes if granted now, even behind a busy holder",
    "Functional WSL runs sharing one VM take `load`", "Claim and estimate only the phase needing a turn",
    "Run preparation and cleanup outside a quiet turn unless they too need quiet", "what needs quiet or ordering, why and until what point",
    "name the drives that matter", "Even for `load`, weigh the delay to others", "While preparing, ask about your specific run",
    "Require exit 0", "notice of a quiet turn may be late, stale or absent", "For both paths, scripts check before each launch",
    "Only for a helper's part in the holder's own operation", "confirmed for that exact claim", "verify instead before each start",
    "A waiver for unrelated work doesn't count", "Release when the claimed part ends", "Agree helpers' last steps up front",
    "get the holder's agreement to a later release directly or through its director before starting", "defer the step as ordinary work for a later turn",
    "Before release, close new starts, let known helper steps finish",
    "warn affected claimants about continuing or uncertain load", "don't hold just for a reply", "Ordinary release gives no warning or proof of quiet",
    "Release when the quiet phase ends", "Load-tolerant cleanup can continue if eligible to run unclaimed",
    "queue later parts needing turns", "`release` now or at a safe break and `hold` again at the back",
    "A spoken yes doesn't open the gate", "Check again after release: another quiet claim may be first",
    "within 10 minutes of reaching the front", "after 10 minutes at the front without a `start`", "The grant already recorded `start`: no 10-minute lapse",
    "no prompt answer or no clear end within a few minutes, warn affected claimants, release and hold again later",
    "keep the turn briefly and verify the load ended before starting", "If unsure after a pause or lost result, `wait` again"]) expect(section).toContain(phrase);
  for (const phrase of ["Whether or not a run takes a claim", "what else is running, claimed or not", "all its processes and any service or VM growth it causes",
    "when the fit is unclear, first try a smaller part that clearly fits", "a start check cannot stop a run that keeps growing",
    "private bytes, not working set", "free physical memory first, then commit headroom", "with slack for runs already growing",
    "Everything else that fits runs without a claim", "before each launch that could disturb one", "Exit 0 is not a grant, a memory fit or a waiver of an agreement or warning.",
    "Never poll `queue`, or `queue --gate`, in a loop: inspect once, or check once before each launch; to wait for your own turn, use `wait`.",
    "to an **async subagent** before `hold`", "or in the background with `attach: true`",
    "an attached command keeps the claim wherever the service reports session activity", "elsewhere only inside a subagent's live Task",
    "idle for 15 minutes and 15 minutes have passed since its grant", "while the work goes on",
    "by the claim's purpose and owner", "a recorded process ID checked against its start time, or a unique tag, never by ancestry",
    "An empty list or a quiet GPU is not clearance."]) expect(section).toContain(phrase);
  expect(section.indexOf("Whether or not a run takes a claim")).toBeGreaterThan(0);
  expect(section.indexOf("Whether or not a run takes a claim")).toBeLessThan(section.indexOf("Queue only work that needs the machine to itself"));
  // Rules the skill no longer holds must not return: room measured by commit headroom alone, a walk of a warning's process
  // descendants, the clause on sessions that look idle, a separate room section with a process listing, a run-capping
  // tool, and an attached command keeping its claim only inside a subagent's live Task. A machine's own limits belong in
  // that machine's instructions, not in this public skill.
  for (const phrase of ["The exception is tight memory", "expected peak commit", "with the current commit headroom", "If it fits with a sensible margin",
    "CPU contention only slows", "inspect descendants of the warning's `host_pid`", "ParentProcessId", "empty descendant list", "pgrep -P",
    "a top-level session that ends its turn while a background command works looks idle", "or in an attached subagent holding its own claim",
    "whole-machine work (GPU, timing or memory-heavy runs)", "Room for a heavy run", "Win32_Process", "half of the room", "under a Task that stays open",
    "capped-run", "or, as a subagent inside its live Task, in the background with `attach: true`"]) expect(text).not.toContain(phrase);
  // Retired size rules (fixed thresholds and the earlier suite-exemption wording) must not return.
  for (const phrase of ["about 4 GB", "about 2 GB", "about 20 GB", "typecheck and suites run without a claim", "the one stability risk"]) expect(text).not.toContain(phrase);
  const tags = text.slice(text.indexOf("## Tags"), text.indexOf("## Waiting for the whole machine"));
  expect(tags).not.toContain("`HOLD`"); expect(tags).not.toContain("`RELEASE`");
  expect(text).not.toContain("## Contending for the host");
  expect(text).toContain("as its own shell call"); expect(text).toContain("separate call with its own timeout");
  for (const phrase of ["longer than the CLI wait, in milliseconds", "2100000", "Directors give their session ID",
    "release ends the record, not the work", "If load remains or is unaccounted for, **do not start heavy work**", "append lock is held", "repeated lock error",
    "Do not post messages in the queue job", "Release before leaving"]) expect(text).toContain(phrase);
  // Host portability: queue commands run in the host's own OS and PID namespace; the memory check has a Linux form;
  // the manual ISC_HOST_PID clear has a PowerShell and a POSIX form.
  for (const phrase of ["Run queue commands in the host's OS and PID namespace; on a Windows host, not from WSL: claims record host PIDs.",
    "On Linux, compare expected peak memory demand with available RAM, usable swap and any container or VM limits",
    "`$env:ISC_HOST_PID = ''` in PowerShell, or `unset ISC_HOST_PID` in a POSIX shell"]) expect(text).toContain(phrase);
  // Invocation on the one remaining host: the session comes from OPENCODE_SESSION_ID, with a PowerShell form of the CLI path.
  expect(text).toContain("Agent shells get `ISC_ROOT`, `ISC_CLI` and `ISC_HOST_PID` (the host process ID); the CLI takes your session from `OPENCODE_SESSION_ID`.");
  expect(text).toContain('In PowerShell, use `"$env:ISC_CLI"`.');
  // Retired forms must not return: the old host's session variable, registration and foreground-wait clauses, and size or incident anecdotes.
  expect(text).not.toMatch(/\bv1\b/); expect(text).not.toContain("ISC_SESSION");
  expect(text).not.toMatch(/\b\d+ GB\b|one crash/);
  expect(text).not.toContain("its registration at `join` and `hold`");
  for (const phrase of ["global/host-queue-<n>", "no separate join step", "notice is information, not a grant",
    "On **either** path", "--job <project>/<job> --timeout 1", "up to an hour", "job-id#seq"]) expect(text).toContain(phrase);
  expect(text).not.toContain("&& <work-command>");
  expect(text).toContain('A line opening "ISC notice" or "ISC machine queue" is from ISC, not your director or the user.');
  expect(text).toContain("so it can act on the line");
  expect(text).toContain("**A post prompts no one, even with `--to`.**");
  expect(text).toContain("**before you end your turn waiting on a reply, make sure each agent you are waiting on was prompted**");
  // The skill defines what can prompt an agent and how a subagent is reached; it routes no reader by role or tool.
  expect(text).toContain("Each of these can prompt an addressee; which to use is your choice:");
  expect(text).toContain("- **An Interlink message.** Where the native `interlink` tool is enabled, it carries messages and tasks between top-level sessions on one service, as its description defines. Where installed, `/sub-instance-interlink` reaches the sessions its description names.");
  expect(text).toContain("- **The subagent tool.** Through it a parent resumes its own subagent or adds to its open Task; the subagent answers by its return. A subagent is reached through its parent, so from outside its tree, through the top-level session it runs under.");
  expect(text).toContain("through Interlink or the subagent tool (see *Addressing and prompting*).");
  expect(text).not.toContain("**An Interlink message** (`/sub-instance-interlink`)");
  expect(text).not.toContain("Send it with your `interlink` tool");
  expect(text).toContain("an idle subagent is never woken itself");
  expect(text).toContain('isc write --job <id> --tag <TAG> [--subject "…"] [--to <session>[,…]] [--wake [<list>]]');
  expect(text).not.toContain("add --wake"); expect(text).not.toContain("Wake only agents still working the job with you");
  expect(text).not.toContain("--as-user"); expect(text).not.toContain("needs no repeat");
  // The description triggers on claims, not on an ordinary run's room check, which a site's always-loaded instructions carry.
  expect(/^description: (.*)$/m.exec(text)![1]).toContain("or before a load-sensitive test or work that takes a machine-queue claim.");
  // The description, always in the skills list, single-homes the isc shorthand that pointers and notices use.
  expect(/^description: (.*)$/m.exec(text)![1]).toContain("(`isc` is `bun --no-env-file` with the path in the `ISC_CLI` environment variable)");
  expect(text).toContain("When your part of a job is done, `leave` it, so that no one addresses or wakes you for it.");
  expect(text).toContain('A director that wants a subagent not to wake others says "no ISC wakes".');
  expect(text).not.toMatch(/D8 decides|D8[^\n]*pending/);
});
