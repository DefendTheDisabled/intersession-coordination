/** Isolated module mock: contend exactly when the second positive idle answer completes. */
import { mock } from "bun:test";
import * as store from "../../src/core/store.js";
import { fail } from "../../src/core/errors.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { replay } from "../../src/core/replay.js";
import { B, T, chain, fake, node } from "./cp-int-005-fixtures.js";
const original = store.withJobLock, dir = process.argv[2]!;
let mono = 0, injected = false;
mock.module("../../src/core/store.js", () => ({ ...store,
  withJobLock: async (...args: Parameters<typeof original>) => {
    if (!injected && mono === 60_000) {
      injected = true; mono += 5000;
      throw fail("LOCKED", "append lock is held: fixture", { lock: join(dir, ".lock"), owner: "12345" });
    }
    return original(...args);
  },
}));
const { QueueReach, waitForTurn } = await import("../../src/core/queue.js");
const samples: number[] = [], f = fake({}, "v1", { chain: async (session) => {
  if (session === "ses_a") samples.push(mono);
  return chain(node(session));
} });
const runtime = { now: () => T + mono, monotonic: () => mono, status: () => "unknown" as const, pollMs: 1000, refreshMs: 90_000,
  sleep: async (ms: number) => { mono += ms; } };
let outcome;
try { outcome = await waitForTurn(dir, { supplied: B }, 180_000, () => {}, runtime, undefined, new QueueReach(f.reach, true, () => {}, runtime)); }
catch (e) { outcome = { code: (e as any).code, message: String(e) }; }
const state = replay(await readFile(join(dir, "events.jsonl")));
console.log(JSON.stringify({ outcome, injected, mono, samples, releases: state.events.filter((e) => e.reason?.startsWith("idle release:")).map((e) => e.ts) }));
