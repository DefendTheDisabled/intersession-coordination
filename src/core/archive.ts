/**
 * Archive, restore and read-only archive inspection.
 *
 * Archive eligibility is a chosen policy, not proof that every recipient's work is done: a
 * closed job that nobody has written in for the dormancy period, with no unread owed to the
 * user's active membership, archives whatever agent sessions never read; the archive keeps
 * every record readable, and reopen brings the job back. Closing keeps open work live. That is why no
 * accumulation threshold, size trigger, archive-until-satisfied loop or
 * candidate-preference heuristic exists here, and why none should be added.
 *
 * Both transitions are ordered so that FAILURE IS CONSERVATIVE. Archive verifies before
 * it serializes, serializes before it publishes, and publishes before it removes; if a
 * step fails, at least one known-good copy remains. It archives only a plain job: a real
 * folder holding only folders and singly linked regular files. Before it publishes, it shows
 * that restore's own gate and `isc view --archive`'s checks accept the archive it just
 * wrote, that the archive holds every entry of the job as the folder or file it is, and,
 * under the lock, that none has changed since. It then removes only those entries, so a
 * file that arrives later stays, and the job with it. Restore validates the whole member tree
 * before it extracts a single byte, stages and verifies the job out of sight, then moves it
 * into place in one rename; it never overwrites or merges a live job, though on POSIX the
 * rename can replace an empty directory created at the destination after its check.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fail, internal, type IscError } from "./errors.js";
import { type RunResult, run } from "./exec.js";
import { isValidJobId, isValidProject, tsToInstant } from "./model.js";
import { entryAt, lstatOrAbsent, realpathOrAbsent } from "./entry.js";
import { DIR_MODE, FILE_MODE, POSIX } from "./modes.js";
import { fullyQualified } from "./service-location.js";
import { archiveDirOf, archivePathOf, checkLiveJob } from "./paths.js";
import { USER_UUID } from "./identity.js";
import { type JobState, type Participant, replay, replayFile, unreadFor } from "./replay.js";
import { type Warn, isPositivelyDead, stillMine, withJobLock } from "./store.js";

/**
 * Resolved absolutely on win32 rather than through PATH, because the exclusion semantics
 * below are BSDTAR's (§10.1 verifies bsdtar 3.8.4 at this path). GNU tar — which Git for
 * Windows ships at `usr\bin\tar.exe` and some installs put on PATH — matches `--exclude`
 * against any part of the whole path instead, so a PATH-resolved `tar` could silently
 * change what a recovery archive excludes.
 */
const TAR =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";

/**
 * The variables tar is given: what it, and the gzip GNU tar runs for `-z`, need to start, find temporary space and read
 * file names, and nothing else. The caller's environment can hold the service's credentials, and tar's error output has
 * been seen to carry bytes of its own memory. tar's option variables stay out too: GNU tar adds `TAR_OPTIONS` to every
 * command line, so an inherited `--exclude` would leave files out of the archive and `--remove-files` would delete the
 * job while it is still being archived; bsdtar reads `TAR_READER_OPTIONS` and `TAR_WRITER_OPTIONS`. The user's own
 * environment is unchanged. Names compare without regard to letter case on Windows, as Windows does.
 */
const TAR_ENV = ["PATH", "SystemRoot", "SystemDrive", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];
const tarVariable = (k: string): boolean =>
  process.platform === "win32" ? TAR_ENV.some((n) => n.toUpperCase() === k.toUpperCase()) : TAR_ENV.includes(k);
export const tarEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => tarVariable(k)));
  // macOS's tar adds AppleDouble members for extended attributes unless COPYFILE_DISABLE is set; only its presence
  // counts, so a fixed value is passed, never the caller's.
  if (process.platform === "darwin" && process.env.COPYFILE_DISABLE !== undefined) env.COPYFILE_DISABLE = "1";
  return env;
};
const tar = (args: string[]) => run(TAR, args, undefined, { env: tarEnv() });

/**
 * A likely cause of a tar failure, in ISC's own words, from a fixed list. ISC never copies tar's error output into a
 * message: it can carry bytes of tar's memory, its environment among them, and a message reaches the service log and,
 * through the CLI, an agent's transcript. When nothing on the list matches, the exit code is all that is reported.
 */
