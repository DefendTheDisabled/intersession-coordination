/** Private-child threshold injection; no production flag/config or copied CLI. */
import { mock } from "bun:test";
import * as queue from "../../src/core/queue.js";
const original = queue.queueCanRoll;
mock.module("../../src/core/queue.js", () => ({ ...queue,
  queueCanRoll: (state: Parameters<typeof original>[0]) => original(state, 3),
}));
await import("../../src/cli/isc.js");
