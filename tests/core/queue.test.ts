/** Deterministic replay, observer schedules, wait recovery and exclusion. */
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IscEvent, nowTs, serializeEvent, sessionOf, validateShape } from "../../src/core/model.js";
import { isTerminal, ownClaim, replay, replayChunk, snapshotReplay, unreadFor } from "../../src/core/replay.js";
import { appendQueue, LAPSE_MS, LAPSE_REASON, observeQueue, processStatus, queueView, type QueueRuntime, waitForTurn } from "../../src/core/queue.js";
import { type LockedJob, withJobLock } from "../../src/core/store.js";

const A = "A@demo:ses_a", B = "B@demo:ses_b", C = "C@demo:ses_c", D = "D@demo:ses_d";
const T = Date.parse("2026-10-26T00:00:00.000-05:00");
const ts = (ms = 0) => nowTs(new Date(T + ms));
const quiet = () => {};
type Input = Partial<IscEvent> & Pick<IscEvent, "kind">;
const base: Input[] = [
  { kind: "job_open", by: A },
  ...[A, B, C, D].map((by) => ({ kind: "join" as const, by, groups: ["main"], start_at: 1 })),
];
const claim = (by = A, extra: Partial<IscEvent> = {}): Input => ({ kind: "claim", by, class: "gpu", eta: 10, note: `work ${by}`, ...extra });
const encode = (rows: Input[]) => rows.map((r, i) => serializeEvent({ seq: i + 1, ts: ts(), by: A, ...r } as IscEvent) + "\n").join("");
const state = (...rows: Input[]) => replay(encode([...base, ...rows]));

function memory(...rows: Input[]): LockedJob {
  let raw = encode([...base, ...rows]);
  const job: LockedJob = { jobDir: "memory", eventsPath: "memory/events.jsonl", lockPath: "memory/.lock", state: replay(raw),
    async append(...makers) {
      const results = makers.map((maker, i) => {
        const seq = job.state.highWater + 1 + i;
        raw += `${serializeEvent(maker(seq))}\n`;
        return { seq, line: raw.split("\n").length - 1 };
      });
      job.state = replay(raw);
      return results;
    },
  };
  return job;
}
function clock(start = T, statuses: Record<number, "alive" | "gone" | "unknown"> = {}) {
  let wall = start, mono = 0;
  const runtime: QueueRuntime = {
    now: () => wall, monotonic: () => mono, status: (pid) => statuses[pid] ?? "unknown",
    sleep: async (ms) => { mono += ms; wall += ms; }, pollMs: 5, refreshMs: 15,
  };
  return { runtime, statuses, advance: (ms: number) => { wall += ms; mono += ms; }, wall: (ms: number) => { wall = ms; } };
}
const roots: string[] = [];
async function fixture(...rows: Input[]) {
  const root = await mkdtemp(join(tmpdir(), "isc-queue-core-")); roots.push(root);
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "fixture-owner-a", kind: "queue-test" }));
  const job = join(root, "demo", "j");
  await mkdir(job, { recursive: true });
  await writeFile(join(job, "plan.md"), "");
  await writeFile(join(job, "events.jsonl"), encode([...base, ...rows]));
  return job;
}
const fromDisk = async (dir: string) => replay(await readFile(join(dir, "events.jsonl")));
const who = (supplied: string) => ({ supplied });
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function errorCase(mode: string) {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const child = spawn(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "../helpers/queue-errors-worker.ts"), dir, mode], { cwd: dir, windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.on("data", (s) => { stdout += s; }); child.stderr.on("data", (s) => { stderr += s; });
  const timer = setTimeout(() => child.kill(), 10_000);
  let code;
  try { code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }); }
  finally { clearTimeout(timer); }
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(stdout);
}

test("loop retry survives a virtual 35-second ordinary lock across the 30-second recheck", async () => {
  const r = await errorCase("ordinary");
  expect(r).toMatchObject({ result: "granted", mono: 35_000, waits: 1, warnings: [] });
  expect(r.blockedAt).toEqual([30_000, 31_000, 32_000, 33_000, 34_000]);
  expect(r.grant).toMatchObject({ claim: 8, result: "granted", alreadyStarted: false });
});

test("loop retry never swallows a break claim, INTERNAL, or first-step ordinary lock failure", async () => {
  for (const mode of ["break", "internal", "first-lock"]) {
    const r = await errorCase(mode);
    expect(r).toMatchObject({ result: "error", code: mode === "internal" ? "INTERNAL" : "LOCKED",
      mono: mode === "first-lock" ? 0 : 30_000, injected: 1, warnings: [] });
    expect(r.lockCalls).toBe(mode === "first-lock" ? 1 : 2);
    if (mode === "break") expect(r.details.claim).toContain("isc-tmp-break");
  }
});

test("loop retry skips transient stat and changed-log read failures without absorbing metadata", async () => {
  for (const mode of ["poll-stat", "poll-read"]) {
    const r = await errorCase(mode);
    expect(r).toMatchObject({ result: "granted", mono: 2000, injected: 1, waits: 1, warnings: [] });
  }
  const structural = await errorCase("structural-stat");
  expect(structural).toMatchObject({ result: "error", code: "INTERNAL", fsCode: "ENOTDIR", mono: 1000 });
});

