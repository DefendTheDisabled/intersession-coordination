/**
 * Replay and derived-state tests — specification §5.1, §5.2, §5.4.
 * Covers AC4, AC5, AC10, AC11 (lexical portion), AC13 (derived portion), AC17.
 */
import { describe, expect, test } from "bun:test";
import { isTerminal, replay, unreadFor, type JobState } from "../../src/core/replay.js";

const A = "Writer-Primary@sample-work:ses_a";
const B = "Writer-Second@sample-work:ses_b";
const C = "Worker-Next@sample-work:ses_c";

const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

const open1 = L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" });
const joinA = L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 });
const joinB = (seq = 3, start = 3, groups: string[] = ["main"]) =>
  L({ seq, kind: "join", ts: ts(2), by: B, groups, start_at: start });

const base = open1 + joinA + joinB();
const msg = (seq: number, by: string, group = "main", tag = "STATUS", body = "b") =>
  L({ seq, kind: "message", ts: ts(seq), by, group, tag, body });

const p = (st: JobState, session: string) => st.bySession.get(session)!;
const reasons = (st: JobState) => st.warnings.map((w) => w.message);

describe("empty and minimal logs", () => {
  test("an empty log replays to an empty state rather than throwing", () => {
    const st = replay("");
    expect(st.opened).toBe(false);
    expect(st.highWater).toBe(0);
    expect(st.participants).toEqual([]);
    expect(st.lastActivityTs).toBeNull();
    expect(isTerminal(st)).toBe(false);
  });

  test("job_open plus founding join establishes the creator's membership", () => {
    const st = replay(open1 + joinA);
    expect(st.opened).toBe(true);
    expect(st.closed).toBe(false);
    expect(st.participants).toHaveLength(1);
    expect(p(st, "ses_a").cursor).toBe(0);
    expect(p(st, "ses_a").groups).toEqual(["main"]);
    expect(st.highWater).toBe(2);
    expect(st.lastActivityTs).toBe(ts(1));
  });

  test("an event before job_open is skipped", () => {
    const st = replay(joinA + open1);
    expect(st.opened).toBe(false);
    expect(reasons(st)[0]).toContain("precedes the accepted job_open");
  });

  test("a second job_open and a second job_close are skipped", () => {
    const two = base + L({ seq: 4, kind: "job_open", ts: ts(4), by: A, title: "again" });
    expect(replay(two).events).toHaveLength(3);
    const closed =
      base +
      L({ seq: 4, kind: "job_close", ts: ts(4), by: A }) +
      L({ seq: 5, kind: "job_close", ts: ts(5), by: A });
    const st = replay(closed);
    expect(st.closeSeq).toBe(4);
    expect(st.events).toHaveLength(4);
  });
});

describe("sequence reservation is independent of validity (§5.2)", () => {
  test("a parseable but malformed object still reserves its sequence", () => {
    const st = replay(base + L({ seq: 7, kind: "not_a_kind", ts: ts(7), by: A }) + msg(7, A));
    expect(st.highWater).toBe(7);
    expect(st.messages).toHaveLength(0); // seq 7 was reserved by the malformed line first
    expect(reasons(st).some((r) => r.includes("does not exceed"))).toBe(true);
  });

  test("the FIRST physical occurrence reserves a duplicate; there is no tie", () => {
    const st = replay(base + msg(4, A, "main", "FIRST") + msg(4, B, "main", "SECOND"));
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]!.tag).toBe("FIRST");
  });

  test("an out-of-order sequence is skipped and does not lower the high-water mark", () => {
    const st = replay(base + msg(9, A) + msg(5, B));
    expect(st.highWater).toBe(9);
    expect(st.messages.map((m) => m.seq)).toEqual([9]);
  });

  test("an unparseable line reserves nothing", () => {
    const st = replay(base + "{not json\n" + msg(4, A));
    expect(st.messages.map((m) => m.seq)).toEqual([4]);
    expect(reasons(st)[0]).toContain("not a parseable JSON object");
  });

  test("a non-object JSON value reserves nothing and is skipped", () => {
    const st = replay(base + "5\n" + '"text"\n' + "[1,2]\n" + msg(4, A));
    expect(st.messages.map((m) => m.seq)).toEqual([4]);
    expect(st.warnings).toHaveLength(3);
  });

  test("a non-safe-integer seq reserves nothing", () => {
    for (const bad of [0, -1, 1.5, "4", 9007199254740992]) {
      const st = replay(base + L({ seq: bad, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "b" }) + msg(4, A));
      expect(st.highWater).toBe(4);
      expect(st.messages.map((m) => m.seq)).toEqual([4]);
    }
  });
});

