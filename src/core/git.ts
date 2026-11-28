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
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { lstatOrAbsent } from "./entry.js";
import { fail, IscError } from "./errors.js";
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
 * credential helpers, maintenance — can run here, and no global or system setting changes
 * what is stored; the job's own repository settings still apply. Settings on the command
 * line then outrank even those:
 * - no hooks: `core.hooksPath` is the platform's null device, below which no folder can exist;
 * - no user-wide attributes or ignore rules, which would change or leave out bytes the snapshot keeps;
 * - no signing: `commit.gpgsign=true` would ask for a key or a passphrase under the lock;
 * - no file-system monitor and no automatic maintenance, either of which Git would start as a
 *   process that outlives the command.
 */
/**
 * Where Git looks for hooks: `/dev/null`, or on Windows `\\.\NUL`, since Git for Windows takes `/dev/null` there as a
 * path from the current drive's root, under which a `dev\null` folder could be made.
 */
const NO_HOOKS = process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null";
const policy = (): string[] => [
  "-c", `core.hooksPath=${NO_HOOKS}`,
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

/** A job's own repository, at its physical location. */
interface JobRepo { dir: string; gitDir: string }

/**
 * The job's own repository, or null when there is none to snapshot into, having warned.
 *
 * `<job>/.git` must be a real folder at the job's physical location, not a link, a
 * junction or a `gitdir:` file, and must not take its objects or its shared folder from
 * another repository: Git would otherwise read and write that other repository. Links on
 * the way to the job (an aliased root, say) are fine; the job's own `.git` is checked where
 * they lead, and Git is then run on that checked location. This keeps a cooperating user's
 * snapshot in its own job; it is not a fence against someone changing the repository
 * between this check and Git's run.
 */
async function jobRepo(jobDir: string, warn: Warn): Promise<JobRepo | null> {
  const declared = join(jobDir, ".git");
  const skip = (why: string): null => {
    warn(`isc: ${declared} ${why}; skipping the job-local recovery snapshot for this invocation`);
    return null;
  };
  let dir: string;
  try { dir = await realpath(jobDir); }
  catch (err) { return skip(`could not be located: ${(err as Error).message}`); }
  const gitDir = join(dir, ".git");
  let kind;
  try { kind = await lstat(gitDir); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return skip("is absent");
    return skip(`could not be examined: ${(err as Error).message}`);
  }
  const foreign = (why: string) => skip(`is not this job's own repository (${why})`);
  if (kind.isSymbolicLink()) return foreign("it is a link");
  if (!kind.isDirectory()) return foreign("it is a file, which points Git at a repository elsewhere");
  // Each check passes only on what was seen: a part that could not be examined skips the snapshot, never counts as absent.
  const at = async (rel: string) => lstatOrAbsent(join(gitDir, rel));
  try {
    for (const [rel, why] of [["commondir", "its commondir file shares another repository's folder"],
      [join("objects", "info", "alternates"), "it borrows objects from another repository"]] as const) {
      if (await at(rel)) return foreign(why);
    }
    for (const rel of ["objects", "refs"]) {
      if ((await at(rel))?.isSymbolicLink()) return foreign(`its ${rel} folder is a link`);
    }
  } catch (err) {
    return skip(`could not be checked: ${(err as Error).message}`);
  }
  return { dir, gitDir };
}

/**
 * Pin an existing-repository operation to the job's OWN repository.
 *
 * §10.5 permits an explicit root override to place a job beneath another repository and
 * requires that "ISC does not inspect or mutate the containing repository". Run from a
 * job directory with no `.git`, a bare `git add -A` would stage that CONTAINING
 * repository. The `<job>/.git` precheck already prevents it; this pin removes the
 * possibility structurally, including under a TOCTOU race on that check.
 */
const inRepo = (repo: JobRepo, args: string[]): string[] => [
  ...policy(),
  `--git-dir=${repo.gitDir}`,
  `--work-tree=${repo.dir}`,
  ...args,
];

const ABSENT_EXECUTABLE = "isc: git executable not found; skipping the job-local recovery snapshot for this invocation";

/** `INTERNAL` naming the failed Git operation (§10.5). Only ever called for a PRESENT executable. */
const gitFailed = (op: string, r: RunResult) => r.timedOut
  ? fail("INTERNAL", `git ${op} did not finish within ${GIT_TIMEOUT_MS / 1000} s and was stopped; a lock file it left in the job's .git folder stays until the user removes it`, { op })
  : r.failure !== undefined
    ? fail("INTERNAL", `git ${op} could not be run: ${r.failure}`, { op })
    : fail("INTERNAL", `git ${op} failed with exit ${r.code}: ${(r.stderr || r.stdout).trim()}`, { op, exit: r.code });

/** What the job's HEAD names: a commit, or a branch that has no commit yet. */
type Head = { kind: "commit"; sha: string } | { kind: "unborn" };

/** `INTERNAL` for a HEAD whose state is unknown: nothing is staged or committed on it. */
const headUnknown = (repo: JobRepo, why: string) => fail("INTERNAL",
  `the job's Git HEAD ${why}, so whether it holds a snapshot is unknown; nothing was staged or committed. Repair or remove the job's .git, then run the command again`,
  { job: repo.dir });

/**
 * The job's HEAD, or null when the executable is absent, having warned. ISC makes its
 * snapshots on a branch, so HEAD must name one, exactly `ref: refs/heads/<name>` with a name
 * Git itself accepts for a branch (`check-ref-format --branch`); a detached HEAD, a tag or
 * another namespace, or a malformed name is unknown. Git's own answer cannot tell a branch
 * with no commit yet from one whose reference is empty or damaged (`rev-parse --verify
 * --quiet` exits 1 silently for both), and treating a damaged one as new would stage and
 * commit on it. So the branch counts as having no commit only on positive evidence that the
 * repository keeps its references as files (its configuration names no other store, and no
 * `reftable` folder is there) and that none of them names the branch: no reference file,
 * looked up without following links, and no `packed-refs` line. Anything else, a timeout
 * included, throws before anything is staged.
 */
async function headOf(repo: JobRepo, warn: Warn): Promise<Head | null> {
  const step = async (op: string, args: string[], ok: (r: RunResult) => boolean): Promise<RunResult | null> => {
    const r = await snapshot(inRepo(repo, args), repo.dir);
    if (r.missing) { warn(ABSENT_EXECUTABLE); return null; }
    if (!ok(r)) throw gitFailed(op, r);
    return r;
  };
  const quiet = (r: RunResult) => r.code === 0 || (r.code === 1 && !r.timedOut && r.stderr.trim() === "");
  // Git reads the repository first: a folder that is no repository fails here, naming the operation.
  const head = await step("rev-parse HEAD", ["rev-parse", "--verify", "--quiet", "HEAD"], quiet);
  if (!head) return null;
  // Which branch HEAD names, from the HEAD file itself: Git's own symbolic-ref also fails on a damaged branch file.
  let text: string;
  try {
    const file = join(repo.gitDir, "HEAD");
    if (!(await lstat(file)).isFile()) throw headUnknown(repo, "file is not a regular file");
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err instanceof IscError) throw err;
    throw headUnknown(repo, `file could not be read (${(err as Error).message})`);
  }
  const name = /^ref: refs\/heads\/([^\n]+)\n?$/.exec(text)?.[1];
  if (name === undefined) {
    const named = /^ref: (\S+)\s*$/.exec(text)?.[1];
    throw headUnknown(repo, head.code === 0 && !named
      ? `is detached at ${head.stdout.trim()}, not on a branch, where ISC makes its snapshots`
      : named ? `names ${named}, which is not a branch` : "names no branch");
  }
  const ref = `refs/heads/${name}`;
  const format = await step("check-ref-format", ["check-ref-format", "--branch", name], (r) => !r.timedOut && (r.code === 0 || r.code === 128 || r.code === 1));
  if (!format) return null;
  if (format.code !== 0 || format.stdout.trim() !== name) throw headUnknown(repo, `names ${ref}, which is not a valid branch name`);
  if (head.code === 0) {
    const sha = head.stdout.trim();
    const commit = await step("rev-parse HEAD^{commit}", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], (r) => r.code === 0 || (r.code === 1 && !r.timedOut));
    if (!commit) return null;
    if (commit.code === 1) throw headUnknown(repo, `names ${sha}, which is not a commit in its repository`);
    return { kind: "commit", sha };
  }
  // The repository must keep its references as files, where their absence can be seen.
  const store = await step("config extensions.refStorage", ["config", "--local", "--get", "extensions.refStorage"], (r) => !r.timedOut && (r.code === 0 || r.code === 1));
  if (!store) return null;
  if (store.code === 0 && store.stdout.trim() !== "files") {
    throw headUnknown(repo, `names the branch ${ref} in a ${store.stdout.trim()} reference store, which ISC does not read`);
  }
  const absent = async (rel: string[], what: string): Promise<void> => {
    try {
      await lstat(join(repo.gitDir, ...rel));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw headUnknown(repo, `names the branch ${ref}, and its ${what} could not be examined (${(err as Error).message})`);
    }
    throw headUnknown(repo, what === "reference file"
      ? `names the branch ${ref}, whose reference file Git could not read`
      : `names the branch ${ref} in a repository with a ${what}, which ISC does not read`);
  };
  await absent(ref.split("/"), "reference file");
  await absent(["reftable"], "reftable folder");
  let packed = "";
  try {
    if ((await lstat(join(repo.gitDir, "packed-refs"))).isSymbolicLink()) throw headUnknown(repo, `names the branch ${ref}, and its packed-refs file is a link`);
    packed = await readFile(join(repo.gitDir, "packed-refs"), "utf8");
  } catch (err) {
    if (err instanceof IscError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw headUnknown(repo, `names the branch ${ref}, whose packed-refs file could not be read (${(err as Error).message})`);
  }
  if (packed.split(/\r?\n/).some((line) => line.split(" ")[1] === ref)) {
    throw headUnknown(repo, `names the branch ${ref}, which packed-refs lists but Git could not read`);
  }
  return { kind: "unborn" };
}