test("loop retry remains deadline-bounded and still checks a grant after the last failed poll", async () => {
  for (const mode of ["deadline-lock", "persistent-stat"]) {
    const r = await errorCase(mode);
    expect(r).toMatchObject({ result: "error", code: "LOCKED", mono: 45_000, details: { claim: 8, place: 2 }, warnings: [] });
    if (mode === "persistent-stat") expect(r.checkedAt).toEqual([0, 30_000, 45_000]);
  }
  expect(await errorCase("deadline-grant")).toMatchObject({ result: "granted", mono: 45_000, warnings: [] });
});

test("real append-lock diagnostics: an unreadable stale owner ends a loop recheck", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(), path = join(dir, ".lock");
  let inserted = false;
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    if (!inserted) {
      await writeFile(path, "", { flag: "wx" }); inserted = true;
      const old = new Date(Date.now() - 120_000); await utimes(path, old, old);
    }
  };
  try {
    await expect(waitForTurn(dir, who(B), 100, quiet, f.runtime)).rejects.toMatchObject({
      code: "LOCKED", details: { lock: path, owner: "unparseable" },
    });
    expect(f.runtime.monotonic()).toBe(15);
    expect((await fromDisk(dir)).warnings).toEqual([]);
  } finally { if (inserted) await rm(path); }
});

test("queue shapes enforce the four field families without configured admission limits", () => {
  const e = (kind: IscEvent["kind"], fields: object) => validateShape({ seq: 6, kind, by: A, ts: ts(), ...fields });
  for (const cls of ["gpu", "timing", "memory", "disk", "load"]) {
    expect(e("claim", { class: cls, eta: 1440, note: "x".repeat(1000), director: B, host_pid: 1 }).ok).toBe(true);
  }
  expect(e("claim", { class: "gpu", eta: 1, note: "x", director: "ses_b" }).ok).toBe(true);
  for (const fields of [{ class: "other", eta: 1, note: "x" }, { class: "gpu", eta: 0, note: "x" },
    { class: "gpu", eta: 1441, note: "x" }, { class: "gpu", eta: 1.5, note: "x" },
    { class: "gpu", eta: 1, note: "" }, { class: "gpu", eta: 1, note: "x", host_pid: 0 },
    { class: "gpu", eta: 1, note: "x", director: "a b" }]) expect(e("claim", fields).ok).toBe(false);
  for (const [kind, fields] of [["wait", { claim: 6, pid: 2 }], ["start", { claim: 6 }], ["release", { claim: 6 }]] as const) expect(e(kind, fields).ok).toBe(true);
  for (const [kind, fields] of [["wait", { claim: 6 }], ["wait", { claim: 6, pid: 0 }], ["start", { claim: 0 }],
    ["release", { claim: Number.MAX_SAFE_INTEGER + 1 }], ["release", { claim: 6, reason: "" }], ["claim", { class: "gpu", eta: 1, note: "x", pid: 2 }]] as const) expect(e(kind, fields).ok).toBe(false);
});

test("replay accepts own queue records and rejects duplicate, inactive and nonmember claims", () => {
  for (const invalid of [claim(A), claim("X@demo:ses_x")]) {
    const s = state(claim(), invalid);
    expect(s.claims).toHaveLength(1);
    expect(s.warnings).toHaveLength(1);
  }
  const s = state({ kind: "leave", by: B }, claim(B));
  expect(s.claims).toHaveLength(0); expect(s.warnings[0]?.message).toContain("active");
  expect(state(claim(), { kind: "job_close" }).closed).toBe(false);
  expect(state({ kind: "job_close" }, claim()).claims).toHaveLength(0);
});

test("replay requires holder and active claimant for start, and an unstarted open claim for wait", () => {
  for (const invalid of [{ kind: "start", by: B, claim: 7 }, { kind: "start", by: B, claim: 6 },
    { kind: "wait", by: B, claim: 6 }, { kind: "wait", by: "X@demo:ses_x", claim: 6 }] as Input[]) {
    const s = state(claim(), claim(B), invalid);
    expect(s.events).toHaveLength(7); expect(s.warnings).toHaveLength(1);
  }
  const s = state(claim(), { kind: "wait", claim: 6, pid: 44 }, { kind: "start", claim: 6 }, { kind: "wait", claim: 6, pid: 55 });
  expect(s.claims[0]?.start?.seq).toBe(8);
  expect(s.claims[0]?.waits.map((w) => w.pid)).toEqual([44]);
  expect(s.warnings).toHaveLength(1);
  expect(state(claim(), { kind: "leave" }, { kind: "start", claim: 6 }).claims[0]?.start).toBeNull();
});

