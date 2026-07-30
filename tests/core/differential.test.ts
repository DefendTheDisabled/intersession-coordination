/**
 * Differential replay gate — SPEC-ISC v0.5 AC14 / AC17 ("an independent scan",
 * "an independent replay").
 *
 * `tests/oracle/` is a second, deliberately naive implementation written from the
 * SPEC by a different model family, which never read `src/`. Agreement between two
 * independent readings over a generated corpus is evidence no single-implementation
 * suite can produce; a disagreement is a defect in one of them, to be adjudicated
 * against the SPEC rather than reconciled by making one match the other.
 */
import { describe, expect, test } from "bun:test";
import { isTerminal, replay, unreadFor } from "../../src/core/replay.js";
import { generateCorpus } from "../oracle/corpus.js";
import { replayOracle } from "../oracle/oracle.js";

/** The derived-state contract of §5.4, projected identically from both implementations. */
interface Projection {
  acceptedEvents: unknown[];
  highWater: number;
  status: string;
  highestMessageSeq: number;
  lastActivityTs: string | null;
  terminal: boolean;
  unterminatedTail: boolean;
  participants: {
    sessionId: string;
    by: string;
    active: boolean;
    groups: string[];
    firstStartAt: number;
    cursor: number;
    unread: number[];
  }[];
}

function fromProduction(raw: string): Projection {
  const st = replay(raw);
  return {
    acceptedEvents: st.events.map((e) => ({ ...e })),
    highWater: st.highWater,
    status: st.opened ? (st.closed ? "closed" : "open") : "none",
    highestMessageSeq: st.highestMessageSeq,
    lastActivityTs: st.lastActivityTs,
    terminal: isTerminal(st),
    unterminatedTail: st.unterminatedTail,
    participants: st.participants.map((p) => ({
      sessionId: p.sessionId,
      by: p.by,
      active: p.active,
      groups: p.groups,
      firstStartAt: p.firstStartAt,
      cursor: p.cursor,
      unread: unreadFor(st, p).map((m) => m.seq),
    })),
  };
}

function fromOracle(raw: string): Projection {
  const o = replayOracle(raw);
  return {
    acceptedEvents: o.acceptedEvents.map((e) => ({ ...e })),
    highWater: o.highWater,
    status: o.status,
    highestMessageSeq: o.highestMessageSeq,
    lastActivityTs: o.lastActivityTs,
    terminal: o.terminal,
    unterminatedTail: o.unterminatedTail,
    participants: o.participants.map((p) => ({
      sessionId: p.sessionId,
      by: p.by,
      active: p.active,
      groups: p.groups,
      firstStartAt: p.firstStartAt,
      cursor: p.cursor,
      unread: p.unread,
    })),
  };
}

describe("differential replay against the independent oracle", () => {
  const corpus = generateCorpus();

  test("the corpus is non-trivial and uniquely named", () => {
    expect(corpus.length).toBeGreaterThanOrEqual(60);
    expect(new Set(corpus.map((c) => c.name)).size).toBe(corpus.length);
  });

  test("production replay and the oracle derive identical state for every corpus case", () => {
    const mismatches: string[] = [];
    for (const c of corpus) {
      let mine: Projection;
      let theirs: Projection;
      try {
        mine = fromProduction(c.text);
      } catch (err) {
        mismatches.push(`${c.name}: production THREW ${(err as Error).message}`);
        continue;
      }
      try {
        theirs = fromOracle(c.text);
      } catch (err) {
        mismatches.push(`${c.name}: oracle THREW ${(err as Error).message}`);
        continue;
      }
      const a = JSON.stringify(mine);
      const b = JSON.stringify(theirs);
      if (a !== b) {
        for (const key of Object.keys(mine) as (keyof Projection)[]) {
          const x = JSON.stringify(mine[key]);
          const y = JSON.stringify(theirs[key]);
          if (x !== y) mismatches.push(`${c.name} · ${key}\n    production: ${x}\n    oracle:     ${y}`);
        }
      }
    }
    if (mismatches.length > 0) {
      throw new Error(`${mismatches.length} differential mismatch(es):\n\n${mismatches.join("\n\n")}`);
    }
  });

  test("both implementations are total over arbitrary byte input", () => {
    const hostile = [
      "", "\n", "\u0000\n", "\uFEFF{}\n", "[]\n", "null\n", "{".repeat(500),
      '{"seq":1}\n'.repeat(50), "\r\n\r\n", "𝕏".repeat(100), '{"a":',
    ];
    for (const raw of hostile) {
      expect(() => fromProduction(raw)).not.toThrow();
      expect(() => fromOracle(raw)).not.toThrow();
      expect(JSON.stringify(fromProduction(raw))).toBe(JSON.stringify(fromOracle(raw)));
    }
  });
});