const TAR_CAUSES: readonly [RegExp, string][] = [
  [/couldn't visit directory|no such file or directory|can't stat|cannot stat|couldn't stat/i, "a file or folder went missing while tar read it"],
  [/permission denied|access is denied|operation not permitted/i, "tar was refused access to a file"],
  [/no space left|not enough space|disk full/i, "the disk ran out of space"],
  [/unrecognized archive format|not in gzip format|truncated|damaged|unexpected end of (file|archive)|unexpected eof/i, "the archive is damaged or is not a gzip tar archive"],
];
const likelyCause = (stderr: string): string => {
  const cause = TAR_CAUSES.find(([pattern]) => pattern.test(stderr));
  return cause ? `; likely cause: ${cause[1]}` : "";
};
/** How a tar run that did not succeed ended: its exit code and a likely cause, or the error that kept it from running. */
const tarEnded = (r: RunResult): string =>
  r.failure !== undefined ? `could not be run: ${r.failure.split(":")[0]}` : `exit ${r.code}${likelyCause(r.stderr)}`;

/**
 * §10.1: leave out the job's own lock, `<id>/.lock`, and any basename matching ISC's
 * reserved temporary form `.*.isc-tmp-*`; include everything else, notably `.gitignore`,
 * `.git/` and a user's own file named `.lock` in a subfolder.
 *
 * Checked with bsdtar 3.8.9 (Windows) and GNU tar (Linux): a slash-free pattern matches a
 * member's basename at every depth, and a pattern containing a slash matches at the start
 * of the stored path OR after any `/` in it. `<id>/.lock` therefore also matches a nested
 * folder of the same name, `<id>/sub/<id>/.lock`, and the two tars spell an anchored pattern
 * differently. The completeness check below refuses that case, keeping the job live, rather
 * than let removal delete a file the archive left out.
 */
const excludes = (id: string): string[] => ["--exclude", `${id}/.lock`, "--exclude", ".*.isc-tmp-*"];

/** The basenames §10.1 reserves for ISC's own temporaries (a file being replaced, a lock-break claim): never archived. */
const ISC_TEMP = /^\..*\.isc-tmp-/;

/**
 * Refusals for a job whose tree cannot be preserved as it is. The job stays live and nothing is published; a batch
 * names the job and goes on to the next rather than stop at it every time.
 */
const kept = new WeakSet<Error>();
export const refusedKeptLive = (e: unknown): boolean => e instanceof Error && kept.has(e);
const keptLive = (job: string, reason: string): IscError => { const e = fail("VALIDATION", `${job} was not archived: ${reason}; the job is kept live`, { job }); kept.add(e); return e; };

/**
 * Outcomes a competing transition of the same job leaves, and nothing else: another restore put the job in place or
 * took the archive away first, or another archiver published this job's archive and removed it. Each is marked only
 * where it was seen, at the folders this transition bound; a listing that failed, an archive that could not be read or
 * a folder that moved is never one of them.
 */
const raced = new WeakSet<Error>();
/** A restore that found the job already restored, or its archive already gone, where it was restoring. */
export const competingRestore = (e: unknown): boolean => e instanceof Error && raced.has(e);
const archived = new WeakSet<Error>();
/** An archive that found the job gone and its archive, one ISC can read, in place where it was archiving. */
export const archivedMeanwhile = (e: unknown): boolean => e instanceof Error && archived.has(e);
const unproven = new WeakSet<Error>();
/** An archive that found the job gone but, at its archive's name, something that is not an archive ISC can read. */
export const goneWithoutArchive = (e: unknown): boolean => e instanceof Error && unproven.has(e);
const broken = new WeakSet<Error>(), occupied = new WeakSet<Error>();
/**
 * A job its batch's selection would now skip, though it selected it: when its transition starts, its folder is no longer a
 * valid job (it may be an archived job's leftover folder), or something is already at its archive's final name (another
 * process may have published this job's archive and not yet removed the job, or another job sharing that `_archive` may
 * have published an archive of the same name). A batch names it and goes on, as its selection would have (§10.2 step 1).
 */
export const refusedSinceSelection = (e: unknown): boolean => e instanceof Error && (broken.has(e) || occupied.has(e));
/** Of those, a job whose archive's final name is taken: proof of nothing about whose archive is there, so never cleaned up. */
export const destinationOccupied = (e: unknown): boolean => e instanceof Error && occupied.has(e);

/** The largest log and plan an archived job may hold and still be read back with `isc view --archive`. */
const LOG_BYTES = 64 * 1024 * 1024, PLAN_BYTES = 1024 * 1024;

/** One entry of a job's tree, named as tar names members (`<id>/…`), with what shows it unchanged later. */
interface Entry { member: string; path: string; dir: boolean; ino: number; size: number; mtimeMs: number }

/** A plain job tree: the entries archiving must preserve and may then remove, and ISC's own temporaries. */
export interface PlainTree { physical: string; namespace: string; entries: Entry[]; temps: string[] }

/**
 * The job's tree, if archiving can preserve it as it is, or the reason it cannot.
 *
 * `physical` is the job's folder as `physicalJob` found it. The job must be a real folder
 * there, holding only real folders and regular files with one name each: tar would store a
 * link, a junction's contents, a second name of a file or a special file as something restore
 * does not give back. Windows tar stores a file name through the system's code page, which
 * changes some names (`Ω` becomes `O`) and garbles others, so there names must be ASCII.
 * A name holding a control character cannot be listed exactly on any platform. Entries are
 * examined with `lstat` and never followed. The job's own lock and ISC's own temporaries are
 * not part of the tree.
 */
export async function plainTree(physical: string, id: string): Promise<PlainTree | { refused: string }> {
  const namespace = dirname(physical);
  const top = await lstatOrAbsent(physical);
  if (!top) return { refused: "the job folder is no longer there" };
  if (top.isSymbolicLink() || !top.isDirectory()) {
    return { refused: "the job folder is a link to a folder elsewhere, which removing it would not remove" };
  }
  const entries: Entry[] = [], temps: string[] = [];
  const walk = async (dir: string, rel: string): Promise<string | null> => {
    for (const name of (await readdir(dir)).sort()) {
      const member = `${rel}/${name}`, path = join(dir, name);
      if (member === `${id}/.lock`) continue;
      const s = await lstat(path);
      if (ISC_TEMP.test(name) && s.isFile()) { temps.push(path); continue; }
      if (/[\u0000-\u001f\u007f]/.test(name)) return `${member} has a control character in its name, which tar cannot list exactly`;
      if (process.platform === "win32" && /[^\u0020-\u007e]/.test(name)) {
        return `${member} has a name outside ASCII; Windows tar stores names through the system's code page, which changes or garbles such a name`;
      }
      if (s.isSymbolicLink()) return `${member} is a link or junction`;
      if (s.isDirectory()) {
        entries.push({ member, path, dir: true, ino: s.ino, size: 0, mtimeMs: 0 });
        const inner = await walk(path, member);
        if (inner) return inner;
      } else if (s.isFile()) {
        if (s.nlink !== 1) return `${member} is a file with ${s.nlink} names (hard links)`;
        entries.push({ member, path, dir: false, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs });
      } else return `${member} is a special file, not a folder or a regular file`;
    }
    return null;
  };
  const why = await walk(physical, id);
  return why ? { refused: `${why}, which restore could not give back as it is` } : { physical, namespace, entries, temps };
}

/** Undo tar's escaping of a listed POSIX name (`\\`, `\n`, `\303\251` and the like); Windows names here are ASCII. */
function listedName(raw: string): string {
  const name = raw.replace(/\r$/, "");
  if (process.platform === "win32") return name.replaceAll("\\", "/");
  if (!name.includes("\\")) return name;
  const named: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "\"": 34, "?": 63 };
  return Buffer.concat(name.split(/(\\[0-7]{3}|\\[abfnrtv\\"?])/).map((part) =>
    /^\\[0-7]{3}$/.test(part) ? Buffer.from([parseInt(part.slice(1), 8)])
      : /^\\.$/.test(part) ? Buffer.from([named[part[1]!]!]) : Buffer.from(part, "utf8"))).toString("utf8");
}

/**
 * tar's type listing (`-tvzf`), one row per member, or why it is no evidence: a listing that fails, or that lists a
 * different number of rows from the archive's members (none at all included), has checked no member's type.
 */
async function typeListing(archive: string, members: number): Promise<{ rows: string[] } | { reason: string; missing?: true }> {
  const r = await tar(["-tvzf", archive]);
  if (r.missing) return { reason: `the tar executable ${TAR} was not found to list member types`, missing: true };
  if (r.code !== 0) return { reason: `tar could not list the member types (exit ${r.code}), so no link target was checked` };
  const rows = r.stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
  if (rows.length !== members) return { reason: `tar listed ${rows.length} member types for ${members} members, so no link target was checked` };
  return { rows };
}

/** Whether the archive holds exactly the tree's entries, each as the folder or file it is; a reason when not. */
async function archiveDiffers(archive: string, id: string, tree: PlainTree): Promise<string | null> {
  const names = await tar(["-tzf", archive]);
  if (names.code !== 0) return "tar could not list the archive it wrote";
  const nameLines = names.stdout.split("\n").filter((l) => l.replace(/\r$/, "").length > 0);
  const types = await typeListing(archive, nameLines.length);
  if ("reason" in types) return types.reason;
  const rowLines = types.rows;
  const listed = new Map<string, string>();
  nameLines.forEach((line, i) => {
    const member = listedName(line).replace(/\/+$/, "");
    if (member !== id) listed.set(member, listed.has(member) ? "twice" : rowLines[i]![0]!);
  });
  const missing = tree.entries.filter((e) => !listed.has(e.member)).map((e) => e.member);
  if (missing.length) {
    return `the archive leaves out ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}, which removing the live job would delete`;
  }
  const ours = new Set(tree.entries.map((e) => e.member));
  for (const e of tree.entries) {
    const type = listed.get(e.member);
    if (type !== (e.dir ? "d" : "-")) return `the archive holds ${e.member} as ${type === "twice" ? "two members" : `type ${type}`}, not as the ${e.dir ? "folder" : "file"} it is`;
  }
  const extra = [...listed.keys()].find((m) => !ours.has(m));
  return extra ? `the archive holds ${extra}, which is not in the job` : null;
}

/** What changed between two walks of a plain tree, or null. Folders compare by presence, files by inode, size and time. */
function treeChanged(before: Entry[], after: Entry[]): string | null {
  const then = new Map(before.map((e) => [e.member, e]));
  for (const e of after) {
    const old = then.get(e.member);
    if (!old) return `${e.member} appeared after the archive was written`;
    if (old.dir !== e.dir || (!e.dir && (old.ino !== e.ino || old.size !== e.size || old.mtimeMs !== e.mtimeMs))) {
      return `${e.member} changed after the archive was written`;
    }
    then.delete(e.member);
  }
  const gone = [...then.keys()][0];
  return gone ? `${gone} disappeared after the archive was written` : null;
}

/**
 * Remove a verified tree, deepest first and one entry at a time: a file only while it is
 * still the one archived, a folder only once empty. Anything that arrived or changed after
 * the archive was written therefore stays, and with it the job folder and its lock; the
 * error names where removal stopped. ISC's own temporaries go too: they are never archived.
 */
export async function removeVerifiedTree(tree: PlainTree, lockPath: string): Promise<void> {
  const stop = (path: string, why: string) => Object.assign(new Error(`removal stopped at ${path}: ${why}`), { path });
  for (const temp of tree.temps) await rm(temp, { force: true });
  for (const e of [...tree.entries].reverse()) {
    if (e.dir) {
      try { await rmdir(e.path); }
      catch (err) {
        throw stop(e.path, (err as NodeJS.ErrnoException).code === "ENOTEMPTY" || (err as NodeJS.ErrnoException).code === "EEXIST"
          ? "it holds something the archive does not" : (err as Error).message);
      }
      continue;
    }
    const now = await lstat(e.path).catch(() => null);
    if (!now || !now.isFile() || now.ino !== e.ino || now.size !== e.size || now.mtimeMs !== e.mtimeMs) {
      throw stop(e.path, "it changed after the archive was written");
    }
    await rm(e.path);
  }
  const left = (await readdir(tree.physical)).filter((n) => n !== ".lock");
  if (left.length) throw stop(tree.physical, `it holds ${left[0]}, which the archive does not`);
  await rm(lockPath, { force: true });
  await rmdir(tree.physical);
}

const DAY_MS = 86_400_000;

export interface Eligibility {
  eligible: boolean;
  reason: string;
}

/** The user's console membership (§6.3.3): its record identity, or the reserved session name an older log may hold. */
const isUser = (p: Participant): boolean => p.by === USER_UUID || p.sessionId === "user";

/**
 * Closed AND dormant for at least `minDormantDays` × 24 elapsed hours, with no unread owed to the user (§10).
 *
 * A closed job's unread owed to agent sessions does not keep it live: a session that never reads it would hold it forever,
 * and the archive keeps every record readable (`view --archive`) and restorable with its cursors (`reopen`). Unread owed
 * to an active user membership does keep it live.
 *
 * Dormancy is measured from §5.4 `Last activity` — the `ts` of the highest-sequence
 * VALID record, which deliberately includes post-close `read`, `dismiss` and `leave`
 * receipts, so a job that peers are still draining keeps resetting its own clock. An
 * absent or unparseable last activity is treated as INELIGIBLE rather than as
 * maximally old: an unreadable clock must never authorize deletion of live bytes.
 */
export function evaluateEligibility(state: JobState, minDormantDays: number, now = Date.now()): Eligibility {
  if (!state.closed) return { eligible: false, reason: "the job is open" };

  const user = state.participants.find((p) => p.active && isUser(p) && unreadFor(state, p).length > 0);
  if (user) {
    const n = unreadFor(state, user).length;
    return { eligible: false, reason: `closed, but the user is still owed ${n} message(s)` };
  }
  const owed = state.participants.filter((p) => p.active && unreadFor(state, p).length > 0).length;
  const how = owed ? `closed with ${owed} active participant(s) still owed` : "terminal";

  if (state.lastActivityTs === null) {
    return { eligible: false, reason: "the log has no valid record to date last activity from" };
  }
  const last = tsToInstant(state.lastActivityTs);
  if (!Number.isFinite(last)) {
    return { eligible: false, reason: `last activity '${state.lastActivityTs}' is not a parseable instant` };
  }

  const elapsedDays = (now - last) / DAY_MS;
  if (elapsedDays < minDormantDays) {
    return {
      eligible: false,
      reason: `${how}, but dormant for only ${elapsedDays.toFixed(2)} of the required ${minDormantDays} day(s) since ${state.lastActivityTs}`,
    };
  }
  return {
    eligible: true,
    reason: `${how} and dormant for ${elapsedDays.toFixed(2)} day(s) since ${state.lastActivityTs}`,
  };
}

/** Whether anything, a dangling link included, is at `p`; a path that could not be examined is an error (entry.ts). */
const pathExists = entryAt;

/**
 * §10.2 step 1 makes an existing final archive a hard `VALIDATION` failure, so a job
 * whose archive is already present cannot be archived however closed and dormant it
 * is. `--check` is a preview of what a mutating run would do (§6.3.12), and reporting
 * such a job as "eligible" would be actively misleading — it would fail immediately.
 */
export async function withCollision(jobDir: string, verdict: Eligibility): Promise<Eligibility> {
  if (!verdict.eligible) return verdict;
  const final = archivePathOf(jobDir);
  if (await pathExists(final)) {
    return { eligible: false, reason: `a final archive already exists at ${final}` };
  }
  return verdict;
}

/**
 * Best-effort discard of an unpublished temporary and the private staging folder ISC made
 * for it; §10.2 reports the path when cleanup fails.
 */
async function discardTemp(temp: string, warn: Warn): Promise<void> {
  try {
    await rm(dirname(temp), { recursive: true, force: true });
  } catch {
    warn(`isc: could not remove the temporary archive ${temp}; remove its folder ${dirname(temp)} manually`);
  }
}

type Listing = { ok: true; members: string[] } | { ok: false; reason: string; toolFailure: boolean };

/**
 * `tar -tzf` verification (§10.2 step 3, §10.3 step 1). A nonzero exit OR an empty
 * listing is a failure.
 *
 * `toolFailure` separates "the tar binary could not be run" from "the archive did not
 * validate", because §6.5 maps them differently on the restore path: an archive ISC
 * cannot validate is `VALIDATION`, while an unusable tool is `INTERNAL`.
 *
 * bsdtar terminates listing lines with CRLF on Windows, so `\r` is stripped; without
 * that, every member name would carry a trailing carriage return into path validation.
 */
async function listArchive(archivePath: string): Promise<Listing> {
  const r = await tar(["-tzf", archivePath]);
  if (r.missing) return { ok: false, reason: `the tar executable ${TAR} was not found`, toolFailure: true };
  if (r.code !== 0) return { ok: false, reason: `tar -tzf exited ${r.code}${likelyCause(r.stderr)}`, toolFailure: false };
  const members = r.stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
  if (members.length === 0) return { ok: false, reason: "the archive listing is empty", toolFailure: false };
  return { ok: true, members };
}

/**
 * §10.3 step 1: every member must belong to ONE exact relative `<job-id>/…` tree.
 * Returns a rejection reason, or null when the member is safe.
 *
 * Backslash is treated as a component separator alongside `/`. bsdtar stores `/`, but a
 * foreign archive containing `job-a\..\evil` would escape the tree when extracted on
 * Windows, and §10.3 bars "content outside that tree" — splitting on both makes the
 * `..` rule catch it. Verified that `tar -tzf` does NOT normalize hostile names away:
 * absolute, drive-absolute, `..`-bearing and `./`-prefixed members all appear verbatim
 * in the listing, so validating the listing is a sound pre-extraction gate.
 */
/**
 * §10.3 link safety. `tar -tzf` reports member NAMES only, so a symlink or hardlink
 * member passes name validation while its TARGET can still point outside the reserved
 * tree — and a later member can then be written through it. The verbose listing
 * carries the type flag and the target, so link targets are resolved against the
 * link's own directory and held to the same single-tree rule as any other member.
 *
 * In-tree links are preserved rather than rejected outright: a job may legitimately
 * contain one, and refusing them would make such a job archivable but never
 * restorable. It takes the rows of `typeListing`: a type listing that cannot be read, or that
 * lists another number of rows than the archive has members, is a refusal there, never a clean
 * result, since no link target has then been checked.
 */
function unsafeLinks(rows: readonly string[], id: string): string | null {
  for (const line of rows) {
    const type = line[0];
    if (type !== "l" && type !== "h") continue;
    const m = /^(.*?) (?:-> |link to )(.*)$/.exec(line.slice(line.indexOf(id)));
    if (!m) return `link member could not be parsed for target validation: '${line}'`;
    const [, from, target] = m as unknown as [string, string, string];
    if (target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:/.test(target)) {
      return `link member '${from}' targets an absolute path '${target}'`;
    }
    // Resolve the target against the link's own directory, then re-apply the tree rule.
    const base = from.split(/[/\\]/).slice(0, -1);
    const resolved: string[] = [...base];
    for (const seg of target.split(/[/\\]/)) {
      if (seg === "." || seg.length === 0) continue;
      if (seg === "..") { if (resolved.pop() === undefined) return `link member '${from}' escapes the '${id}/' tree via '${target}'`; }
      else resolved.push(seg);
    }
    if (resolved[0] !== id) return `link member '${from}' targets '${target}', which lies outside the '${id}/' tree`;
  }
  return null;
}

function unsafeMember(member: string, id: string): string | null {
  const m = member.replace(/[/\\]+$/, ""); // directory members carry a trailing separator
  if (m.length === 0) return `empty member path '${member}'`;
  if (m.startsWith("/") || m.startsWith("\\")) return `absolute member path '${member}'`;
  if (/^[A-Za-z]:/.test(m)) return `drive-absolute member path '${member}'`;
  const parts = m.split(/[/\\]/);
  if (parts.some((p) => p === "..")) return `member '${member}' contains a '..' component`;
  if (parts.some((p) => p.length === 0)) return `member '${member}' contains an empty path component`;
  if (parts[0] !== id) return `member '${member}' lies outside the single '${id}/' tree`;
  return null;
}

/** Buffer mode preserves invalid UTF-8; maxBuffer bounds bytes as the child is drained. */
function readMember(archive: string, member: string, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(TAR, ["-xzOf", archive, member], { encoding: "buffer", env: tarEnv(), windowsHide: true, maxBuffer: limit }, (err, stdout, stderr) => {
      if (err) {
        // Never err.message: for a tar that exits non-zero it ends with tar's error output.
        const code: unknown = (err as NodeJS.ErrnoException).code;
        const why = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "the member is larger than the byte limit"
          : typeof code === "number" ? `tar exit ${code}${likelyCause(String(stderr))}`
          : typeof code === "string" ? `tar could not be run: ${code}`
          : "tar was stopped before it finished";
        reject(fail(code === "ENOENT" ? "INTERNAL" : "VALIDATION",
          `cannot read ${member} from ${archive} (byte limit ${limit}): ${why}`, { archive, member }));
      } else resolve(stdout);
    });
  });
}

