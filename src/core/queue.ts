/** Whole-machine queue — CP-int-004 §3.2–3.4. No state survives outside the log. */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fail, IscError } from "./errors.js";
import { resolveParticipant } from "./identity.js";
import { hostExitReason, type IscEvent, isSafeSeq, nowTs, sessionOf, tsToInstant } from "./model.js";
import { checkLiveJob } from "./paths.js";
import { type JobState, ownClaim, precondition, replay } from "./replay.js";
import { isPositivelyDead, type LockedJob, type Warn, withJobLock } from "./store.js";

export type ProcessStatus = "alive" | "gone" | "unknown";
export function processStatus(pid: number): ProcessStatus {
  if (!isSafeSeq(pid)) return "unknown";
  if (isPositivelyDead(pid)) return "gone";
  try { process.kill(pid, 0); return "alive"; } catch { return "unknown"; }
}
export const LAPSE_MS = 10 * 60_000;
export const LAPSE_REASON = "lapsed: not started within 10 minutes of its turn";
export interface QueueRuntime {
  now(): number;
  monotonic(): number;
  status(pid: number): ProcessStatus;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  refreshMs: number;
}
const SYSTEM: QueueRuntime = {
  now: Date.now, monotonic: () => performance.now(), status: processStatus,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2000, refreshMs: 30_000,
};

export const QUEUE_ID = /^host-queue-([1-9][0-9]*)$/;
/** Names reserve ordinals even before validity; only valid open jobs can be current. */
export async function queueFamily(root: string) {
  const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch((e) => {
    if (e.code === "ENOENT") return []; throw e;
  });
  let max = 0, completed = 0, existed = false;
  let pending: { id: string; dir: string; n: number } | undefined;
  const open: { id: string; dir: string; state: JobState }[] = [];
  for (const [folder, archived] of [[join(root, "global"), false], [join(root, "global", "_archive"), true]] as const) {
    for (const entry of await entries(folder)) {
      const match = (archived ? /^host-queue-([1-9][0-9]*)\.tar\.gz$/ : QUEUE_ID).exec(entry.name);
      if (!match || !(archived ? entry.isFile() : entry.isDirectory())) continue;
      const n = Number(match[1]);
      if (!Number.isSafeInteger(n)) throw fail("VALIDATION", `queue ordinal is not a safe integer: ${entry.name}`);
      max = Math.max(max, n);
      if (archived) { existed = true; completed = Math.max(completed, n); continue; }
      const dir = join(folder, entry.name), live = await checkLiveJob(dir);
      if (live.ok) { existed = true; completed = Math.max(completed, n); if (!live.state.closed) open.push({ id: entry.name, dir, state: live.state }); }
      else if (!pending || n > pending.n) pending = { id: entry.name, dir, n };
    }
  }
  if (open.length > 1) throw fail("VALIDATION", `multiple open machine queues: ${open.map((j) => `global/${j.id}`).join(", ")}`, { jobs: open.map((j) => j.dir) });
  return { current: open[0], max, existed, pending: pending && pending.n > completed ? pending : undefined };
}

/** The deployer alone creates the first job. Colliding successor creators converge or fail visibly. */
export async function nextQueue(root: string, create: (id: string) => Promise<void>, runtime: QueueRuntime = SYSTEM) {
  const deadline = runtime.monotonic() + 10_000;
  for (;;) {
    const family = await queueFamily(root);
    if (family.current) return family.current;
    if (!family.existed) throw fail("NOT_FOUND", "machine queue not open yet");
    if (!family.pending && !Number.isSafeInteger(family.max + 1)) throw fail("VALIDATION", "machine queue ordinal space exhausted");
    const id = family.pending?.id ?? `host-queue-${family.max + 1}`, dir = join(root, "global", id);
    let waiting = family.pending !== undefined;
    try { if (!waiting) await create(id); }
    catch (e) {
      if ((e instanceof IscError ? e.code !== "VALIDATION" : (e as NodeJS.ErrnoException)?.code !== "EEXIST") || !(await stat(dir).catch(() => null))) throw e;
      waiting = true;
    }
    if (waiting) {
      for (;;) {
        const live = await checkLiveJob(dir);
        if (live.ok) break;
        if (runtime.monotonic() >= deadline) throw fail("LOCKED", `machine queue creation did not complete: ${dir}; another hold may still be creating it; rerun once, then escalate`, { job: dir });
        await runtime.sleep(100);
      }
    }
    const current = (await queueFamily(root)).current;
    if (current) return current;
    const completed = await checkLiveJob(dir);
    if (completed.ok && completed.state.closed) continue;
    throw fail("NOT_FOUND", `no open machine queue after creating ${dir}`, { job: dir });
  }
}
export const queueCanRoll = (state: JobState, threshold = 20_000) =>
  state.events.length > threshold && state.claims.length === 0 && state.pendingWarning === null;
