/**
 * Root scan, in-process cache and notice rendering.
 *
 * The cache holds only parsed content, its file version and prefix fingerprint,
 * and validation verdicts. It is never persisted and has no authority (§5).
 * An unchanged event file costs one `stat` per live job, not one parse.
 */
import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { NoticeConfig } from "../core/config.js";
import { agentOf, cpLength, cpSlice, hostExitReason, isIdleRelease, type IscEvent, sessionOf, tsToInstant } from "../core/model.js";
import { enumerateJobDirs } from "../core/paths.js";
import { LAPSE_MS, LAPSE_REASON, QUEUE_ID, quietWindow } from "../core/queue.js";
import { isTerminal, type JobState, ownClaim, unreadFor } from "../core/replay.js";
import { checkNoticeJob, type NoticePrefix, sameEventVersion } from "./notice-log.js";

export interface JobUnread {
  canonical: string;
  unread: IscEvent[];
  closed: boolean;
  lastActivity: string;
  sessionID?: string;
  queueLine?: { kind: "turn" | "lapsed" | "released"; claim: number; text: string };
  quietLine?: { claim: number; text: string };
}

const localTime = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

/** Personal queue information is derived from the cached log, never from a read-time expiry. */
function queueLineFor(state: JobState, sessionID: string, canonical: string, now: number): JobUnread["queueLine"] {
  const c = ownClaim(state, sessionID);
  if (c) {
    if (c !== state.claims[0] || c.start) return;
    const deadline = localTime(tsToInstant(c.becameHolderAt!) + LAPSE_MS);
    return { kind: "turn", claim: c.record.seq,
      text: `your machine turn has come (claim ${c.record.seq}, ${canonical}): run isc wait --job ${canonical} --timeout 1 by ${deadline} or it passes to the next claim` };
  }
  const last = state.events.findLast((e) => e.kind === "claim" && sessionOf(e.by) === sessionID);
  if (last && !state.events.some((e) => e.kind === "leave" && sessionOf(e.by) === sessionID && e.seq > last.seq)) {
    const release = state.events.findLast((e) => e.kind === "release" && e.claim === last.seq);
    const started = state.events.some((e) => e.kind === "start" && e.claim === last.seq);
    if (release && started && now - tsToInstant(release.ts) < 24 * 60 * 60_000
      && (sessionOf(release.by) !== sessionID || isIdleRelease(release.reason, sessionID)
        || (last.host_pid !== undefined && release.reason === hostExitReason(last.host_pid, true))))
      return { kind: "released", claim: last.seq, text: `your started machine claim ${last.seq} (${canonical}) was released at ${localTime(tsToInstant(release.ts))} by ${agentOf(release.by)}: ${capSummary(normalizeLine(release.reason ?? "released"), 60)}; stop heavy work and hold again if you still need the machine` };
  }
  const released = last && state.events.findLast((e) => e.kind === "release" && e.claim === last.seq && e.reason === LAPSE_REASON);
  if (released && now - tsToInstant(released.ts) < 60 * 60_000) return { kind: "lapsed", claim: last!.seq,
    text: `your machine claim ${last!.seq} lapsed at ${localTime(tsToInstant(released.ts))}; hold again if you still need the machine` };
}

interface CacheEntry {
  stamp: BigIntStats;
  live: boolean;
  state?: JobState;
  prefix?: NoticePrefix;
  /** A cached terminal verdict is permanent until the event version changes (§8.3). */
  terminal?: boolean;
}

const cache = new Map<string, CacheEntry>();
/**
 * The refreshes in flight per job, one per file version. Sessions whose hooks miss the cache together, as after a
 * service start, share one instead of each replaying the job, which held the service thread for seconds.
 */
const loading = new Map<string, { stamp: BigIntStats; entry: Promise<CacheEntry | undefined> }[]>();
/** Per job, the latest observation whose refresh has updated the cache: an earlier one never overwrites it. */
const published = new Map<string, number>();
let observations = 0;

/** Test seam only; the plugin never clears the cache itself. */
export const resetCache = (): void => { cache.clear(); loading.clear(); published.clear(); };