/** Read the two coordination members in memory; never extract or touch a live copy. */
export async function readArchive(jobDir: string): Promise<{ archive: string; state: JobState; plan: string; planFileTime: string | null }> {
  const archive = archivePathOf(jobDir), id = basename(jobDir);
  if (!isValidJobId(id)) throw fail("VALIDATION", `invalid archive job ID '${id}'`, { archive });
  if (!(await pathExists(archive))) throw fail("NOT_FOUND", `no archive at ${archive}`, { archive });
  return { archive, ...(await inspectArchive(archive, id)) };
}

/**
 * Everything `isc view --archive` checks: one safe `<id>/` member tree, safe links, exactly one regular
 * `events.jsonl` and `plan.md` within their byte limits, both readable, and a log that opens, has its founding
 * join and is closed. Archiving applies it to the archive it has just written, before that archive replaces the job.
 */
async function inspectArchive(archive: string, id: string): Promise<{ state: JobState; plan: string; planFileTime: string | null }> {
  const invalid = (reason: string) => fail("VALIDATION", `${archive}: ${reason}`, { archive });
  const listed = await listArchive(archive);
  if (!listed.ok) throw fail(listed.toolFailure ? "INTERNAL" : "VALIDATION", `${archive}: ${listed.reason}`, { archive });
  for (const member of listed.members) {
    const bad = unsafeMember(member, id);
    if (bad) throw invalid(bad);
  }
  const types = await typeListing(archive, listed.members.length);
  if ("reason" in types) throw types.missing ? fail("INTERNAL", types.reason, { archive }) : invalid(types.reason);
  const badLink = unsafeLinks(types.rows, id);
  if (badLink) throw invalid(badLink);
  // BSD: mode links owner group size month day time name; GNU: mode owner/group size date time name.
  const rows = types.rows.map((line) =>
    /^(\S+)\s+(?:\d+\s+\S+\s+\S+|\S+)\s+(\d+)\s+((?:\S+\s+\d+\s+\S+|\S+\s+\S+))\s+(.+)$/.exec(line));
  const wanted = [[`${id}/events.jsonl`, LOG_BYTES], [`${id}/plan.md`, PLAN_BYTES]] as const;
  let planFileTime: string | null = null;
  for (const [member, limit] of wanted) {
    const matches = rows.filter((r) => r && r[4]!.split(/ -> | link to /)[0]!.replace(/\/$/, "") === member);
    if (listed.members.filter((m) => m.replace(/\/$/, "") === member).length !== 1 || matches.length !== 1) {
      throw invalid(`expected exactly one member ${member}`);
    }
    const row = matches[0]!;
    if (row[1]![0] !== "-") throw invalid(`${member} must be a regular file (type ${row[1]![0]})`);
    if (listed.members.some((m) => m.replaceAll("\\", "/").startsWith(`${member}/`))) throw invalid(`${member} has descendant members`);
    const size = Number(row[2]);
    if (!Number.isSafeInteger(size) || size > limit) throw invalid(`${member} declared size ${row[2]} exceeds byte limit ${limit}`);
    if (member === wanted[1][0]) planFileTime = row[3]!;
  }
  const state = replay(await readMember(archive, wanted[0][0], wanted[0][1]));
  const plan = (await readMember(archive, wanted[1][0], wanted[1][1])).toString("utf8");
  const opened = state.openRecord;
  if (!opened) throw invalid("log contains no accepted job_open record");
  if (!state.events.some((e) => e.kind === "join" && e.seq > opened.seq && e.by === opened.by && e.start_at === 1 && e.groups?.includes("main"))) {
    throw invalid("log contains no accepted founding join by the job creator with start_at 1");
  }
  if (!state.closed) throw invalid("archived job is not closed");
  return { state, plan, planFileTime };
}

