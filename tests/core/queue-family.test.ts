/** Derived family discovery, successor convergence and bound waits. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "../../src/core/errors.js";
import { hostExitReason, type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";
import { appendQueue, joinQueue, nextQueue, queueCanRoll, queueFamily, type QueueRuntime, waitForTurn } from "../../src/core/queue.js";
import { isTerminal, replay } from "../../src/core/replay.js";
import { withJobLock } from "../../src/core/store.js";

const A = "A@demo:ses_a", B = "B@other:ses_b";
type Input = Partial<IscEvent> & Pick<IscEvent, "kind">;
const BASE: Input[] = [{ kind: "job_open" }, { kind: "join", groups: ["main"], start_at: 1 }, { kind: "join", by: B, groups: ["main"], start_at: 1 }];
const claim = (by = A, fields: Partial<IscEvent> = {}): Input => ({ kind: "claim", by, class: "gpu", eta: 1, note: "family fixture", ...fields });
const encode = (rows: Input[]) => rows.map((r, i) => serializeEvent({ seq: i + 1, ts: nowTs(), by: A, ...r } as IscEvent) + "\n").join("");
const quiet = () => {};
let scratch: string, root: string;
const dir = (n: number) => join(root, "global", `host-queue-${n}`);
const state = async (n: number) => replay(await readFile(join(dir(n), "events.jsonl")));
async function populate(path: string, rows: Input[] = BASE) {
  await mkdir(path, { recursive: true }); await writeFile(join(path, "plan.md"), "");
  await writeFile(join(path, "events.jsonl"), encode(rows));
}
async function job(n: number, more: Input[] = []) { await populate(dir(n), [...BASE, ...more]); return dir(n); }
function clock() {
  let ms = 0, polls = 0;
  const runtime: QueueRuntime = { now: Date.now, monotonic: () => ms, status: () => "alive", pollMs: 1, refreshMs: 1,
    sleep: async (n) => { ms += n; polls++; } };
  return { runtime, advance: (n: number) => { ms += n; polls++; }, polls: () => polls, elapsed: () => ms };
}
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "isc-queue-family-")); root = join(scratch, "root");
  await writeFile(join(scratch, "owner.json"), JSON.stringify({ owner: "fixture-owner-a", kind: "queue-family-unit" }));
});
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

test("archived ordinals count only while their folder can be read: a link to a disconnected archive folder stops the scan", async () => {
  await job(1);
  const store = join(scratch, "archive-volume");
  await mkdir(store);
  await writeFile(join(store, "host-queue-5.tar.gz"), "archived queue");
  await symlink(store, join(root, "global", "_archive"), process.platform === "win32" ? "junction" : "dir");
  expect((await queueFamily(root)).max).toBe(5); // reachable: the archived ordinal is reserved
  await rm(store, { recursive: true, force: true }); // the volume is disconnected; the link stays
  await expect(queueFamily(root)).rejects.toMatchObject({ code: "INTERNAL" });
  await expect(queueFamily(root)).rejects.toThrow(/machine queue's folder .*_archive could not be listed/);
});

test("a queue name that is a link is followed: a relocated queue is current, one whose volume is gone stops the scan, and with the link itself gone the older queue stays", async () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";
  await job(1, [{ kind: "job_close" }]);
  const moved = join(scratch, "other-volume", "host-queue-2");
  await populate(moved);
  await symlink(moved, dir(2), LINK);
  const found = await queueFamily(root);
  expect(found.current?.id).toBe("host-queue-2");
  expect(found.max).toBe(2);
  await rm(join(scratch, "other-volume"), { recursive: true, force: true }); // the volume is disconnected; the link stays
  await expect(queueFamily(root)).rejects.toMatchObject({ code: "INTERNAL" });
  await expect(queueFamily(root)).rejects.toThrow(/machine queue global\/host-queue-2 is a link that could not be followed to a queue/);
  await (process.platform === "win32" ? rmdir : unlink)(dir(2)); // calibration: nothing at the name at all
  expect(await queueFamily(root)).toMatchObject({ current: undefined, max: 1, existed: true });
});

test.if(process.platform !== "win32" && process.getuid?.() !== 0)("a queue that cannot be read is no incomplete successor: the scan stops, where one that is merely incomplete leaves the open queue current", async () => {
  await job(1);
  await mkdir(dir(2), { recursive: true }); // an incomplete successor: no log yet
  expect((await queueFamily(root)).current?.id).toBe("host-queue-1");
  await job(3);
  await chmod(join(dir(3), "events.jsonl"), 0o000);
  try {
    await expect(queueFamily(root)).rejects.toThrow(/machine queue global\/host-queue-3 could not be read/);
  } finally {
    await chmod(join(dir(3), "events.jsonl"), 0o600);
  }
});

test("a family never opens itself for the first time, even if the first directory is incomplete", async () => {
  let calls = 0;
  expect(await queueFamily(root)).toMatchObject({ current: undefined, max: 0, existed: false });
  await expect(nextQueue(root, async () => { calls++; })).rejects.toMatchObject({ code: "NOT_FOUND", message: "machine queue not open yet" });
  await mkdir(dir(1), { recursive: true });
  expect(await queueFamily(root)).toMatchObject({ current: undefined, max: 1, existed: false });
  await expect(nextQueue(root, async () => { calls++; })).rejects.toMatchObject({ code: "NOT_FOUND", message: "machine queue not open yet" });
  expect(calls).toBe(0);
});

test("current is the valid open job, not the largest directory or archived name", async () => {
  await job(1, [{ kind: "job_close" }]); await job(3); await job(8, [{ kind: "job_close" }]);
  await mkdir(dir(9)); await mkdir(join(root, "global", "host-queue-010"));
  await mkdir(join(root, "global", "_archive"));
  await writeFile(join(root, "global", "_archive", "host-queue-7.tar.gz"), "name reservation fixture");
  await populate(join(root, "demo", "host-queue-99"));
  const family = await queueFamily(root);
  expect(family.current?.id).toBe("host-queue-3"); expect(family.max).toBe(9); expect(family.pending?.id).toBe("host-queue-9");
  let calls = 0; expect((await nextQueue(root, async () => { calls++; })).id).toBe("host-queue-3"); expect(calls).toBe(0);
});

test("multiple valid open jobs refuse with both addresses instead of selecting one", async () => {
  await job(1); await job(2);
  const failure = await queueFamily(root).catch((e) => e);
  expect(failure).toMatchObject({ code: "VALIDATION", details: { jobs: expect.arrayContaining([dir(1), dir(2)]) } });
  expect(failure.message).toContain("global/host-queue-1"); expect(failure.message).toContain("global/host-queue-2");
  await expect(nextQueue(root, async () => { throw new Error("must not create"); })).rejects.toMatchObject({ code: "VALIDATION" });
});

test("archived ordinals are not reused and older incomplete directories do not become the successor", async () => {
  await job(1, [{ kind: "job_close" }]); await mkdir(dir(4));
  await mkdir(join(root, "global", "_archive"));
  const archive = join(root, "global", "_archive", "host-queue-7.tar.gz"); await writeFile(archive, "preserved");
  expect((await queueFamily(root)).pending).toBeUndefined();
  const next = await nextQueue(root, async (id) => {
    expect(id).toBe("host-queue-8"); await mkdir(dir(8)); await populate(dir(8));
  });
  expect(next.id).toBe("host-queue-8"); expect(await readFile(archive, "utf8")).toBe("preserved");
  expect(isTerminal(await state(1))).toBe(true);
});

test("an already-being-created successor is waited for and used, not skipped to another ordinal", async () => {
  await job(1, [{ kind: "job_close" }]); await mkdir(dir(2));
  const f = clock(); let creates = 0;
  f.runtime.sleep = async (ms) => { f.advance(ms); if (f.polls() === 2) await populate(dir(2)); };
  const next = await nextQueue(root, async () => { creates++; }, f.runtime);
  expect(next.id).toBe("host-queue-2"); expect(creates).toBe(0); expect(f.elapsed()).toBe(200);
});

for (const withCurrent of [false, true]) test(`a selected successor completed and closed before sampling follows ${withCurrent ? "the current job" : "normal recovery"}`, async () => {
  await job(1, [{ kind: "job_close" }]); await mkdir(dir(2));
  const f = clock(); let creates = 0;
  f.runtime.sleep = async (ms) => {
    f.advance(ms);
    if (f.polls() === 1) {
      await populate(dir(2), [...BASE, { kind: "job_close" }]);
      if (withCurrent) await job(3);
    }
  };
  const next = await nextQueue(root, async (id) => { creates++; expect(id).toBe("host-queue-3"); await job(3); }, f.runtime);
  expect(next.id).toBe("host-queue-3"); expect(creates).toBe(withCurrent ? 0 : 1);
  expect(f.elapsed()).toBe(100); expect((await queueFamily(root)).max).toBe(3);
});

test("the total successor wait budget does not reset after a completed-and-closed initializer", async () => {
  await job(1, [{ kind: "job_close" }]); await mkdir(dir(2)); const f = clock();
  f.runtime.sleep = async (ms) => { f.advance(ms); if (f.polls() === 99) await populate(dir(2), [...BASE, { kind: "job_close" }]); };
  let creates = 0;
  await expect(nextQueue(root, async (id) => {
    creates++; expect(id).toBe("host-queue-3"); await mkdir(dir(3));
    throw Object.assign(new Error("another creator won"), { code: "EEXIST" });
  }, f.runtime)).rejects.toMatchObject({ code: "LOCKED", details: { job: dir(3) } });
  expect(creates).toBe(1); expect(f.elapsed()).toBe(10_000); expect(f.polls()).toBe(100);
});

for (const wrapped of [false, true]) test(`a same-number exclusive-create collision converges on the other creator's founding join (${wrapped ? "CLI VALIDATION" : "raw EEXIST"})`, async () => {
  await job(1, [{ kind: "job_close" }]); const f = clock(); let creates = 0;
  f.runtime.sleep = async (ms) => { f.advance(ms); if (f.polls() === 3) await populate(dir(2)); };
  const next = await nextQueue(root, async (id) => {
    creates++; expect(id).toBe("host-queue-2"); await mkdir(dir(2));
    throw wrapped ? fail("VALIDATION", `destination already exists: ${dir(2)}`) : Object.assign(new Error("another creator won"), { code: "EEXIST" });
  }, f.runtime).catch((e) => e);
  expect(next, "Q-R8 actual CLI collision did not converge").toMatchObject({ id: "host-queue-2" });
  expect(creates).toBe(1); expect(f.elapsed()).toBe(300);
});

test("incomplete successor times out at ten seconds with its exact directory for recovery", async () => {
  await job(1, [{ kind: "job_close" }]); await mkdir(dir(2)); const f = clock();
  await expect(nextQueue(root, async () => { throw new Error("should wait existing directory"); }, f.runtime)).rejects.toMatchObject({
    code: "LOCKED", message: expect.stringContaining(dir(2)), details: { job: dir(2) },
  });
  expect(f.elapsed()).toBe(10_000); expect(f.polls()).toBe(100);
  expect((await queueFamily(root)).current).toBeUndefined();
});

test("creation failure without a colliding directory is not converted into waiting", async () => {
  await job(1, [{ kind: "job_close" }]); const f = clock(), failure = new Error("creation denied");
  await expect(nextQueue(root, async () => { throw failure; }, f.runtime)).rejects.toBe(failure);
  expect(f.polls()).toBe(0);
});

for (const code of ["INTERNAL", "EACCES"] as const) test(`unexpected successor creation errors stay terminal after mkdir: ${code}`, async () => {
  await job(1, [{ kind: "job_close" }]); const f = clock();
  const failure = code === "INTERNAL" ? fail("INTERNAL", "initializer failed after mkdir") : Object.assign(new Error("log write failed"), { code });
  await expect(nextQueue(root, async () => { await mkdir(dir(2)); throw failure; }, f.runtime)).rejects.toBe(failure);
  expect(f.polls()).toBe(0); expect(f.elapsed()).toBe(0);
});

test("hold's automatic join is serialized, idempotent while active, and reactivates without cursor rewind", async () => {
  await job(1); const newcomer = "New@third:ses_new";
  await withJobLock(dir(1), quiet, async (locked) => {
    await joinQueue(locked, newcomer); const p = locked.state.bySession.get("ses_new")!;
    expect(p).toMatchObject({ active: true, by: newcomer, firstStartAt: 4, cursor: 3, groups: ["main"] });
    const before = locked.state.highWater; await joinQueue(locked, newcomer); expect(locked.state.highWater).toBe(before);
    await appendQueue(locked, newcomer, "leave", {});
    await joinQueue(locked, "Renamed@third:ses_new");
    expect(locked.state.bySession.get("ses_new")).toMatchObject({ active: true, by: "Renamed@third:ses_new", firstStartAt: 4, cursor: 3 });
    expect(locked.state.warnings).toEqual([]);
  });
});

test("injected rollover threshold is strict and open claims or pending warning defer closure", async () => {
  const empty = replay(encode(BASE)); expect(queueCanRoll(empty, 2)).toBe(true); expect(queueCanRoll(empty, 3)).toBe(false);
  expect(queueCanRoll(replay(encode([...BASE, claim()])), 2)).toBe(false);
  await job(1, [claim(A, { host_pid: 701 }), { kind: "start", claim: 4 }, { kind: "release", claim: 4, reason: hostExitReason(701, true) }]);
  await withJobLock(dir(1), quiet, async (locked) => {
    expect(locked.state.pendingWarning?.claim.seq).toBe(4); expect(queueCanRoll(locked.state, 2)).toBe(false);
    const held = await appendQueue(locked, B, "claim", { class: "timing", eta: 1, note: "consume warning here" });
    await appendQueue(locked, B, "start", { claim: held.seq });
    expect(locked.state.pendingWarning).toBeNull(); expect(locked.state.claims[0]!.grantWarning?.claim.seq).toBe(4);
    expect(queueCanRoll(locked.state, 2)).toBe(false);
    await appendQueue(locked, B, "release", { claim: held.seq }); expect(queueCanRoll(locked.state, 2)).toBe(true);
    await appendQueue(locked, B, "job_close", {}); expect(isTerminal(locked.state)).toBe(true);
  });
});

test("Q-R9 pending warning prevents closing until a warned start and release", () => {
  const prefix = encode([...BASE, claim(A, { host_pid: 701 }), { kind: "start", claim: 4 },
    { kind: "release", claim: 4, reason: hostExitReason(701, true) }]);
  const record = (seq: number, fields: Input) => serializeEvent({ seq, ts: nowTs(), by: B, ...fields } as IscEvent) + "\n";
  const rejected = prefix + record(7, { kind: "job_close" });
  const blocked = replay(rejected);
  expect(blocked.closed, "Q-R9 pending warning was discarded by close").toBe(false);
  expect(blocked.highWater).toBe(7); expect(blocked.pendingWarning?.claim.seq).toBe(4);
  expect(blocked.warnings).toHaveLength(1); expect(blocked.warnings[0]!.message).toContain("a claimant must start and release first");
  const started = rejected + record(8, claim(B)) + record(9, { kind: "start", claim: 8 });
  const granted = replay(started);
  expect(granted.pendingWarning).toBeNull(); expect(granted.claims[0]!.grantWarning?.claim.seq).toBe(4);
  const released = started + record(10, { kind: "release", claim: 8 });
  const closed = replay(released + record(11, { kind: "job_close" }));
  expect(closed.closed).toBe(true); expect(closed.pendingWarning).toBeNull(); expect(closed.claims).toEqual([]);
  expect(isTerminal(closed)).toBe(true); expect(closed.warnings).toHaveLength(1); // only the rejected sequence 7
});

test("queue-reader: locked reuse still checks the plan, founding join and every other job", async () => {
  await job(1, [claim()]);
  await withJobLock(dir(1), quiet, async (locked) => {
    expect((await queueFamily(root, locked)).current?.state).toBe(locked.state);
    await job(2, [{ kind: "job_close" }]);
    expect((await queueFamily(root, locked)).current?.id).toBe("host-queue-1");
    await unlink(join(dir(1), "plan.md"));
    expect((await queueFamily(root, locked)).current).toBeUndefined();
  });
  await populate(dir(1), [BASE[0]!, BASE[2]!]); // readable but no join by its creator
  await withJobLock(dir(1), quiet, async (locked) => {
    expect((await queueFamily(root, locked)).current).toBeUndefined();
  });
});

test("a running wait never follows a successor's colliding claim sequence", async () => {
  await job(1, [claim(), { kind: "start", claim: 4 }, claim(B)]); const f = clock(); let changed = false;
  f.runtime.sleep = async (ms) => {
    f.advance(ms); if (changed) return; changed = true;
    await withJobLock(dir(1), quiet, async (locked) => {
      await appendQueue(locked, A, "release", { claim: 6, reason: "old wait cancelled" });
      await appendQueue(locked, A, "release", { claim: 4 }); await appendQueue(locked, A, "job_close", {});
    });
    await job(2, [claim(), { kind: "start", claim: 4 }, claim(B)]);
  };
  await expect(waitForTurn(dir(1), { supplied: B }, 20, quiet, f.runtime, (locked) => queueFamily(root, locked))).rejects.toMatchObject({
    code: "NOT_FOUND", message: expect.stringContaining("claim host-queue-1#6 released"), details: { job: dir(1), claim: 6 },
  });
  expect((await state(2)).claims.find((c) => c.record.seq === 6)?.start).toBeNull();
});

test("a bound wait's later locked step refuses newly duplicated open jobs before any grant", async () => {
  await job(1, [claim(), { kind: "start", claim: 4 }, claim(B)]); const f = clock();
  f.runtime.sleep = async (ms) => { f.advance(ms); if (f.polls() === 1) await job(2); };
  await expect(waitForTurn(dir(1), { supplied: B }, 20, quiet, f.runtime, (locked) => queueFamily(root, locked))).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("multiple open machine queues") });
  const old = await state(1); expect(old.events.filter((e) => e.kind === "wait")).toHaveLength(1);
  expect(old.claims.find((c) => c.record.seq === 6)?.start).toBeNull(); expect(old.warnings).toEqual([]);
});
