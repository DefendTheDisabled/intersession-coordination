/** Private-process fault injection: no module mock escapes into the rest of the suite. */
import { mock } from "bun:test";
import * as promises from "node:fs/promises";
import * as store from "../../src/core/store.js";
import { fail, IscError } from "../../src/core/errors.js";
import { nowTs } from "../../src/core/model.js";
import { replay } from "../../src/core/replay.js";
import { join } from "node:path";

const fs = { ...promises }, realLock = store.withJobLock;
const dir = process.argv[2]!, mode = process.argv[3]!;
const path = join(dir, "events.jsonl"), lock = join(dir, ".lock");
const initial = replay(await fs.readFile(path)), holder = initial.claims[0]!.record;
const caller = initial.claims[1]!.record.by;
const T = Date.parse(initial.events[0]!.ts);
let mono = 0, lockCalls = 0, injected = 0, released = false;
const blockedAt: number[] = [];
const checkedAt: number[] = [];
const deadlineMode = mode === "deadline-lock" || mode === "persistent-stat" || mode === "deadline-grant";
const timeout = deadlineMode ? 45_000 : 60_000;
const locked = () => fs.stat(lock).then(() => true, () => false);
const fsError = (code: string) => Object.assign(new Error(`injected ${code} in ${mode}`), { code });

async function releaseHolder() {
  if (released) return;
  released = true;
  await realLock(dir, () => {}, (job) => job.append((seq) => ({
    seq, kind: "release", by: holder.by, claim: holder.seq, ts: nowTs(new Date(T + mono)),
  })));
}

mock.module("node:fs/promises", () => ({ ...fs,
  stat: async (...args: Parameters<typeof fs.stat>) => {
    if (String(args[0]) === path && mono > 0 && !(await locked())) {
      if ((mode === "poll-stat" && !injected) || mode === "persistent-stat"
        || (mode === "deadline-grant" && mono >= timeout)) { injected++; throw fsError("EACCES"); }
      if (mode === "structural-stat") { injected++; throw fsError("ENOTDIR"); }
    }
    return fs.stat(...args);
  },
  readFile: async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]) === path && mode === "poll-read" && mono > 0 && !injected && !(await locked())) {
      injected++; throw fsError("EPERM");
    }
    return fs.readFile(...args);
  },
}));
mock.module("../../src/core/store.js", () => ({ ...store,
  withJobLock: async (...args: Parameters<typeof realLock>) => {
    lockCalls++;
    checkedAt.push(mono);
    if (mode === "first-lock" || (mono >= 30_000 && ["ordinary", "deadline-lock", "break", "internal"].includes(mode))) {
      if (mode === "ordinary" && mono >= 35_000) await releaseHolder();
      else {
        injected++; blockedAt.push(mono);
        if (mode === "internal") throw fail("INTERNAL", "injected locked replay failure");
        throw fail("LOCKED", "append lock is held: injected owner", { lock, owner: "12345",
          ...(mode === "break" ? { claim: `${lock}.isc-tmp-break-12345-1`, claimant: "54321" } : {}) });
      }
    }
    return realLock(...args);
  },
}));

const { waitForTurn } = await import("../../src/core/queue.js");
let outcome: Record<string, unknown>;
try {
  const grant = await waitForTurn(dir, { supplied: caller }, timeout, () => {}, {
    now: () => T + mono, monotonic: () => mono, status: () => "unknown", pollMs: 1000, refreshMs: 30_000,
    sleep: async (ms) => {
      mono += ms;
      if ((mode === "poll-stat" && mono >= 2000) || (mode === "poll-read" && mono >= 1000)
        || (mode === "deadline-grant" && mono >= timeout)) await releaseHolder();
    },
  });
  outcome = { result: "granted", grant };
} catch (e) {
  outcome = { result: "error", code: e instanceof IscError ? e.code : "INTERNAL",
    message: String(e), details: e instanceof IscError ? e.details ?? null : null,
    fsCode: (e as NodeJS.ErrnoException).code ?? null };
}
const state = replay(await fs.readFile(path));
console.log(JSON.stringify({ ...outcome, mono, lockCalls, injected, blockedAt, checkedAt,
  warnings: state.warnings, waits: state.events.filter((e) => e.kind === "wait").length }));
