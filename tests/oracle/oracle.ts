import { readFile } from "node:fs/promises";

export type RejectReason = "unparseable" | "shape" | "sequence" | "precondition";

export interface OracleLine {
  line: number;
  parseable: boolean;
  reservedSeq: number | null;
  shapeValid: boolean;
  accepted: boolean;
  reason: RejectReason | null;
  unknownFields: string[];
}

export interface OracleParticipant {
  sessionId: string;
  by: string;
  active: boolean;
  groups: string[];
  firstStartAt: number;
  cursor: number;
  unread: number[];
}

export interface OracleState {
  lines: OracleLine[];
  unterminatedTail: boolean;
  acceptedEvents: Record<string, unknown>[];
  highWater: number;
  status: "open" | "closed" | "none";
  highestMessageSeq: number;
  lastActivityTs: string | null;
  terminal: boolean;
  participants: OracleParticipant[];
}

type EventKind =
  | "job_open"
  | "join"
  | "message"
  | "read"
  | "dismiss"
  | "leave"
  | "job_close";

type JsonObject = Record<string, unknown>;

interface AcceptedMessage {
  seq: number;
  authorSessionId: string;
  group: string;
}

interface MutableParticipant {
  sessionId: string;
  by: string;
  active: boolean;
  groups: string[];
  firstStartAt: number;
  firstJoinSeq: number;
  cursor: number;
}

const KINDS: readonly EventKind[] = [
  "job_open",
  "join",
  "message",
  "read",
  "dismiss",
  "leave",
  "job_close",
];

const COMMON_FIELDS = ["seq", "kind", "ts", "by"] as const;

// Every §5.1 kind table names this same complete field vocabulary. A field in
// this set can be prohibited for a kind; a field outside it is unknown and is
// ignored by tolerant reading.
const TABLE_FIELDS = new Set([
  "seq",
  "kind",
  "ts",
  "by",
  "title",
  "groups",
  "start_at",
  "group",
  "tag",
  "subject",
  "body",
  "through",
  "reason",
  "note",
]);

const KIND_FIELDS: Readonly<Record<EventKind, readonly string[]>> = {
  job_open: ["title"],
  join: ["groups", "start_at"],
  message: ["group", "tag", "subject", "body"],
  read: ["through"],
  dismiss: ["through", "reason"],
  leave: [],
  job_close: ["note"],
};

const PERMITTED_FIELDS: Readonly<Record<EventKind, ReadonlySet<string>>> = {
  job_open: new Set([...COMMON_FIELDS, "title"]),
  join: new Set([...COMMON_FIELDS, "groups", "start_at"]),
  message: new Set([...COMMON_FIELDS, "group", "tag", "subject", "body"]),
  read: new Set([...COMMON_FIELDS, "through"]),
  dismiss: new Set([...COMMON_FIELDS, "through", "reason"]),
  leave: new Set(COMMON_FIELDS),
  job_close: new Set([...COMMON_FIELDS, "note"]),
};

const UUID_PATTERN =
  /^[A-Za-z][A-Za-z0-9._-]{0,63}@[A-Za-z0-9_][A-Za-z0-9._-]{0,127}:[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/;

const TIMESTAMP_PATTERN =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\.(\d{3})([+-])((?:0\d|1[0-3])):([0-5]\d)$|^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\.(\d{3})([+-])14:00$/;

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 1;
}

function isEventKind(value: unknown): value is EventKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

function hasAtMostCodePoints(value: string, maximum: number): boolean {
  let count = 0;
  for (const ignored of value) {
    void ignored;
    count += 1;
    if (count > maximum) return false;
  }
  return true;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;

  // The two regex alternatives put the date captures at 1..3 or 11..13.
  const yearText = match[1] ?? match[11];
  const monthText = match[2] ?? match[12];
  const dayText = match[3] ?? match[13];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    return false;
  }

  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  return day <= daysInMonth(year, month);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function sessionIdOf(uuid: string): string {
  return uuid.slice(uuid.indexOf(":") + 1);
}

function isGroup(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !value.includes(",") &&
    hasAtMostCodePoints(value, 64)
  );
}

function isGroups(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) return false;
  const seen = new Set<string>();
  for (const group of value) {
    if (!isGroup(group) || seen.has(group)) return false;
    seen.add(group);
  }
  return seen.has("main");
}

function hasProhibitedKnownField(record: JsonObject, kind: EventKind): boolean {
  const permitted = PERMITTED_FIELDS[kind];
  for (const field of TABLE_FIELDS) {
    if (!permitted.has(field) && hasOwn(record, field)) return true;
  }
  return false;
}

