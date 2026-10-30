/**
 * ISC record model — SPEC-ISC v0.5 §5.1 (event records) and §5.2 (lexical rules).
 *
 * Shape validity is INTRINSIC to a record: required fields, types, lexical forms
 * and cross-field sequence bounds. It never consults configuration (§5.2), which
 * is why nothing in this file imports config. That is what makes replay of an
 * accepted record stable across configuration changes (AC30).
 */

export type Kind = "job_open" | "join" | "message" | "read" | "dismiss" | "leave" | "job_close" | "reopen" | "claim" | "wait" | "start" | "release";

export const KINDS: readonly Kind[] = ["job_open", "join", "message", "read", "dismiss", "leave", "job_close", "reopen", "claim", "wait", "start", "release"];
export const CLAIM_CLASSES = ["gpu", "timing", "memory", "disk", "load"] as const;
export type ClaimClass = typeof CLAIM_CLASSES[number];
export const hostExitReason = (pid: number, started: boolean): string =>
  `host process ${pid} exited${started ? " while running; check for leftover load" : ""}`;
export const idleReleaseReason = (session: string, ts: string): string =>
  `idle release: session ${session} idle since ${ts} per Interlink; check for leftover load`;
export function isIdleRelease(reason: string | undefined, session: string): boolean {
  const ts = reason?.slice(`idle release: session ${session} idle since `.length, -" per Interlink; check for leftover load".length);
  return !!ts && isValidTs(ts) && reason === idleReleaseReason(session, ts);
}

/** One event record. Kind-specific fields are optional here; `validateShape` enforces the §5.1 tables. */
export interface IscEvent {
  seq: number;
  kind: Kind;
  ts: string;
  by: string;
  title?: string;
  groups?: string[];
  start_at?: number;
  group?: string;
  tag?: string;
  subject?: string;
  body?: string;
  to?: string[];
  through?: number;
  reason?: string;
  note?: string;
  class?: ClaimClass;
  eta?: number;
  director?: string;
  host_pid?: number;
  claim?: number;
  pid?: number;
}

/** Common envelope fields, in stored order. */
const COMMON = ["seq", "kind", "ts", "by"] as const;

/**
 * Kind-specific fields a conforming writer may store, in the order §5.1 lists them.
 * A known field absent from a kind's list is PROHIBITED on that kind (§5.1) and makes
 * the record malformed. A field outside the whole vocabulary is UNKNOWN: warn and
 * ignore it (§5.2), which is a different rule with a different outcome.
 */
const KIND_FIELDS: Record<Kind, readonly string[]> = {
  job_open: ["title"],
  join: ["groups", "start_at"],
  message: ["group", "tag", "subject", "body", "to"],
  read: ["through"],
  dismiss: ["through", "reason"],
  leave: [],
  job_close: ["note"],
  reopen: ["reason"],
  claim: ["class", "eta", "note", "director", "host_pid"],
  wait: ["claim", "pid"],
  start: ["claim"],
  release: ["claim", "reason"],
};

/** Fields that must be present on a stored record. `defaulted` fields (§5.1) are always stored. */
const KIND_REQUIRED: Record<Kind, readonly string[]> = {
  job_open: [],
  join: ["groups", "start_at"],
  message: ["group", "tag", "body"],
  read: ["through"],
  dismiss: ["through"],
  leave: [],
  job_close: [],
  reopen: ["reason"],
  claim: ["class", "eta", "note"],
  wait: ["claim", "pid"],
  start: ["claim"],
  release: ["claim"],
};

const VOCABULARY = new Set<string>([...COMMON, ...Object.values(KIND_FIELDS).flat()]);

// ---------------------------------------------------------------------------
// Lexical grammars (§5.2). Identity patterns are byte-identical to §6.4's schema.
// ---------------------------------------------------------------------------