test("Q-R5 reasonless forced release is rejected by replay and command admission", async () => {
  const job = memory(claim());
  await expect(appendQueue(job, B, "release", { claim: 6 })).rejects.toMatchObject({ code: "VALIDATION" });
  expect(job.state.claims).toHaveLength(1);
  const s = state(claim(), { kind: "release", by: B, claim: 6 }, { kind: "release", claim: 6 }, { kind: "release", claim: 6 });
  expect(s.events.filter((e) => e.kind === "release")).toHaveLength(1);
  expect(s.warnings).toHaveLength(2);
});

test("became-holder timestamps follow only front changes; tail release and wait do not reset them", () => {
  const s = state(claim(), claim(B), claim(C), { kind: "release", claim: 8, by: C, ts: ts(10) },
    { kind: "wait", claim: 7, pid: 9, by: B, ts: ts(20) }, { kind: "release", claim: 6, ts: ts(30) });
  expect(s.claims).toHaveLength(1); expect(s.claims[0]?.becameHolderAt).toBe(ts(30));
  const initial = state(claim(), claim(B));
  expect(initial.claims[0]?.becameHolderAt).toBe(ts()); expect(initial.claims[1]?.becameHolderAt).toBeNull();
});

test("leftover-load warning survives an intervening lapse and stays on the accepted grant", async () => {
  const job = memory(claim(A, { host_pid: 101 }), { kind: "start", claim: 6 }, claim(B), claim(C));
  const f = clock(T, { 101: "gone" });
  await observeQueue(job, C, f.runtime);
  expect(job.state.pendingWarning?.claim.seq).toBe(6);
  f.advance(LAPSE_MS);
  await observeQueue(job, C, f.runtime);
  expect(job.state.claims[0]?.record.by).toBe(C);
  expect(job.state.pendingWarning?.claim.seq).toBe(6);
  await appendQueue(job, C, "start", { claim: 9 }, f.runtime.now);
  expect(job.state.pendingWarning).toBeNull();
  expect(job.state.claims[0]?.grantWarning?.release.reason).toContain("leftover load");
});

test("observers lapse at 10 minutes of the turn, not before; chained turns each get 10 minutes", async () => {
  expect(LAPSE_MS).toBe(600_000);
  expect(LAPSE_REASON).toBe("lapsed: not started within 10 minutes of its turn");
  const job = memory(claim(), claim(B), claim(C));
  const f = clock(T + LAPSE_MS - 1);
  await observeQueue(job, C, f.runtime); expect(job.state.claims).toHaveLength(3);
  f.advance(1); await observeQueue(job, C, f.runtime);
  expect(job.state.claims.map((c) => c.record.by)).toEqual([B, C]);
  expect(job.state.claims[0]?.becameHolderAt).toBe(ts(LAPSE_MS));
  await observeQueue(job, C, f.runtime); expect(job.state.claims).toHaveLength(2);
  f.advance(LAPSE_MS); await observeQueue(job, C, f.runtime);
  expect(job.state.claims.map((c) => c.record.by)).toEqual([C]);
});

test("a 25-minute unused holder starts its own turn instead of self-lapsing, even after a renamed join", async () => {
  for (const actor of [A, "Renamed@other:ses_a"]) {
    const dir = await fixture(claim(A, { host_pid: 101 }),
      ...(actor === A ? [] : [{ kind: "join", by: actor, groups: ["main"], start_at: 1 } as Input]));
    const grant = await waitForTurn(dir, who(actor), 20, quiet, clock(T + 25 * 60_000, { 101: "alive" }).runtime);
    expect(grant).toMatchObject({ claim: 6, result: "granted", alreadyStarted: false });
    const s = await fromDisk(dir);
    expect(ownClaim(s, "ses_a")?.start?.seq).toBe(grant.start);
    expect(s.events.filter((e) => e.kind === "release" || e.kind === "wait")).toHaveLength(0);
    expect(s.warnings).toHaveLength(0);
  }
});

test("Q-R4 exited-process release; live, indeterminate and absent host PIDs are not released", async () => {
  const job = memory(claim(A, { host_pid: 101 }), claim(B, { host_pid: 102 }), claim(C, { host_pid: 103 }), claim(D));
  await observeQueue(job, B, clock(T, { 101: "gone", 102: "alive", 103: "unknown" }).runtime);
  expect(job.state.claims.map((c) => c.record.by)).toEqual([B, C, D]);
  expect(job.state.events.at(-1)).toMatchObject({ kind: "release", by: B, reason: "host process 101 exited" });
  expect(job.state.pendingWarning).toBeNull();
  expect(processStatus(process.pid)).toBe("alive");
  expect(processStatus(-1)).toBe("unknown");
});

test("start/lapse boundary: start first prevents lapse; lapse first invalidates a later start", async () => {
  const f = clock(T + LAPSE_MS);
  const first = memory(claim(), claim(B));
  await appendQueue(first, A, "start", { claim: 6 }, f.runtime.now);
  await observeQueue(first, B, f.runtime);
  expect(first.state.claims[0]?.start).not.toBeNull();
  expect(first.state.events.some((e) => e.reason === LAPSE_REASON)).toBe(false);
  const second = memory(claim(), claim(B));
  await observeQueue(second, B, f.runtime);
  await expect(appendQueue(second, A, "start", { claim: 6 }, f.runtime.now)).rejects.toMatchObject({ code: "VALIDATION" });
  expect(second.state.events.some((e) => e.kind === "start")).toBe(false);
});

