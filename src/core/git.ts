/**
 * Job-local Git recovery snapshots — SPEC-ISC v0.5 §10.5.
 *
 * Git here mitigates EXTERNAL reversion — host snapshot restoration and logical-mtime
 * regression have both reverted files in this project's history. It is explicitly not an
 * ISC log-integrity mechanism: append locking, owner confirmation and torn-tail repair
 * own that. Every function below therefore fails soft on absence and never repairs,
 * lazily initializes, or touches a containing repository.
 *
 * A commit is a recovery snapshot of DIRECTORY STATE, not an authorship record: `git
 * add -A` deliberately collects concurrent work by other participants and intervening
 * event appends, and the recorded UUID identifies only the actor who triggered the
 * snapshot.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fail } from "./errors.js";
import { type RunResult, run } from "./exec.js";
import { replay } from "./replay.js";
import type { Warn } from "./store.js";

/** The Git result reported by `close` (§6.3.11) and `edit-done` (§6.3.15). */
export type GitOutcome = "committed" | "committed-recovery" | "already-committed" | "unavailable";

/**
 * Deterministic local author configuration (§10.5), so a boundary commit does not depend
 * on ambient user configuration.
 *
 * Verified rather than assumed: against a repository whose global AND system config are
 * both absent, a bare `git commit` fails `128 fatal: unable to auto-detect email
 * address`, while the same commit carrying these two `-c` overrides succeeds with both
 * author and committer exactly `ISC <isc@local.invalid>`. `-c` is therefore sufficient
 * and no `git config` write into the job repository is needed.
 */
const IDENTITY = ["-c", "user.name=ISC", "-c", "user.email=isc@local.invalid"];

/**
 * Pin an existing-repository operation to the job's OWN repository.
 *
 * §10.5 permits an explicit root override to place a job beneath another repository and
 * requires that "ISC does not inspect or mutate the containing repository". Run from a
 * job directory with no `.git`, a bare `git add -A` would stage that CONTAINING
 * repository. The `<job>/.git` precheck already prevents it; this pin removes the
 * possibility structurally, including under a TOCTOU race on that check.
 */
const inRepo = (jobDir: string, args: string[]): string[] => [
  `--git-dir=${join(jobDir, ".git")}`,
  `--work-tree=${jobDir}`,
  ...args,
];

const ABSENT_EXECUTABLE = "isc: git executable not found; skipping the job-local recovery snapshot for this invocation";

/** `INTERNAL` naming the failed Git operation (§10.5). Only ever called for a PRESENT executable. */
const gitFailed = (op: string, r: RunResult) =>
  fail("INTERNAL", `git ${op} failed with exit ${r.code}: ${(r.stderr || r.stdout).trim()}`, { op, exit: r.code });

/** True when the `git` executable itself is present. */
export async function gitAvailable(): Promise<boolean> {
  return !(await run("git", ["--version"])).missing;
}

/**
 * True when the job carries its own repository. A job validly initialized while Git was
 * absent has none and stays LOCALLY DEGRADED forever: §10.5 forbids lazy initialization,
 * so a later-appearing executable does not change this answer.
 */
async function hasJobRepo(jobDir: string): Promise<boolean> {
  try {
    return (await stat(join(jobDir, ".git"))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `init` path: create the job-local repository. Returns false iff the executable is
 * absent, having warned once.
 *
 * §10.5: "For `init`, the CLI checks executable availability only: no job-local
 * repository exists until the required `git init` creates it." Attempting the command is
 * that check. `.gitignore` is NOT written here — §10.5 requires `init` to create it even
 * when Git is absent, so it belongs to the caller's unconditional init sequence.
 */
export async function initJobRepo(jobDir: string, warn: Warn): Promise<boolean> {
  const r = await run("git", ["init", "-q", jobDir]);
  if (r.missing) {
    warn("isc: git executable not found; the job is created without a local recovery repository");
    return false;
  }
  // A present executable whose `init` fails is not absence (§10.5).
  if (r.code !== 0) throw gitFailed("init", r);
  return true;
}

/**
 * A boundary commit — the only automatic ones in v1 are normal/forced `edit-done` and
 * the first successful `close`. Returns "unavailable" iff the executable or
 * `<jobDir>/.git` is absent, having warned exactly once; any other Git failure throws
 * `INTERNAL` naming the failed operation.
 *
 * The caller supplies `subject` and `trailers` so the byte-exact §10.5 forms live at the
 * command sites that know their fields; this function only assembles and records them.
 */
export async function commitBoundary(
  jobDir: string,
  subject: string,
  trailers: string[],
  warn: Warn,
): Promise<"committed" | "unavailable"> {
  if (!(await hasJobRepo(jobDir))) {
    warn(`isc: ${join(jobDir, ".git")} is absent; skipping the job-local recovery snapshot for this invocation`);
    return "unavailable";
  }

  const add = await run("git", inRepo(jobDir, ["add", "-A"]), jobDir);
  if (add.missing) {
    warn(ABSENT_EXECUTABLE);
    return "unavailable";
  }
  if (add.code !== 0) throw gitFailed("add -A", add);

  // Two `-m` arguments render as `<subject>\n\n<trailers>` — exactly the §10.5 form.
  // `--cleanup=verbatim` keeps an agent-supplied reason byte-exact; the default mode for
  // `-m` is `whitespace`, which strips trailing whitespace and collapses blank lines.
  const message = trailers.length > 0 ? ["-m", subject, "-m", trailers.join("\n")] : ["-m", subject];
  const commit = await run("git", [...IDENTITY, ...inRepo(jobDir, ["commit", "--cleanup=verbatim", ...message])], jobDir);
  if (commit.missing) {
    warn(ABSENT_EXECUTABLE);
    return "unavailable";
  }
  if (commit.code !== 0) throw gitFailed("commit", commit);
  return "committed";
}

/**
 * Inspect `HEAD:events.jsonl` with the ordinary tolerant replay rules for the `close`
 * recovery check (§6.3.11).
 *
 * "present" means HEAD's committed log accepts a `job_close` at exactly `closeSeq`.
 * HEAD absent, or the file absent at HEAD, is "absent" — both mean the close snapshot
 * still has to be created. Replay is used rather than a text search because §6.3.11 asks
 * whether HEAD CONTAINS THAT ACCEPTED CLOSE, and a `job_close` line can be present in
 * the bytes yet rejected by replay (duplicate close, unopened log, inactive author).
 */
export async function headHasCloseSeq(jobDir: string, closeSeq: number): Promise<"present" | "absent" | "unavailable"> {
  if (!(await hasJobRepo(jobDir))) return "unavailable";
  const r = await run("git", inRepo(jobDir, ["show", "HEAD:events.jsonl"]), jobDir);
  if (r.missing) return "unavailable";
  if (r.code !== 0) return "absent";
  const head = replay(r.stdout);
  return head.closed && head.closeSeq === closeSeq ? "present" : "absent";
}
