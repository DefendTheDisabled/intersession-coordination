/**
 * Archive and restore — SPEC-ISC v0.5 §10.1–§10.4.
 *
 * The complete archive policy is ONE rule: compress terminal jobs dormant for at least
 * `archive.minDormantDays` × 24 elapsed hours. Terminality — closed with an empty unread
 * set for every active participant — supplies the "finished versus merely old"
 * guarantee that age alone cannot, which is why no accumulation threshold, size trigger,
 * archive-until-satisfied loop or candidate-preference heuristic exists here.
 *
 * Both transitions are ordered so that FAILURE IS CONSERVATIVE. Archive verifies before
 * it serializes, serializes before it publishes, and publishes before it removes; if a
 * step fails, the live job is still there. Restore validates the whole member tree
 * before it extracts a single byte, and never overwrites or merges a live destination.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fail, internal } from "./errors.js";
import { run } from "./exec.js";
import { tsToInstant } from "./model.js";
import { archiveDirOf, archivePathOf, checkLiveJob } from "./paths.js";
import { type JobState, isTerminal, replayFile, unreadFor } from "./replay.js";
import { type Warn, withJobLock } from "./store.js";

/**
 * §10.1 fixes `.tar.gz` via the OS `tar` binary and records the target Windows host as
 * verified at `C:\Windows\System32\tar.exe` (bsdtar 3.8.4).
 *
 * That path is used directly on win32 rather than resolving the bare name through PATH,
 * because the exclusion semantics this module depends on are BSDTAR's. GNU tar — which
 * Git for Windows ships at `usr\bin\tar.exe` and which some installs place on PATH —
 * matches `--exclude` against any part of the whole path instead, so a PATH-resolved
 * `tar` could silently change which files are excluded from a recovery archive.
 */
const TAR =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";

/**
 * §10.1: exclude any recursively named `.lock` and any basename matching
 * `.*.isc-tmp-*`; include everything else, notably `.gitignore` and `.git/`.
 *
 * The pattern semantics were VERIFIED against bsdtar 3.8.4, not assumed, because the
 * plausible guesses are wrong in opposite directions:
 *
 *   - A slash-free pattern matches each member's BASENAME at every depth, and excluding
 *     a directory excludes its subtree. `.lock` therefore removes `job/.lock`,
 *     `job/sub/.lock` and `job/sub/deep/.lock` while keeping `keep.lock.md` and `mylock`.
 *   - A pattern CONTAINING a slash is matched against the whole stored member path
 *     anchored at its start, with `*` spanning `/`. `sub/.lock` consequently matches
 *     nothing at all, because every stored member begins `job-id/`.
 *   - `*.lock`, the obvious "make it recursive" fix, is wrong the other way: it would
 *     also remove any `foo.lock` at any depth, which §10.1 does not ask for.
 */
const EXCLUDES = ["--exclude", ".lock", "--exclude", ".*.isc-tmp-*"];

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
 * §10.2 step 4 requires confirming lock ownership before publishing. `store.ts` keeps
 * its equivalent private, so the one-line read is repeated here rather than widening
 * that module's surface from an adjacent implementation.
 */
