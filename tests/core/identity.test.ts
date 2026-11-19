/**
 * ISC UUID and participant resolution — specification §6.2. Covers AC33.
 */
import { describe, expect, test } from "bun:test";
import type { IscError } from "../../src/core/errors.js";
import { requireFullUuid, resolveParticipant } from "../../src/core/identity.js";
import { replay } from "../../src/core/replay.js";

const A = "Writer-Primary@sample-work:ses_a";
const B = "Writer-Second@sample-work:ses_b";
/** Same agent name as A, different session — must stay independently addressable. */
const A2 = "Writer-Primary@sample-work:ses_c";

const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

const log =
  L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
  L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
  L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 }) +
  L({ seq: 4, kind: "join", ts: ts(3), by: A2, groups: ["main"], start_at: 4 }) +
  L({ seq: 5, kind: "leave", ts: ts(4), by: B });

const state = replay(log);
const codeOf = (fn: () => unknown): string => {
  try { fn(); return "SUCCESS"; } catch (err) { return (err as IscError).code; }
};

describe("init and join require the full form (§6.2)", () => {
  test("a full UUID is accepted", () => {
    expect(requireFullUuid(A, "init")).toBe(A);
  });
  test("a session-only value is rejected as VALIDATION, not silently accepted", () => {
    expect(codeOf(() => requireFullUuid("ses_a", "join"))).toBe("VALIDATION");
  });
  test("an ABSENT value is USAGE, while a PRESENT empty value is VALIDATION", () => {
    // §6.5 separates a missing flag/argument (USAGE) from a present but semantically
    // invalid value (VALIDATION). Conflating them hid a real input error.
    expect(codeOf(() => requireFullUuid(null, "init"))).toBe("USAGE");
    expect(codeOf(() => requireFullUuid(undefined, "init"))).toBe("USAGE");
    expect(codeOf(() => requireFullUuid("", "join"))).toBe("VALIDATION");
  });
});

describe("post-join resolution (§6.2)", () => {
  test("a session component resolves to that session's latest-join full identity", () => {
    expect(resolveParticipant(state, "ses_a", null, true).by).toBe(A);
  });

  test("an explicit matching full UUID succeeds", () => {
    expect(resolveParticipant(state, A, null, true).sessionId).toBe("ses_a");
  });

  test("a mismatching or stale full form is VALIDATION", () => {
    expect(codeOf(() => resolveParticipant(state, "Writer-Primary@other:ses_a", null, true))).toBe("VALIDATION");
    expect(codeOf(() => resolveParticipant(state, "Renamed@sample-work:ses_a", null, true))).toBe("VALIDATION");
  });

  test("a repeat join that changes the displayed UUID makes the OLD full form stale", () => {
    const renamed = replay(`${log}${L({ seq: 6, kind: "join", ts: ts(5), by: "Renamed@sample-work:ses_a", groups: ["main"], start_at: 1 })}`);
    expect(resolveParticipant(renamed, "ses_a", null, true).by).toBe("Renamed@sample-work:ses_a");
    expect(codeOf(() => resolveParticipant(renamed, A, null, true))).toBe("VALIDATION");
  });

  test("a session that never joined is NOT_FOUND with an instruction to join", () => {
    const r = codeOf(() => resolveParticipant(state, "ses_zzz", null, false));
    expect(r).toBe("NOT_FOUND");
    try { resolveParticipant(state, "ses_zzz", null, false); } catch (err) {
      expect((err as IscError).message).toContain("isc join");
    }
  });

  test("explicit --uuid takes precedence over ISC_SESSION", () => {
    expect(resolveParticipant(state, "ses_a", "ses_c", true).sessionId).toBe("ses_a");
  });

  test("ISC_SESSION supplies the session component only when --uuid is OMITTED", () => {
    expect(resolveParticipant(state, null, "ses_c", true).by).toBe(A2);
    expect(resolveParticipant(state, undefined, "ses_c", true).by).toBe(A2);
  });

  test("a PRESENT empty --uuid keeps precedence and fails rather than falling through", () => {
    // §6.2 gives ISC_SESSION the session component "when it is omitted". An empty
    // string is supplied, not omitted, so it must win precedence and then fail —
    // otherwise a broken invocation silently succeeds as a different participant.
    expect(codeOf(() => resolveParticipant(state, "", "ses_c", true))).toBe("VALIDATION");
  });

  test("absence from both sources is USAGE", () => {
    expect(codeOf(() => resolveParticipant(state, null, null, false))).toBe("USAGE");
  });

  test("a value that is neither a full UUID nor a session ID is VALIDATION", () => {
    expect(codeOf(() => resolveParticipant(state, "has spaces", null, false))).toBe("VALIDATION");
  });

  test("a departed participant is retrieval-capable but rejected for mutation", () => {
    expect(resolveParticipant(state, "ses_b", null, false).participant.active).toBe(false);
    expect(codeOf(() => resolveParticipant(state, "ses_b", null, true))).toBe("VALIDATION");
  });

  test("two same-named agents with distinct sessions remain independently addressable", () => {
    expect(resolveParticipant(state, "ses_a", null, true).by).toBe(A);
    expect(resolveParticipant(state, "ses_c", null, true).by).toBe(A2);
  });
});