describe("tolerant reading (§5.2)", () => {
  test("a malformed non-final record is skipped with its 1-based line while later records survive", () => {
    const st = replay(base + "garbage\n" + msg(4, A));
    expect(st.warnings[0]!.line).toBe(4);
    expect(st.messages).toHaveLength(1);
  });

  test("unknown fields are warned, ignored, and dropped from the normalized record", () => {
    const st = replay(base + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "b", extra: 1, zz: 2 }));
    expect(st.messages).toHaveLength(1);
    expect(Object.keys(st.messages[0]!)).toEqual(["seq", "kind", "ts", "by", "group", "tag", "body"]);
    expect(reasons(st)[0]).toBe("unknown field(s) ignored: extra, zz");
  });

  test("a KNOWN field on the wrong kind is prohibited and makes the record malformed", () => {
    const st = replay(base + L({ seq: 4, kind: "leave", ts: ts(4), by: A, body: "x" }));
    expect(st.events).toHaveLength(3);
    expect(reasons(st)[0]).toContain("prohibited on kind 'leave'");
  });

  test("an unterminated final line is never parsed", () => {
    const st = replay(base + JSON.stringify({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "b" }));
    expect(st.unterminatedTail).toBe(true);
    expect(st.highWater).toBe(3);
    expect(st.messages).toHaveLength(0);
  });

  test("a complete final line that fails validation is skipped but keeps its sequence reserved", () => {
    const st = replay(base + L({ seq: 9, kind: "message", ts: ts(9), by: A, group: "main", tag: "lower", body: "b" }));
    expect(st.unterminatedTail).toBe(false);
    expect(st.highWater).toBe(9);
    expect(st.messages).toHaveLength(0);
  });

  test("CRLF line endings parse", () => {
    const st = replay((base + msg(4, A)).replace(/\n/g, "\r\n"));
    expect(st.messages).toHaveLength(1);
  });
});

describe("record shape (§5.1)", () => {
  const bad = (o: Record<string, unknown>) => replay(base + L(o)).events.length === 3;

  test("groups must be 1..16, unique, trimmed, comma-free, ≤64 code points, and contain main", () => {
    const j = (groups: unknown) => ({ seq: 4, kind: "join", ts: ts(4), by: C, groups, start_at: 4 });
    expect(bad(j(["a"]))).toBe(true); // missing main
    expect(bad(j(["main", "main"]))).toBe(true);
    expect(bad(j(["main", " x"]))).toBe(true);
    expect(bad(j(["main", "a,b"]))).toBe(true);
    expect(bad(j(["main", ""]))).toBe(true);
    expect(bad(j(["main", "x".repeat(65)]))).toBe(true);
    expect(bad(j([]))).toBe(true);
    expect(bad(j(["main", ...Array.from({ length: 16 }, (_, i) => `g${i}`)]))).toBe(true); // 17
    expect(bad(j(["main", ...Array.from({ length: 15 }, (_, i) => `g${i}`)]))).toBe(false); // 16
    expect(bad(j(["main", "😀".repeat(64)]))).toBe(false); // 64 code points
    expect(bad(j(["main", "😀".repeat(65)]))).toBe(true);
  });

  test("tag is ≤32 code points and equal to its full-Unicode uppercase", () => {
    const m = (tag: unknown) => ({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag, body: "b" });
    expect(bad(m("X".repeat(32)))).toBe(false);
    expect(bad(m("X".repeat(33)))).toBe(true);
    expect(bad(m("😀".repeat(32)))).toBe(false);
    expect(bad(m("😀".repeat(33)))).toBe(true);
    expect(bad(m("status"))).toBe(true);
    expect(bad(m("straße"))).toBe(true);
    expect(bad(m(""))).toBe(true);
    expect(bad(m("  "))).toBe(false); // whitespace-only is nonempty and already uppercase
  });

  test("an empty body requires a present nonempty subject", () => {
    expect(bad({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "" })).toBe(true);
    expect(bad({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "", subject: "" })).toBe(true);
    expect(bad({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "", subject: "s" })).toBe(false);
  });

  test("start_at must not exceed the record's own sequence", () => {
    expect(bad({ seq: 4, kind: "join", ts: ts(4), by: C, groups: ["main"], start_at: 5 })).toBe(true);
    expect(bad({ seq: 4, kind: "join", ts: ts(4), by: C, groups: ["main"], start_at: 4 })).toBe(false);
  });

  test("ts must match the millisecond, explicit-offset grammar", () => {
    const m = (t: unknown) => ({ seq: 4, kind: "message", ts: t, by: A, group: "main", tag: "T", body: "b" });
    expect(bad(m("2026-07-28T09:00:00.000Z"))).toBe(true);
    expect(bad(m("2026-07-28T09:00:00-06:00"))).toBe(true);
    expect(bad(m("2026-07-28T09:00:00.000+14:00"))).toBe(false);
    expect(bad(m("2026-07-28T09:00:00.000+15:00"))).toBe(true);
  });

  test("ts is also validated semantically, not merely lexically", () => {
    const m = (t: unknown) => ({ seq: 4, kind: "message", ts: t, by: A, group: "main", tag: "T", body: "b" });
    expect(bad(m("2026-02-30T09:00:00.000-06:00"))).toBe(true);
    expect(bad(m("2026-02-29T09:00:00.000-06:00"))).toBe(true); // 2026 is not a leap year
    expect(bad(m("2024-02-29T09:00:00.000-06:00"))).toBe(false);
    expect(bad(m("2026-04-31T09:00:00.000-06:00"))).toBe(true);
    expect(bad(m("1900-02-29T09:00:00.000-06:00"))).toBe(true); // century, not divisible by 400
    expect(bad(m("2000-02-29T09:00:00.000-06:00"))).toBe(false);
  });

  test("by must be a full ISC UUID", () => {
    const m = (by: unknown) => ({ seq: 4, kind: "message", ts: ts(4), by, group: "main", tag: "T", body: "b" });
    expect(bad(m("ses_a"))).toBe(true);
    expect(bad(m("Writer-Primary@sample-work"))).toBe(true);
    expect(bad(m("1bad@p:s"))).toBe(true);
    // Membership uses the session component alone (§5.2), so a different agent and
    // project on an active session is shape-valid and accepted.
    expect(bad(m("Other@other-project:ses_a"))).toBe(false);
  });
});