/**
 * Reopen only: call under the append lock, after the live reopen has been fsynced, with the
 * archive `restoreFrom` restored from, where it was found then.
 */
export async function removeStaleArchive(archive: string, warn: Warn): Promise<void> {
  try { await rm(archive, { force: true }); }
  catch (err) { warn(`isc: could not remove stale archive ${archive}: ${(err as Error).message}; archive refuses overwrite and automatic batches skip this job while the final archive remains; investigate the retained copies before cleanup`); }
}

/** Archive candidates only; unreadable archives are reported by the caller per item. */
export async function enumerateArchives(root: string, warn: Warn): Promise<{ dir: string; project: string; id: string; archive: string }[]> {
  let namespaces;
  try { namespaces = await readdir(root, { withFileTypes: true }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR") throw fail("VALIDATION", `ISC root is not a directory: ${root}`, { root });
    throw internal(`reading ISC root ${root}`, err);
  }
  const jobs: { dir: string; project: string; id: string; archive: string }[] = [];
  for (const ns of namespaces) {
    if (!ns.isDirectory()) continue;
    if (!isValidProject(ns.name)) { warn(`isc: skipping '${join(root, ns.name)}': not a valid project namespace name`); continue; }
    const dir = join(root, ns.name, "_archive");
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") warn(`isc: skipping '${dir}': ${(err as Error).message}`);
      continue;
    }
    for (const entry of entries) if (entry.isFile() && entry.name.endsWith(".tar.gz")) {
      jobs.push({ dir: join(root, ns.name, entry.name.slice(0, -7)), project: ns.name, id: entry.name.slice(0, -7), archive: join(dir, entry.name) });
    }
  }
  return jobs;
}

/**
 * Where a job physically is, resolved once: the real path of its project folder, wherever
 * links above it lead, with the job's own name there; null when that folder does not exist.
 * An archive works only there from then on, so a link above the job that is re-pointed
 * while it runs (a root moved to another volume, say) never redirects this archive's lock,
 * rechecks, publication or removal; seeing the move before publishing, it stops (`Bound`).
 */
export async function physicalJob(jobDir: string): Promise<string | null> {
  const project = await realpathOrAbsent(dirname(jobDir));
  return project === null ? null : join(project, basename(jobDir));
}

