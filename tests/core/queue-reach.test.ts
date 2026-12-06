import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idleReleaseReason, nowTs, sessionOf } from "../../src/core/model.js";
import { QueueReach, type QueueRuntime, waitForTurn, appendQueue } from "../../src/core/queue.js";
import { replay } from "../../src/core/replay.js";
import { withJobLock } from "../../src/core/store.js";
import { createHost, type HostFiles } from "../../src/core/host.js";
import { Reach } from "../../src/core/reach.js";
import { add, idleRow, register, serve, sourceHome, stopServices } from "../helpers/fake-service.js";
import { A, B, C, T, base, chain, claim, encode, fake, node, type Input } from "../helpers/reach-fixtures.js";
const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); await stopServices(); });
/** An event time `minutes` from T, the fixtures' clock origin. */
const at = (minutes: number) => nowTs(new Date(T + minutes * 60_000));
async function fixture(...rows: Input[]) {
  const root = await mkdtemp(join(tmpdir(), "isc-queue-reach-")); roots.push(root);
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "fixture-owner-b" }));
  const dir = join(root, "global", "host-queue-1"); await mkdir(dir, { recursive: true });
  // The job and its members precede every claim, so aged claim rows stay in time order.
  await writeFile(join(dir, "events.jsonl"), encode([...base.map((r) => ({ ...r, ts: at(-60) })), ...rows])); await writeFile(join(dir, "plan.md"), "");
  return dir;
}
const from = async (dir: string) => replay(await readFile(join(dir, "events.jsonl")));
function clock() {
  let mono = 0;
  const r: QueueRuntime = { now: () => T + mono, monotonic: () => mono, status: () => "unknown", pollMs: 1000, refreshMs: 30_000,
    sleep: async (ms) => { mono += ms; } };
  return { r, advance: (ms: number) => { mono += ms; } };
}
// A holder that claimed and started well before its session went idle at T−20, so idle-since decides.
const rows = () => [claim(A, { ts: at(-40) }), { kind: "start", claim: 6, ts: at(-35) } as Input, claim(B, { ts: at(-19) })];
// A holder granted at `start` minutes while waiting behind earlier work: claim, queued waiter B, then the start.
const grantedAt = (start: number) => [claim(A, { ts: at(start - 3) }), claim(B, { ts: at(start - 2) }), { kind: "start", claim: 6, ts: at(start) } as Input];
const releases = (s: Awaited<ReturnType<typeof from>>) => s.events.filter((e) => e.kind === "release" && e.reason?.startsWith("idle release:"));

test("idle release pair passes a leftover-load warning and routes from a root holder", async () => {
  const dir = await fixture(...rows()), f = fake(), c = clock(), lines: string[] = [];
  const result = await waitForTurn(dir, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, (s) => lines.push(s), c.r));
  expect(result.warning?.release.reason).toBe(idleReleaseReason("ses_a", nowTs(new Date(T - 20 * 60_000))));
  expect(c.r.monotonic()).toBe(60_000); expect(releases(await from(dir))).toHaveLength(1);
  expect(f.deliveries()[0]).toMatchObject({ session: "ses_a", mode: "turn" });
  expect(f.deliveries()[0]!.line).toContain("released your started claim host-queue-1#6");
  expect(lines.join(" ")).toContain("pointer admitted to root ses_a, asking it to start a turn");
});