test("Q-R1 fresh locked lapse check preserves a holder started after the waiter's unlocked view", async () => {
  const dir = await fixture(claim(), claim(B));
  const f = clock(T + LAPSE_MS - 5);
  let holder: Promise<unknown> | undefined;
  let letStart!: () => void;
  let locked!: () => void;
  const owns = new Promise<void>((r) => { locked = r; });
  const gate = new Promise<void>((r) => { letStart = r; });
  let afterSnapshot = false;
  const originalMono = f.runtime.monotonic;
  f.runtime.monotonic = () => {
    if (afterSnapshot && originalMono() >= f.runtime.refreshMs) { afterSnapshot = false; letStart(); }
    return originalMono();
  };
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    if (!holder) {
      holder = withJobLock(dir, quiet, async (job) => {
        locked(); await gate;
        await appendQueue(job, A, "start", { claim: 6 }, f.runtime.now);
      });
      await owns;
      // No append yet: wait's next unlocked stat/replay still sees the unused turn.
      afterSnapshot = true;
    }
  };
  const outcome = await waitForTurn(dir, who(B), 20, quiet, f.runtime).catch((e) => e);
  await holder;
  const s = await fromDisk(dir);
  expect(s.events.some((e) => e.claim === 6 && e.reason === LAPSE_REASON), "Q-R1 started holder was lapse-released from a stale view").toBe(false);
  expect(s.claims[0]?.record.seq).toBe(6);
  expect(s.claims[0]?.start).not.toBeNull();
  expect(outcome).toMatchObject({ code: "LOCKED" });
});

test("two real-lock observers of an exited claim record exactly one accepted release", async () => {
  const dir = await fixture(claim(A, { host_pid: 101 }), claim(B));
  const f = clock(T, { 101: "gone" });
  await Promise.all([B, C].map((by) => withJobLock(dir, quiet, (job) => observeQueue(job, by, f.runtime))));
  const s = await fromDisk(dir);
  expect(s.events.filter((e) => e.kind === "release" && e.claim === 6)).toHaveLength(1);
  expect(s.warnings).toHaveLength(0);
});

const file = (bytes: Buffer, ino = 1n) => ({ dev: 2n, ino, size: BigInt(bytes.length) });

test("queue-reader: same-size rewrite under the same file stamp is not an unchanged log", () => {
  const fold = snapshotReplay(), initial = Buffer.from(encode([...base, claim()]));
  const stamp = file(initial), original = fold(initial, stamp);
  expect(original.state.claims[0]!.record.note).toBe(`work ${A}`);
  const rewritten = Buffer.from(initial.toString().replace("work", "task"));
  expect(rewritten.length).toBe(initial.length);
  const changed = fold(rewritten, stamp);
  expect(changed).toEqual(replayChunk(rewritten));
  expect(changed.state.claims[0]!.record.note).toBe(`task ${A}`);
});

test("queue-reader: a torn advisory read does not discard the verified CRLF prefix", () => {
  const fold = snapshotReplay();
  const prefix = Buffer.from(encode([...base, claim()]).replaceAll("\n", "\r\n"));
  const first = fold(prefix, file(prefix));
  expect(first).toEqual(replayChunk(prefix));
  const suffix = encode([{ seq: 7, kind: "release", claim: 6 }]).replace("\n", "\r\n");
  const full = Buffer.concat([prefix, Buffer.from(suffix)]), torn = full.subarray(0, -1);
  const partial = fold(torn, file(torn));
  expect(partial).toEqual(replayChunk(torn));
  expect(partial.state.claims).toHaveLength(1);
  const complete = fold(full, file(full));
  expect(complete.state.openRecord).toBe(first.state.openRecord);
  expect(complete).toEqual(replayChunk(full));
  expect(complete.state.claims).toHaveLength(0);
});

test("queue-reader: a verified append matches cold replay without mutating an earlier wait or warning", () => {
  const fold = snapshotReplay();
  const initial = Buffer.from(encode([...base, claim(A, { host_pid: 101 }), { kind: "start", claim: 6 }, claim(B)]));
  const before = fold(initial, file(initial));
  expect(fold(Buffer.from(initial), file(initial))).toBe(before);
  const reason = "host process 101 exited while running; check for leftover load";
  const more = Buffer.from(initial.toString() + encode([
    { seq: 9, kind: "wait", by: B, claim: 8, pid: 123 }, { seq: 10, kind: "release", by: B, claim: 6, reason },
    { seq: 11, kind: "start", by: B, claim: 8 },
  ]));
  const grown = fold(more, file(more));
  expect(grown.state.openRecord).toBe(before.state.openRecord);
  expect(grown).toEqual(replayChunk(more));
  expect(grown.state.claims[0]!.grantWarning?.claim.seq).toBe(6);
  expect(before).toEqual(replayChunk(initial));
  // A smaller log and a larger one edited well before a matching boundary both need cold replay.
  const short = fold(initial, file(initial));
  expect(short.state.openRecord).not.toBe(grown.state.openRecord);
  expect(short).toEqual(before);
  const rewritten = Buffer.from(more.toString().replace("work A@", "task A@"));
  expect(rewritten.subarray(initial.length - 64, initial.length)).toEqual(initial.subarray(-64));
  const changed = fold(rewritten, file(rewritten));
  expect(changed).toEqual(replayChunk(rewritten));
  expect(changed.state.claims[0]!.grantWarning?.claim.note).toBe(`task ${A}`);
});

