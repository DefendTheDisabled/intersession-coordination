/**
 * Whether the process that started a long-running command (`watch`, `wait`) has exited.
 *
 * Windows never stops a process when its parent exits. A PowerShell pipeline that ends early
 * (`| Select-Object -First 1`) or a service exit can end the shell while the command keeps running,
 * holding files of the ISC copy it runs from, with nobody left to read what it prints or use what it
 * grants. Such a command stops. The parent is read once, as early as the CLI loads. Gone means the
 * OS answers "no such process" for it or, off Windows, that the command was re-parented; a reused
 * or unreadable PID keeps the command running, as before. A command started directly by init, or
 * whose parent is unknown, is never stopped this way. No timer, file or process is added: callers
 * check at their existing polls.
 */
import { isPositivelyDead } from "./store.js";

export type StarterGone = () => string | null;

export function starterWatch(parentNow: () => number = () => process.ppid,
  dead: (pid: number) => boolean = isPositivelyDead): StarterGone {
  const parent = parentNow();
  if (!Number.isSafeInteger(parent) || parent <= 1) return () => null;
  const gone = `the process that started it (PID ${parent}) exited`;
  // Off Windows an orphan is re-parented, to 1 or a subreaper; on Windows the parent PID never changes.
  return () => parentNow() !== parent || dead(parent) ? gone : null;
}