export const RE_JOB_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const RE_RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const RE_PROJECT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
export const RE_SESSION = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/;
export const RE_UUID =
  /^[A-Za-z][A-Za-z0-9._-]{0,63}@[A-Za-z0-9_][A-Za-z0-9._-]{0,127}:[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/;
export const RE_TS =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}(?:[+-](?:0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)$/;

export function isValidJobId(s: string): boolean {
  return RE_JOB_ID.test(s) && !RE_RESERVED_DEVICE.test(s);
}

/**
 * Full event-timestamp validity: the §5.1 lexical grammar PLUS semantic calendar
 * validity, so `2026-02-30` is rejected even though it matches the pattern.
 *
 * §6.4 lists "semantic calendar validity" among the relations the runtime enforces
 * beyond the schema, and — unlike the neighbouring entries it explicitly scopes to
 * "new command input" — leaves it unqualified. Since §6.4's event definitions also
 * govern `--json` OUTPUT, a replay that admitted an impossible date would emit
 * schema-conforming but semantically invalid output, and would push a `Date.parse`
 * NaN into `--since`, last-activity ordering and archive dormancy. Rejecting at the
 * shape boundary contains that damage, which is what tolerant reading is for.
 *
 * Years are proleptic Gregorian; year 0000 is divisible by 400 and therefore a leap year.
 */
export function isValidTs(ts: string): boolean {
  if (!RE_TS.test(ts)) return false;
  const y = Number(ts.slice(0, 4));
  const m = Number(ts.slice(5, 7));
  const d = Number(ts.slice(8, 10));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= (daysInMonth[m - 1] as number);
}
export const isValidProject = (s: string): boolean => RE_PROJECT.test(s);
export const isValidUuid = (s: string): boolean => RE_UUID.test(s);
export const isValidSession = (s: string): boolean => RE_SESSION.test(s);

/**
 * The component grammars prohibit `@` and `:`, so a valid UUID has exactly one of
 * each and the split is unambiguous (§5.2). Callers must validate first.
 */
export const sessionOf = (uuid: string): string => uuid.slice(uuid.indexOf(":") + 1);
export const agentOf = (uuid: string): string => uuid.slice(0, uuid.indexOf("@"));

/** Unicode CODE POINTS — never UTF-16 code units, grapheme clusters, or bytes (§5.2). */
export function cpLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Truncate to at most `max` code points without splitting a surrogate pair. */
export function cpSlice(s: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    if (n >= max) break;
    out += ch;
    n++;
  }
  return out;
}

export const isSafeSeq = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** FIXED record-shape caps, unlike configured admission limits — replay always applies them. */
export function isValidGroupValue(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v === v.trim() && !v.includes(",") && cpLength(v) <= 64;
}

/**
 * §6.4's `storedTag` pattern only excludes ASCII lowercase; the full-Unicode
 * `tag === tag.toUpperCase()` relation is a runtime one. It is enforced at REPLAY, not
 * only at write admission, because §6.4's `message` definition also governs `--json`
 * output — a replay admitting a lowercase tag would emit schema-invalid output.
 */
export function isValidStoredTag(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && cpLength(v) <= 32 && v === v.toUpperCase();
}

export type ShapeResult =
  | { ok: true; event: IscEvent; unknown: string[] }
  | { ok: false; error: string; unknown: string[] };

/**
 * Validate one parsed JSON object against §5.1 after unknown fields are ignored (§5.2).
 *
 * Two constraints here go beyond what §6.4's JSON Schema can express, and both are
 * applied at REPLAY rather than only at write admission, because §6.4's event
 * definitions also govern `--json` output: `tag === tag.toUpperCase()` over the full
 * Unicode value, and semantic calendar validity of `ts` (see `isValidTs`).
 */