export async function gitAvailable(): Promise<boolean> {
  return !(await snapshot(["--version"])).missing;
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
  const r = await snapshot([...policy(), "init", "-q", "--template=", jobDir]);
  if (r.missing) {
    warn("isc: git executable not found; the job is created without a local recovery repository");
    return false;
  }
  // A present executable whose `init` fails is not absence (§10.5).
  if (r.code !== 0) throw gitFailed("init", r);
  return true;
}

/**
 * A boundary commit. Returns "unavailable" iff the executable or the job's own repository
 * is absent, having warned exactly once; any other Git failure throws `INTERNAL` naming
 * the failed operation.
 *
 * A job initialized while Git was absent has no repository and stays LOCALLY DEGRADED
 * forever: §10.5 forbids lazy initialization, so a later-appearing executable does not
 * change this answer.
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
  const repo = await jobRepo(jobDir, warn);
  if (!repo) return "unavailable";
  // Nothing is staged on a HEAD whose state is unknown.
  if (!(await headOf(repo, warn))) return "unavailable";

  const add = await snapshot(inRepo(repo, ["add", "-A"]), repo.dir);
  if (add.missing) {
    warn(ABSENT_EXECUTABLE);
    return "unavailable";
  }
  if (add.code !== 0) throw gitFailed("add -A", add);

  // Two `-m` arguments render as `<subject>\n\n<trailers>` — exactly the §10.5 form.
  // `--cleanup=verbatim` keeps an agent-supplied reason byte-exact; the default mode for
  // `-m` is `whitespace`, which strips trailing whitespace and collapses blank lines.
  const message = trailers.length > 0 ? ["-m", subject, "-m", trailers.join("\n")] : ["-m", subject];
  const commit = await snapshot([...IDENTITY, ...inRepo(repo, ["commit", "--no-verify", "--cleanup=verbatim", ...message])], repo.dir);
  if (commit.missing) {
    warn(ABSENT_EXECUTABLE);
    return "unavailable";
  }
  if (commit.code !== 0) throw gitFailed("commit", commit);
  return "committed";
}

/**
 * Inspect `HEAD:events.jsonl` with the ordinary tolerant replay rules for the `close`
 * recovery check (§6.3.11). Warns once and returns "unavailable" when the executable or
 * the job's own repository is absent.
 *
 * "present" means HEAD's committed log accepts a `job_close` at exactly `closeSeq`.
 * No commit yet, or no log at HEAD, is "absent" — both mean the close snapshot still has
 * to be created. Any other Git failure, a timeout included, throws: an unknown HEAD is not
 * an absent one, and no further Git command runs on it. Replay is used rather than a text
 * search because §6.3.11 asks whether HEAD CONTAINS THAT ACCEPTED CLOSE, and a
 * `job_close` line can be present in the bytes yet rejected by replay (duplicate close,
 * unopened log, inactive author).
 */
