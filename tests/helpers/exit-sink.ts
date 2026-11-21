// Test-only preload for a detached CLI child (orphan-parent.ts): records, in this child's own sink file,
// its PID and parent at start and its exit code. A child still running after ISC_TEST_SELF_EXIT_MS
// exits by itself with code 97, which no CLI exit uses, so a test never has to signal a PID to end it.
import { appendFileSync } from "node:fs";

const sink = process.env.ISC_TEST_EXIT_SINK;
if (sink) {
  appendFileSync(sink, `start ${process.pid} ${process.ppid}\n`);
  process.on("exit", (code) => appendFileSync(sink, `exit ${code}\n`));
  const bound = Number(process.env.ISC_TEST_SELF_EXIT_MS);
  if (bound > 0) setTimeout(() => process.exit(97), bound).unref();
}
