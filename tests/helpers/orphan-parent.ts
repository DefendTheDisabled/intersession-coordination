// Starts one ISC command as a detached child, so the child outlives this process the way a command
// outlives an ended shell, prints the child's PID, then idles until it is killed.
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["--no-env-file", ...process.argv.slice(2)],
  { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
child.unref();
process.stdout.write(`${child.pid}\n`);
setInterval(() => {}, 60_000);
