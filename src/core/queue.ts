/** Whole-machine queue. No authoritative queue state survives outside the log. */
import type { BigIntStats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { entryAt } from "./entry.js";
import { fail, IscError } from "./errors.js";
import { resolveParticipant } from "./identity.js";
import { hostExitReason, idleReleaseReason, type IscEvent, isSafeSeq, nowTs, sessionOf, tsToInstant } from "./model.js";
import { checkLiveJob } from "./paths.js";
import { type JobState, ownClaim, precondition, replayFile, snapshotReplay } from "./replay.js";
import { isPositivelyDead, type LockedJob, type Warn, withJobLock } from "./store.js";
import type { Reach, Pointer, ReachAddressee } from "./reach.js";
import type { StarterGone } from "./starter.js";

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

/** Only the accepted log's head can make a quiet window; estimates, starts and pending releases do not move it. */
export function quietWindow(state: JobState, sessionId: string | undefined) {
  const holder = state.claims[0];
  if (!holder || sessionOf(holder.record.by) === sessionId) return;
  if (holder.record.class === "timing" || holder.record.class === "disk") return holder;
}

const relQueue = (folder: string, name: string) => (basename(folder) === "_archive" ? `global/_archive/${name}` : `global/${name}`);
/** Names reserve ordinals even before validity; only valid open jobs can be current. */
export async function queueFamily(root: string, locked?: LockedJob, others?: Map<string, ReturnType<typeof snapshotReplay>>) {
  // A folder that is not there holds no queue; one that is there but cannot be listed, such as a link to a disconnected
  // archive volume, would hide ordinals already used, so it stops the command.
  const entries = (dir: string) => readdir(dir, { withFileTypes: true }).catch(async (e) => {
    if (e.code === "ENOENT" && !(await entryAt(dir))) return [];
    throw fail("INTERNAL", `the machine queue's folder ${dir} could not be listed (${(e as Error).message}); nothing was changed`, { dir });
  });
  let max = 0, completed = 0, existed = false;
  let pending: { id: string; dir: string; n: number } | undefined;
  const open: { id: string; dir: string; state: JobState }[] = [];
  for (const [folder, archived] of [[join(root, "global"), false], [join(root, "global", "_archive"), true]] as const) {
    for (const entry of await entries(folder)) {
      const match = (archived ? /^host-queue-([1-9][0-9]*)\.tar\.gz$/ : QUEUE_ID).exec(entry.name);
      if (!match) continue;
      // A queue name that is a link is followed, as a queue relocated behind a junction is: one that leads nowhere, or to
      // something that is not a queue's folder or archive, would hide an ordinal, so it stops the command.
      if (entry.isSymbolicLink()) {
        const path = join(folder, entry.name);
        const target = await stat(path).catch((e: Error) => e);
        if (target instanceof Error || !(archived ? target.isFile() : target.isDirectory())) {
          throw fail("INTERNAL", `machine queue ${archived ? "archive " : ""}${relQueue(folder, entry.name)} is a link that could not be followed to a queue${target instanceof Error ? ` (${target.message})` : ""}, so which queue is current is unknown; nothing was changed`, { path });
        }
      } else if (!(archived ? entry.isFile() : entry.isDirectory())) continue;
      const n = Number(match[1]);
      if (!Number.isSafeInteger(n)) throw fail("VALIDATION", `queue ordinal is not a safe integer: ${entry.name}`);
      max = Math.max(max, n);
      if (archived) { existed = true; completed = Math.max(completed, n); continue; }
      const dir = join(folder, entry.name);
      // Only this exact job has a fresh replay under the caller's lock. Still check its
      // files, plan and founding records, and inspect every other family member normally.
      const live = await checkLiveJob(dir, async (path) => {
        if (locked?.jobDir === dir) return locked.state;
        if (!others) return replayFile(path);
        let fold = others.get(dir);
        if (!fold) { fold = snapshotReplay(); others.set(dir, fold); }
        return replayFile(path, fold);
      });
      if (!live.ok && live.unknown) {
        throw fail("INTERNAL", `machine queue global/${entry.name} could not be read (${live.reason}), so which queue is current is unknown; nothing was changed`, { job: dir });
      }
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
      if ((e instanceof IscError ? e.code !== "VALIDATION" : (e as NodeJS.ErrnoException)?.code !== "EEXIST") || !(await entryAt(dir))) throw e;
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

/** One command's best-effort effects; the append lock is never held across a module call. */
export class QueueReach {
  private budgetLeft = 20_000;
  private due = -Infinity;
  private observed?: number;
  private candidate?: { claim: number; by: string; idle: number; answered: number; incarnation?: string };
  idleReport = "insufficient observation window";
  idleStatus(state: JobState) { return state.claims[0]?.record.seq === this.observed ? this.idleReport : "insufficient observation window for the current holder"; }
  /** `notices`: whether this home shows ISC notices, so a running member that gets no pointer is told through one. */
  constructor(private reach: Reach, readonly idleRelease: boolean, private warn: Warn, private runtime: QueueRuntime = SYSTEM, private notices = true) {}
  private async notify(addressees: ReachAddressee[], actor: string, pointer: Pointer, remaining: number) {
    const started = this.runtime.monotonic();
    try {
      const { routePointers } = await import("./reach.js");
      const deadline = Date.now() + Math.max(0, Math.min(this.budgetLeft, remaining));
      for (const line of await routePointers(this.reach, addressees, sessionOf(actor), pointer, deadline, this.notices)) this.warn(`ISC machine queue: ${line}`);
    } finally { this.budgetLeft = Math.max(0, this.budgetLeft - (this.runtime.monotonic() - started)); }
  }
  async turn(dir: string, before: number | undefined, after: number | undefined, actor: string, remaining = Infinity) {
    if (!after || before === after) return;
    try {
      const check = await checkLiveJob(dir), c = check.ok ? check.state.claims[0] : undefined;
      if (!c || c.record.seq !== after || c.start || sessionOf(c.record.by) === sessionOf(actor)
        || c.waits.some((w) => this.runtime.status(w.pid!) === "alive")) return;
      await this.notify([{ by: c.record.by, active: check.ok && check.state.bySession.get(sessionOf(c.record.by))?.active === true }], actor,
        { kind: "turn", job: `${basename(dirname(dir))}/${basename(dir)}`, claim: after, deadline: tsToInstant(c.becameHolderAt!) + LAPSE_MS, director: c.record.director }, remaining);
    } catch (e) { this.warn(`ISC machine queue: notification failed: ${String(e)}`); }
  }
  async sample(state: JobState, actor: string, remaining: number) {
    const holder = state.claims[0], old = this.candidate;
    if (holder?.record.seq !== this.observed) { this.observed = holder?.record.seq; this.idleReport = "insufficient observation window"; }
    if (!holder?.start || sessionOf(holder.record.by) === sessionOf(actor)) { this.candidate = undefined; return; }
    if (old && (old.claim !== holder.record.seq || old.by !== holder.record.by)) this.candidate = undefined;
    if (!this.idleRelease || remaining < 30_000 || this.runtime.monotonic() < this.due) return;
    const end = Date.now() + remaining, chain = await this.reach.chain(sessionOf(holder.record.by), end);
    const s = chain.sessions[0];
    const positive = chain.complete && s?.state === "idle" && s.busyUnder === 0 && typeof s.idleSince === "number";
    // An idle session can still have work going on: an attached command whose result it is owed, or a subagent job it
    // started (CP-ocp-130). A service without that read keeps the rule above; an answer that cannot be used releases nothing.
    const work = positive ? await this.reach.work(s.session, end) : undefined;
    // The observation completes with its last answer, and the next is due a minute after that.
    const answered = this.runtime.monotonic();
    this.due = answered + 60_000;
    if (!positive) {
      this.idleReport = chain.complete && s && s.state !== "unknown" && s.busyUnder !== null ? "not idle" : `unknown (service: ${chain.reason ?? "state or work under holder unknown"})`;
      this.candidate = undefined; return;
    }
    if (!work || work.result === "unknown" || work.incarnation !== chain.incarnation) {
      this.idleReport = `unknown (service: ${work?.result === "unknown" ? work.reason : "service changed during lookup"})`;
      this.candidate = undefined; return;
    }
    if (work.result === "read" && (work.open || work.commands > 0 || work.subagents > 0)) {
      this.idleReport = `not idle: ${[work.open ? "a run is open" : "", work.commands ? `${work.commands} attached command(s) owed` : "",
        work.subagents ? `${work.subagents} subagent(s) running` : ""].filter(Boolean).join(", ")}`;
      this.candidate = undefined; return;
    }
    const prior = this.candidate;
    const next = { claim: holder.record.seq, by: holder.record.by, idle: s.idleSince!, answered, incarnation: chain.incarnation };
    this.candidate = next;
    // Both observations must come from one named service incarnation; a restart starts a fresh pair.
    const pair = prior && prior.claim === next.claim && prior.by === next.by && prior.idle === next.idle
      && typeof next.incarnation === "string" && prior.incarnation === next.incarnation && answered - prior.answered >= 60_000;
    // Fifteen idle minutes count from the claim's accepted start at the earliest: a claimant whose
    // session went idle while it waited (a background wait) keeps a fresh grant for fifteen minutes.
    const now = this.runtime.now(), started = tsToInstant(holder.start.ts), since = Math.max(next.idle, started);
    // Name the start only when it, not idle-since, is what kept a complete pair from releasing.
    const early = pair && started > next.idle && now - started < 15 * 60_000;
    this.idleReport = `idle since ${nowTs(new Date(next.idle))}${pair ? "" : "; insufficient observation window"}`
      + (early ? `; last check under 15 minutes after its start at ${holder.start.ts}` : "");
    if (pair && now - since >= 15 * 60_000) return next;
  }
  async released(dir: string, holder: { claim: number; by: string; idle: number }, actor: string, remaining: number) {
    try {
      await this.notify([{ by: holder.by, active: true }], actor,
        { kind: "idle", job: `${basename(dirname(dir))}/${basename(dir)}`, claim: holder.claim, idleSince: holder.idle }, remaining);
    } catch (e) { this.warn(`ISC machine queue: notification failed: ${String(e)}`); }
  }
}

// Recovery diagnostics (break claims or displaced ownership) are not ordinary contention.
const ordinaryContention = (e: unknown) => e instanceof IscError && e.code === "LOCKED"
  && typeof e.details?.lock === "string" && typeof e.details?.owner === "string"
  && e.details.owner !== "unparseable" && !("claim" in e.details);
const transientRead = (e: unknown) => ["EACCES", "EPERM", "EBUSY", "EAGAIN", "EINTR", "ENOENT", "ESTALE", "ETIMEDOUT"]
  .includes((e as NodeJS.ErrnoException)?.code ?? "");

export async function waitForTurn(jobDir: string, identity: QueueIdentity, timeoutMs: number, warn: Warn, runtime: QueueRuntime = SYSTEM, check?: (job: LockedJob) => Promise<unknown>, effects?: QueueReach, starterGone?: StarterGone) {
  const eventsPath = join(jobDir, "events.jsonl");
  const fold = snapshotReplay();
  // A missing identity disables reuse, not the locked decision on the bytes just read.
  const lockedReplay = async (raw: Buffer) => fold(raw, await stat(eventsPath, { bigint: true }).catch(() => undefined));
  const ref = (seq: number) => `${basename(jobDir)}#${seq}`;
  // A wait whose starter has exited takes no turn, since nobody is left to use it (starter.ts). It still
  // runs its locked step first, so due observations are recorded and a release or an earlier start is
  // reported as it is; the ending names only what this invocation established.
  let target: number | undefined;
  const ended = (gone: string, detail: string) =>
    fail("LOCKED", `wait ended without a grant: ${gone}; ${detail}`, { claim: target ?? null, job: jobDir });
  const deadline = runtime.monotonic() + timeoutMs;
  let state: JobState | undefined;
  let registered = false;
  let refreshed = -Infinity;
  let metadata: BigIntStats | undefined;
  let idle: Awaited<ReturnType<QueueReach["sample"]>>, actor = "";
  // `known`: a starter exit already observed by this invocation. It bars a new start even if the PID
  // later answers again (reused), while due observations and an earlier start are still reported.
  const step = async (known?: string) => {
    let before: number | undefined, after: number | undefined, released: typeof idle, granted = false;
    try { return await withJobLock(jobDir, warn, async (job) => {
    await check?.(job);
    const me = queueActor(job.state, identity);
    actor = me.by; before = job.state.claims[0]?.record.seq;
    try {
    // Bind before observation can release it; never retarget a later hold.
    target ??= ownClaim(job.state, me.sessionId)?.record.seq;
    await observeQueue(job, me.by, runtime);
    if (idle && job.state.claims[0]?.record.seq === idle.claim && job.state.claims[0]?.start) {
      await appendQueue(job, me.by, "release", { claim: idle.claim, reason: idleReleaseReason(sessionOf(idle.by), nowTs(new Date(idle.idle))) }, runtime.now);
      released = idle;
    }
    idle = undefined;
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
      // The last sample before the turn is taken. It is not atomic with the append below.
      const gone = known ?? starterGone?.();
      if (gone) throw ended(gone, `claim ${ref(c.record.seq)} was the unstarted holder and this wait did not start it: run isc wait again from a live shell, or release it`);
      // Active author + own open unstarted holder were checked above, under this
      // lock. Keep acceptance confirmation separate from that admission guard.
      const [appended] = await job.append((seq) => ({ seq, kind: "start", ts: nowTs(new Date(runtime.now())), by: me.by, claim: c.record.seq }));
      state = job.state;
      if (ownClaim(state, me.sessionId)?.start?.seq !== appended!.seq) throw fail("VALIDATION", `start at ${appended!.seq} was not accepted`);
    }
    const current = ownClaim(job.state, me.sessionId)!;
    if (current.start) { granted = true; return { claim: current.record.seq, result: "granted" as const, start: current.start.seq,
      startedAt: current.start.ts, alreadyStarted, warning: current.grantWarning }; }
    if (!registered) {
      await appendQueue(job, me.by, "wait", { claim: c.record.seq, pid: process.pid }, runtime.now);
      registered = true;
      state = job.state;
    }
    // Sample while still locked: sampling after unlock could hide a release that
    // lands between this replay and the sample, delaying a grant until refresh.
    metadata = await stat(eventsPath, { bigint: true });
    refreshed = runtime.monotonic();
    return null;
    } finally { after = job.state.claims[0]?.record.seq; }
    }, lockedReplay); } finally {
      idle = undefined;
      const remaining = granted ? Infinity : Math.max(0, deadline - runtime.monotonic());
      if (released) await effects?.released(jobDir, released, actor, remaining);
      await effects?.turn(jobDir, before, after, actor, remaining);
    }
  };

  let grant = await step(); // Death/lapse observation precedes even an already-started recovery.
  if (grant) return grant;
  for (;;) {
    idle = await effects?.sample(state!, actor, Math.max(0, deadline - runtime.monotonic()));
    if (idle) {
      try { grant = await step(); if (grant) return grant; }
      catch (e) { if (!ordinaryContention(e)) throw e; }
    }
    await runtime.sleep(Math.min(runtime.pollMs, Math.max(0, deadline - runtime.monotonic())));
    const gone = starterGone?.();
    if (gone) {
      let checked = false;
      try { grant = await step(gone); if (grant) return grant; checked = true; }
      catch (e) { if (!ordinaryContention(e)) throw e; }
      throw ended(gone, checked ? `claim ${ref(target!)} was open and not started when checked: run isc wait again from a live shell, or release it`
        : "its claim was not checked, because the append lock was busy: run isc queue, then wait again from a live shell or release it");
    }
    try {
      const next = await stat(eventsPath, { bigint: true });
      if (!metadata || next.size !== metadata.size || next.mtimeNs !== metadata.mtimeNs
        || next.dev !== metadata.dev || next.ino !== metadata.ino) state = fold(await readFile(eventsPath), next).state;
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
      throw fail("LOCKED", `still queued (${ref(target!)}) at last observed place ${place}; holder ${view.claims[0]?.by}: ${view.claims[0]?.state}; director ${view.claims[0]?.director ?? "unspecified"}${effects?.idleRelease ? `; holder idle: ${effects.idleStatus(state!)}` : ""}`, { claim: target!, job: jobDir, place, ...view });
    }
  }
}