test("queue-reader: replacement, missing identity and mismatched byte count invalidate even a matching prefix", () => {
  const bytes = Buffer.from(encode([...base, claim()]));
  for (const stamp of [file(bytes, 2n), { ...file(bytes), dev: 3n }, file(bytes, 0n), undefined, { ...file(bytes), size: 1n }]) {
    const fold = snapshotReplay(), before = fold(bytes, file(bytes));
    const after = fold(Buffer.from(bytes), stamp);
    expect(after).toEqual(before);
    expect(after.state.openRecord).not.toBe(before.state.openRecord);
    expect(fold(bytes, file(bytes)).state.openRecord).not.toBe(after.state.openRecord);
  }
});

test("queue-reader: torn bytes reserve nothing; an LF-complete rejected record reserves its sequence", () => {
  const fold = snapshotReplay();
  const prefix = Buffer.from(encode([...base, claim()]));
  const before = fold(prefix, file(prefix));
  const invalid = Buffer.from('{"seq":50,"kind":"invalid","note":"café"}\n');
  for (const cut of [invalid.indexOf("é") + 1, invalid.length - 1]) {
    const partial = Buffer.concat([prefix, invalid.subarray(0, cut)]);
    const p = fold(partial, file(partial));
    expect(p).toEqual(replayChunk(partial));
    expect(p.state.highWater).toBe(6); expect(p.state.unterminatedTail).toBe(true);
    expect(p.state.openRecord).not.toBe(before.state.openRecord);
  }
  const bad = Buffer.concat([prefix, invalid]), rejected = fold(bad, file(bad));
  expect(rejected.state.highWater).toBe(50);
  const suffix = Buffer.from(encode([{ seq: 50, kind: "release", claim: 6 }, { seq: 51, kind: "release", claim: 6 }]));
  const complete = Buffer.concat([bad, suffix]), after = fold(complete, file(complete));
  expect(after).toEqual(replayChunk(complete));
  expect(after.state.warnings.map((w) => w.line)).toEqual([7, 8]);
  expect(after.lines).toBe(9); expect(after.state.claims).toHaveLength(0);
});

test("wait grants within one short poll of release, appending one wait then one accepted start", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); let polls = 0;
  f.runtime.sleep = async (ms) => {
    f.advance(ms); polls++;
    await withJobLock(dir, quiet, (job) => appendQueue(job, A, "release", { claim: 6 }, f.runtime.now));
  };
  const grant = await waitForTurn(dir, who(B), 100, quiet, f.runtime);
  expect(polls).toBe(1); expect(grant.result).toBe("granted");
  const s = await fromDisk(dir);
  expect(s.events.filter((e) => e.kind === "wait")).toHaveLength(1);
  expect(ownClaim(s, "ses_b")?.start?.seq).toBe(grant.start);
});

test("metadata sampled under the lock cannot hide a release before the first poll", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const child = spawn(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "../helpers/queue-metadata-worker.ts"), dir], { windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.on("data", (s) => { stdout += s; }); child.stderr.on("data", (s) => { stderr += s; });
  const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const result = JSON.parse(stdout);
  expect(result.polls, "metadata gap hid a release beyond the first poll").toBe(1);
  expect(result.sampleUnderLock).toBe(true);
  expect(result.grant.result).toBe("granted");
});

test("Q-R2 nonholder wait does not report granted or append a rejected start", async () => {
  const dir = await fixture(claim(), claim(B));
  const f = clock();
  const outcome = await waitForTurn(dir, who(B), 20, quiet, f.runtime).catch((e) => e);
  const s = await fromDisk(dir);
  expect(s.warnings, "Q-R2 queue command appended a replay-rejected record").toHaveLength(0);
  expect(s.events.filter((e) => e.kind === "wait")).toHaveLength(1);
  expect(s.events.some((e) => e.kind === "start")).toBe(false);
  expect(outcome.result).not.toBe("granted");
  expect(outcome).toMatchObject({ code: "LOCKED" });
});

