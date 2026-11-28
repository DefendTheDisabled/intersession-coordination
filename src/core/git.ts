/**
 * Job-local Git recovery snapshots.
 *
 * Git here mitigates EXTERNAL reversion — host snapshot restoration and logical-mtime
 * regression have both reverted files in this project's history. It is explicitly not an
 * ISC log-integrity mechanism: append locking, owner confirmation and torn-tail repair
 * own that. Every function below therefore fails soft on absence and never repairs,
 * lazily initializes, or touches a containing repository.
 *
 * A commit snapshots DIRECTORY STATE, not authorship: `git add -A` deliberately collects
 * other participants' concurrent work, and the UUID names only the actor who triggered it.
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
 * Tests exclude ambient identity and disable Git's platform-dependent identity guess:
 * a bare commit must fail, while these per-command overrides must produce author and
 * committer exactly `ISC <isc@local.invalid>`. No repository configuration write is
 * needed.
 */
const IDENTITY = ["-c", "user.name=ISC", "-c", "user.email=isc@local.invalid"];

/** A snapshot Git command that has not finished in this long is stopped: it holds the job's append lock. */
export const GIT_TIMEOUT_MS = 120_000;

/** Git's name for "no file" on every platform; Git for Windows reads it as the null device too. */
const NO_FILE = "/dev/null";

/**
 * The snapshot runs only Git itself, in the job's own repository, whatever the user's Git
 * setup is. It reads none of the user's or the system's Git configuration (see
 * `snapshotEnv`), so nothing named there — hooks, filter programs, signing, a monitor,
 * credential helpers, maintenance — can run here, and only the job's own repository
 * settings apply. Settings on the command line then outrank even those:
 * - no hooks: `core.hooksPath` names a folder inside the job's repository that ISC never creates;
 * - no user-wide attributes or ignore rules, which would change or leave out bytes the snapshot keeps;
 * - no signing: `commit.gpgsign=true` would ask for a key or a passphrase under the lock;
 * - no file-system monitor and no automatic maintenance, either of which Git would start as a
 *   process that outlives the command.
 */
const policy = (gitDir: string): string[] => [
  "-c", `core.hooksPath=${join(gitDir, "isc-no-hooks")}`,
  "-c", `core.attributesFile=${NO_FILE}`,
  "-c", `core.excludesFile=${NO_FILE}`,
  "-c", "commit.gpgsign=false",
  "-c", "core.fsmonitor=false",
  "-c", "maintenance.auto=false",
  "-c", "gc.auto=0",
];

/**
 * The caller's environment without Git's own variables, reading no user or system Git
 * configuration. A hook or script that runs ISC can carry `GIT_DIR`, `GIT_WORK_TREE`,
 * `GIT_INDEX_FILE` and the like, which would point `init` or `add` at another repository,
 * plus injected settings, identity and an exec path; all of them go. The user's global and
 * the system configuration files, and the system attributes file, are replaced by none.
 */
export function snapshotEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)));
  return { ...own, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: NO_FILE, GIT_ATTR_NOSYSTEM: "1" };
}

const snapshot = (args: string[], cwd?: string) => run("git", args, cwd, { env: snapshotEnv(), timeoutMs: GIT_TIMEOUT_MS });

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
  ...policy(join(jobDir, ".git")),
  `--git-dir=${join(jobDir, ".git")}`,
  `--work-tree=${jobDir}`,
  ...args,
];

const ABSENT_EXECUTABLE = "isc: git executable not found; skipping the job-local recovery snapshot for this invocation";

/** `INTERNAL` naming the failed Git operation (§10.5). Only ever called for a PRESENT executable. */
const gitFailed = (op: string, r: RunResult) => r.timedOut
  ? fail("INTERNAL", `git ${op} did not finish within ${GIT_TIMEOUT_MS / 1000} s and was stopped`, { op })
  : fail("INTERNAL", `git ${op} failed with exit ${r.code}: ${(r.stderr || r.stdout).trim()}`, { op, exit: r.code });

export async function gitAvailable(): Promise<boolean> {
  return !(await snapshot(["--version"])).missing;
}

/**
 * A job initialized while Git was absent has no repository and stays LOCALLY DEGRADED
 * forever: §10.5 forbids lazy initialization, so a later-appearing executable does not
 * change this answer.
 */
async function hasJobRepo(jobDir: string): Promise<boolean> {
  try {
    return (await stat(join(jobDir, ".git"))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Create the job-local repository. Returns false iff the executable is absent, having
 * warned once — attempting the command IS §10.5's availability check.
 *
 * `.gitignore` is deliberately NOT written here: §10.5 requires `init` to create it even
 * when Git is absent, so it belongs to the caller's unconditional sequence.
 */
export async function initJobRepo(jobDir: string, warn: Warn): Promise<boolean> {
  // An empty template: the user's template folder, and any hooks in it, is not copied in.
  const r = await snapshot([...policy(join(jobDir, ".git")), "init", "-q", "--template=", jobDir]);
  if (r.missing) {
    warn("isc: git executable not found; the job is created without a local recovery repository");
    return false;
  }
  // A present executable whose `init` fails is not absence (§10.5).
  if (r.code !== 0) throw gitFailed("init", r);
  return true;
}

/**
 * A boundary commit. Returns "unavailable" iff the executable or `<jobDir>/.git` is
 * absent, having warned exactly once; any other Git failure throws `INTERNAL` naming
 * the failed operation.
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

  const add = await snapshot(inRepo(jobDir, ["add", "-A"]), jobDir);
  if (add.missing) {
    warn(ABSENT_EXECUTABLE);
    return "unavailable";
  }
  if (add.code !== 0) throw gitFailed("add -A", add);

  // Two `-m` arguments render as `<subject>\n\n<trailers>` — exactly the §10.5 form.
  // `--cleanup=verbatim` keeps an agent-supplied reason byte-exact; the default mode for
  // `-m` is `whitespace`, which strips trailing whitespace and collapses blank lines.
  const message = trailers.length > 0 ? ["-m", subject, "-m", trailers.join("\n")] : ["-m", subject];
  const commit = await snapshot([...IDENTITY, ...inRepo(jobDir, ["commit", "--no-verify", "--cleanup=verbatim", ...message])], jobDir);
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
  const r = await snapshot(inRepo(jobDir, ["show", "HEAD:events.jsonl"]), jobDir);
  if (r.missing) return "unavailable";
  if (r.code !== 0) return "absent";
  const head = replay(r.stdout);
  return head.closed && head.closeSeq === closeSeq ? "present" : "absent";
}
