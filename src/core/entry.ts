/**
 * Whether something is at a path, answered only from what was seen.
 *
 * Nothing is there only when `lstat` reports ENOENT and the nearest folder above that does
 * exist is a folder that can be reached: a link or junction whose target is gone, or a
 * file, above the path leaves the answer unknown, and so does a path with nothing at all
 * above it to be found, as on a volume that is not connected. A link at the path itself, even a
 * dangling one, occupies the name. Any other failure to look is an error, never "nothing
 * there", so a check that could not be made never permits creating, replacing or deleting.
 */
import { lstatSync, statSync, type Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { fail } from "./errors.js";

const unknown = (path: string, why: string) =>
  fail("INTERNAL", `could not tell whether anything is at ${path}: ${why}`, { path });

/** `lstat` of the path itself, or null when nothing is there (see above); otherwise throws INTERNAL. */
export async function lstatOrAbsent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw unknown(path, (err as Error).message);
  }
  for (let up = dirname(path), below = path; up !== below; below = up, up = dirname(up)) {
    let s: Stats;
    try {
      s = await lstat(up);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw unknown(path, `${up} could not be examined (${(err as Error).message})`);
    }
    if (s.isDirectory()) return null;
    if (!s.isSymbolicLink()) throw unknown(path, `${up} is not a folder`);
    try {
      if ((await stat(up)).isDirectory()) return null;
    } catch (err) {
      throw unknown(path, `${up} is a link or junction whose target cannot be reached (${(err as Error).message})`);
    }
    throw unknown(path, `${up} is a link to something that is not a folder`);
  }
  throw unknown(path, "no folder above it could be found, as on a volume that is not connected");
}

/**
 * Where a folder physically is, links followed; null only when nothing is at the path (see above).
 * A link that leads nowhere, or a path that cannot be followed, is an error, not "no folder".
 */
export async function realpathOrAbsent(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((await lstatOrAbsent(path)) === null) return null;
    throw unknown(path, `it could not be followed to a folder (${(err as Error).message})`);
  }
}

/** True when anything, including a dangling link, is at the path; false only on positive absence. */
export async function entryAt(path: string): Promise<boolean> {
  return (await lstatOrAbsent(path)) !== null;
}

/** The same answer, synchronously, for a caller that cannot wait: true only on positive absence, false otherwise. */
export function absentSync(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false; }
  for (let up = dirname(path), below = path; up !== below; below = up, up = dirname(up)) {
    let s: Stats;
    try { s = lstatSync(up); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; return false; }
    if (s.isDirectory()) return true;
    if (!s.isSymbolicLink()) return false;
    try { return statSync(up).isDirectory(); } catch { return false; }
  }
  return false; // no folder above it could be found, as on a volume that is not connected
}