test("wait timeout is monotonic, carries queue/overdue/director state, and leaves place intact", async () => {
  const dir = await fixture(claim(A, { eta: 1, director: D }), { kind: "start", claim: 6 }, claim(B));
  const f = clock(T + 2 * 60_000);
  f.runtime.sleep = async (ms) => { f.advance(ms); f.wall(T - 60_000); };
  try { await waitForTurn(dir, who(B), 20, quiet, f.runtime); throw new Error("expected timeout"); }
  catch (e) {
    expect(e).toMatchObject({ code: "LOCKED", details: { claim: 8, place: 2 } });
    expect((e as Error).message).toContain(D);
  }
  expect((await fromDisk(dir)).claims.map((c) => c.record.seq)).toEqual([6, 8]);
  const view = queueView(await fromDisk(dir), clock(T + 2 * 60_000).runtime);
  expect(view.claims[0]?.state).toBe("overdue 1m");
});

test("a grant arriving at the monotonic deadline wins over timeout", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); f.runtime.pollMs = 20;
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    await withJobLock(dir, quiet, (job) => appendQueue(job, A, "release", { claim: 6 }, f.runtime.now));
  };
  expect((await waitForTurn(dir, who(B), 20, quiet, f.runtime)).result).toBe("granted");
});

test("forced release returns NOT_FOUND naming the actor/reason, without retargeting a later hold", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock();
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    await withJobLock(dir, quiet, async (job) => {
      await appendQueue(job, D, "release", { claim: 8, reason: "director cancelled" }, f.runtime.now);
      await appendQueue(job, B, "claim", { class: "timing", eta: 5, note: "later work" }, f.runtime.now);
    });
  };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime)).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining(`released by ${D}: director cancelled`) });
  expect(ownClaim(await fromDisk(dir), "ses_b")?.start).toBeNull();
});

test("fresh wait reports no open claim and describes the latest release only as past information", async () => {
  const help = "no open claim; run 'isc hold' first";
  const empty = await fixture();
  await expect(waitForTurn(empty, who(B), 30, quiet, clock().runtime)).rejects.toMatchObject({
    code: "NOT_FOUND", message: help, details: { claim: null, release: null },
  });
  const dir = await fixture(claim(B), { kind: "release", by: D, claim: 6, reason: "older turn" },
    claim(B), { kind: "release", by: C, claim: 8, reason: "latest turn ended" });
  const before = await readFile(join(dir, "events.jsonl"));
  await expect(waitForTurn(dir, who(B), 30, quiet, clock().runtime)).rejects.toMatchObject({
    code: "NOT_FOUND", message: `${help}; your last claim j#8 was released by ${C}: latest turn ended`,
    details: { claim: 8, release: { claim: 8, by: C, reason: "latest turn ended" } },
  });
  expect(await readFile(join(dir, "events.jsonl"))).toEqual(before);
  const own = await fixture(claim(B), { kind: "release", by: B, claim: 6 });
  await expect(waitForTurn(own, who(B), 30, quiet, clock().runtime)).rejects.toMatchObject({
    code: "NOT_FOUND", message: `${help}; your last claim j#6 was released by ${B}: released`,
  });
});

test("a bound wait retains its cancellation reason even after a later own claim is also released", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock();
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    await withJobLock(dir, quiet, async (job) => {
      await appendQueue(job, D, "release", { claim: 8, reason: "old cancelled turn" }, f.runtime.now);
      const later = await appendQueue(job, B, "claim", { class: "timing", eta: 1, note: "later work" }, f.runtime.now);
      await appendQueue(job, B, "release", { claim: later.seq }, f.runtime.now);
    });
  };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime)).rejects.toMatchObject({
    code: "NOT_FOUND", message: `claim j#8 released by ${D}: old cancelled turn`,
    details: { claim: 8, release: { claim: 8, by: D, reason: "old cancelled turn" } },
  });
  expect(ownClaim(await fromDisk(dir), "ses_b")).toBeUndefined();
});

test("kill-before-grant simulation then rerun preserves place and records a new wait, not a new claim", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); f.runtime.sleep = async () => { throw new Error("cancelled tool"); };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime)).rejects.toThrow("cancelled tool");
  const again = clock();
  await expect(waitForTurn(dir, who(B), 10, quiet, again.runtime)).rejects.toMatchObject({ code: "LOCKED" });
  const s = await fromDisk(dir);
  expect(s.claims.map((c) => c.record.seq)).toEqual([6, 8]);
  expect(s.claims[1]?.waits).toHaveLength(2);
});

test("started-wait recovery first observes its dead recorded host and returns NOT_FOUND", async () => {
  const dir = await fixture(claim(A, { host_pid: 101 }), { kind: "start", claim: 6 });
  await expect(waitForTurn(dir, who(A), 20, quiet, clock(T, { 101: "gone" }).runtime)).rejects.toMatchObject({
    code: "NOT_FOUND", message: `claim j#6 released by ${A}: host process 101 exited while running; check for leftover load`,
  });
  expect((await fromDisk(dir)).claims).toHaveLength(0);
});