describe("membership, cursors, and unread (§5.4)", () => {
  test("join --start now sees no pre-join message; the first later peer message is unread", () => {
    // Pre-join high-water is 4; a "now" join stores its own seq 5 and starts at cursor 4.
    const log = open1 + joinA + msg(3, A) + msg(4, A) + joinB(5, 5) + msg(6, A);
    const st = replay(log);
    expect(p(st, "ses_b").cursor).toBe(4);
    expect(unreadFor(st, p(st, "ses_b")).map((m) => m.seq)).toEqual([6]);
  });

  test("--start 1 on a new session sees full subscribed history", () => {
    const st = replay(open1 + joinA + msg(3, A) + joinB(4, 1));
    expect(unreadFor(st, p(st, "ses_b")).map((m) => m.seq)).toEqual([3]);
  });

  test("a participant's own messages are never unread to it", () => {
    const st = replay(base + msg(4, B));
    expect(unreadFor(st, p(st, "ses_b"))).toHaveLength(0);
    expect(unreadFor(st, p(st, "ses_a")).map((m) => m.seq)).toEqual([4]);
  });

  test("unsubscribed group traffic never enters unread", () => {
    const st = replay(open1 + joinA + joinB(3, 1, ["main", "build"]) + msg(4, A, "build") + msg(5, A, "docs"));
    expect(unreadFor(st, p(st, "ses_b")).map((m) => m.seq)).toEqual([4]);
  });

  test("a repeat join replaces groups, reactivates, and never rewinds the cursor", () => {
    const log =
      base +
      msg(4, A) +
      L({ seq: 5, kind: "read", ts: ts(5), by: B, through: 4 }) +
      L({ seq: 6, kind: "leave", ts: ts(6), by: B }) +
      msg(7, A, "build") +
      L({ seq: 8, kind: "join", ts: ts(8), by: B, groups: ["main", "build"], start_at: 1 });
    const st = replay(log);
    const b = p(st, "ses_b");
    expect(b.active).toBe(true);
    expect(b.cursor).toBe(4); // the repeat join's start_at:1 is ignored by derived state
    expect(b.firstStartAt).toBe(3);
    expect(b.groups).toEqual(["main", "build"]);
    // Adding a group cannot expose that group's messages below the existing cursor.
    expect(unreadFor(st, b).map((m) => m.seq)).toEqual([7]);
  });

  test("a departed session keeps its latest-join groups and cursor", () => {
    const st = replay(base + L({ seq: 4, kind: "leave", ts: ts(4), by: B }) + msg(5, A));
    expect(p(st, "ses_b").active).toBe(false);
    expect(unreadFor(st, p(st, "ses_b")).map((m) => m.seq)).toEqual([5]);
  });

  test("participants are ordered ascending by first join sequence", () => {
    const st = replay(base + L({ seq: 4, kind: "join", ts: ts(4), by: C, groups: ["main"], start_at: 4 }));
    expect(st.participants.map((x) => x.sessionId)).toEqual(["ses_a", "ses_b", "ses_c"]);
  });
});