test("through the built-in host: a genuine idle pair releases; a replaced service starts a fresh pair; a malformed or type-coerced idle row releases nothing", async () => {
  const idle = T - 20 * 60_000;
  for (const variant of ["genuine", "replaced", "malformed", "coerced"] as const) {
    const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_a");
    // `coerced`: an outcome whose string form is valid but whose JSON type is not a string.
    s.rows.set("ses_a", [variant === "malformed" ? { id: "msg_i", type: "idle", time: { created: idle } }
      : variant === "coerced" ? { id: "msg_i", type: "idle", outcome: ["succeeded"], time: { created: idle } } : idleRow("msg_i", idle)]);
    let reads = 0;
    // Each chain reads the registration twice; the replacement lands as the second chain binds.
    const files: HostFiles = { readFile: async (p) => { if (variant === "replaced" && ++reads === 3) await register(s, file, { id: "srv_2" }); return readFile(p, "utf8"); },
      realpath: async (p) => (await import("node:fs/promises")).realpath(p) };
    const dir = await fixture(...rows()), c = clock();
    const effects = new QueueReach(new Reach(createHost({ XDG_STATE_HOME: state }, { files })), true, () => {}, c.r);
    const result = await waitForTurn(dir, { supplied: B }, 150_000, () => {}, c.r, undefined, effects).catch((e) => e);
    if (variant === "malformed" || variant === "coerced") {
      expect(result.code).toBe("LOCKED"); expect(releases(await from(dir))).toHaveLength(0);
      expect(result.message).toContain("unknown (service: malformed idle rows of ses_a)");
      continue;
    }
    expect(releases(await from(dir)), variant).toHaveLength(1);
    expect(result.warning?.release.reason).toBe(idleReleaseReason("ses_a", nowTs(new Date(idle))));
    expect(result.warning?.release.reason).toContain("per Interlink"); // the stored bytes old readers know
    expect(c.r.monotonic(), variant).toBe(variant === "genuine" ? 60_000 : 120_000);
    expect(s.requests.some((q) => q.method === "POST" && q.path === "/api/session/ses_a/synthetic")).toBe(true); // the holder is told
  }
});

test("an idle pair needs both samples from one service incarnation; a restart starts a fresh pair and releases nothing itself", async () => {
  for (const [keys, released] of [[["one", "one", "one"], true], [["one", "two", "one"], false], [["one", undefined, "one"], false]] as const) {
    const dir = await fixture(...rows()), c = clock(); let reads = 0;
    const f = fake({}, { chain: async (session) => {
      if (session !== "ses_a") return chain(node(session));
      const key = keys[Math.min(reads++, keys.length - 1)];
      return { ...chain(node(session)), ...(key === undefined ? {} : { incarnation: key }) };
    } });
    const result = await waitForTurn(dir, { supplied: B }, 150_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
    expect(releases(await from(dir)), JSON.stringify(keys)).toHaveLength(released ? 1 : 0);
    if (released) expect(result.warning?.release.reason).toBe(idleReleaseReason("ses_a", nowTs(new Date(T - 20 * 60_000))));
    else expect(result.code).toBe("LOCKED");
  }
});

test("idle negatives reset consecutive samples: busy-under, unknown, null, running and changed idle time", async () => {
  for (const change of [{ busyUnder: 1 }, { state: "unknown" as const }, { busyUnder: null }, { state: "running" as const }, { idleSince: T - 19 * 60_000 }]) {
    const dir = await fixture(...rows()), c = clock(); let reads = 0;
    const f = fake({}, { chain: async (session) => {
      if (session !== "ses_a") return chain(node(session));
      reads++; return chain(node(session, null, reads === 2 ? change : {}));
    } });
    const result = await waitForTurn(dir, { supplied: B }, 150_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
    expect(result.code, JSON.stringify(change)).toBe("LOCKED"); expect(releases(await from(dir))).toHaveLength(0);
  }
  for (const field of [{ state: "running" as const }, { busyUnder: 1 }, { busyUnder: null }]) {
    const dir = await fixture(...rows()), c = clock(), f = fake({ ses_a: chain(node("ses_a", null, field)) });
    await expect(waitForTurn(dir, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r))).rejects.toMatchObject({ code: "LOCKED" });
    expect(releases(await from(dir))).toHaveLength(0);
  }
});

test("switch off never queries; one-minute waits cannot accumulate a candidate across processes", async () => {
  const dir = await fixture(...rows());
  const off = fake(), c = clock();
  await expect(waitForTurn(dir, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(off.reach, false, () => {}, c.r))).rejects.toMatchObject({ code: "LOCKED" });
  expect(off.calls).toHaveLength(0);
  for (let i = 0; i < 3; i++) {
    const f = fake(), tick = clock();
    const result = await waitForTurn(dir, { supplied: B }, 60_000, () => {}, tick.r, undefined, new QueueReach(f.reach, true, () => {}, tick.r)).catch((e) => e);
    expect(result.message).toContain("insufficient observation window");
    expect(releases(await from(dir))).toHaveLength(0);
    expect(f.calls.filter((c) => c.kind === "chain")).toHaveLength(1);
  }
});

test("query cadence is 60 seconds after completed answers and never in the last 30 seconds", async () => {
  const dir = await fixture(...rows()), c = clock(), starts: number[] = [], ends: number[] = [];
  const f = fake({}, { chain: async (session) => {
    if (session !== "ses_a") return chain(node(session));
    starts.push(c.r.monotonic()); c.advance(starts.length === 1 ? 7000 : 3000); ends.push(c.r.monotonic());
    return chain(node(session, null, { state: "running" }));
  } });
  await expect(waitForTurn(dir, { supplied: B }, 150_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r))).rejects.toMatchObject({ code: "LOCKED" });
  expect(starts).toEqual([0, 67_000]); expect(ends).toEqual([7000, 70_000]);
  const short = await fixture(...rows()), tick = clock(), g = fake();
  await expect(waitForTurn(short, { supplied: B }, 29_999, () => {}, tick.r, undefined, new QueueReach(g.reach, true, () => {}, tick.r))).rejects.toMatchObject({ code: "LOCKED" });
  expect(g.calls).toHaveLength(0);
});