test("kill-after-start recovery reports the earlier start with its consumed leftover-load warning", async () => {
  const dir = await fixture(claim(A, { host_pid: 101 }), { kind: "start", claim: 6 }, claim(B));
  const f = clock(T, { 101: "gone" });
  const lostOutput = await waitForTurn(dir, who(B), 20, quiet, f.runtime);
  expect(lostOutput.warning?.claim.seq).toBe(6);
  const before = await readFile(join(dir, "events.jsonl"));
  const again = await waitForTurn(dir, who(B), 20, quiet, f.runtime);
  expect(again).toEqual({ ...lostOutput, alreadyStarted: true });
  expect(again.warning?.release.reason).toContain("leftover load");
  expect(await readFile(join(dir, "events.jsonl"))).toEqual(before);
});

test("same-session concurrent waits converge on one accepted start", async () => {
  const dir = await fixture(claim());
  const [a, b] = await Promise.all([waitForTurn(dir, who(A), 100, quiet, clock().runtime), waitForTurn(dir, who(A), 100, quiet, clock().runtime)]);
  expect(a.start).toBe(b.start);
  expect([a.alreadyStarted, b.alreadyStarted].sort()).toEqual([false, true]);
  expect((await fromDisk(dir)).events.filter((e) => e.kind === "start")).toHaveLength(1);
});

test("a changed latest-join UUID resolves the later open claim, not an older released claim", async () => {
  const changed = "New@other:ses_a";
  const dir = await fixture(claim(), { kind: "release", claim: 6 }, { kind: "join", by: changed, groups: ["main"], start_at: 1 }, claim(changed));
  const grant = await waitForTurn(dir, who(changed), 20, quiet, clock().runtime);
  expect(grant.claim).toBe(9);
  await expect(waitForTurn(dir, who(A), 20, quiet, clock().runtime)).rejects.toMatchObject({ code: "VALIDATION" });
});

test("queue view is read-only and distinguishes waiting, not waiting, unknown and pending transitions", () => {
  const job = memory(claim(A, { host_pid: 101 }), claim(B, { host_pid: 102 }), claim(C),
    { kind: "wait", by: A, claim: 6, pid: 201 }, { kind: "wait", by: A, claim: 6, pid: 202 },
    { kind: "wait", by: B, claim: 7, pid: 203 }, { kind: "wait", by: C, claim: 8, pid: 204 });
  const f = clock(T + LAPSE_MS, { 101: "gone", 102: "alive", 201: "alive", 202: "gone", 203: "gone", 204: "unknown" });
  const before = JSON.stringify(job.state.events);
  const view = queueView(job.state, f.runtime);
  expect(view.claims.map((c) => c.waiting)).toEqual(["waiting", "not waiting", "unknown"]);
  expect(view.claims.map((c) => c.process)).toEqual(["gone", "alive", "unknown"]);
  expect(view.claims[0]?.pending).toBe("host process 101 exited");
  expect(view.claims[0]?.state).toBe("turn unused 10m");
  expect(view.recordCount).toBe(12); expect(view.rolloverDue).toBe(false);
  expect(JSON.stringify(job.state.events)).toBe(before);
  expect(queueView(state(claim()), clock(T + LAPSE_MS).runtime).claims[0]?.pending).toBe(LAPSE_REASON);
  const large = state(); large.events = Array.from({ length: 20_001 }, () => large.events[0]!);
  expect(queueView(large).rolloverDue).toBe(true);
});

test("many members and no messages are terminal after close; queue records never become unread", () => {
  const rows = [...base];
  for (let i = 0; i < 200; i++) rows.push({ kind: "join", by: `P@demo:s${i}`, groups: ["main"], start_at: 1 });
  rows.push(claim(), { kind: "wait", claim: 206, pid: 22 }, { kind: "start", claim: 206 }, { kind: "release", claim: 206 }, { kind: "job_close" });
  const s = replay(encode(rows));
  expect(s.warnings).toHaveLength(0); expect(s.closed).toBe(true); expect(isTerminal(s)).toBe(true);
  for (const p of s.participants) expect(unreadFor(s, p)).toEqual([]);
});

test("Q-R3 randomized exclusion: two waiters and a holder never yield two started open claims", () => {
  for (let seed = 1; seed <= 100; seed++) {
    let random = seed;
    const next = (max: number) => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random % max; };
    const rows: Input[] = [...base, claim(), claim(B), claim(C), { kind: "start", claim: 6 }];
    for (let turn = 0; turn < 30; turn++) {
      const s = replay(encode(rows));
      const by = [A, B, C][next(3)]!;
      const c = ownClaim(s, sessionOf(by));
      if (!c) rows.push(claim(by));
      else if (next(3) === 0) rows.push({ kind: "release", by, claim: c.record.seq });
      else rows.push({ kind: next(2) ? "wait" : "start", by, claim: c.record.seq, ...(random % 2 ? { pid: 123 } : {}) });
      // Assert every accepted prefix, including concurrent intents rejected by replay.
      const after = replay(encode(rows));
      expect(after.claims.filter((c) => c.start).length).toBeLessThanOrEqual(1);
    }
  }
});

// An orphaned wait (starter.ts) records the due observations, reports what it found, and never takes a turn.
const GONE = "the process that started it (PID 4242) exited";
const starter = (dir: string, when: "locked" | (() => boolean)) => () =>
  (when === "locked" ? existsSync(join(dir, ".lock")) : when()) ? GONE : null;