function commonShapeIsValid(record: JsonObject): boolean {
  return (
    isSafePositiveInteger(record.seq) &&
    isEventKind(record.kind) &&
    isTimestamp(record.ts) &&
    isUuid(record.by)
  );
}

function shapeIsValid(record: JsonObject): boolean {
  if (!commonShapeIsValid(record)) return false;
  const kind = record.kind as EventKind;
  if (hasProhibitedKnownField(record, kind)) return false;

  switch (kind) {
    case "job_open":
      return !hasOwn(record, "title") ||
        (typeof record.title === "string" && record.title.length > 0);

    case "join":
      return (
        isGroups(record.groups) &&
        isSafePositiveInteger(record.start_at) &&
        record.start_at <= (record.seq as number)
      );

    case "message":
      if (
        !isGroup(record.group) ||
        typeof record.tag !== "string" ||
        record.tag.length === 0 ||
        !hasAtMostCodePoints(record.tag, 32) ||
        record.tag !== record.tag.toUpperCase() ||
        typeof record.body !== "string"
      ) {
        return false;
      }
      if (hasOwn(record, "subject") && typeof record.subject !== "string") return false;
      return record.body !== "" ||
        (hasOwn(record, "subject") &&
          typeof record.subject === "string" &&
          record.subject.length > 0);

    case "read":
      return isSafePositiveInteger(record.through);

    case "dismiss":
      return (
        isSafePositiveInteger(record.through) &&
        (!hasOwn(record, "reason") ||
          (typeof record.reason === "string" && record.reason.length > 0))
      );

    case "leave":
      return true;

    case "job_close":
      return !hasOwn(record, "note") || typeof record.note === "string";
  }
}

