/**
 * Archive, restore and read-only archive inspection.
 *
 * Terminality — closed with an empty unread set for every active participant — supplies
 * the "finished versus merely old" guarantee age alone cannot. That is why no
 * accumulation threshold, size trigger, archive-until-satisfied loop or
 * candidate-preference heuristic exists here, and why none should be added.
 *
 * Both transitions are ordered so that FAILURE IS CONSERVATIVE. Archive verifies before
 * it serializes, serializes before it publishes, and publishes before it removes; if a
 * step fails, at least one known-good copy remains. Before it publishes, it shows that
 * restore's own gate and `isc view --archive`'s checks accept the archive it just wrote,
 * and that the archive holds every path removal would delete. Restore validates the whole member tree
 * before it extracts a single byte, stages and verifies the job out of sight, then moves it
 * into place in one rename; it never overwrites or merges a live job, though on POSIX the
 * rename can replace an empty directory created at the destination after its check.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fail, internal, type IscError } from "./errors.js";
import { run } from "./exec.js";
import { isValidJobId, isValidProject, tsToInstant } from "./model.js";
import { DIR_MODE, FILE_MODE, POSIX } from "./modes.js";
import { archiveDirOf, archivePathOf, checkLiveJob } from "./paths.js";
import { type JobState, isTerminal, replay, replayFile, unreadFor } from "./replay.js";
import { type Warn, stillMine, withJobLock } from "./store.js";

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
 * The caller's environment without tar's own option variables. GNU tar adds `TAR_OPTIONS`
 * to every command line, so an inherited `--exclude` would leave files out of the archive
 * and `--remove-files` would delete the job while it is still being archived; bsdtar reads
 * `TAR_READER_OPTIONS` and `TAR_WRITER_OPTIONS`. The user's own environment is unchanged.
 */
const tarEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TAR_(OPTIONS|READER_OPTIONS|WRITER_OPTIONS)$/i.test(k)));
const tar = (args: string[]) => run(TAR, args, undefined, { env: tarEnv() });

/**
 * §10.1: leave out the job's own lock, `<id>/.lock`, and any basename matching ISC's
 * reserved temporary form `.*.isc-tmp-*`; include everything else, notably `.gitignore`,
 * `.git/` and a user's own file named `.lock` in a subfolder.
 *
 * Checked with bsdtar 3.8.9 (Windows) and GNU tar (Linux): a slash-free pattern matches a
 * member's basename at every depth, and a pattern containing a slash matches at the start
 * of the stored path OR after any `/` in it. `<id>/.lock` therefore also matches a nested
 * folder of the same name, `<id>/sub/<id>/.lock`; neither tar anchors it further. The
 * completeness check under the lock (`membersToKeep`) refuses that case rather than let
 * removal delete a file the archive left out.
 */
const excludes = (id: string): string[] => ["--exclude", `${id}/.lock`, "--exclude", ".*.isc-tmp-*"];
const RESERVED_TEMP = /^\..*\.isc-tmp-/;

/**
 * Refusals for a job whose tree cannot be preserved as it is. The job stays live and nothing is published; a batch
 * names the job and goes on to the next rather than stop at it every time.
 */
const kept = new WeakSet<Error>();
export const refusedKeptLive = (e: unknown): boolean => e instanceof Error && kept.has(e);
const keptLive = (job: string, reason: string): IscError => { const e = fail("VALIDATION", `${job} was not archived: ${reason}; the job is kept live`, { job }); kept.add(e); return e; };

/** The largest log and plan an archived job may hold and still be read back with `isc view --archive`. */
const LOG_BYTES = 64 * 1024 * 1024, PLAN_BYTES = 1024 * 1024;

/**
 * Every path below the job that removing it deletes and the archive must therefore hold,
 * as tar names members (`<id>/…`, `/`-separated): all but the job's own lock and ISC's
 * reserved temporaries. Links are listed, never followed; `links` names them, because
 * Windows tar stores the contents of a folder junction as if they were the job's own.
 */
async function membersToKeep(jobDir: string, id: string): Promise<{ keep: string[]; links: string[] }> {
  const keep: string[] = [], links: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const member = `${rel}/${e.name}`;
      if (member === `${id}/.lock` || RESERVED_TEMP.test(e.name)) continue;
      keep.push(member);
      if (e.isSymbolicLink()) links.push(member);
      else if (e.isDirectory()) await walk(join(dir, e.name), member);
    }
  };
  await walk(jobDir, id);
  return { keep, links };
}

