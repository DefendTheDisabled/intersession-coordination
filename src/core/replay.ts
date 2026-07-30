/**
 * ISC tolerant reading, replay, and derived state — SPEC-ISC v0.5 §5.2, §5.4, §7.3.
 *
 * "One log, all event-derived job state" (§2.4). Every roster, cursor, unread,
 * status, terminality and activity value in ISC is computed here by scanning
 * `events.jsonl` in physical file order. Nothing else is authoritative and nothing
 * here consults configuration (AC30).
 */
import { readFile } from "node:fs/promises";
import {
  type IscEvent,
  isSafeSeq,
  sessionOf,
  validateShape,
} from "./model.js";

export interface ReplayWarning {
  /** 1-based physical file line. */
  line: number;
  seq: number | null;
  message: string;
}

export interface Participant {
  sessionId: string;
  /** Identity from this session's LATEST accepted join (§5.4 Roster). */
  by: string;
  active: boolean;
  /** Subscriptions from the LATEST accepted join; always contains `main`. */
  groups: string[];
  firstJoinSeq: number;
  /** Immutable `start_at` from the FIRST accepted join (§5.4 Roster). */
  firstStartAt: number;
  cursor: number;
}

export interface JobState {
  /** Accepted records in physical order, which is also strictly ascending by seq. */
  events: IscEvent[];
  messages: IscEvent[];
  /** Ascending by first accepted join sequence (§6.3.8). */
  participants: Participant[];
  bySession: Map<string, Participant>;
  opened: boolean;
  openRecord: IscEvent | null;
  closed: boolean;
  /** Sequence of the first accepted `job_close`; 0 when open. */
  closeSeq: number;
  /** Highest reserved safe positive seq in the file; 0 when none (§5.4). */
  highWater: number;
  highestMessageSeq: number;
  lastActivityTs: string | null;
  /** True when the raw text is nonempty and does not end with `\n` (§7.2). */
  unterminatedTail: boolean;
  warnings: ReplayWarning[];
}

/** `Unread(P)` — messages above P's cursor, in P's groups, authored by another session (§5.4). */
export function unreadFor(state: JobState, p: Participant): IscEvent[] {
  return state.messages.filter(
    (m) => m.seq > p.cursor && p.groups.includes(m.group as string) && sessionOf(m.by) !== p.sessionId,
  );
}

/**
 * Terminal state (§5.4): closed AND `Unread(P)` empty for every ACTIVE participant.
 * Both conjuncts are required — an open job is never terminal regardless of roster,
 * while an empty active roster satisfies only the universal condition vacuously.
 */
export function isTerminal(state: JobState): boolean {
  if (!state.closed) return false;
  return state.participants.every((p) => !p.active || unreadFor(state, p).length === 0);
}

/**
 * Split into complete newline-terminated lines; an unterminated remainder is never
 * parsed (§7.3).
 *
 * Bytes are split on the 0x0A boundary and each line is decoded with a FATAL UTF-8
 * decoder. §5.1 requires records to be UTF-8, and a replacement-decoding read would
 * silently rewrite an invalid byte to U+FFFD and then accept the altered record —
 * exactly the corruption tolerant reading exists to expose. A line that is not valid
 * UTF-8 is surfaced as undecodable and skipped like any other malformed line.
 */
const LF_BYTE = 0x0a;
const FATAL = new TextDecoder("utf-8", { fatal: true });

function splitComplete(raw: string | Buffer): { lines: (string | null)[]; unterminated: boolean } {
  const lines: (string | null)[] = [];
  if (typeof raw === "string") {
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "\n") { lines.push(raw.slice(start, i)); start = i + 1; }
    }
    return { lines, unterminated: start < raw.length };
  }
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === LF_BYTE) {
      const slice = raw.subarray(start, i);
      let text: string | null;
      try { text = FATAL.decode(slice); } catch { text = null; }
      lines.push(text);
      start = i + 1;
    }
  }
  return { lines, unterminated: start < raw.length };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Deterministic replay of a raw log (§5.2). Total over arbitrary input: never throws,
 * and a damaged region never prevents intact records elsewhere from being read.
 */
