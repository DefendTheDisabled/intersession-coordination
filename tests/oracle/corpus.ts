export interface CorpusCase {
  name: string;
  text: string;
}

type EventObject = Record<string, unknown>;

const A = "Writer-Second@alpha:ses_oracle_a";
const B = "Worker-First@beta:ses_oracle_b";
const C = "Writer-Second@alpha:ses_oracle_c";
const D = "Reader-Second@gamma:ses_oracle_d";
const TS = "2026-07-30T12:00:00.000-06:00";

function jobOpen(seq = 1, extra: EventObject = {}): EventObject {
  return { seq, kind: "job_open", ts: TS, by: A, ...extra };
}

function join(
  seq: number,
  by = A,
  groups: string[] = ["main"],
  startAt = 1,
  extra: EventObject = {},
): EventObject {
  return {
    seq,
    kind: "join",
    ts: TS,
    by,
    groups,
    start_at: startAt,
    ...extra,
  };
}

function message(
  seq: number,
  by = A,
  group = "main",
  body = "coordination update",
  extra: EventObject = {},
): EventObject {
  return {
    seq,
    kind: "message",
    ts: TS,
    by,
    group,
    tag: "STATUS",
    body,
    ...extra,
  };
}

function readEvent(
  seq: number,
  by: string,
  through: number,
  extra: EventObject = {},
): EventObject {
  return { seq, kind: "read", ts: TS, by, through, ...extra };
}

function dismiss(
  seq: number,
  by: string,
  through: number,
  extra: EventObject = {},
): EventObject {
  return { seq, kind: "dismiss", ts: TS, by, through, ...extra };
}

function leave(seq: number, by: string, extra: EventObject = {}): EventObject {
  return { seq, kind: "leave", ts: TS, by, ...extra };
}

function jobClose(seq: number, by = A, extra: EventObject = {}): EventObject {
  return { seq, kind: "job_close", ts: TS, by, ...extra };
}

function without(record: EventObject, field: string): EventObject {
  const copy = { ...record };
  delete copy[field];
  return copy;
}

function encode(value: unknown): string {
  return JSON.stringify(value);
}

function log(...records: unknown[]): string {
  return `${records.map(encode).join("\n")}\n`;
}