export async function headHasCloseSeq(jobDir: string, closeSeq: number, warn: Warn): Promise<"present" | "absent" | "unavailable"> {
  const repo = await jobRepo(jobDir, warn);
  if (!repo) return "unavailable";
  const step = async (op: string, args: string[], ok: (r: RunResult) => boolean): Promise<RunResult | null> => {
    const r = await snapshot(inRepo(repo, args), repo.dir);
    if (r.missing) { warn(ABSENT_EXECUTABLE); return null; }
    if (!ok(r)) throw gitFailed(op, r);
    return r;
  };
  // A branch with no commit yet, shown positively, is absent; a HEAD whose state is unknown throws (headOf).
  const head = await headOf(repo, warn);
  if (!head) return "unavailable";
  if (head.kind === "unborn") return "absent";
  const sha = head.sha;
  const listed = await step("ls-tree HEAD", ["ls-tree", "--name-only", sha, "--", "events.jsonl"], (r) => r.code === 0);
  if (!listed) return "unavailable";
  if (listed.stdout.trim() !== "events.jsonl") return "absent";
  const log = await step("cat-file HEAD:events.jsonl", ["cat-file", "blob", `${sha}:events.jsonl`], (r) => r.code === 0);
  if (!log) return "unavailable";
  const committed = replay(log.stdout);
  return committed.closed && committed.closeSeq === closeSeq ? "present" : "absent";
}