export function replay(raw: string | Buffer): JobState {
  const { lines, unterminated } = splitComplete(raw);
  const st: JobState = {
    events: [], messages: [], participants: [], bySession: new Map(),
    opened: false, openRecord: null, closed: false, closeSeq: 0,
    highWater: 0, highestMessageSeq: 0, lastActivityTs: null,
    unterminatedTail: unterminated, warnings: [],
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const warn = (seq: number | null, message: string) => st.warnings.push({ line: lineNo, seq, message });

    const text = lines[i];
    if (text == null) {
      warn(null, "skipped: line is not valid UTF-8");
      continue;
    }
    const obj = parseObject(text);
    if (!obj) {
      warn(null, "skipped: not a parseable JSON object");
      continue;
    }

    // Sequence reservation is INDEPENDENT of validity, and the FIRST physical
    // occurrence reserves a duplicate — so every later record at that sequence is
    // invalid and there is no tie (§5.2).
    const priorReserved = st.highWater;
    if (isSafeSeq(obj.seq)) st.highWater = Math.max(st.highWater, obj.seq);

    const shape = validateShape(obj);
    if (!shape.ok) {
      warn(isSafeSeq(obj.seq) ? obj.seq : null, `skipped: ${shape.error}`);
      continue;
    }
    const e = shape.event;

    if (e.seq <= priorReserved) {
      warn(e.seq, `skipped: seq ${e.seq} does not exceed the highest earlier reserved sequence ${priorReserved}`);
      continue;
    }

    const reason = precondition(st, e, priorReserved);
    if (reason) {
      warn(e.seq, `skipped: ${reason}`);
      continue;
    }

    if (shape.unknown.length > 0) warn(e.seq, `unknown field(s) ignored: ${shape.unknown.join(", ")}`);
    apply(st, e);
  }

  // §7.3: an unterminated final line is skipped with ONE stderr warning. It is never
  // parsed and reserves nothing, but readers must still be told it is there.
  if (unterminated) {
    st.warnings.push({
      line: lines.length + 1,
      seq: null,
      message: "skipped: final line is not newline-terminated and is therefore incomplete",
    });
  }

  return st;
}

/** Stateful replay preconditions (§5.2). Returns a rejection reason, or null to accept. */
function precondition(st: JobState, e: IscEvent, priorReserved: number): string | null {
  const sess = sessionOf(e.by);
  const p = st.bySession.get(sess);
  const active = p !== undefined && p.active;

  if (e.kind === "job_open") return st.opened ? "a job_open was already accepted" : null;
  if (!st.opened) return "event precedes the accepted job_open";

  switch (e.kind) {
    case "join":
      return st.closed ? "the job is closed" : null;
    case "message":
      if (st.closed) return "the job is closed";
      return active ? null : "author is not an active participant";
    case "read": {
      if (!active) return "author is not an active participant";
      const u = unreadFor(st, p as Participant);
      const highest = u.length > 0 ? (u[u.length - 1] as IscEvent).seq : 0;
      if (highest === 0) return "no unread message exists for this participant";
      if (e.through !== highest) return `through ${e.through} is not the highest then-current unread message ${highest}`;
      return null;
    }
    case "dismiss": {
      if (!active) return "author is not an active participant";
      const cur = (p as Participant).cursor;
      if ((e.through as number) <= cur) return `through ${e.through} is not above the prior cursor ${cur}`;
      if ((e.through as number) > priorReserved) return `through ${e.through} exceeds the preceding event high-water mark ${priorReserved}`;
      return null;
    }
    case "leave":
      return active ? null : "author is not an active participant";
    case "job_close":
      if (st.closed) return "the job is already closed";
      return active ? null : "author is not an active participant";
  }
  return null;
}

/** Fold an accepted record into derived state (§5.4). */
function apply(st: JobState, e: IscEvent): void {
  st.events.push(e);
  st.lastActivityTs = e.ts;
  const sess = sessionOf(e.by);

  switch (e.kind) {
    case "job_open":
      st.opened = true;
      st.openRecord = e;
      break;
    case "join": {
      const existing = st.bySession.get(sess);
      if (existing) {
        // A repeat join replaces additional groups and reactivates, but never
        // changes the effective first `start_at` or the cursor (§5.4, §6.3.2).
        existing.active = true;
        existing.by = e.by;
        existing.groups = [...(e.groups as string[])];
      } else {
        const p: Participant = {
          sessionId: sess, by: e.by, active: true, groups: [...(e.groups as string[])],
          firstJoinSeq: e.seq, firstStartAt: e.start_at as number, cursor: (e.start_at as number) - 1,
        };
        st.bySession.set(sess, p);
        st.participants.push(p);
      }
      break;
    }
    case "message":
      st.messages.push(e);
      st.highestMessageSeq = e.seq;
      break;
    case "read":
    case "dismiss": {
      const p = st.bySession.get(sess);
      if (p) p.cursor = Math.max(p.cursor, e.through as number);
      break;
    }
    case "leave": {
      const p = st.bySession.get(sess);
      if (p) p.active = false;
      break;
    }
    case "job_close":
      st.closed = true;
      st.closeSeq = e.seq;
      break;
  }
}

/**
 * Read and replay a log file. A missing file replays as empty rather than throwing,
 * so callers distinguish "absent" through their own existence checks and a reader
 * never aborts solely because of an interrupted final append (§7.3).
 */
export async function replayFile(path: string): Promise<JobState> {
  let raw: Buffer;
  try {
    // Read BYTES so the fatal UTF-8 decode in splitComplete applies; a replacement
    // decode here would silently launder invalid bytes into accepted records.
    raw = await readFile(path);
  } catch {
    return replay("");
  }
  return replay(raw);
}
