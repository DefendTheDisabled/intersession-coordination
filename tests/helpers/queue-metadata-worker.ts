/** Force a release between replay and an unlocked metadata sample, if that unsafe gap exists. */
import { mock } from "bun:test";
import * as promises from "node:fs/promises";
import { join } from "node:path";
const fs = { ...promises }, dir = process.argv[2]!, path = join(dir, "events.jsonl");
let released = false, sampleUnderLock: boolean | null = null, polls = 0, mono = 0;
let release!: () => Promise<void>;
mock.module("node:fs/promises", () => ({ ...fs, stat: async (...args: Parameters<typeof fs.stat>) => {
  if (String(args[0]) === path && !released) {
    const locked = await fs.stat(join(dir, ".lock")).then(() => true, () => false);
    sampleUnderLock ??= locked;
    if (!locked) await release();
  }
  return fs.stat(...args);
} }));
const { appendQueue, waitForTurn } = await import("../../src/core/queue.js");
const { withJobLock } = await import("../../src/core/store.js");
const { nowTs } = await import("../../src/core/model.js");
const T = Date.parse("2026-10-26T00:00:00.000-05:00");
release = async () => {
  released = true;
  await withJobLock(dir, () => {}, (job) => appendQueue(job, "A@demo:ses_a", "release", { claim: 6 }, () => T));
};
const grant = await waitForTurn(dir, { supplied: "ses_b" }, 8000, () => {}, {
  now: () => T, monotonic: () => mono, status: () => "unknown", pollMs: 2000, refreshMs: 30_000,
  sleep: async (ms) => { polls++; mono += ms; if (!released) await release(); },
});
console.log(JSON.stringify({ polls, sampleUnderLock, grant, timestamp: nowTs(new Date(T)) }));