export async function joinQueue(job: LockedJob, uuid: string) {
  const p = job.state.bySession.get(sessionOf(uuid));
  if (!p?.active) await appendQueue(job, uuid, "join", { groups: ["main"], start_at: p?.firstStartAt ?? job.state.highWater + 1 });
}

/** LockedJob serializes bytes, not admission: check before append AND confirm acceptance. */
export async function appendQueue(job: LockedJob, by: string, kind: IscEvent["kind"], fields: Partial<IscEvent>, now = Date.now): Promise<IscEvent> {
  const e: IscEvent = { ...fields, seq: job.state.highWater + 1, kind, ts: nowTs(new Date(now())), by };
  const refusal = precondition(job.state, e);
  if (refusal) throw fail("VALIDATION", refusal);
  await job.append(() => e);
  if (!job.state.events.some((accepted) => accepted.seq === e.seq)) throw fail("VALIDATION", `queue ${kind} at ${e.seq} was not accepted`);
  return e;
}

/** Called only under the append lock. Every decision uses the state after the last append. */
export async function observeQueue(job: LockedJob, by: string, runtime: QueueRuntime = SYSTEM): Promise<void> {
  for (const seq of job.state.claims.map((c) => c.record.seq)) {
    const c = job.state.claims.find((c) => c.record.seq === seq);
    if (c?.record.host_pid && runtime.status(c.record.host_pid) === "gone") {
      const reason = hostExitReason(c.record.host_pid, c.start !== null);
      await appendQueue(job, by, "release", { claim: seq, reason }, runtime.now);
    }
  }
  const holder = job.state.claims[0];
  // A returning claimant takes its turn; only another session may lapse it.
  if (holder && sessionOf(holder.record.by) !== sessionOf(by) && !holder.start
    && runtime.now() - tsToInstant(holder.becameHolderAt!) >= LAPSE_MS) {
    await appendQueue(job, by, "release", { claim: holder.record.seq, reason: LAPSE_REASON }, runtime.now);
  }
}

/** Read-only observation, including transitions that a mutating observer would record. */
export function queueView(state: JobState, runtime: QueueRuntime = SYSTEM) {
  const now = runtime.now();
  const claims = state.claims.map((c, i) => {
    const r = c.record;
    const process = r.host_pid ? runtime.status(r.host_pid) : "unknown";
    const statuses = c.waits.map((w) => runtime.status(w.pid!));
    const waiting = statuses.includes("alive") ? "waiting" : statuses.every((s) => s === "gone") ? "not waiting" : "unknown";
    const elapsed = Math.max(0, Math.floor((now - tsToInstant(c.start?.ts ?? c.becameHolderAt ?? r.ts)) / 60_000));
    const text = c.start ? elapsed > r.eta! ? `overdue ${elapsed - r.eta!}m` : `running ${elapsed}m of ${r.eta}m`
      : i === 0 ? `turn unused ${elapsed}m` : "queued";
    const pending = process === "gone" ? hostExitReason(r.host_pid!, c.start !== null)
      : i === 0 && !c.start && now - tsToInstant(c.becameHolderAt!) >= LAPSE_MS ? LAPSE_REASON : null;
    return { claim: r.seq, by: r.by, director: r.director ?? null, class: r.class!, eta: r.eta!, note: r.note!,
      host_pid: r.host_pid ?? null, becameHolderAt: c.becameHolderAt, start: c.start?.seq ?? null,
      startedAt: c.start?.ts ?? null, state: text, waiting, process, pending };
  });
  return { claims, recordCount: state.events.length, rolloverDue: state.events.length > 20_000, warning: state.pendingWarning };
}

export interface QueueIdentity { supplied?: string | null; envSession?: string; hostSession?: string }
export const queueActor = (state: JobState, identity: QueueIdentity) =>
  resolveParticipant(state, identity.supplied, identity.envSession, true, identity.hostSession);

// Recovery diagnostics (break claims or displaced ownership) are not ordinary contention.
const ordinaryContention = (e: unknown) => e instanceof IscError && e.code === "LOCKED"
  && typeof e.details?.lock === "string" && typeof e.details?.owner === "string"
  && e.details.owner !== "unparseable" && !("claim" in e.details);
