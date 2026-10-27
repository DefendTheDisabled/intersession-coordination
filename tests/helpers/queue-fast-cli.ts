/** Test-only clock acceleration: the real CLI parses its real flags and maps real queue errors. */
import { mock } from "bun:test";
import * as queue from "../../src/core/queue.js";
const original = queue.waitForTurn;
mock.module("../../src/core/queue.js", () => ({ ...queue,
  waitForTurn: (dir: string, identity: queue.QueueIdentity, _timeout: number, warn: (s: string) => void, _runtime?: queue.QueueRuntime, check?: () => Promise<unknown>) =>
    original(dir, identity, 25, warn, { now: Date.now, monotonic: () => performance.now(),
      status: queue.processStatus, sleep: (ms) => Bun.sleep(ms), pollMs: 2, refreshMs: 10 }, check),
}));
await import("../../src/cli/isc.js");
