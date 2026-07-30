/**
 * Short-lived child-process invocation. ISC shells out only to the OS `tar` and `git`
 * binaries; §3 forbids daemons, ports, sockets and persistent background processes.
 */
import { execFile } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the executable itself is absent — the only case §10.5 treats as graceful degradation. */
  missing: boolean;
}

export function run(file: string, args: string[], cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as NodeJS.ErrnoException | null;
      resolve({
        code: e ? ((e as unknown as { code?: number }).code as number) ?? 1 : 0,
        stdout: String(stdout),
        stderr: String(stderr),
        missing: e?.code === "ENOENT",
      });
    });
  });
}
