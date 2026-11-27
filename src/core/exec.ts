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
  /** True when the child was stopped because it outlived `timeoutMs`. */
  timedOut?: boolean;
}

export interface RunOptions {
  /** The child's whole environment; the caller's when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Stop the child after this long. No limit when omitted. */
  timeoutMs?: number;
}

export function run(file: string, args: string[], cwd?: string, options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: options.env, timeout: options.timeoutMs ?? 0, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      // On a spawn failure `err.code` is a STRING errno such as "ENOENT", not an exit
      // status, so it must never be surfaced as `code`. Callers distinguish absence
      // through `missing`; everything else reports a real nonzero status.
      const raw: unknown = e ? (e as unknown as { code?: unknown }).code : 0;
      resolve({
        code: typeof raw === "number" ? raw : e ? 1 : 0,
        stdout: String(stdout),
        stderr: String(stderr),
        missing: e?.code === "ENOENT",
        timedOut: !!options.timeoutMs && e?.killed === true,
      });
    });
  });
}