async function refresh(dir: string, s: BigIntStats, seen: number, prior: NoticePrefix | undefined, log: (m: string) => void) {
  const { check, prefix } = await checkNoticeJob(dir, s, prior);
  const latest = seen > (published.get(dir) ?? 0);
  if (latest) published.set(dir, seen);
  if (!check.ok) {
    log(`isc: skipping invalid job directory ${dir}: ${check.reason}`);
    // A job that could not be read this time is looked at again next time, not remembered as invalid.
    if (latest && check.unknown) cache.delete(dir);
    else if (latest) cache.set(dir, { stamp: s, live: false });
    return;
  }
  const entry: CacheEntry = { stamp: s, live: true, state: check.state, terminal: isTerminal(check.state), prefix };
  if (latest) cache.set(dir, entry);
  return entry;
}

/**
 * Enumerate the root and compute this session's unread per job.
 *
 * Enumeration runs EVERY turn and a per-session "non-participant" verdict is never
 * cached — that would hide jobs created or joined later (§8.3). Only parsed content
 * and terminal verdicts are cached.
 */
export async function scanRoot(root: string, sessionID: string, log: (m: string) => void, now = Date.now()): Promise<JobUnread[]> {
  const refs = await enumerateJobDirs(root, log);
  const seen = new Set<string>();
  const results: JobUnread[] = [];
  let newestOwnQueue = 0;
  // undefined: none seen; null: ambiguous. Only this scan's valid open directories qualify.
  let candidate: { id: string; state: JobState } | null | undefined;

  for (const ref of refs) {
    seen.add(ref.dir);
    let s, observed;
    try {
      s = await stat(join(ref.dir, "events.jsonl"), { bigint: true });
      observed = ++observations;
    } catch {
      log(`isc: skipping invalid job directory ${ref.dir}: events.jsonl is missing or unreadable`);
      cache.delete(ref.dir);
      continue;
    }

    let entry = cache.get(ref.dir);
    if (!entry || !sameEventVersion(entry.stamp, s)) {
      const flights = loading.get(ref.dir) ?? [];
      let flight = flights.find((f) => sameEventVersion(f.stamp, s!));
      if (!flight) {
        const mine = { stamp: s, entry: refresh(ref.dir, s, observed!, entry?.prefix, log) };
        const done = () => {
          const rest = (loading.get(ref.dir) ?? []).filter((f) => f !== mine);
          if (rest.length > 0) loading.set(ref.dir, rest); else loading.delete(ref.dir);
        };
        mine.entry.then(done, done);
        loading.set(ref.dir, [...flights, flight = mine]);
      }
      entry = await flight.entry;
      if (!entry) continue;
    }

    if (!entry.live || !entry.state) continue;
    const ordinal = ref.project === "global" ? Number(QUEUE_ID.exec(ref.id)?.[1] ?? 0) : 0;
    if (ordinal && Number.isSafeInteger(ordinal) && !entry.state.closed)
      candidate = candidate === undefined ? { id: ref.id, state: entry.state } : null;
    const p = entry.state.bySession.get(sessionID);
    if (!p) continue;
    if (ordinal && entry.state.events.some((e) => e.kind === "claim" && sessionOf(e.by) === sessionID)) newestOwnQueue = Math.max(newestOwnQueue, ordinal);

    if (!p.active) continue;
    const recentClosedQueue = ordinal > 0 && entry.state.closed && now - tsToInstant(entry.state.events.find((e) => e.seq === entry.state!.closeSeq)!.ts) < 24 * 60 * 60_000;
    if (entry.terminal && !recentClosedQueue) continue;
    const unread = entry.terminal ? [] : unreadFor(entry.state, p);
    const canonical = `${ref.project}/${ref.id}`;
    let queueLine = queueLineFor(entry.state, sessionID, canonical, now);
    if (entry.terminal && queueLine?.kind !== "released") queueLine = undefined;
    if (unread.length === 0 && !queueLine) continue;
    results.push({
      canonical,
      sessionID,
      unread,
      closed: entry.state.closed,
      lastActivity: entry.state.lastActivityTs ?? "",
      ...(queueLine ? { queueLine } : {}),
    });
  }

  for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key);
  for (const key of [...published.keys()]) if (!seen.has(key)) published.delete(key);
  for (const j of results) if (j.queueLine?.kind === "released" && /^global\/host-queue-/.test(j.canonical)
    && Number(j.canonical.split("-").at(-1)) < newestOwnQueue) delete j.queueLine;
  if (candidate) {
    const { id, state } = candidate, holder = quietWindow(state, sessionID);
    if (holder) {
      const { seq, class: category, by, eta } = holder.record;
      const canonical = `global/${id}`, since = localTime(tsToInstant(holder.becameHolderAt!));
      const quietLine = { claim: seq,
        text: `quiet window: ${category} claim ${id}#${seq} (${by.slice(0, by.indexOf(":"))}) has had the queue turn since ${since}, estimate ${eta}m. Work that could disturb it can spoil its result until the claim is released; this line is a snapshot; check the queue before a launch.` };
      const existing = results.find((j) => j.canonical === canonical);
      if (existing) existing.quietLine = quietLine;
      else results.push({ canonical, sessionID, unread: [], closed: false, lastActivity: state.lastActivityTs ?? "", quietLine });
    }
  }
  return results.filter((j) => j.unread.length || j.queueLine || j.quietLine);
}