const DAY_MS = 86_400_000;

export interface Eligibility {
  eligible: boolean;
  reason: string;
}

/**
 * Terminal AND dormant for at least `minDormantDays` × 24 elapsed hours (§10).
 *
 * Terminality is evaluated FIRST and short-circuits, because it is the complete
 * eligibility precondition before dormancy: age alone never qualifies a job.
 *
 * Dormancy is measured from §5.4 `Last activity` — the `ts` of the highest-sequence
 * VALID record, which deliberately includes post-close `read`, `dismiss` and `leave`
 * receipts, so a job that peers are still draining keeps resetting its own clock. An
 * absent or unparseable last activity is treated as INELIGIBLE rather than as
 * maximally old: an unreadable clock must never authorize deletion of live bytes.
 */
export function evaluateEligibility(state: JobState, minDormantDays: number, now = Date.now()): Eligibility {
  if (!state.closed) return { eligible: false, reason: "the job is open" };

  const owed = state.participants.find((p) => p.active && unreadFor(state, p).length > 0);
  if (owed) {
    const n = unreadFor(state, owed).length;
    return { eligible: false, reason: `closed, but active participant ${owed.sessionId} is still owed ${n} message(s)` };
  }
  // `isTerminal` remains the authority; the search above only supplies a specific reason.
  if (!isTerminal(state)) return { eligible: false, reason: "the job is not terminal" };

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
      reason: `terminal, but dormant for only ${elapsedDays.toFixed(2)} of the required ${minDormantDays} day(s) since ${state.lastActivityTs}`,
    };
  }
  return {
    eligible: true,
    reason: `terminal and dormant for ${elapsedDays.toFixed(2)} day(s) since ${state.lastActivityTs}`,
  };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * §10.2 step 1 makes an existing final archive a hard `VALIDATION` failure, so a job
 * whose archive is already present cannot be archived however terminal and dormant it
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

