/**
 * Whether the process that directly started a long-running command (`watch`, `wait`) has exited.
 *
 * Windows never stops a process when its parent exits. A PowerShell pipeline that ends early
 * (`| Select-Object -First 1`) or a service exit can end the shell while the command keeps running,
 * holding files of the ISC copy it runs from, with nobody left to read what it prints or use what it
 * grants. Such a command stops. The parent is sampled once, as the CLI loads; a parent of 0 or 1 in
 * that sample (none known, or init) is never followed. Gone means the OS answers "no such process"
 * for it (ESRCH; success, EPERM or any other answer means running) or, off Windows, that the
 * command's parent has since changed (it was adopted by init or a subreaper). On Windows the parent
 * PID never changes, so only the OS answer counts there. Known blind spots: a Windows PID reused
 * before a check hides the exit, and a command adopted before the sample cannot be told from one
 * started by its adopter. No timer, file or process is added: callers check at their existing polls.
 */
import { isPositivelyDead } from "./store.js";

export type StarterGone = () => string | null;

export function starterWatch(parentNow: () => number = () => process.ppid,
  dead: (pid: number) => boolean = isPositivelyDead, adoptable = process.platform !== "win32"): StarterGone {
  const parent = parentNow();
  if (!Number.isSafeInteger(parent) || parent <= 1) return () => null;
  const gone = `the process that started it (PID ${parent}) exited`;
  return () => (adoptable && parentNow() !== parent) || dead(parent) ? gone : null;
}
