// Starts one CLI command as a detached child, so it outlives this process the way a command outlives an
// ended shell, then idles until killed. The child's stdout, stderr and exit code go to files in <sink>,
// which outlive this process; the exit code is recorded by the exit-sink.ts preload in the child itself.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";

const [sink, ...args] = process.argv.slice(2);
const out = openSync(join(sink!, "stdout"), "a"), err = openSync(join(sink!, "stderr"), "a");
const child = spawn(process.execPath, ["--no-env-file", `--preload=${join(import.meta.dir, "exit-sink.ts")}`, ...args], {
  detached: true, stdio: ["ignore", out, err], windowsHide: true, env: { ...process.env, ISC_TEST_EXIT_SINK: join(sink!, "exit") },
});
closeSync(out); closeSync(err);
child.unref();
process.stdout.write(`${child.pid}\n`);
setInterval(() => {}, 60_000);
