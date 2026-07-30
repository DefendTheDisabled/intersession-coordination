/**
 * Root scan, in-process cache, and notice rendering — SPEC-ISC v0.5 §8.3, §8.4.
 *
 * The cache holds parsed file content and validation verdicts only. It is never
 * persisted and has no authority (§5). Steady-state cost is one `stat` per live job,
 * not one parse, because a terminal verdict is permanent until `(mtimeMs, size)`
 * changes.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { NoticeConfig } from "../core/config.js";
import { agentOf, cpLength, cpSlice, type IscEvent, tsToInstant } from "../core/model.js";
import { checkLiveJob, enumerateJobDirs } from "../core/paths.js";
import { isTerminal, type JobState, unreadFor } from "../core/replay.js";

export interface JobUnread {
  canonical: string;
  unread: IscEvent[];
  closed: boolean;
  lastActivity: string;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  live: boolean;
  state?: JobState;
  /** A cached terminal verdict is permanent until the event tuple changes (§8.3). */
  terminal?: boolean;
}

const cache = new Map<string, CacheEntry>();

/** Test seam only; the plugin never clears the cache itself. */
export const resetCache = (): void => void cache.clear();

/**
 * Enumerate the root and compute this session's unread per job.
 *
 * Enumeration runs EVERY turn and a per-session "non-participant" verdict is never
 * cached — that would hide jobs created or joined later (§8.3). Only parsed content
 * and terminal verdicts are cached.
 */
export async function scanRoot(root: string, sessionID: string, log: (m: string) => void): Promise<JobUnread[]> {
  const refs = await enumerateJobDirs(root, log);
  const seen = new Set<string>();
  const results: JobUnread[] = [];

  for (const ref of refs) {
    seen.add(ref.dir);
    let s;
    try {
      s = await stat(join(ref.dir, "events.jsonl"));
    } catch {
      log(`isc: skipping invalid job directory ${ref.dir}: events.jsonl is missing or unreadable`);
      cache.delete(ref.dir);
      continue;
    }

    const hit = cache.get(ref.dir);
    const fresh = hit !== undefined && hit.mtimeMs === s.mtimeMs && hit.size === s.size;
    if (!fresh) {
      const check = await checkLiveJob(ref.dir); // revalidates the full live-job definition, plan.md included
      if (!check.ok) {
        log(`isc: skipping invalid job directory ${ref.dir}: ${check.reason}`);
        cache.set(ref.dir, { mtimeMs: s.mtimeMs, size: s.size, live: false });
        continue;
      }
      cache.set(ref.dir, {
        mtimeMs: s.mtimeMs, size: s.size, live: true,
        state: check.state, terminal: isTerminal(check.state),
      });
    }

    const entry = cache.get(ref.dir) as CacheEntry;
    if (!entry.live || entry.terminal || !entry.state) continue;

    const p = entry.state.bySession.get(sessionID);
    if (!p || !p.active) continue;
    const unread = unreadFor(entry.state, p);
    if (unread.length === 0) continue;
    results.push({
      canonical: `${ref.project}/${ref.id}`,
      unread,
      closed: entry.state.closed,
      lastActivity: entry.state.lastActivityTs ?? "",
    });
  }

  for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key);
  return results;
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

function summarize(m: IscEvent, max: number): string {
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

  const lines = ["<isc:notice>", `ISC · ${ordered.length} job${ordered.length === 1 ? "" : "s"} with unread`];
  for (const j of ordered) {
    lines.push("");
    lines.push(`${j.canonical} · ${j.unread.length} unread · ${j.closed ? "closed" : "open"}`);
    const shown = j.unread.slice(-cfg.maxItems);
    const omitted = j.unread.length - shown.length;
    for (const m of shown) {
      const tag = normalizeLine(m.tag ?? "") || "—";
      // The stored HH:mm substring is rendered exactly as stored — no host-local conversion.
      lines.push(`  [${m.seq}] ${m.ts.slice(11, 16)} ${agentOf(m.by)} ${tag} — ${summarize(m, cfg.maxSubjectChars)}`);
    }
    if (omitted > 0) lines.push(`  +${omitted} earlier`);
    lines.push(`  isc read --job ${j.canonical}`);
  }
  lines.push("</isc:notice>");
  return lines.join("\n");
}
