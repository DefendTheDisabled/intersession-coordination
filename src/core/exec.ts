/**
 * Short-lived child-process invocation. ISC shells out only to the OS `tar` and `git`
 * binaries; §3 forbids daemons, ports, sockets and persistent background processes.
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when the executable itself is absent — the only case §10.5 treats as graceful degradation. */
  missing: boolean;
  /** True when the child was stopped because it outlived `timeoutMs`. */
  timedOut?: boolean;
  /**
   * Why the child could not be run as asked, when it was not: it could not be started (an errno such as EACCES,
   * or a working folder that is gone) or its output overflowed. `code` is then -1, never an exit status a caller
   * could read as the program's own answer.
   */
  failure?: string;
}

export interface RunOptions {
  /** The child's whole environment; the caller's when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Stop the child after this long. No limit when omitted. */
  timeoutMs?: number;
}

const isFolder = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };

export function run(file: string, args: string[], cwd?: string, options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: options.env, timeout: options.timeoutMs ?? 0, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      // On a spawn failure `err.code` is a STRING errno such as "ENOENT", not an exit
      // status, so it must never be surfaced as `code`. ENOENT also reports a working
      // folder that is gone, so the executable counts as missing only when the folder is there.
      const raw: unknown = e ? (e as unknown as { code?: unknown }).code : 0;
      const timedOut = !!options.timeoutMs && e?.killed === true;
      let missing = false, failure: string | undefined;
      if (e && typeof raw === "string") {
        if (raw === "ENOENT" && (cwd === undefined || isFolder(cwd))) missing = true;
        else failure = raw === "ENOENT" ? `the working folder ${cwd} could not be found` : `${raw}: ${e.message}`;
      }
      resolve({
        code: typeof raw === "number" ? raw : e ? -1 : 0,
        stdout: String(stdout),
        stderr: String(stderr),
        missing,
        timedOut,
        ...(failure !== undefined && !timedOut ? { failure } : {}),
      });
    });
  });
}