/**
 * A folder an archive or a restore works in: the path it was reached by, and where that led
 * when it was checked. The operation uses only `physical` from then on, and looks again before
 * each effect: a folder moved meanwhile (a root, a project folder or `_archive` re-pointed to
 * another volume, say) stops it with the source and any archive kept, rather than publishing
 * or removing what the move left in the old place.
 */
interface Bound { what: string; named: string; physical: string }

async function bound(what: string, named: string): Promise<Bound | null> {
  const physical = await realpathOrAbsent(named);
  return physical === null ? null : { what, named, physical };
}

/** Restores stopped because a folder moved: never a competing restore's success (see `stoppedByMove`). */
const movedStops = new WeakSet<Error>();

/** Whether `err` is a restore that stopped because a folder it used had moved. */
export const stoppedByMove = (err: unknown): boolean => err instanceof Error && movedStops.has(err);

/** How a bound folder no longer leads where it did when checked, or null when none has moved. */
async function moved(folders: readonly Bound[]): Promise<string | null> {
  for (const f of folders) {
    let now: string;
    try { now = await realpath(f.named); }
    catch (err) { return `${f.what} ${f.named} could no longer be found (${(err as Error).message})`; }
    if (now !== f.physical) return `${f.what} ${f.named} now leads to ${now}, not to ${f.physical} where it was checked`;
  }
  return null;
}

/** The filesystem calls publication uses; a test can stand in for one. */
export interface PublishOps { link: typeof link; unlink: typeof unlink }
const FS: PublishOps = { link, unlink };

/**
 * Put the verified archive at `final` without ever replacing what is there, whoever put it there: two jobs whose
 * `_archive` folders lead to one folder can reach for the same name, and their locks do not serialize each other.
 * A hard link to the temporary refuses an existing name, a dangling link included, in one step; the temporary then
 * goes. Only a hard link does that: a name reserved by an empty file and then replaced, or removed after a failed
 * replacement, is replaced or removed by its path, which may by then hold another job's archive. So where no hard link
 * can be made the archive is refused, the job kept live, rather than published at that risk.
 */
export async function publishExclusive(temp: string, final: string, fs: PublishOps = FS): Promise<void> {
  try {
    await fs.link(temp, final);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw fail("VALIDATION", `another archive is at ${final}; ISC never overwrites it`, { archive: final });
    throw fail("VALIDATION",
      `the archive could not be put at ${final} with a hard link (${(err as Error).message}); without one, this filesystem can't publish an archive without risk of replacing another`,
      { archive: final });
  }
  await fs.unlink(temp).catch(() => {}); // what is left goes with the staging folder, or is named when it cannot
}

/**
 * The full §10.2 ordered transition. Returns the absolute final archive path, where it was
 * written: in the job's physical project folder's `_archive`, wherever that leads.
 *
 * Every numbered step below is a real gate, and the order is normative: verify before
 * serializing so a corrupt archive never reaches the lock; serialize before publishing
 * so a concurrent append cannot be lost; publish before removing so a failure always
 * leaves at least one good copy.
 */
export async function archiveJob(jobDir: string, minDormantDays: number, warn: Warn): Promise<string> {
  // --- 1. Select ------------------------------------------------------------
  // Everything below works on the one physical location found now, never on `jobDir` again.
  const here = await physicalJob(jobDir);
  if (!here) throw fail("NOT_FOUND", `no live job at ${jobDir}`, { job: jobDir });
  const slot = { path: archivePathOf(here) }; // the final archive's name, physical once `_archive` is bound
  try {
    return await transition(jobDir, here, slot, minDormantDays, warn);
  } catch (err) {
    if (err instanceof Error && (err as IscError).code === "NOT_FOUND" && !(await entryAt(here).catch(() => true))) {
      const found = await meanwhile(here, slot.path);
      // Gone here, with a readable archive of it here: another archiver completed this job's transition first.
      if (found?.kind === "archived") archived.add(err);
      // Gone here, with a link that leads nowhere at its archive's name: certainly not its archive, so it is named, not counted.
      else if (found?.kind === "dangling") {
        const e = fail("NOT_FOUND", `${jobDir} is gone, and ${found.why}, so it is not counted as archived`, { job: jobDir });
        unproven.add(e);
        throw e;
      }
      // Anything else there, or an archive that could not be inspected: whether it was archived is unknown, so the batch stops.
      else if (found?.kind === "unknown") {
        throw fail("INTERNAL", `${jobDir} is gone, and ${found.why}, so whether another pass archived it is unknown`, { job: jobDir });
      }
    }
    throw err;
  }
}

/**
 * What is at a vanished job's archive name, in its project's `_archive` where that leads now: `archived` for an
 * archive of this job that the checks `view --archive` applies accept; `dangling` for a link or junction there whose
 * target is proven absent by the same rule as any other name (entry.ts); `unknown`, with why, for anything else there (a folder, a link that leads somewhere, a
 * file that could not be inspected, `tar` unavailable included); null when nothing is there or `_archive` cannot be found.
 */
/**
 * A link's target as the absence check must take it, unchanged, or null when it cannot be: normalizing `hop/../x`
 * to `x` would check another path than the one the link names, since `hop` may itself be a link. A full path is
 * taken as it is, and a plain relative one is placed in the link's own folder without normalizing.
 */
function faithfulTarget(link: string, target: string): string | null {
  const parts = target.split(process.platform === "win32" ? /[\\/]/ : "/");
  if (target === "" || parts.some((p) => p === "." || p === "..")) return null;
  if (fullyQualified(target)) return target;
  const relative = !isAbsolute(target) && !(process.platform === "win32" && /^[A-Za-z]:/.test(target));
  return relative ? `${dirname(link)}${sep}${target}` : null;
}

/**
 * An archived job's leftover folder (§10.2 step 5). A transition that published a job's archive but could not finish
 * removing its folder, because another actor reached into it meanwhile, leaves the folder without its log. When a readable
 * archive of the job is at the folder's archive name and the folder holds nothing but ISC's own lock files of processes
 * that are positively gone, finishing the removal deletes nothing the archive does not hold. `removed` when the folder
 * is gone (with `apply` false: it would be removed); `kept`, with why, when anything else is there or an owner is not
 * shown to be gone; null when the folder is not an archived job's leftover: its log is there, or no readable archive of
 * the job is at its archive name. Nothing is ever deleted but those lock files and the then empty folder.
 */
export type Leftover = { kind: "removed"; archive: string } | { kind: "kept"; archive: string; why: string } | null;
export async function clearLeftover(jobDir: string, apply = true): Promise<Leftover> {
  let archive: string | null = null;
  try {
    const here = await physicalJob(jobDir);
    if (!here) return null;
    // Only a real folder at the job's name: a link or junction there leads to a folder the archive says nothing about.
    const folder = await lstatOrAbsent(here);
    if (folder === null || folder.isSymbolicLink() || !folder.isDirectory()) return null;
    if (await entryAt(join(here, "events.jsonl")).catch(() => true)) return null;
    if ((await meanwhile(here, archivePathOf(here)))?.kind !== "archived") return null;
    archive = archivePathOf(here);
    const found = archive;
    const kept = (why: string): Leftover => ({ kind: "kept", archive: found, why });
    const names = (await readdir(here)).sort();
    let lock: Seen | null = null;
    for (const name of names) {
      // A break claim belongs to the actor breaking the lock (§7.1); only it, or a single recovery actor, may remove it.
      if (/^\.lock\.isc-tmp-break-/.test(name)) return kept(`it holds the break claim ${name}, which only the actor breaking its lock, or one person recovering it, may remove`);
      if (name !== ".lock") return kept(`it holds ${name}, which is not one of ISC's lock files`);
      const info = await lstat(join(here, name), { bigint: true });
      if (!info.isFile()) return kept(`its ${name} is not a plain file`);
      const pid = (await readFile(join(here, name), "utf8")).trim();
      if (!/^[0-9]+$/.test(pid) || !isPositivelyDead(Number(pid))) {
        return kept(`its ${name} names ${/^[0-9]+$/.test(pid) ? `pid ${pid}, which is not shown to be gone` : "no process ISC can check"}`);
      }
      // §7.1's floor, in a preview as in a run: a lock written in the last 30 seconds is never broken.
      if (BigInt(Date.now()) * 1_000_000n - info.mtimeNs <= LOCK_FLOOR_NS) return kept("its .lock was written less than 30 seconds ago");
      lock = { pid, ino: info.ino, mtimeNs: info.mtimeNs };
    }
    if (!apply) return { kind: "removed", archive };
    // The same folder still, before each removal: not a folder a restore has put back at the job's name meanwhile.
    const same = async (): Promise<boolean> => {
      const now = await lstatOrAbsent(here);
      return now !== null && !now.isSymbolicLink() && now.isDirectory() && now.ino === folder.ino && now.dev === folder.dev;
    };
    if (lock !== null) {
      if (!(await same())) return kept("the folder changed while ISC examined it");
      const why = await removeDeadLock(join(here, ".lock"), lock);
      if (why) return kept(why);
    }
    const again = await lstatOrAbsent(here);
    if (again === null) return { kind: "removed", archive };
    if (!(await same())) return kept("the folder changed while ISC removed it");
    try {
      await rmdir(here);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { kind: "removed", archive };
      return kept(`it could not be removed (${code ?? (err as Error).message}); something may have appeared in it`);
    }
    return { kind: "removed", archive };
  } catch (err) {
    // A failure stays with this job: a pass or batch reports it and goes on.
    return archive === null ? null : { kind: "kept", archive, why: `it could not be examined or removed (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})` };
  }
}

