/** Real child-process cancellation after a committed start but before a grant is printed. */
import { waitForTurn } from "../../src/core/queue.js";
await waitForTurn(process.argv[2]!, { supplied: process.argv[3]! }, 60_000, () => {});
console.log("START_RECORDED");
await Bun.sleep(60_000); // Keeps this owned child alive until the test cancels it.