const transientRead = (e: unknown) => ["EACCES", "EPERM", "EBUSY", "EAGAIN", "EINTR", "ENOENT", "ESTALE", "ETIMEDOUT"]
  .includes((e as NodeJS.ErrnoException)?.code ?? "");

export async function waitForTurn(jobDir: string, identity: QueueIdentity, timeoutMs: number, warn: Warn, runtime: QueueRuntime = SYSTEM, check?: () => Promise<unknown>) {
  const eventsPath = join(jobDir, "events.jsonl");
  const ref = (seq: number) => `${basename(jobDir)}#${seq}`;
  const deadline = runtime.monotonic() + timeoutMs;
  let state: JobState | undefined;
  let target: number | undefined;
  let registered = false;
  let refreshed = -Infinity;
  let metadata = { size: -1, mtimeMs: -1 };
  const step = () => withJobLock(jobDir, warn, async (job) => {
    await check?.();
    const me = queueActor(job.state, identity);
    // Bind before observation can release it; never retarget a later hold.
    target ??= ownClaim(job.state, me.sessionId)?.record.seq;
    await observeQueue(job, me.by, runtime);
    state = job.state;
    const c = ownClaim(state, me.sessionId);
    if (!c || (target !== undefined && c.record.seq !== target)) {
      const prior = [...state.events].reverse().find((e) => e.kind === "claim" && sessionOf(e.by) === me.sessionId);
      const release = [...state.events].reverse().find((e) => e.kind === "release" && e.claim === (target ?? prior?.seq));
      const by = release ? `by ${release.by}: ${release.reason ?? "released"}` : "";
      const message = release && target !== undefined ? `claim ${ref(target)} released ${by}`
        : `no open claim; run 'isc hold' first${release ? `; your last claim ${ref(release.claim!)} was released ${by}` : ""}`;
      throw fail("NOT_FOUND", message, { claim: target ?? prior?.seq ?? null, release: release ?? null, job: jobDir });
    }
    const alreadyStarted = c.start !== null;
    if (!c.start && job.state.claims[0]?.record.seq === c.record.seq) {
      // Active author + own open unstarted holder were checked above, under this
      // lock. Keep acceptance confirmation separate from that admission guard.
      const [appended] = await job.append((seq) => ({ seq, kind: "start", ts: nowTs(new Date(runtime.now())), by: me.by, claim: c.record.seq }));
      state = job.state;
      if (ownClaim(state, me.sessionId)?.start?.seq !== appended!.seq) throw fail("VALIDATION", `start at ${appended!.seq} was not accepted`);
    }
    const current = ownClaim(job.state, me.sessionId)!;
    if (current.start) return { claim: current.record.seq, result: "granted" as const, start: current.start.seq,
      startedAt: current.start.ts, alreadyStarted, warning: current.grantWarning };
    if (!registered) {
      await appendQueue(job, me.by, "wait", { claim: c.record.seq, pid: process.pid }, runtime.now);
      registered = true;
      state = job.state;
    }
    // Sample while still locked: sampling after unlock could hide a release that
    // lands between this replay and the sample, delaying a grant until refresh.
    metadata = await stat(eventsPath);
    refreshed = runtime.monotonic();
    return null;
  });

  let grant = await step(); // Death/lapse observation precedes even an already-started recovery.
  if (grant) return grant;
  for (;;) {
    await runtime.sleep(Math.min(runtime.pollMs, Math.max(0, deadline - runtime.monotonic())));
    try {
      const next = await stat(eventsPath);
      if (next.size !== metadata.size || next.mtimeMs !== metadata.mtimeMs) state = replay(await readFile(eventsPath));
      metadata = next; // A failed read must not absorb the change that needs replay.
    } catch (e) {
      if (!transientRead(e)) throw e;
      // Skip this advisory read, not the authoritative refresh or final grant check.
    }
    const c = state!.claims.find((c) => c.record.seq === target);
    const expired = runtime.monotonic() >= deadline;
    if (!c || c.start || state!.claims[0] === c || runtime.monotonic() - refreshed >= runtime.refreshMs || expired) {
      try {
        grant = await step();
        if (grant) return grant; // A turn arriving at the deadline wins over timeout.
      } catch (e) {
        if (!ordinaryContention(e)) throw e;
      }
    }
    if (expired) {
      const view = queueView(state!, runtime);
      const place = view.claims.findIndex((c) => c.claim === target) + 1;
      throw fail("LOCKED", `still queued (${ref(target!)}) at last observed place ${place}; holder ${view.claims[0]?.by}: ${view.claims[0]?.state}; director ${view.claims[0]?.director ?? "unspecified"}`, { claim: target!, job: jobDir, place, ...view });
    }
  }
}