/** Best-effort discard of an unpublished temporary; §10.2 reports the path when cleanup fails. */
async function discardTemp(temp: string, warn: Warn): Promise<void> {
  try {
    await rm(temp, { force: true });
  } catch {
    warn(`isc: could not remove the temporary archive ${temp}; remove it manually`);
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
  if (r.code !== 0) return { ok: false, reason: `tar -tzf exited ${r.code}: ${r.stderr.trim()}`, toolFailure: false };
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
 * restorable. A type listing that cannot be read is a refusal, never a clean result:
 * without it, no link target has been checked.
 */
async function unsafeLinks(archivePath: string, id: string, verbose?: string): Promise<string | null> {
  const r = verbose === undefined ? await tar(["-tvzf", archivePath]) : { code: 0, missing: false, stdout: verbose };
  if (r.missing) return `the tar executable ${TAR} was not found to list member types`;
  if (r.code !== 0) return `tar could not list the member types (exit ${r.code}), so no link target was checked`;
  for (const raw of r.stdout.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length === 0) continue;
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
    execFile(TAR, ["-xzOf", archive, member], { encoding: "buffer", env: tarEnv(), windowsHide: true, maxBuffer: limit }, (err, stdout) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        reject(fail(code === "ENOENT" ? "INTERNAL" : "VALIDATION",
          `cannot read ${member} from ${archive} (byte limit ${limit}): ${err.message}`, { archive, member }));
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
  const verbose = await tar(["-tvzf", archive]);
  if (verbose.missing) throw fail("INTERNAL", `the tar executable ${TAR} was not found`, { archive });
  if (verbose.code !== 0) throw invalid("tar type listing failed");
  const badLink = await unsafeLinks(archive, id, verbose.stdout);
  if (badLink) throw invalid(badLink);
  // BSD: mode links owner group size month day time name; GNU: mode owner/group size date time name.
  const rows = verbose.stdout.split(/\r?\n/).filter(Boolean).map((line) =>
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

/** Reopen only: call under the append lock, after the live reopen has been fsynced. */
export async function removeStaleArchive(jobDir: string, warn: Warn): Promise<void> {
  const archive = archivePathOf(jobDir);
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
 * The full §10.2 ordered transition. Returns the absolute final archive path.
 *
 * Every numbered step below is a real gate, and the order is normative: verify before
 * serializing so a corrupt archive never reaches the lock; serialize before publishing
 * so a concurrent append cannot be lost; publish before removing so a failure always
 * leaves at least one good copy.
 */
export async function archiveJob(jobDir: string, minDormantDays: number, warn: Warn): Promise<string> {
  // --- 1. Select ------------------------------------------------------------
  const live = await checkLiveJob(jobDir);
  if (!live.ok) {
    // A concurrent archiver that already completed leaves no directory at all. §6.5 maps
    // an absent live job to NOT_FOUND and a present-but-invalid one to VALIDATION;
    // §10.2's "successful skip" for an already-completed transition is the BATCH
    // caller's decision, since this function's contract is to perform a transition.
    if (!(await pathExists(jobDir))) throw fail("NOT_FOUND", `no live job at ${jobDir}`, { job: jobDir });
    throw fail("VALIDATION", `invalid job directory ${jobDir}: ${live.reason}`, { job: jobDir });
  }
  const eligible = evaluateEligibility(live.state, minDormantDays);
  if (!eligible.eligible) {
    throw fail("VALIDATION", `${jobDir} is not eligible for archival: ${eligible.reason}`, { job: jobDir });
  }

  const finalPath = archivePathOf(jobDir);
  if (await pathExists(finalPath)) {
    throw fail("VALIDATION", `an archive already exists at ${finalPath}; ISC never overwrites it`, { archive: finalPath });
  }
  // A job archived beyond these sizes could be restored but no longer read with `isc view --archive`.
  for (const [name, limit] of [["events.jsonl", LOG_BYTES], ["plan.md", PLAN_BYTES]] as const) {
    const size = (await stat(join(jobDir, name)).catch(() => null))?.size ?? 0;
    if (size > limit) {
      throw keptLive(jobDir, `its ${name} is ${size} bytes, more than the ${limit} an archived job can be read back with`);
    }
  }

  // --- 2. Compress and capture ---------------------------------------------
  const archiveDir = archiveDirOf(jobDir);
  try {
    await mkdir(archiveDir, { recursive: true, mode: DIR_MODE });
  } catch (err) {
    throw internal(`creating the archive directory ${archiveDir}`, err);
  }

  // Captured immediately BEFORE compression and compared for EXACT equality under the
  // lock in step 4. Elapsed-time reasoning is never a substitute (§10.2).
  const capturedHighWater = (await replayFile(join(jobDir, "events.jsonl"))).highWater;

  const id = basename(jobDir);
  const temp = join(archiveDir, `.${id}.${process.pid}-${randomBytes(6).toString("hex")}.tar.gz.part`);
  const made = await tar(["-czf", temp, "-C", dirname(jobDir), ...excludes(id), id]);
  if (made.missing) throw fail("INTERNAL", `the tar executable ${TAR} was not found`, { tar: TAR });
  if (made.code !== 0) {
    await discardTemp(temp, warn);
    throw fail("INTERNAL", `tar failed to compress ${jobDir} (exit ${made.code}): ${made.stderr.trim()}`, { job: jobDir });
  }
  // tar creates the file with the umask's mode; the archive holds the job's messages, so it is private like the job.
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
  const held = new Set(listed.members.map((m) => m.replaceAll("\\", "/").replace(/\/+$/, "")));

  // Detect a completed concurrent archive before acquisition and discard its temporary;
  // acquisition also reports NOT_FOUND if the directory disappears after this check.
  if (!(await pathExists(jobDir))) {
    await discardTemp(temp, warn);
    throw fail("NOT_FOUND", `no live job at ${jobDir}`, { job: jobDir });
  }

  try {
    return await withJobLock(jobDir, warn, async (job) => {
      // --- 4. Serialize and recheck ---------------------------------------
      const abort = (reason: string): never => {
        throw fail("VALIDATION", `archival of ${jobDir} aborted: ${reason}`, { job: jobDir });
      };

      if (job.state.highWater !== capturedHighWater) {
        abort(`the event high-water mark moved from ${capturedHighWater} to ${job.state.highWater} after compression`);
      }
      const still = evaluateEligibility(job.state, minDormantDays);
      if (!still.eligible) abort(still.reason);
      if (!(await pathExists(jobDir))) abort("the live job directory disappeared");
      if (await pathExists(finalPath)) abort(`another archiver published ${finalPath} first`);
      if (!(await stillMine(job.lockPath))) abort(`${job.lockPath} no longer names this process`);
      // Removal deletes everything but the lock, so the archive must hold every other path the job has now,
      // and hold a link as a link: one tar followed would copy another folder in and restore it as the job's own.
      const tree = await membersToKeep(jobDir, id);
      const left = tree.keep.filter((m) => !held.has(m));
      if (left.length) throw keptLive(jobDir, `the archive leaves out ${left.slice(0, 3).join(", ")}${left.length > 3 ? ` and ${left.length - 3} more` : ""}, which removing the live job would delete`);
      const followed = tree.links.find((l) => [...held].some((m) => m.startsWith(`${l}/`)));
      if (followed) throw keptLive(jobDir, `tar copied the contents of ${followed}, a link to a folder elsewhere, into the archive`);

      // --- 5. Publish, then remove ----------------------------------------
      // The absence of `finalPath` was just confirmed under the lock that serializes
      // every ISC actor on this job, which is what makes this rename non-overwriting
      // within §7's trusted-local, cooperating-process scope.
      try {
        await rename(temp, finalPath);
      } catch (err) {
        throw internal(`publishing the archive to ${finalPath}`, err);
      }

      // Contents go before .lock: a late writer cannot repair/append a vanished log;
      // final rmdir or cleanup failures can still leave an invalid directory or residue.
      try {
        for (const name of await readdir(jobDir)) {
          if (name !== ".lock") await rm(join(jobDir, name), { recursive: true, force: true });
        }
        await rm(job.lockPath, { force: true });
        await rmdir(jobDir);
      } catch (err) {
        throw fail(
          "INTERNAL",
          `the archive was published to ${finalPath} but the live source ${jobDir} could not be removed: ${(err as Error).message}. Both paths remain; ISC does not delete the only known-good copy.`,
          { archive: finalPath, job: jobDir },
        );
      }

      if (!(await pathExists(finalPath)) || (await pathExists(jobDir))) {
        throw fail(
          "INTERNAL",
          `the archive transition did not complete: expected ${finalPath} to exist and ${jobDir} to be absent`,
          { archive: finalPath, job: jobDir },
        );
      }
      return finalPath;
    });
  } catch (err) {
    // Any failed recheck, lock failure, or publication failure discards the temporary
    // when possible and leaves the live job untouched. After a successful rename the
    // temporary no longer exists, so a later failure never deletes the published copy.
    if (await pathExists(temp)) await discardTemp(temp, warn);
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
  const id = basename(jobDir);
  const namespace = dirname(jobDir);
  const archivePath = archivePathOf(jobDir);

  if (!(await pathExists(archivePath))) {
    throw fail("NOT_FOUND", `no archive at ${archivePath}`, { archive: archivePath });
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
  const badLink = await unsafeLinks(archivePath, id);
  if (badLink) throw fail("VALIDATION", `${archivePath} is unsafe to extract: ${badLink}`, { archive: archivePath });

  // --- 2. Refuse an existing destination; name crashed restores' leftovers ---
  const dest = join(namespace, id);
  const occupied = () =>
    fail("VALIDATION", `the live destination ${dest} already exists; restore never overwrites or merges a live job`, { job: dest });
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
  const staged = join(temp, id);
  try {
    const out = await tar(["-xzf", archivePath, "-C", temp]);
    if (out.missing) {
      throw fail("INTERNAL", `the tar executable ${TAR} was not found; ${archivePath} is retained and nothing was restored`, { archive: archivePath });
    }
    if (out.code !== 0) {
      throw fail("INTERNAL", `tar failed to extract ${archivePath} (exit ${out.code}): ${out.stderr.trim()}. The archive is retained and nothing was restored.`,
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
  return dest;
}

/**
 * The live destination is present unless `lstat` positively finds nothing there: a
 * dangling link or junction occupies the name, and trouble inspecting it is not absence.
 */
async function destinationPresent(dest: string): Promise<boolean> {
  try {
    await lstat(dest);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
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