/** A lock as a leftover's examination saw it: the process it names, and which file it was. */
type Seen = { pid: string; ino: bigint; mtimeNs: bigint };
/** §7.1's floor: a lock written in the last 30 seconds is never broken, whatever process it names. */
const LOCK_FLOOR_NS = 30_000_000_000n;
/**
 * Removes the lock a leftover's examination saw (older than the floor), the way §7.1 breaks a dead owner's lock: under
 * an exclusive, synced claim named from that lock's owner and time, and only if, under the claim, it is still that file,
 * unchanged, naming the same process, which is still positively gone.
 */
async function removeDeadLock(lockPath: string, seen: Seen): Promise<string | null> {
  const claim = `${lockPath}.isc-tmp-break-${seen.pid}-${seen.mtimeNs / 1_000_000_000n}`;
  let fh;
  try { fh = await open(claim, "wx", FILE_MODE); } catch (err) {
    return `another actor is breaking its lock (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;
  }
  try {
    try { await fh.writeFile(`${process.pid}\n`, "utf8"); await fh.sync(); } finally { await fh.close(); }
    const now = await lstatOrAbsent(lockPath);
    if (now === null) return null;
    const exact = await lstat(lockPath, { bigint: true });
    if (!exact.isFile() || exact.ino !== seen.ino || exact.mtimeNs !== seen.mtimeNs || (await readFile(lockPath, "utf8")).trim() !== seen.pid) {
      return "its lock changed while ISC removed it";
    }
    if (!isPositivelyDead(Number(seen.pid))) return `its .lock names pid ${seen.pid}, which is not shown to be gone`;
    await rm(lockPath, { force: true });
    return null;
  } finally {
    await rm(claim, { force: true }).catch(() => {});
  }
}

/** What a pass or batch says about an archived job's leftover folder. */
export function leftoverLine(canonical: string, dir: string, left: NonNullable<Leftover>): string {
  return left.kind === "removed"
    ? `isc: removed the leftover folder ${dir} of archived job ${canonical}; its archive is ${left.archive}`
    : `isc: skipping ${canonical}: kept the leftover folder ${dir} of its archive ${left.archive}: ${left.why}`;
}

type Meanwhile = { kind: "archived" } | { kind: "dangling" | "unknown"; why: string } | null;
async function meanwhile(here: string, slotPath: string): Promise<Meanwhile> {
  const store = await realpathOrAbsent(dirname(slotPath)).catch(() => null);
  if (store === null) return null;
  const final = join(store, basename(slotPath));
  let found: Stats | null;
  try { found = await lstatOrAbsent(final); }
  catch (err) { return { kind: "unknown", why: `what is at ${final} could not be examined (${(err as Error).message})` }; }
  if (found === null) return null;
  if (found.isSymbolicLink()) {
    const target = await stat(final).catch((e: NodeJS.ErrnoException) => e);
    if (target instanceof Error && target.code === "ENOENT") {
      // `stat` answers ENOENT both when the link's target is missing and when a folder above the target cannot be
      // reached (a disconnected volume, a link there that leads nowhere). Only the first is a link that leads nowhere.
      const raw = await readlink(final).catch(() => null);
      if (raw === null) return { kind: "unknown", why: `${final} is a link or junction whose target could not be read` };
      const to = faithfulTarget(final, raw);
      if (to === null) return { kind: "unknown", why: `${final} is a link or junction to ${raw}, and ISC can't check this link's target faithfully: it has a . or .. part, or is neither a full path nor a plain relative one` };
      const gone = await lstatOrAbsent(to).then((s) => s === null, (e: Error) => e);
      if (gone === true) return { kind: "dangling", why: `${final} is a link or junction that leads nowhere, not an archive` };
      return { kind: "unknown", why: gone === false
        ? `${final} is a link or junction to ${to}, which is there but could not be followed`
        : `${final} is a link or junction to ${to}, which could not be shown to be gone (${gone.message})` };
    }
    return { kind: "unknown", why: `${final} is a link or junction${target instanceof Error ? ` that could not be followed (${target.message})` : ""}, not an archive ISC checked` };
  }
  if (!found.isFile()) return { kind: "unknown", why: `${final} is not a file` };
  try {
    await inspectArchive(final, basename(here));
    return { kind: "archived" };
  } catch (err) {
    return { kind: "unknown", why: `the archive at ${final} could not be inspected as this job's (${(err as Error).message})` };
  }
}