test("starter gone after the poll check but before the locked start: no start", async () => {
  // A real poll passes (no lock held, so the starter answers live), then the holder's release makes
  // this wait the unstarted holder; only the under-lock sample before `start` sees the starter gone.
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); let polls = 0;
  f.runtime.sleep = async (ms) => {
    f.advance(ms); polls++;
    await withJobLock(dir, quiet, (job) => appendQueue(job, A, "release", { claim: 6 }, f.runtime.now));
  };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime, undefined, undefined, starter(dir, "locked")))
    .rejects.toMatchObject({ code: "LOCKED", message: `wait ended without a grant: ${GONE}; claim j#8 was the unstarted holder and this wait did not start it: run isc wait again from a live shell, or release it` });
  expect(polls).toBe(1);
  expect((await fromDisk(dir)).events.some((e) => e.kind === "start" && e.claim === 8)).toBe(false);
});

test("a starter exit seen at a poll bars the start even if its PID answers again (reused)", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); const answers = [true]; // the first sample after the poll is ESRCH, then the PID is taken again
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    await withJobLock(dir, quiet, (job) => appendQueue(job, A, "release", { claim: 6 }, f.runtime.now));
  };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime, undefined, undefined, starter(dir, () => answers.shift() ?? false)))
    .rejects.toMatchObject({ code: "LOCKED", message: `wait ended without a grant: ${GONE}; claim j#8 was the unstarted holder and this wait did not start it: run isc wait again from a live shell, or release it` });
  expect(answers).toEqual([]); // the positive was consumed at the poll
  expect((await fromDisk(dir)).events.some((e) => e.kind === "start" && e.claim === 8)).toBe(false);
});

test("on the first locked step, a due lapse is recorded before the gate refuses the start", async () => {
  // Gone only while the append lock is held: the initial step records the lapse, then refuses `start`.
  const dir = await fixture(claim(), claim(B));
  const f = clock(T + LAPSE_MS + 1_000);
  await expect(waitForTurn(dir, who(B), 20, quiet, f.runtime, undefined, undefined, starter(dir, "locked")))
    .rejects.toMatchObject({ code: "LOCKED", message: `wait ended without a grant: ${GONE}; claim j#7 was the unstarted holder and this wait did not start it: run isc wait again from a live shell, or release it` });
  const s = await fromDisk(dir);
  expect(s.events.some((e) => e.kind === "release" && e.claim === 6 && e.reason === LAPSE_REASON)).toBe(true);
  expect(s.events.some((e) => e.kind === "start")).toBe(false);
  expect(ownClaim(s, "ses_b")?.record.seq).toBe(7);
});

test("starter and recorded host lost together: the host-exit release is still recorded and reported", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B, { host_pid: 99 }));
  const f = clock(T, { 99: "alive" }); let gone = false;
  f.runtime.sleep = async (ms) => { f.advance(ms); f.statuses[99] = "gone"; gone = true; };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime, undefined, undefined, starter(dir, () => gone)))
    .rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("claim j#8 released by B@demo:ses_b: host process 99 exited") });
  const s = await fromDisk(dir);
  expect(s.events.filter((e) => e.kind === "release" && e.claim === 8)).toHaveLength(1);
  expect(s.events.some((e) => e.kind === "start" && e.claim === 8)).toBe(false);
});

test("starter gone after another wait took the turn: the earlier start is reported, none is added", async () => {
  const dir = await fixture(claim(), claim(B));
  const f = clock(); let gone = false;
  f.runtime.sleep = async (ms) => {
    f.advance(ms); gone = true;
    await withJobLock(dir, quiet, async (job) => {
      await appendQueue(job, A, "release", { claim: 6 }, f.runtime.now);
      await job.append((seq) => ({ seq, kind: "start", ts: nowTs(new Date(f.runtime.now())), by: B, claim: 7 }));
    });
  };
  const grant = await waitForTurn(dir, who(B), 30, quiet, f.runtime, undefined, undefined, starter(dir, () => gone));
  expect(grant).toMatchObject({ claim: 7, result: "granted", alreadyStarted: true });
  expect((await fromDisk(dir)).events.filter((e) => e.kind === "start")).toHaveLength(1);
});

test("starter gone with nothing else changed: ends LOCKED, naming only what it checked", async () => {
  const dir = await fixture(claim(), { kind: "start", claim: 6 }, claim(B));
  const f = clock(); let gone = false;
  f.runtime.sleep = async (ms) => { f.advance(ms); gone = true; };
  await expect(waitForTurn(dir, who(B), 30, quiet, f.runtime, undefined, undefined, starter(dir, () => gone)))
    .rejects.toMatchObject({ code: "LOCKED", message: `wait ended without a grant: ${GONE}; claim j#8 was open and not started when checked: run isc wait again from a live shell, or release it` });
  const s = await fromDisk(dir);
  expect(s.events.some((e) => e.claim === 8 && (e.kind === "start" || e.kind === "release"))).toBe(false);
});