function rawLines(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

export function generateCorpus(): CorpusCase[] {
  const cases: CorpusCase[] = [];
  const add = (name: string, text: string): void => {
    cases.push({ name, text });
  };

  // Baselines and physical-line handling.
  add("empty file", "");
  add("whitespace-only unterminated tail", "   \t\r");
  add("whitespace-only complete line", "   \t\r\n");
  add("single job_open", log(jobOpen()));
  add(
    "complete minimal valid lifecycle",
    log(
      jobOpen(),
      join(2, A),
      join(3, B, ["main"], 3),
      message(4, A),
      readEvent(5, B, 4),
      jobClose(6, A),
    ),
  );
  add("torn tail truncated mid-JSON", `${encode(jobOpen())}\n{"seq":2,"kind":"join"`);
  add("torn tail complete parseable object without LF", encode(jobOpen()));
  add("complete final garbage line with LF", rawLines(encode(jobOpen()), "not-json"));
  add(
    "CRLF records are complete JSON lines",
    `${encode(jobOpen())}\r\n${encode(join(2, A))}\r\n`,
  );
  add(
    "blank complete line in middle does not hide later record",
    rawLines(encode(jobOpen()), "", encode(join(2, A))),
  );
  add(
    "malformed non-final line followed by valid line",
    rawLines(encode(jobOpen()), "{broken", encode(join(2, A))),
  );
  add(
    "JSON primitive non-final line followed by valid line",
    rawLines(encode(jobOpen()), "17", encode(join(2, A))),
  );
  add("JSON null is not a parseable object", log(null));
  add("JSON array is not a parseable object", log([jobOpen()]));
  add("UTF-8 BOM-like code point before JSON", `\uFEFF${encode(jobOpen())}\n`);

  // Sequence reservation and ordering.
  add(
    "duplicate seq physically first record valid",
    log(jobOpen(), join(2, A), message(3, A), message(3, A, "main", "duplicate")),
  );
  add(
    "duplicate seq physically first record shape-invalid",
    log(jobOpen(), without(join(2, A), "groups"), join(2, A)),
  );
  add("out-of-order seq after valid high record", log(jobOpen(5), join(4, A)));
  add(
    "out-of-order seq after malformed reservation",
    log({ seq: 10, kind: "unknown", ts: TS, by: A }, jobOpen(9)),
  );
  add("seq zero is shape-invalid and unreserved", log(jobOpen(0)));
  add("seq negative is shape-invalid and unreserved", log(jobOpen(-1)));
  add("seq fractional is shape-invalid and unreserved", log(jobOpen(1.5)));
  add("seq string is shape-invalid and unreserved", log(jobOpen(1, { seq: "1" })));
  add(
    "seq above Number.MAX_SAFE_INTEGER is shape-invalid",
    log(jobOpen(1, { seq: Number.MAX_SAFE_INTEGER + 1 })),
  );
  add(
    "seq exactly Number.MAX_SAFE_INTEGER is accepted",
    log(jobOpen(Number.MAX_SAFE_INTEGER)),
  );
  add(
    "safe seq on wrong-kind object reserves high-water",
    log({ seq: 50, kind: "eighth_kind", ts: TS, by: A }, jobOpen(51)),
  );
  add(
    "object without seq reserves nothing and later seq one accepts",
    log({ kind: "job_open", ts: TS, by: A }, jobOpen()),
  );
  add(
    "duplicate JSON member names use JSON.parse last value",
    `{"seq":99,"seq":1,"kind":"job_open","ts":"${TS}","by":"${A}"}\n`,
  );
  add(
    "shape-invalid MAX_SAFE reservation blocks all lower later records",
    log(
      { seq: Number.MAX_SAFE_INTEGER, kind: "join", ts: TS, by: A },
      jobOpen(Number.MAX_SAFE_INTEGER - 1),
    ),
  );

  // One prohibited known field for every event kind.
  add("prohibited field job_open body", log(jobOpen(1, { body: "no" })));
  add(
    "prohibited field join title",
    log(jobOpen(), join(2, A, ["main"], 1, { title: "no" })),
  );
  add(
    "prohibited field message groups",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { groups: ["main"] })),
  );
  add(
    "prohibited field read body",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, B),
      readEvent(5, A, 4, { body: "no" }),
    ),
  );
  add(
    "prohibited field dismiss tag",
    log(jobOpen(), join(2, A), dismiss(3, A, 2, { tag: "NO" })),
  );
  add(
    "prohibited field leave note",
    log(jobOpen(), join(2, A), leave(3, A, { note: "no" })),
  );
  add(
    "prohibited field job_close reason",
    log(jobOpen(), join(2, A), jobClose(3, A, { reason: "no" })),
  );

  // Unknown fields are ignored, reported, and omitted from normalized events.
  add(
    "unknown fields on job_open accepted and sorted",
    log(jobOpen(1, { zebra: 1, alpha: { nested: true } })),
  );
  add(
    "unknown non-ASCII field names use deterministic ordering",
    log(jobOpen(1, { "éclair": 1, "Ωmega": 2, apple: 3 })),
  );
  add(
    "unknown field on join accepted",
    log(jobOpen(), join(2, A, ["main"], 1, { extension_join: true })),
  );
  add(
    "unknown field on message accepted",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { extension_message: 7 })),
  );
  add(
    "unknown field on read accepted",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, B),
      readEvent(5, A, 4, { extension_read: [1, 2] }),
    ),
  );
  add(
    "unknown field on dismiss accepted",
    log(jobOpen(), join(2, A), dismiss(3, A, 2, { extension_dismiss: null })),
  );
  add(
    "unknown field on leave accepted",
    log(jobOpen(), join(2, A), leave(3, A, { extension_leave: "kept out" })),
  );
  add(
    "unknown field on job_close accepted",
    log(jobOpen(), join(2, A), jobClose(3, A, { extension_close: false })),
  );

  // Stateful replay preconditions.
  add("event before job_open", log(join(1, A, ["main"], 1)));
  add("second job_open", log(jobOpen(), jobOpen(2)));
  add(
    "second job_close",
    log(jobOpen(), join(2, A), jobClose(3, A), jobClose(4, A)),
  );
  add(
    "message after close",
    log(jobOpen(), join(2, A), jobClose(3, A), message(4, A)),
  );
  add(
    "join after close",
    log(jobOpen(), join(2, A), jobClose(3, A), join(4, B, ["main"], 4)),
  );
  add("leave before any join", log(jobOpen(), leave(2, A)));
  add(
    "read through not highest current unread",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, B),
      message(5, B),
      readEvent(6, A, 4),
    ),
  );
  add(
    "read through above preceding high-water and unread",
    log(jobOpen(), join(2, A), readEvent(3, A, 99)),
  );
  add("read with no unread", log(jobOpen(), join(2, A), readEvent(3, A, 2)));
  add(
    "dismiss equal to prior cursor is replay-invalid",
    log(jobOpen(), join(2, A, ["main"], 2), dismiss(3, A, 1)),
  );
  add(
    "dismiss below prior cursor",
    log(jobOpen(), join(2, A), dismiss(3, A, 2), dismiss(4, A, 1)),
  );
  add(
    "dismiss above preceding event high-water",
    log(jobOpen(), join(2, A), dismiss(3, A, 3)),
  );
  add(
    "dismiss may advance through malformed reserved high-water",
    log(
      jobOpen(),
      join(2, A),
      { seq: 10, kind: "message", ts: TS, by: A, body: "missing group and tag" },
      dismiss(11, A, 10),
    ),
  );
  add(
    "message by departed session",
    log(jobOpen(), join(2, A), leave(3, A), message(4, A)),
  );
  add(
    "read by departed session",
    log(jobOpen(), join(2, A), leave(3, A), readEvent(4, A, 2)),
  );
  add(
    "dismiss by departed session",
    log(jobOpen(), join(2, A), leave(3, A), dismiss(4, A, 3)),
  );
  add(
    "second leave while departed",
    log(jobOpen(), join(2, A), leave(3, A), leave(4, A)),
  );
  add("job_close by unjoined identity", log(jobOpen(), jobClose(2, B)));

  // Membership identity, reactivation, and ordering.
  add(
    "repeat join differing stored start_at remains valid",
    log(jobOpen(), join(2, A, ["main"], 1), join(3, A, ["main"], 3)),
  );
  add(
    "repeat join changes groups and latest full identity",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"], 1),
      join(3, "Worker-Next@renamed:ses_oracle_a", ["main", "review"], 2),
    ),
  );
  add(
    "leave then join then leave",
    log(jobOpen(), join(2, A), leave(3, A), join(4, A, ["main", "ops"], 4), leave(5, A)),
  );
  add(
    "multiple sessions ordered by first join seq",
    log(jobOpen(), join(2, D), join(3, A), join(4, B), join(5, C)),
  );
  add(
    "same agent name different session IDs",
    log(jobOpen(), join(2, A), join(3, C), message(4, A), message(5, C)),
  );
  add(
    "stale full UUID same active session still compares by session ID",
    log(
      jobOpen(),
      join(2, A),
      join(3, "Worker-Next@renamed:ses_oracle_a", ["main"], 1),
      message(4, A),
    ),
  );

  // Groups, cursors, start positions, and unread derivation.
  add(
    "subscribed versus unsubscribed group traffic",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"]),
      join(3, B, ["main", "ops"], 1),
      join(4, C, ["main"], 1),
      message(5, A, "ops"),
    ),
  );
  add(
    "self-authored messages excluded from unread",
    log(jobOpen(), join(2, A), message(3, A), message(4, A)),
  );
  add(
    "start_at one exposes subscribed history",
    log(jobOpen(), join(2, A), message(3, A), join(4, B, ["main"], 1)),
  );
  add(
    "start_at mid-log establishes cursor start minus one",
    log(
      jobOpen(),
      join(2, A),
      message(3, A, "main", "older one"),
      message(4, A, "main", "older two"),
      join(5, B, ["main"], 4),
      message(6, A, "main", "newer"),
    ),
  );
  add(
    "start_at own join seq excludes all prior messages",
    log(jobOpen(), join(2, A), message(3, A), join(4, B, ["main"], 4), message(5, A)),
  );
  add(
    "read may end below high-water when higher messages are unsubscribed",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"]),
      join(3, B, ["main"], 1),
      message(4, A, "main", "owed"),
      message(5, A, "ops", "not subscribed"),
      readEvent(6, B, 4),
    ),
  );
  add(
    "dismiss can advance over non-message and unsubscribed records",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, A, "main", "owed"),
      dismiss(5, B, 4),
    ),
  );
  add(
    "message after dismiss becomes newly unread",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      dismiss(4, B, 3),
      message(5, A),
    ),
  );
  add(
    "repeat join does not rewind advanced cursor",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"]),
      join(3, B, ["main"], 1),
      message(4, A, "ops", "hidden at first"),
      dismiss(5, B, 4),
      join(6, B, ["main", "ops"], 1),
    ),
  );
  add(
    "departed participant retains derived unread",
    log(jobOpen(), join(2, A), join(3, B), leave(4, B), message(5, A)),
  );
  add(
    "latest join groups govern old above-cursor messages",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"]),
      join(3, B, ["main"], 1),
      message(4, A, "ops"),
      join(5, B, ["main", "ops"], 1),
    ),
  );

  // Terminality boundaries.
  add(
    "closed active participant still owed a message",
    log(jobOpen(), join(2, A), join(3, B), message(4, A), jobClose(5, A)),
  );
  add(
    "closed with all participants departed is terminal",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      jobClose(4, A),
      leave(5, B),
      leave(6, A),
    ),
  );
  add(
    "closed with only self-authored messages outstanding",
    log(jobOpen(), join(2, A), message(3, A), jobClose(4, A)),
  );
  add(
    "closed with only unsubscribed message outstanding",
    log(
      jobOpen(),
      join(2, A, ["main", "ops"]),
      join(3, B, ["main"], 1),
      message(4, A, "ops"),
      jobClose(5, A),
    ),
  );
  add("open job with empty roster", log(jobOpen()));
  add(
    "closed unread cleared by read after close",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, A),
      jobClose(5, A),
      readEvent(6, B, 4),
    ),
  );
  add(
    "closed unread cleared by dismiss after close",
    log(
      jobOpen(),
      join(2, A),
      join(3, B),
      message(4, A),
      jobClose(5, A),
      dismiss(6, B, 5),
    ),
  );

  // Lexical and fixed-size shape edges.
  add(
    "astral-plane subject and body count as code points",
    log(
      jobOpen(),
      join(2, A),
      message(3, A, "main", "body 😀𐐷", { subject: "subject 🚀𐍈" }),
    ),
  );
  add(
    "tag exactly 32 code points",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { tag: "A".repeat(32) })),
  );
  add(
    "tag 33 code points rejected",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { tag: "A".repeat(33) })),
  );
  add(
    "group exactly 64 code points",
    log(jobOpen(), join(2, A, ["main", "g".repeat(64)]), message(3, A, "g".repeat(64))),
  );
  add(
    "group 65 code points rejected",
    log(jobOpen(), join(2, A), message(3, A, "g".repeat(65))),
  );
  add(
    "groups array exactly 16 items",
    log(jobOpen(), join(2, A, ["main", ...Array.from({ length: 15 }, (_, index) => `g${index}`)])),
  );
  add(
    "groups array 17 items rejected",
    log(jobOpen(), join(2, A, ["main", ...Array.from({ length: 16 }, (_, index) => `g${index}`)])),
  );
  add(
    "group containing comma rejected",
    log(jobOpen(), join(2, A, ["main", "ops,review"])),
  );
  add(
    "group with leading whitespace rejected",
    log(jobOpen(), join(2, A, ["main", " ops"])),
  );
  add(
    "group with trailing whitespace rejected",
    log(jobOpen(), join(2, A, ["main", "ops "])),
  );
  add(
    "group with ECMAScript NBSP boundary rejected",
    log(jobOpen(), join(2, A, ["main", "\u00A0ops"])),
  );
  add(
    "empty body with nonempty subject accepted",
    log(jobOpen(), join(2, A), message(3, A, "main", "", { subject: "subject only" })),
  );
  add(
    "empty body without subject rejected",
    log(jobOpen(), join(2, A), message(3, A, "main", "")),
  );
  add(
    "empty body with empty subject rejected",
    log(jobOpen(), join(2, A), message(3, A, "main", "", { subject: "" })),
  );
  add(
    "empty body with whitespace subject accepted",
    log(jobOpen(), join(2, A), message(3, A, "main", "", { subject: " " })),
  );
  add("timestamp positive fourteen offset", log(jobOpen(1, { ts: "2026-07-30T12:00:00.000+14:00" })));
  add("timestamp negative twelve offset", log(jobOpen(1, { ts: "2026-07-30T12:00:00.000-12:00" })));
  add(
    "timestamps with differing extreme offsets in one log",
    log(
      jobOpen(1, { ts: "2026-07-30T12:00:00.000+14:00" }),
      join(2, A, ["main"], 1, { ts: "2026-07-29T12:00:00.000-12:00" }),
    ),
  );
  add("timestamp semantically invalid February 30", log(jobOpen(1, { ts: "2026-02-30T12:00:00.000+00:00" })));
  add("timestamp proleptic year zero", log(jobOpen(1, { ts: "0000-02-29T12:00:00.000+00:00" })));
  add("timestamp valid leap day", log(jobOpen(1, { ts: "2024-02-29T23:59:59.999+00:00" })));
  add("timestamp invalid non-leap February 29", log(jobOpen(1, { ts: "2025-02-29T00:00:00.000+00:00" })));
  add("timestamp offset beyond fourteen rejected", log(jobOpen(1, { ts: "2026-07-30T12:00:00.000+14:01" })));
  add("timestamp Z suffix rejected", log(jobOpen(1, { ts: "2026-07-30T12:00:00.000Z" })));
  add(
    "stored lowercase tag rejected",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { tag: "Status" })),
  );
  add(
    "full-Unicode uppercase tag accepted",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { tag: "ÉΔSTATUS" })),
  );
  add(
    "Unicode lowercase expansion tag rejected",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { tag: "STRAßE" })),
  );
  add(
    "configured subject limit does not govern replay",
    log(jobOpen(), join(2, A), message(3, A, "main", "x", { subject: "s".repeat(500) })),
  );
  add(
    "configured body limit does not govern replay",
    log(jobOpen(), join(2, A), message(3, A, "main", "b".repeat(8001))),
  );

  // Additional known-field and cross-field shape boundaries.
  add("job_open empty title rejected", log(jobOpen(1, { title: "" })));
  add("job_open whitespace title accepted", log(jobOpen(1, { title: " " })));
  add("job_open escaped lone surrogate title", log(jobOpen(1, { title: "\uD800" })));
  add("join missing groups rejected", log(jobOpen(), without(join(2, A), "groups")));
  add("join missing start_at rejected", log(jobOpen(), without(join(2, A), "start_at")));
  add("join start_at zero rejected", log(jobOpen(), join(2, A, ["main"], 0)));
  add("join start_at above own seq rejected", log(jobOpen(), join(2, A, ["main"], 3)));
  add("join duplicate group rejected", log(jobOpen(), join(2, A, ["main", "main"])));
  add("join without mandatory main rejected", log(jobOpen(), join(2, A, ["ops"])));
  add("message missing defaulted group rejected", log(jobOpen(), join(2, A), without(message(3, A), "group")));
  add("message missing tag rejected", log(jobOpen(), join(2, A), without(message(3, A), "tag")));
  add("message subject wrong type rejected", log(jobOpen(), join(2, A), message(3, A, "main", "x", { subject: 7 })));
  add("dismiss empty reason rejected", log(jobOpen(), join(2, A), dismiss(3, A, 2, { reason: "" })));
  add("job_close empty note accepted", log(jobOpen(), join(2, A), jobClose(3, A, { note: "" })));
  add("job_close null note rejected", log(jobOpen(), join(2, A), jobClose(3, A, { note: null })));
  add("identity missing at sign rejected", log(jobOpen(1, { by: "Writer-Second.alpha:ses_oracle_a" })));
  add("identity missing colon rejected", log(jobOpen(1, { by: "Writer-Second@alpha_ses_oracle_a" })));

  // Activity follows accepted sequence, not timestamp chronology.
  add(
    "last activity uses highest accepted seq timestamp",
    log(
      jobOpen(1, { ts: "2026-07-30T20:00:00.000+00:00" }),
      join(2, A, ["main"], 1, { ts: "2026-07-29T20:00:00.000+00:00" }),
    ),
  );
  add(
    "replay-invalid high-seq record does not set last activity",
    log(jobOpen(), join(2, A), jobClose(3, A), message(100, A, "main", "after close")),
  );
  add(
    "unterminated huge seq does not reserve",
    `${encode(jobOpen())}\n${encode({ seq: Number.MAX_SAFE_INTEGER, kind: "join", ts: TS, by: A, groups: ["main"], start_at: 1 })}`,
  );
  add(
    "parseable malformed complete final line reserves seq",
    log(jobOpen(), { seq: 99, kind: "join", ts: TS, by: A }),
  );

  return cases;
}