async function transition(jobDir: string, here: string, slot: { path: string }, minDormantDays: number, warn: Warn): Promise<string> {
  const live = await checkLiveJob(here);
  if (!live.ok) {
    // A concurrent archiver that already completed leaves no directory at all. §6.5 maps
    // an absent live job to NOT_FOUND and a present-but-invalid one to VALIDATION;
    // §10.2's "successful skip" for an already-completed transition is the BATCH
    // caller's decision, since this function's contract is to perform a transition.
    if (!(await pathExists(here))) throw fail("NOT_FOUND", `no live job at ${jobDir}`, { job: jobDir });
    if (live.unknown) throw fail("INTERNAL", `the job at ${jobDir} could not be read: ${live.reason}; it is kept live`, { job: jobDir });
    const e = fail("VALIDATION", `invalid job directory ${jobDir}: ${live.reason}`, { job: jobDir });
    broken.add(e);
    throw e;
  }
  const eligible = evaluateEligibility(live.state, minDormantDays);
  if (!eligible.eligible) {
    throw fail("VALIDATION", `${jobDir} is not eligible for archival: ${eligible.reason}`, { job: jobDir });
  }

  const existing = archivePathOf(here);
  if (await pathExists(existing)) {
    const e = fail("VALIDATION", `an archive already exists at ${existing}; ISC never overwrites it`, { archive: existing });
    occupied.add(e);
    throw e;
  }
  // A job archived beyond these sizes could be restored but no longer read with `isc view --archive`.
  // An early answer: the archive's own declared sizes are checked again below.
  for (const [name, limit] of [["events.jsonl", LOG_BYTES], ["plan.md", PLAN_BYTES]] as const) {
    let size: number;
    try { size = (await stat(join(here, name))).size; }
    catch (err) { throw internal(`reading the size of ${join(here, name)}`, err); }
    if (size > limit) {
      throw keptLive(jobDir, `its ${name} is ${size} bytes, more than the ${limit} an archived job can be read back with`);
    }
  }
  const id = basename(jobDir);
  const tree = await plainTree(here, id);
  if ("refused" in tree) throw keptLive(jobDir, tree.refused);

  // --- 2. Compress and capture ---------------------------------------------
  const namedArchiveDir = archiveDirOf(here);
  try {
    await mkdir(namedArchiveDir, { recursive: true, mode: DIR_MODE });
  } catch (err) {
    throw internal(`creating the archive directory ${namedArchiveDir}`, err);
  }
  // `_archive` may lead to another volume; from here on it is used only where it leads now.
  const archiveFolder = await bound("the archive folder", namedArchiveDir);
  if (!archiveFolder) throw fail("INTERNAL", `the archive directory ${namedArchiveDir} could not be found after it was created`, { archive: namedArchiveDir });
  const folders: Bound[] = [{ what: "the job's project folder", named: dirname(jobDir), physical: dirname(here) }, archiveFolder];
  const archiveDir = archiveFolder.physical;
  const finalPath = join(archiveDir, `${basename(here)}.tar.gz`);
  slot.path = finalPath;
  if (await pathExists(finalPath)) {
    const e = fail("VALIDATION", `an archive already exists at ${finalPath}; ISC never overwrites it`, { archive: finalPath });
    occupied.add(e);
    throw e;
  }

  // Captured immediately BEFORE compression and compared for EXACT equality under the
  // lock in step 4. Elapsed-time reasoning is never a substitute (§10.2).
  const capturedHighWater = (await replayFile(join(here, "events.jsonl"))).highWater;

  // tar writes into a folder of its own that only this user can open, so the job's messages are
  // never readable by others while compressed, however open `_archive` itself is; the finished
  // archive is then made private and moved into `_archive` in one rename on the same filesystem.
  const staging = join(archiveDir, `.${id}.isc-tmp-archive-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(staging, { mode: DIR_MODE });
  } catch (err) {
    throw internal(`creating the archive's staging folder ${staging}`, err);
  }
  folders.push({ what: "the archive's staging folder", named: staging, physical: staging });
  const temp = join(staging, `${id}.tar.gz`);
  const made = await tar(["-czf", temp, "-C", tree.namespace, ...excludes(id), id]);
  if (made.missing) throw fail("INTERNAL", `the tar executable ${TAR} was not found`, { tar: TAR });
  if (made.code !== 0) {
    await discardTemp(temp, warn);
    throw fail("INTERNAL", `tar failed to compress ${jobDir} (${tarEnded(made)})`, { job: jobDir });
  }
  // tar creates the file with the umask's mode; once published it is private like the job.
  if (POSIX) {
    try { await chmod(temp, FILE_MODE); }
    catch (err) { await discardTemp(temp, warn); throw internal(`making the temporary archive ${temp} private`, err); }
  }

  // --- 3. Verify ------------------------------------------------------------
  const listed = await listArchive(temp);
  if (!listed.ok) {
    await discardTemp(temp, warn);
    // This is an archive ISC JUST created, so a failed verification is INTERNAL rather
    // than VALIDATION (§6.5) — the fault is ours, not the operator's.
    throw fail("INTERNAL", `verification of the temporary archive ${temp} failed: ${listed.reason}`, { archive: temp });
  }
  // The gates `isc restore` and `isc view --archive` apply: an archive either would refuse never replaces the job.
  try {
    await inspectArchive(temp, id);
  } catch (err) {
    await discardTemp(temp, warn);
    if (err instanceof Error && (err as IscError).code === "VALIDATION") {
      throw keptLive(jobDir, `the archive it wrote does not pass the checks restore and view --archive apply (${err.message.replace(`${temp}: `, "")})`);
    }
    throw err;
  }
  const differs = await archiveDiffers(temp, id, tree);
  if (differs) {
    await discardTemp(temp, warn);
    throw keptLive(jobDir, differs);
  }

  // Detect a completed concurrent archive before acquisition and discard its temporary;
  // acquisition also reports NOT_FOUND if the directory disappears after this check.
  if (!(await pathExists(here))) {
    await discardTemp(temp, warn);
    throw fail("NOT_FOUND", `no live job at ${jobDir}`, { job: jobDir });
  }

  try {
    return await withJobLock(here, warn, async (job) => {
      // --- 4. Serialize and recheck ---------------------------------------
      const abort = (reason: string): never => {
        throw fail("VALIDATION", `archival of ${jobDir} aborted: ${reason}`, { job: jobDir });
      };

      if (job.state.highWater !== capturedHighWater) {
        abort(`the event high-water mark moved from ${capturedHighWater} to ${job.state.highWater} after compression`);
      }
      const still = evaluateEligibility(job.state, minDormantDays);
      if (!still.eligible) abort(still.reason);
      if (!(await pathExists(here))) abort("the live job directory disappeared");
      if (await pathExists(finalPath)) abort(`another archiver published ${finalPath} first`);
      if (!(await stillMine(job.lockPath))) abort(`${job.lockPath} no longer names this process`);
      // Removal deletes exactly the entries archived, so none may have arrived, changed or gone since.
      const now = await plainTree(here, id);
      if ("refused" in now) throw keptLive(jobDir, now.refused);
      const changed = treeChanged(tree.entries, now.entries);
      if (changed) throw keptLive(jobDir, changed);
      // Only the file checked above is published, and only where it was checked.
      const away = await moved(folders);
      if (away) throw keptLive(jobDir, `${away}; nothing was published`);

      // --- 5. Publish, then remove ----------------------------------------
      // The lock serializes this job's actors, not another job reaching for the same final name, so
      // publication itself refuses an archive that is already there; the job is then kept live.
      try {
        await publishExclusive(temp, finalPath);
      } catch (err) {
        if ((err as IscError).code === "VALIDATION") throw keptLive(jobDir, (err as Error).message);
        throw err;
      }
      await rmdir(staging).catch(() => warn(`isc: could not remove the archive's staging folder ${staging}; remove it by hand`));
      const awayNow = await moved(folders.slice(0, 2));
      if (awayNow) {
        throw fail("INTERNAL", `the archive was published to ${finalPath}, but ${awayNow} before the live job ${here} was removed; the archive and the job both remain`,
          { archive: finalPath, job: here });
      }

      // Contents go before .lock: a late writer cannot repair/append a vanished log. A late or
      // changed entry stops removal there, so what the archive does not hold is never deleted.
      try {
        await removeVerifiedTree({ ...now, temps: [...tree.temps, ...now.temps] }, job.lockPath);
      } catch (err) {
        throw fail(
          "INTERNAL",
          `the archive was published to ${finalPath} but the live source ${here} could not be removed (${(err as Error).message}). The archive and what is left of the job both remain; ISC does not delete what the archive does not hold.`,
          { archive: finalPath, job: here },
        );
      }

      if (!(await pathExists(finalPath)) || (await pathExists(here))) {
        throw fail(
          "INTERNAL",
          `the archive transition did not complete: expected ${finalPath} to exist and ${here} to be absent`,
          { archive: finalPath, job: here },
        );
      }
      return finalPath;
    });
  } catch (err) {
    // Any failed recheck, lock failure, or publication failure discards the temporary
    // when possible and leaves the live job untouched. After a successful rename the
    // temporary no longer exists, so a later failure never deletes the published copy.
    // A staging folder that could not be examined is treated as present, so its cleanup is still tried.
    if (await pathExists(staging).catch(() => true)) await discardTemp(temp, warn);
    throw err;
  }
}

/**
 * The full §10.3 ordered transition. Returns the absolute restored destination.
 *
 * `jobDir` is the LIVE job address; the archive is resolved from its project namespace.
 * Restore alone leaves an ordinarily archived job closed; `reopen` resumes coordination
 * and owns its narrowly authorized stale-archive cleanup after log fsync.
 */
export async function restoreJob(jobDir: string, warn: Warn): Promise<string> {
  return (await restoreFrom(jobDir, warn)).dest;
}

