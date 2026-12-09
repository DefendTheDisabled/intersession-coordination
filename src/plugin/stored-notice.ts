/** Stable coverage identities and keys for native stored notices. */
import { createHash } from "node:crypto";
import type { JobUnread } from "./notice.js";

/**
 * The session's unread set: one `<canonical-address>#<seq>` member per unread message,
 * from each job's FULL unread list — never the `maxItems`-truncated display, which
 * would miss an older message exposed by a repeat join.
 */
export function unreadSet(jobs: JobUnread[]): Set<string> {
  const set = new Set<string>();
  for (const j of jobs) for (const m of j.unread) set.add(`${j.canonical}#${m.seq}`);
  return set;
}

/** Coverage/key identities, not unread messages. Queue identities cannot collide with numeric message sequences. */
export function noticeSet(jobs: JobUnread[]): Set<string> {
  const set = unreadSet(jobs);
  for (const j of jobs) {
    if (j.queueLine) set.add(`${j.canonical}#${j.queueLine.kind}:${j.queueLine.claim}`);
    if (j.quietLine) set.add(`${j.canonical}#quiet:${j.quietLine.claim}`);
  }
  return set;
}

/** Whether `covered` already contains every member of `unread`. A shrinking set is covered. */
export function isCovered(unread: Set<string>, covered: Set<string> | undefined): boolean {
  for (const m of unread) if (!covered?.has(m)) return false;
  return true;
}

/**
 * `unread:` + lowercase hex SHA-256 of the members sorted by UTF-16 code unit (the
 * default sort, so independent of locale and scan order) and joined by LF. Members
 * are ASCII with no `#` inside an address and no line break (§5.2 grammars), so the
 * join is unambiguous. Deterministic, so a restart reuses the key of an unchanged set.
 * A non-empty compaction boundary is prefixed with LF separating it from the members.
 */
export function noticeKey(unread: Set<string>, boundary = ""): string {
  return `unread:${createHash("sha256").update((boundary ? boundary + "\n" : "") + [...unread].sort().join("\n")).digest("hex")}`;
}
