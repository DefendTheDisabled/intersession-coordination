// Test-only preload for a detached CLI child (orphan-parent.ts): records, in this child's own sink file,
// its PID and parent at start and its exit code. A forced kill leaves no exit line.
import { appendFileSync } from "node:fs";

const sink = process.env.ISC_TEST_EXIT_SINK;
if (sink) {
  appendFileSync(sink, `start ${process.pid} ${process.ppid}\n`);
  process.on("exit", (code) => appendFileSync(sink, `exit ${code}\n`));
}