export function validateShape(o: Record<string, unknown>): ShapeResult {
  const unknown = Object.keys(o).filter((k) => !VOCABULARY.has(k)).sort();
  const fail = (error: string): ShapeResult => ({ ok: false, error, unknown });

  if (!isSafeSeq(o.seq)) return fail("seq is not a safe integer in 1..Number.MAX_SAFE_INTEGER");
  if (typeof o.kind !== "string" || !KINDS.includes(o.kind as Kind)) return fail("kind is not one of the twelve event kinds");
  const kind = o.kind as Kind;
  if (typeof o.ts !== "string" || !isValidTs(o.ts)) return fail("ts is not a valid event timestamp");
  if (typeof o.by !== "string" || !isValidUuid(o.by)) return fail("by is not a valid ISC UUID");

  const allowed = new Set<string>([...COMMON, ...KIND_FIELDS[kind]]);
  for (const k of Object.keys(o)) {
    if (VOCABULARY.has(k) && !allowed.has(k)) return fail(`field '${k}' is prohibited on kind '${kind}'`);
  }
  for (const k of KIND_REQUIRED[kind]) {
    if (!(k in o)) return fail(`required field '${k}' is missing on kind '${kind}'`);
  }

  if ("title" in o && !(typeof o.title === "string" && o.title.length > 0)) return fail("title must be a nonempty string");
  if ("note" in o && typeof o.note !== "string") return fail("note must be a string");
  if ("subject" in o && typeof o.subject !== "string") return fail("subject must be a string");
  if ("reason" in o && !(typeof o.reason === "string" && o.reason.length > 0)) return fail("reason must be a nonempty string");
  if ("through" in o && !isSafeSeq(o.through)) return fail("through is not a safe positive integer");
  if ("group" in o && !isValidGroupValue(o.group)) return fail("group is not a valid group value");
  if ("tag" in o && !isValidStoredTag(o.tag)) return fail("tag is not a valid stored tag");
  if ("class" in o && !CLAIM_CLASSES.includes(o.class as ClaimClass)) return fail("class is not a whole-machine work category");
  if ("eta" in o && (!isSafeSeq(o.eta) || o.eta > 1440)) return fail("eta must be integer minutes in 1..1440");
  if (kind === "claim" && o.note === "") return fail("claim note must be nonempty");
  if ("director" in o && !(typeof o.director === "string" && (isValidUuid(o.director) || isValidSession(o.director)))) return fail("director is not a full UUID or session ID");
  for (const k of ["host_pid", "claim", "pid"]) {
    if (k in o && !isSafeSeq(o[k])) return fail(`${k} must be a positive safe integer`);
  }

  if ("groups" in o) {
    const g = o.groups;
    if (!Array.isArray(g) || g.length < 1 || g.length > 16) return fail("groups must be an array of 1..16 values");
    if (!g.every(isValidGroupValue)) return fail("groups contains an invalid group value");
    if (new Set(g as string[]).size !== g.length) return fail("groups contains duplicate values");
    if (!(g as string[]).includes("main")) return fail("groups must contain 'main'");
  }
  if ("start_at" in o) {
    if (!isSafeSeq(o.start_at)) return fail("start_at is not a safe positive integer");
    if ((o.start_at as number) > (o.seq as number)) return fail("start_at exceeds this record's seq");
  }
  if (kind === "message" && o.body === "" && !(typeof o.subject === "string" && o.subject.length > 0)) {
    return fail("an empty body requires a present, nonempty subject");
  }
  if ("body" in o && typeof o.body !== "string") return fail("body must be a string");
  if ("to" in o && (!Array.isArray(o.to) || o.to.length < 1 || o.to.length > 16
    || !o.to.every((v) => typeof v === "string" && isValidUuid(v) && sessionOf(v) !== sessionOf(o.by as string))
    || new Set(o.to.map(sessionOf)).size !== o.to.length)) return fail("to must contain 1..16 unique other-session ISC UUIDs");

  return { ok: true, event: pickKnown(o, kind), unknown };
}

/** Project a validated object onto its known fields, in stored order (§5.1). */
function pickKnown(o: Record<string, unknown>, kind: Kind): IscEvent {
  const out: Record<string, unknown> = { seq: o.seq, kind: o.kind, ts: o.ts, by: o.by };
  for (const k of KIND_FIELDS[kind]) if (k in o) out[k] = o[k];
  return out as unknown as IscEvent;
}

/** Compact JSON plus no terminator, in canonical stored field order (§5.1). */
export function serializeEvent(e: IscEvent): string {
  const rec = e as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { seq: e.seq, kind: e.kind, ts: e.ts, by: e.by };
  for (const k of KIND_FIELDS[e.kind]) if (rec[k] !== undefined) out[k] = rec[k];
  return JSON.stringify(out);
}

/** Event time: millisecond resolution with an explicit numeric UTC offset (§5.1). */
export function nowTs(d: Date = new Date()): string {
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
    `${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`
  );
}

/**
 * Parse an event timestamp to an instant.
 *
 * CAUTION: this does NOT reject impossible calendar dates. `Date.parse` ROLLS OVER —
 * `2026-02-30T…` yields March 2 and `2026-04-31T…` yields May 1, not NaN — and
 * `RE_TS` already bars months above 12, so no RE_TS-shaped string ever parses to NaN.
 * `isValidTs` is therefore the sole barrier between an impossible date and a silently
 * wrong instant. Every caller must validate with `isValidTs` before comparing;
 * stored records are already gated by `validateShape`, and `--since` is gated at
 * admission.
 */
export const tsToInstant = (ts: string): number => Date.parse(ts);