async function ownsLock(lockPath: string): Promise<boolean> {
  try {
    return (await readFile(lockPath, "utf8")).trim() === String(process.pid);
  } catch {
    return false;
  }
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
  const r = await run(TAR, ["-tzf", archivePath]);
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
 * restorable.
 */
async function unsafeLinks(archivePath: string, id: string): Promise<string | null> {
  const r = await run(TAR, ["-tvzf", archivePath]);
  if (r.missing || r.code !== 0) return null; // listArchive already gated tool and archive validity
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

  // --- 2. Compress and capture ---------------------------------------------
  const archiveDir = archiveDirOf(jobDir);
  try {
    await mkdir(archiveDir, { recursive: true });
  } catch (err) {
    throw internal(`creating the archive directory ${archiveDir}`, err);
  }

  // Captured immediately BEFORE compression and compared for EXACT equality under the
  // lock in step 4. Elapsed-time reasoning is never a substitute (§10.2).
  const capturedHighWater = (await replayFile(join(jobDir, "events.jsonl"))).highWater;

  const id = basename(jobDir);
  const temp = join(archiveDir, `.${id}.${process.pid}-${randomBytes(6).toString("hex")}.tar.gz.part`);
  const made = await run(TAR, ["-czf", temp, "-C", dirname(jobDir), ...EXCLUDES, id]);
  if (made.missing) throw fail("INTERNAL", `the tar executable ${TAR} was not found`, { tar: TAR });
  if (made.code !== 0) {
    await discardTemp(temp, warn);
    throw fail("INTERNAL", `tar failed to compress ${jobDir} (exit ${made.code}): ${made.stderr.trim()}`, { job: jobDir });
  }

  // --- 3. Verify ------------------------------------------------------------
  const listed = await listArchive(temp);
  if (!listed.ok) {
    await discardTemp(temp, warn);
    // This is an archive ISC JUST created, so a failed verification is INTERNAL rather
    // than VALIDATION (§6.5) — the fault is ours, not the operator's.
    throw fail("INTERNAL", `verification of the temporary archive ${temp} failed: ${listed.reason}`, { archive: temp });
  }

  // A racing archiver that finished while we compressed leaves nothing to lock; taking
  // the lock first would surface that as an opaque INTERNAL from lock acquisition.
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
      if (!(await ownsLock(job.lockPath))) abort(`${job.lockPath} no longer names this process`);

      // --- 5. Publish, then remove ----------------------------------------
      // The absence of `finalPath` was just confirmed under the lock that serializes
      // every ISC actor on this job, which is what makes this rename non-overwriting
      // within §7's trusted-local, cooperating-process scope.
      try {
        await rename(temp, finalPath);
      } catch (err) {
        throw internal(`publishing the archive to ${finalPath}`, err);
      }

      // Removing the live source includes this operation's own `.lock` (§10.2 step 5).
      // `withJobLock`'s release then finds no lock naming this process and does nothing.
      try {
        await rm(jobDir, { recursive: true, force: true });
      } catch (err) {
        throw fail(
          "INTERNAL",
          `the archive was published to ${finalPath} but the live source ${jobDir} could not be removed: ${(err as Error).message}. Both paths remain; ISC does not delete the only known-good copy.`,
          { archive: finalPath, job: jobDir },
        );
      }

      // Success is reported only when the final archive exists and the source is absent.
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
 * A restored job stays closed, so it supports reading and inspection only — coordination
 * resumes in a new job.
 */
export async function restoreJob(jobDir: string, _warn: Warn): Promise<string> {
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

  // --- 2. Refuse an existing destination, then reserve it exclusively ---------
  const dest = join(namespace, id);
  const occupied = () =>
    fail("VALIDATION", `the live destination ${dest} already exists; restore never overwrites or merges a live job`, { job: dest });
  if (await pathExists(dest)) throw occupied();
  try {
    await mkdir(namespace, { recursive: true });
  } catch (err) {
    throw internal(`creating the project namespace ${namespace}`, err);
  }
  try {
    // Deliberately NOT recursive: EEXIST is exactly how the loser of a concurrent
    // restore discovers it lost, and it must be reported as an existing destination.
    await mkdir(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw occupied();
    throw internal(`reserving the restore destination ${dest}`, err);
  }

  // --- 3. Extract FROM THE NAMESPACE ----------------------------------------
  // The archive's sole top-level member is `<id>/`, so extracting with the namespace as
  // tar's directory populates the reserved directory; extracting with `dest` as the root
  // would instead produce `<id>/<id>/`.
  const out = await run(TAR, ["-xzf", archivePath, "-C", namespace]);
  if (out.missing) {
    throw fail("INTERNAL", `the tar executable ${TAR} was not found; ${archivePath} is retained and ${dest} remains for inspection`, {
      archive: archivePath,
      job: dest,
    });
  }
  if (out.code !== 0) {
    // The archive is untouched; the partial destination is reported and stays a refusal
    // boundary for later restores until a human deliberately removes it (§10.3).
    throw fail(
      "INTERNAL",
      `tar failed to extract ${archivePath} (exit ${out.code}): ${out.stderr.trim()}. The archive is retained and the partial destination ${dest} remains for inspection.`,
      { archive: archivePath, job: dest },
    );
  }

  // --- 4. Retain the archive -------------------------------------------------
  return dest;
}