describe("receipt preconditions (§5.2)", () => {
  test("a read receipt must equal the highest then-current unread message", () => {
    const log = base + msg(4, A) + msg(5, A);
    expect(replay(log + L({ seq: 6, kind: "read", ts: ts(6), by: B, through: 4 })).events).toHaveLength(5);
    expect(replay(log + L({ seq: 6, kind: "read", ts: ts(6), by: B, through: 5 })).events).toHaveLength(6);
  });

  test("a read receipt with no unread available is skipped", () => {
    const st = replay(base + L({ seq: 4, kind: "read", ts: ts(4), by: B, through: 3 }));
    expect(reasons(st)[0]).toContain("no unread message exists");
  });

  test("dismiss must advance the cursor and stay within the preceding high-water mark", () => {
    const log = base + msg(4, A);
    expect(replay(log + L({ seq: 5, kind: "dismiss", ts: ts(5), by: B, through: 2 })).events).toHaveLength(4);
    expect(replay(log + L({ seq: 5, kind: "dismiss", ts: ts(5), by: B, through: 6 })).events).toHaveLength(4);
    const ok = replay(log + L({ seq: 5, kind: "dismiss", ts: ts(5), by: B, through: 4, reason: "late" }));
    expect(p(ok, "ses_b").cursor).toBe(4);
  });

  test("a dismiss need not point at a message record", () => {
    const st = replay(base + L({ seq: 4, kind: "dismiss", ts: ts(4), by: B, through: 3 }));
    expect(p(st, "ses_b").cursor).toBe(3);
  });

  test("read, dismiss, and leave remain valid after close; message and join do not", () => {
    const closed = base + msg(4, A) + L({ seq: 5, kind: "job_close", ts: ts(5), by: A });
    const st = replay(
      closed +
        L({ seq: 6, kind: "read", ts: ts(6), by: B, through: 4 }) +
        L({ seq: 7, kind: "leave", ts: ts(7), by: B }) +
        msg(8, A) +
        L({ seq: 9, kind: "join", ts: ts(9), by: C, groups: ["main"], start_at: 9 }),
    );
    expect(st.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("a leave before any join, and a message from a departed session, are skipped", () => {
    expect(replay(base + L({ seq: 4, kind: "leave", ts: ts(4), by: C })).events).toHaveLength(3);
    const st = replay(base + L({ seq: 4, kind: "leave", ts: ts(4), by: B }) + msg(5, B));
    expect(st.messages).toHaveLength(0);
  });
});

describe("terminal state (§5.4)", () => {
  const close = (seq: number) => L({ seq, kind: "job_close", ts: ts(seq), by: A });

  test("an open job is never terminal, whatever the roster", () => {
    expect(isTerminal(replay(base))).toBe(false);
    expect(isTerminal(replay(open1))).toBe(false);
  });

  test("closed with an active participant still owed a message is not terminal", () => {
    expect(isTerminal(replay(base + msg(4, A) + close(5)))).toBe(false);
  });

  test("closed with every owed message consumed is terminal", () => {
    const st = replay(base + msg(4, A) + L({ seq: 5, kind: "read", ts: ts(5), by: B, through: 4 }) + close(6));
    expect(isTerminal(st)).toBe(true);
  });

  test("closed with an empty active roster is vacuously terminal", () => {
    const st = replay(
      base + msg(4, A) + close(5) + L({ seq: 6, kind: "leave", ts: ts(6), by: A }) + L({ seq: 7, kind: "leave", ts: ts(7), by: B }),
    );
    expect(st.participants.every((x) => !x.active)).toBe(true);
    expect(isTerminal(st)).toBe(true);
  });

  test("self-authored and unsubscribed messages never prevent terminality", () => {
    const selfOnly = replay(base + msg(4, A) + msg(5, B) + close(6));
    expect(unreadFor(selfOnly, p(selfOnly, "ses_a")).map((m) => m.seq)).toEqual([5]);
    const consumed = replay(
      base + msg(4, A) + L({ seq: 5, kind: "read", ts: ts(5), by: B, through: 4 }) + msg(6, B) + L({ seq: 7, kind: "read", ts: ts(7), by: A, through: 6 }) + close(8),
    );
    expect(isTerminal(consumed)).toBe(true);
    const unsub = replay(open1 + joinA + joinB(3, 3, ["main"]) + msg(4, A, "build") + close(5));
    expect(isTerminal(unsub)).toBe(true);
  });
});

describe("astral text and counting", () => {
  test("astral characters survive replay byte-for-byte", () => {
    const body = "𝕏".repeat(10);
    const st = replay(base + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body }));
    expect(st.messages[0]!.body).toBe(body);
  });
});
