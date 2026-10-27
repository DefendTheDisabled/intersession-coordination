/**
 * Stored unread notice — SPEC-ISC §8.6–§8.7 (CP-int-001, CP-int-002).
 *
 * When the serving model refuses request-only notices (CP-ctx-065), ISC stores its
 * unread notice in session history through the writer OpenCode hands to the messages
 * transform, instead of appending it to each request. These helpers are the whole of
 * that mechanism outside the transform itself: the reader of the host's input, the
 * unread set, and the key derived from it.
 */
import { createHash } from "node:crypto";
import type { JobUnread } from "./notice.js";

/** What OpenCode's notice writer accepts (CP-ctx-065 H2). */
export interface NoticeStoreRequest { producer: string; key: string; text: string; kind?: "event" | "context" }

/** The fields ISC reads from the transform input. */
export interface TransformInputView {
  /** True only for `notices.requestOnly === "refuse"`; anything else keeps the request-only path. */
  refuse: boolean;
  sessionID: unknown;
  /** The host's notice writer, unvalidated: calling a missing one throws, which the transform logs. */
  store: unknown;
}

/**
 * The single place that names the host's transform-input fields (CP-ctx-065 H4).
 *
 * Typed structurally because ISC's type dependency, the npm `@opencode-ai/plugin`,
 * does not carry these fork fields. `{}` from an older host, a missing field, or any
 * value other than exactly `"refuse"` reads as not refusing.
 */
export function readTransformInput(input: unknown): TransformInputView {
  const i = input as { sessionID?: unknown; notices?: { requestOnly?: unknown; store?: unknown } } | null | undefined;
  return { refuse: i?.notices?.requestOnly === "refuse", sessionID: i?.sessionID, store: i?.notices?.store };
}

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
  for (const j of jobs) if (j.queueLine) set.add(`${j.canonical}#${j.queueLine.kind}:${j.queueLine.claim}`);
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
 * V2 optionally prefixes a non-empty compaction boundary and LF; v1 stays byte-identical.
 */
export function noticeKey(unread: Set<string>, boundary = ""): string {
  return `unread:${createHash("sha256").update((boundary ? boundary + "\n" : "") + [...unread].sort().join("\n")).digest("hex")}`;
}