function unknownFields(record: JsonObject): string[] {
  if (!isEventKind(record.kind)) return [];
  return Object.keys(record)
    .filter((field) => !TABLE_FIELDS.has(field))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function normalize(record: JsonObject, kind: EventKind): JsonObject {
  const normalized: JsonObject = {};
  for (const field of COMMON_FIELDS) {
    if (hasOwn(record, field)) normalized[field] = record[field];
  }
  for (const field of KIND_FIELDS[kind]) {
    if (hasOwn(record, field)) normalized[field] = record[field];
  }
  return normalized;
}

function unreadFor(
  participant: MutableParticipant,
  messages: readonly AcceptedMessage[],
): number[] {
  const groups = new Set(participant.groups);
  const unread: number[] = [];
  for (const message of messages) {
    if (
      message.seq > participant.cursor &&
      groups.has(message.group) &&
      message.authorSessionId !== participant.sessionId
    ) {
      unread.push(message.seq);
    }
  }
  return unread;
}

function splitCompleteLines(rawText: string): string[] {
  const complete: string[] = [];
  let start = 0;
  for (let index = 0; index < rawText.length; index += 1) {
    if (rawText.charCodeAt(index) === 10) {
      complete.push(rawText.slice(start, index));
      start = index + 1;
    }
  }
  return complete;
}

export function replayOracle(rawText: string): OracleState {
  const physicalLines = splitCompleteLines(rawText);
  const lines: OracleLine[] = [];
  const acceptedEvents: JsonObject[] = [];
  const messages: AcceptedMessage[] = [];
  const participantsBySession = new Map<string, MutableParticipant>();

  let highWater = 0;
  let status: "open" | "closed" | "none" = "none";
  let highestMessageSeq = 0;
  let lastActivityTs: string | null = null;

  for (let index = 0; index < physicalLines.length; index += 1) {
    const text = physicalLines[index];
    let parsed: unknown;
    let parseable = false;

    try {
      parsed = JSON.parse(text ?? "");
      parseable = isJsonObject(parsed);
    } catch {
      parsed = undefined;
    }

    if (!parseable || !isJsonObject(parsed)) {
      lines.push({
        line: index + 1,
        parseable: false,
        reservedSeq: null,
        shapeValid: false,
        accepted: false,
        reason: "unparseable",
        unknownFields: [],
      });
      continue;
    }

    const record = parsed;
    const priorHighWater = highWater;
    const reservedSeq = isSafePositiveInteger(record.seq) ? record.seq : null;
    if (reservedSeq !== null && reservedSeq > highWater) highWater = reservedSeq;

    const recordUnknownFields = unknownFields(record);
    const validShape = shapeIsValid(record);
    if (!validShape) {
      lines.push({
        line: index + 1,
        parseable: true,
        reservedSeq,
        shapeValid: false,
        accepted: false,
        reason: "shape",
        unknownFields: recordUnknownFields,
      });
      continue;
    }

    const seq = record.seq as number;
    const kind = record.kind as EventKind;
    const by = record.by as string;
    const sessionId = sessionIdOf(by);

    if (seq <= priorHighWater) {
      lines.push({
        line: index + 1,
        parseable: true,
        reservedSeq,
        shapeValid: true,
        accepted: false,
        reason: "sequence",
        unknownFields: recordUnknownFields,
      });
      continue;
    }

    const participant = participantsBySession.get(sessionId);
    let preconditionMet = false;

    switch (kind) {
      case "job_open":
        preconditionMet = status === "none";
        break;

      case "join":
        preconditionMet = status === "open";
        break;

      case "message":
        preconditionMet = status === "open" && participant?.active === true;
        break;

      case "read": {
        if (participant?.active === true) {
          const unread = unreadFor(participant, messages);
          const highestUnread = unread.length === 0 ? null : unread[unread.length - 1];
          preconditionMet = highestUnread !== undefined &&
            highestUnread !== null &&
            record.through === highestUnread;
        }
        break;
      }

      case "dismiss":
        preconditionMet = participant?.active === true &&
          (record.through as number) > participant.cursor &&
          (record.through as number) <= priorHighWater;
        break;

      case "leave":
        preconditionMet = participant?.active === true;
        break;

      case "job_close":
        preconditionMet = status === "open" && participant?.active === true;
        break;
    }

    if (!preconditionMet) {
      lines.push({
        line: index + 1,
        parseable: true,
        reservedSeq,
        shapeValid: true,
        accepted: false,
        reason: "precondition",
        unknownFields: recordUnknownFields,
      });
      continue;
    }

    const normalized = normalize(record, kind);
    acceptedEvents.push(normalized);
    lastActivityTs = record.ts as string;

    switch (kind) {
      case "job_open":
        status = "open";
        break;

      case "join": {
        const existing = participantsBySession.get(sessionId);
        if (existing === undefined) {
          participantsBySession.set(sessionId, {
            sessionId,
            by,
            active: true,
            groups: [...(record.groups as string[])],
            firstStartAt: record.start_at as number,
            firstJoinSeq: seq,
            cursor: (record.start_at as number) - 1,
          });
        } else {
          existing.by = by;
          existing.active = true;
          existing.groups = [...(record.groups as string[])];
        }
        break;
      }

      case "message":
        messages.push({
          seq,
          authorSessionId: sessionId,
          group: record.group as string,
        });
        highestMessageSeq = seq;
        break;

      case "read":
      case "dismiss": {
        const activeParticipant = participantsBySession.get(sessionId);
        if (activeParticipant !== undefined) {
          activeParticipant.cursor = Math.max(
            activeParticipant.cursor,
            record.through as number,
          );
        }
        break;
      }

      case "leave": {
        const leavingParticipant = participantsBySession.get(sessionId);
        if (leavingParticipant !== undefined) leavingParticipant.active = false;
        break;
      }

      case "job_close":
        status = "closed";
        break;
    }

    lines.push({
      line: index + 1,
      parseable: true,
      reservedSeq,
      shapeValid: true,
      accepted: true,
      reason: null,
      unknownFields: recordUnknownFields,
    });
  }

  const participants = [...participantsBySession.values()]
    .sort((left, right) => left.firstJoinSeq - right.firstJoinSeq)
    .map<OracleParticipant>((participant) => ({
      sessionId: participant.sessionId,
      by: participant.by,
      active: participant.active,
      groups: [...participant.groups],
      firstStartAt: participant.firstStartAt,
      cursor: participant.cursor,
      unread: unreadFor(participant, messages),
    }));

  const terminal = status === "closed" &&
    participants
      .filter((participant) => participant.active)
      .every((participant) => participant.unread.length === 0);

  return {
    lines,
    unterminatedTail: rawText.length > 0 && !rawText.endsWith("\n"),
    acceptedEvents,
    highWater,
    status,
    highestMessageSeq,
    lastActivityTs,
    terminal,
    participants,
  };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (path === undefined) {
    process.exitCode = 1;
  } else {
    try {
      const rawText = await readFile(path, "utf8");
      process.stdout.write(`${JSON.stringify(replayOracle(rawText), null, 2)}\n`);
    } catch {
      // Standalone mode deliberately stays silent on stderr.
      process.exitCode = 1;
    }
  }
}