test("idle time must be at least 15 minutes and a subagent holder routes to its running caller", async () => {
  const dir = await fixture(...rows()), c = clock(), f = fake({ ses_a: chain(node("ses_a", "ses_parent"), node("ses_parent", "ses_root", { state: "running" }), node("ses_root")) });
  await waitForTurn(dir, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r));
  expect(f.deliveries()[0]).toMatchObject({ session: "ses_parent", mode: "store" });
  expect(f.deliveries()[0]!.line).toStartWith("ISC machine queue (not from your director):");
  const early = await fixture(...rows()), tick = clock(), g = fake({ ses_a: chain(node("ses_a", null, { idleSince: T - 13 * 60_000 })) });
  await expect(waitForTurn(early, { supplied: B }, 90_000, () => {}, tick.r, undefined, new QueueReach(g.reach, true, () => {}, tick.r))).rejects.toMatchObject({ code: "LOCKED" });
  expect(releases(await from(early))).toHaveLength(0);
});

test("idle release counts 15 minutes from the later of idle-since and the claim's start (AC79)", async () => {
  // Must keep: the holder's session has been idle since T−20 while its own background wait ran; it was granted at T−1.
  const keep = await fixture(...grantedAt(-1)), c = clock(), f = fake();
  const kept = await waitForTurn(keep, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
  expect(kept.code).toBe("LOCKED"); expect(releases(await from(keep))).toHaveLength(0); expect(f.deliveries()).toHaveLength(0);
  expect(kept.message).toContain(`holder idle: idle since ${at(-20)}; last check under 15 minutes after its start at ${at(-1)}`);
  // Must release: the same idle session granted at T−16. Unchanged: started at T−20 and idle since T−16, where idle-since decides.
  for (const [start, idleSince] of [[-16, -20], [-20, -16]] as const) {
    const dir = await fixture(...grantedAt(start)), tick = clock();
    const g = fake({ ses_a: chain(node("ses_a", null, { idleSince: T + idleSince * 60_000 })) });
    const result = await waitForTurn(dir, { supplied: B }, 180_000, () => {}, tick.r, undefined, new QueueReach(g.reach, true, () => {}, tick.r));
    expect(result.result, `start ${start}`).toBe("granted"); expect(tick.r.monotonic()).toBe(60_000);
    expect(result.warning?.release.reason).toBe(idleReleaseReason("ses_a", at(idleSince)));
    expect(releases(await from(dir))).toHaveLength(1);
  }
  // Confusable: both under 15 minutes, but idle-since (T−3) is later than the start (T−5), so idle-since is what kept the claim.
  const late = await fixture(...grantedAt(-5)), t2 = clock(), h = fake({ ses_a: chain(node("ses_a", null, { idleSince: T - 3 * 60_000 })) });
  const kept2 = await waitForTurn(late, { supplied: B }, 180_000, () => {}, t2.r, undefined, new QueueReach(h.reach, true, () => {}, t2.r)).catch((e) => e);
  expect(kept2.code).toBe("LOCKED"); expect(releases(await from(late))).toHaveLength(0);
  expect(kept2.message).toContain(`holder idle: idle since ${at(-3)}`); expect(kept2.message).not.toContain("after its start");
});

test("15 minutes from the start is inclusive: a pair ending 14:59.999 after it keeps the claim, 15:00 releases it (AC79)", async () => {
  // Each waiter's pair completes at T+60 s, 60 s after its first answer and 40 s before its wait ends; idle since T−20.
  for (const [offset, released] of [[1, false], [0, true]] as const) {
    const start = nowTs(new Date(T + 60_000 - 15 * 60_000 + offset));
    const dir = await fixture(claim(A, { ts: at(-20) }), claim(B, { ts: at(-19) }), { kind: "start", claim: 6, ts: start } as Input);
    const c = clock(), f = fake();
    const result = await waitForTurn(dir, { supplied: B }, 100_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
    expect(releases(await from(dir)), `offset ${offset}`).toHaveLength(released ? 1 : 0);
    if (released) expect(result.result).toBe("granted");
    else { expect(result.code).toBe("LOCKED"); expect(result.message).toContain(`last check under 15 minutes after its start at ${start}`); }
  }
});

test("locked idle recheck rejects randomized stale release/reclaim schedules without losing another grant", async () => {
  let seed = 5197;
  for (let i = 0; i < 12; i++) {
    const dir = await fixture(...rows()), c = clock(); let reads = 0;
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const reclaim = (seed & 1) === 1;
    const f = fake({}, { chain: async (session) => {
      if (session === "ses_a" && ++reads === 2) await withJobLock(dir, () => {}, async (job) => {
        await appendQueue(job, A, "release", { claim: 6 }, c.r.now);
        if (reclaim) await appendQueue(job, A, "claim", { class: "memory", eta: 1, note: "new work" }, c.r.now);
      });
      return chain(node(session));
    } });
    const grant = await waitForTurn(dir, { supplied: B }, 180_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r));
    expect(grant.result).toBe("granted"); expect(releases(await from(dir))).toHaveLength(0);
  }
});

test("turn eligibility reread skips starts, releases, live waiters and running recipients", async () => {
  for (const mode of ["eligible", "started", "released", "waiting", "running"] as const) {
    const dir = await fixture(claim(), { kind: "release", claim: 6 }, claim(B));
    const c = clock(), f = fake({ ses_b: chain(node("ses_b", null, { state: mode === "running" ? "running" : "idle" })) });
    c.r.status = (pid) => pid === process.pid ? "alive" : "unknown";
    if (["started", "released", "waiting"].includes(mode)) await withJobLock(dir, () => {}, (job) =>
      appendQueue(job, B, mode === "started" ? "start" : mode === "released" ? "release" : "wait", { claim: 8, ...(mode === "waiting" ? { pid: process.pid } : {}) }));
    const effects = new QueueReach(f.reach, false, () => {}, c.r);
    await effects.turn(dir, 6, 8, A);
    expect(f.deliveries().length).toBe(mode === "eligible" ? 1 : 0);
    const before = f.deliveries().length; await effects.turn(dir, 8, 8, A); expect(f.deliveries()).toHaveLength(before);
  }
});

test("at final deadline another claimant's turn consumes no pointer budget; own grant still wins", async () => {
  for (const middle of [false, true]) {
    const dir = await fixture(claim(), ...(middle ? [claim(B)] : []), claim(C)), c = clock(), f = fake();
    c.advance(600_000 - 100); const warnings: string[] = [];
    const result = await waitForTurn(dir, { supplied: C }, 100, () => {}, c.r, undefined, new QueueReach(f.reach, false, (s) => warnings.push(s), c.r)).catch((e) => e);
    expect(c.r.monotonic()).toBe(600_000);
    if (middle) { expect(result.code).toBe("LOCKED"); expect(warnings.join(" ")).toContain("budget exhausted"); }
    else expect(result.result).toBe("granted");
    expect(f.calls).toHaveLength(0);
  }
});

test("stalled queue chain/delivery obeys command budget and preserves committed release", async () => {
  for (const kind of ["chain", "deliver"] as const) {
    const dir = await fixture(claim(), { kind: "release", claim: 6 }, claim(B)), f = fake({}, {
      [kind]: async () => await new Promise(() => {}),
    }), c = clock(), reports: string[] = [];
    const effects = new QueueReach(f.reach, false, (s) => reports.push(s), c.r), start = performance.now();
    await effects.turn(dir, 6, 8, A, 12);
    expect(performance.now() - start).toBeLessThan(300);
    expect((await from(dir)).events.some((e) => e.kind === "release" && e.claim === 6)).toBe(true);
    expect(reports.join(" ")).toMatch(/deadline|budget/);
  }
});

test("idle sampling survives lock contention without replaying the old pair on a later refresh", async () => {
  const dir = await fixture(...rows());
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", join(import.meta.dir, "../helpers/queue-idle-contention.ts"), dir], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const r = JSON.parse(stdout); expect(r.injected).toBe(true); expect(r.outcome.result).toBe("granted");
  expect(r.samples.slice(0, 3)).toEqual([0, 60_000, 120_000]); expect(r.mono).toBe(120_000); expect(r.releases).toHaveLength(1);
});

test("insufficient-window reporting follows actual observations, not process uptime", async () => {
  const dir = await fixture(...rows()), c = clock(), f = fake(); c.advance(300_000);
  const r = await waitForTurn(dir, { supplied: B }, 60_000, () => {}, c.r, undefined, new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
  expect(r.message).toContain("insufficient observation window");
  expect(r.message.split("insufficient observation window")).toHaveLength(2);
});

test("empty incomplete chain reason survives idle timeout and turn diagnostics", async () => {
  const reason = "lookup failed before the asked session: no registered reader";
  const failure = { complete: false, reason, sessions: [] };
  const dir = await fixture(...rows()), c = clock(), f = fake({}, { chain: async () => failure });
  const error = await waitForTurn(dir, { supplied: B }, 60_000, () => {}, c.r, undefined,
    new QueueReach(f.reach, true, () => {}, c.r)).catch((e) => e);
  expect(error.code).toBe("LOCKED"); expect(error.message).toContain(`holder idle: unknown (service: ${reason})`);
  expect(error.message).not.toContain("malformed chain"); expect(releases(await from(dir))).toHaveLength(0);
  expect(f.deliveries()).toHaveLength(0);
  const turn = await fixture(claim(), { kind: "release", claim: 6 }, claim(B)), lines: string[] = [];
  const g = fake({}, { chain: async () => failure });
  await new QueueReach(g.reach, false, (s) => lines.push(s), c.r).turn(turn, 6, 8, A);
  expect(lines).toEqual([`ISC machine queue: ${B}: not delivered: ${reason}; if this blocks you, tell the user (--tag USER)`]);
  expect(g.deliveries()).toHaveLength(0);
});