/** A restore stopped because a folder it bound now leads elsewhere. */
function movedStop(jobDir: string, why: string, detail: Record<string, unknown>): IscError {
  const stop = fail("VALIDATION", `restore of ${jobDir} stopped: ${why}. The archive is retained and nothing was restored.`, detail);
  movedStops.add(stop);
  return stop;
}

/**
 * `restoreJob`, also reporting the archive it restored from. The job's project folder and
 * `_archive` are each resolved once, and only where they led then is used: the archive read,
 * the staging folder and the destination. A folder moved before the restored job is put in
 * place stops the restore, the archive kept and nothing restored. A caller that already found where
 * the job belongs passes that as `expected`, so a folder moved before this restore starts stops it too.
 */
export async function restoreFrom(jobDir: string, warn: Warn, expected?: string): Promise<{ dest: string; archive: string }> {
  const id = basename(jobDir);
  const named = archivePathOf(jobDir);
  const missing = () => fail("NOT_FOUND", `no archive at ${named}`, { archive: named });
  const project = await bound("the job's project folder", dirname(jobDir));
  if (!project) throw missing();
  if (expected !== undefined && join(project.physical, id) !== expected) {
    throw movedStop(jobDir, `${dirname(jobDir)} now leads to ${project.physical}, not to ${dirname(expected)} where it was checked`, { job: jobDir });
  }
  const archiveFolder = await bound("the archive folder", join(project.physical, "_archive"));
  if (!archiveFolder) throw missing();
  const namespace = project.physical;
  const archivePath = join(archiveFolder.physical, `${id}.tar.gz`);

  if (!(await pathExists(archivePath))) {
    const gone = missing();
    raced.add(gone); // seen gone where this restore bound it: another restore may have taken it
    throw gone;
  }

  // --- 1. Verify the archive and prove the member tree safe BEFORE extraction ---
  const listed = await listArchive(archivePath);
  if (!listed.ok) {
    throw listed.toolFailure
      ? fail("INTERNAL", `could not verify ${archivePath}: ${listed.reason}`, { archive: archivePath })
      : fail("VALIDATION", `${archivePath} is not a valid archive: ${listed.reason}`, { archive: archivePath });
  }
  for (const member of listed.members) {
    const bad = unsafeMember(member, id);
    // Requiring every member's first component to equal `id` is what rejects a second
    // top-level name as well as a wholly foreign tree, so no separate count is needed.
    if (bad) throw fail("VALIDATION", `${archivePath} is unsafe to extract: ${bad}`, { archive: archivePath, member });
  }
  // Member NAMES alone cannot prove the tree safe: a link's target is not a member
  // name, and a later member can be written through an escaping link (§10.3).
  const types = await typeListing(archivePath, listed.members.length);
  if ("reason" in types && types.missing) throw fail("INTERNAL", `could not verify ${archivePath}: ${types.reason}`, { archive: archivePath });
  const badLink = "reason" in types ? types.reason : unsafeLinks(types.rows, id);
  if (badLink) throw fail("VALIDATION", `${archivePath} is unsafe to extract: ${badLink}`, { archive: archivePath });

  // --- 2. Refuse an existing destination; name crashed restores' leftovers ---
  const dest = join(namespace, id);
  const occupied = () => {
    const e = fail("VALIDATION", `the live destination ${dest} already exists; restore never overwrites or merges a live job`, { job: dest });
    raced.add(e); // seen present where this restore bound it: another restore may have put the job there
    return e;
  };
  if (await destinationPresent(dest)) throw occupied();
  await reportOtherRestores(namespace, id, warn);

  // --- 3. Atomic restore: extract into a hidden temporary beside the destination, publish it with one rename ---
  // A failed or interrupted restore never leaves a partly restored job where readers look. The temporary sits in
  // the destination's own folder, so the final rename never crosses filesystems, wherever `_archive` is mounted.
  // Its reserved name is never a job ID, so job enumeration skips it: readers see either no job or the whole
  // verified job, never an extraction in progress. The archive's sole top-level member is `<id>/`, so extracting
  // with the temporary as tar's directory stages `<temp>/<id>/`.
  const temp = join(namespace, `.${id}.isc-tmp-restore-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(temp, { mode: DIR_MODE });
  } catch (err) {
    throw internal(`creating the restore temporary ${temp}`, err);
  }
  const folders: Bound[] = [project, archiveFolder, { what: "the restore's staging folder", named: temp, physical: temp }];
  const staged = join(temp, id);
  try {
    const out = await tar(["-xzf", archivePath, "-C", temp]);
    if (out.missing) {
      throw fail("INTERNAL", `the tar executable ${TAR} was not found; ${archivePath} is retained and nothing was restored`, { archive: archivePath });
    }
    if (out.code !== 0) {
      throw fail("INTERNAL", `tar failed to extract ${archivePath} (${tarEnded(out)}). The archive is retained and nothing was restored.`,
        { archive: archivePath, job: dest });
    }

    // --- 4. Verify the staged copy before it becomes visible ------------------
    const check = await checkLiveJob(staged);
    if (!check.ok) {
      throw fail("VALIDATION", `${archivePath} does not restore to a valid job: ${check.reason}. The archive is retained and nothing was restored.`,
        { archive: archivePath, job: dest });
    }

    // --- 5. Publish in one rename, after checking the destination is absent ---
    // A concurrent restorer that renamed first leaves a nonempty destination, which a
    // directory rename refuses on every supported OS; the loser reports it as occupied.
    // On POSIX the rename can replace an empty directory created after the check; nothing
    // in it is lost, and no partial job is visible either way.
    const away = await moved(folders);
    if (away) throw movedStop(jobDir, away, { archive: archivePath, job: dest });
    if (await destinationPresent(dest)) throw occupied();
    try {
      await rename(staged, dest);
    } catch (err) {
      if (await destinationPresent(dest)) throw occupied();
      throw internal(`moving the restored job into place at ${dest}; the archive is retained and nothing was restored`, err);
    }
  } finally {
    // After a successful rename the temporary is empty; on any failure it holds the
    // only partial copy. Either way it goes, so a failed restore leaves no residue.
    await rm(temp, { recursive: true, force: true }).catch(() =>
      warn(`isc: could not remove the restore temporary ${temp}; remove it by hand`));
  }

  // --- 6. Retain the archive -------------------------------------------------
  return { dest, archive: archivePath };
}

/**
 * The live destination is present unless `lstat` positively finds nothing there: a
 * dangling link or junction occupies the name, and trouble inspecting it is not absence.
 */
async function destinationPresent(dest: string): Promise<boolean> {
  try {
    return await entryAt(dest);
  } catch (err) {
    throw internal(`inspecting the live destination ${dest}; the archive is retained and nothing was restored`, err);
  }
}

/**
 * Another restore's hidden staging folder, which no job or archive enumeration reads and which
 * never blocks this restore. Its presence shows neither that the restore is still running nor
 * that it was interrupted: a process number cannot show that its restorer (perhaps in another
 * PID namespace on a shared root) or that restorer's extractor has stopped writing. ISC never
 * removes it; restore names it, for its owner to remove once both are known to have stopped.
 */
async function reportOtherRestores(namespace: string, id: string, warn: Warn): Promise<void> {
  const pattern = new RegExp(`^\\.${id}\\.isc-tmp-restore-[1-9][0-9]{0,15}-[0-9a-f]+$`);
  let entries;
  try { entries = await readdir(namespace, { withFileTypes: true }); }
  catch (err) {
    // Not knowing whether another restore's staging folder is there blocks nothing: this restore uses its own.
    warn(`isc: could not check ${namespace} for other restores' staging folders for ${id}: ${(err as Error).message}`);
    return;
  }
  for (const entry of entries) {
    if (!pattern.test(entry.name) || !entry.isDirectory()) continue;
    warn(`isc: ${join(namespace, entry.name)} is another restore's staging folder for ${id}, still in use or left by an interrupted restore; ISC ignores it. Remove it by hand only once no restore of ${id} is running and its extraction has ended.`);
  }
}