/**
 * Collapse a stored value to one display line (§8.4): every Unicode control character
 * and line separator becomes one ASCII space, consecutive Unicode whitespace collapses
 * to one ASCII space, then trim. Stored values are unchanged.
 */
export function normalizeLine(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
}

/** Truncate to `max` code points, reserving the final one for the ellipsis (§8.4). */
export function capSummary(s: string, max: number): string {
  if (cpLength(s) <= max) return s;
  if (max <= 1) return "…";
  return `${cpSlice(s, max - 1)}…`;
}

export function summarize(m: IscEvent, max: number): string {
  let s = normalizeLine(m.subject ?? "");
  if (s.length === 0) {
    for (const line of (m.body ?? "").split(/\r\n|\r|\n|\u2028|\u2029/)) {
      const n = normalizeLine(line);
      if (n.length > 0) { s = n; break; }
    }
  }
  return capSummary(s.length === 0 ? "—" : s, max);
}

/**
 * Render the notice block (§8.4). `maxItems` applies separately to EACH job; within a
 * job the newest unread are shown in ascending sequence order, with `+K earlier`
 * appended when older unread were omitted.
 */
export function renderNotice(jobs: JobUnread[], cfg: NoticeConfig): string {
  // §8.4 orders by most recent Last activity, which §5.4 defines as the INSTANT the
  // timestamp represents. Stored timestamps carry explicit offsets, so comparing the
  // text would order two different offsets wrongly.
  const ordered = [...jobs].sort((a, b) => {
    const d = tsToInstant(b.lastActivity) - tsToInstant(a.lastActivity);
    return d !== 0 ? d : a.canonical.localeCompare(b.canonical);
  });

  const lines = ["<isc:notice>", `ISC · ${ordered.length} job${ordered.length === 1 ? "" : "s"} with ${ordered.some((j) => j.queueLine || j.quietLine) ? "updates" : "unread"}`];
  for (const j of ordered) {
    const addressed = (m: IscEvent) => m.to?.some((v) => sessionOf(v) === j.sessionID) ?? false;
    const mine = j.unread.filter(addressed), others = j.unread.filter((m) => !addressed(m));
    const first = mine.slice(-cfg.maxItems);
    const shown = [...first, ...(first.length < cfg.maxItems ? others.slice(-(cfg.maxItems - first.length)) : [])];
    lines.push("");
    lines.push(`${j.canonical} · ${j.unread.length} unread · ${j.closed ? "closed" : "open"}${mine.length ? ` · ${mine.length} to you` : ""}`);
    if (j.queueLine) lines.push(`  ${j.queueLine.text}`);
    if (j.quietLine) lines.push(`  ${j.quietLine.text}`);
    const omitted = j.unread.length - shown.length;
    for (const m of shown) {
      const tag = normalizeLine(m.tag ?? "") || "—";
      // The stored HH:mm substring is rendered exactly as stored — no host-local conversion.
      const to = addressed(m) ? " →you" : m.to
        ? ` →${m.to.slice(0, 2).map((v) => normalizeLine(agentOf(v))).join(",")}${m.to.length > 2 ? ` +${m.to.length - 2} others` : ""}` : "";
      lines.push(`  [${m.seq}] ${m.ts.slice(11, 16)} ${agentOf(m.by)} ${tag}${to} — ${summarize(m, cfg.maxSubjectChars)}`);
    }
    if (mine.length > first.length) lines.push(`  +${mine.length - first.length} more to you`);
    if (omitted > mine.length - first.length) lines.push(`  +${omitted - (mine.length - first.length)} earlier`);
    if (j.unread.length > 0) lines.push(`  isc read --job ${j.canonical}`);
  }
  lines.push("</isc:notice>");
  return lines.join("\n");
}
