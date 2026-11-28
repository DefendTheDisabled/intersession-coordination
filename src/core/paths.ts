/**
 * Root resolution, project namespaces, job addressing, and the live-job predicate.
 * Linked worktrees derive the same namespace; the root depends on no checkout.
 *
 * The live-job predicate is implemented ONCE here because root status, the plugin
 * scan, archive selection and every explicit command consume it and must agree (§5).
 * Each surface renders a failure differently, so the predicate returns a reason
 * rather than choosing an exit symbol.
 */
import { open as openFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { lstatOrAbsent } from "./entry.js";
import { fail, internal } from "./errors.js";
import { run } from "./exec.js";
import { fullPathRefusal, fullyQualified, stateFolder } from "./service-location.js";
import { isValidJobId, isValidProject } from "./model.js";
import { RESERVED_TMP } from "./plan.js";
import { type JobState, replayFile } from "./replay.js";

export interface JobAddress {
  /** Normalized absolute live-job directory path. */
  dir: string;
  project: string;
  id: string;
  /** `<project>/<id>` (§5). */
  canonical: string;
}

/**
 * The root used when none is chosen: `isc` in acf-opencode's own state folder, so every project and worktree a home's
 * sessions work in shares one root, whatever the folders' layout, and another home (a test home, or one built from a
 * copy) has its own unless a root is configured. It depends on no checkout, and nothing is written to choose it.
 */
export function defaultRoot(env: NodeJS.ProcessEnv = process.env, home: () => string = homedir): string {
  try {
    return join(stateFolder(env, home), "isc");
  } catch (err) {
    const xdg = env.XDG_STATE_HOME;
    throw fail("VALIDATION", `${(err as Error).message}; ISC's default root is in that folder, so set it or choose a root (--root, ISC_ROOT or the config's root)`, { XDG_STATE_HOME: xdg ?? null });
  }
}

/**
 * The main repository's root, whose folder name is the project of a bare job ID.
 *
 * `git rev-parse --show-toplevel` cannot be used: it returns a LINKED WORKTREE's root,
 * not a stable project namespace. `--git-common-dir` resolves to the main repository's
 * `.git` from every linked worktree, so worktrees of one repository share the project.
 */
export async function mainRepositoryRoot(cwd: string): Promise<string> {
  const r = await run("git", ["rev-parse", "--git-common-dir"], cwd);
  if (r.missing || r.code !== 0 || r.stdout.trim().length === 0) {
    // Any failure, not only a folder outside every repository: Git may be missing, or may refuse the folder.
    const why = r.missing || r.failure !== undefined ? "Git could not be run here" : "no Git project could be found here";
    throw fail("NOT_FOUND", `a bare job ID takes its project from the Git repository the command runs in, and ${why}; give the job's full address, <project>/<job>`, { cwd });
  }
  // The output may legally be relative (commonly ".git"); resolve against invocation cwd.
  return dirname(resolve(cwd, r.stdout.trim()));
}

/** The caller namespace is the EXACT basename of the main repository root; never sanitized (§5). */
export function projectFromMainRoot(mainRoot: string): string {
  const name = basename(mainRoot);
  if (!isValidProject(name)) {
    throw fail("VALIDATION", `repository basename '${name}' is not a valid ISC project name; give the job's full address, <project>/<job>, instead`, { project: name });
  }
  return name;
}

export interface ResolverInput {
  cwd: string;
  rootFlag?: string | null;
  envRoot?: string | null;
  configRoot?: string | null;
  /** The environment the default root is read from; the process's own when absent. */
  env?: NodeJS.ProcessEnv;
}

export interface Resolver {
  root(): Promise<string>;
  callerProject(): Promise<string>;
  job(arg: string): Promise<JobAddress>;
}

/**
 * Root precedence, in this exact order (§6.1): `--root`, nonempty absolute `ISC_ROOT`,
 * the config `root` key, then the default root in acf-opencode's state folder. The
 * selected value is normalized to an absolute path and need not exist. Git is run at
 * most once, and only for a bare job ID's project.
 */
export function createResolver(input: ResolverInput): Resolver {
  let git: Promise<string> | null = null;
  const mainRoot = () => (git ??= mainRepositoryRoot(input.cwd));

  const root = async (): Promise<string> => {
    if (input.rootFlag != null) {
      if (!fullyQualified(input.rootFlag)) throw fail("VALIDATION", fullPathRefusal("--root", input.rootFlag), { root: input.rootFlag });
      return resolve(input.rootFlag);
    }
    const env = input.envRoot;
    if (env != null && env.length > 0) {
      // §6.1 step 2 admits a "nonempty ABSOLUTE" ISC_ROOT. A present-but-relative
      // value is a semantically invalid value, which §6.5 maps to VALIDATION.
      // Silently ignoring it would be the worst outcome: the operator believes they
      // redirected ISC's storage and jobs are created somewhere else entirely. The
      // plugin always exports an absolute value, so a relative one is always hand-set.
      if (!fullyQualified(env)) {
        throw fail("VALIDATION", fullPathRefusal("ISC_ROOT", env), { root: env });
      }
      return resolve(env);
    }
    if (input.configRoot != null) return input.configRoot;
    return defaultRoot(input.env);
  };

  const callerProject = async (): Promise<string> => projectFromMainRoot(await mainRoot());

  const job = async (arg: string): Promise<JobAddress> => {
    // An absolute --job bypasses root and namespace resolution entirely (§6.1).
    if (isAbsolute(arg) && !fullyQualified(arg)) throw fail("VALIDATION", fullPathRefusal("a --job path", arg), { job: arg });
    if (isAbsolute(arg)) {
      const dir = resolve(arg);
      const id = basename(dir);
      const project = basename(dirname(dir));
      if (!isValidJobId(id)) throw fail("VALIDATION", `job path basename '${id}' is not a valid job ID`, { job: arg });
      if (!isValidProject(project)) throw fail("VALIDATION", `job path parent '${project}' is not a valid project name`, { job: arg });
      return { dir, project, id, canonical: `${project}/${id}` };
    }
    const slash = arg.indexOf("/");
    if (slash >= 0) {
      const project = arg.slice(0, slash);
      const id = arg.slice(slash + 1);
      if (!isValidProject(project)) throw fail("VALIDATION", `'${project}' is not a valid project name`, { job: arg });
      if (!isValidJobId(id)) throw fail("VALIDATION", `'${id}' is not a valid job ID`, { job: arg });
      const r = await root();
      return { dir: join(r, project, id), project, id, canonical: `${project}/${id}` };
    }
    if (!isValidJobId(arg)) throw fail("VALIDATION", `'${arg}' is not a valid job ID`, { job: arg });
    // Local addressing still needs the common-.git derivation for the caller namespace.
    const [r, project] = [await root(), await callerProject()];
    return { dir: join(r, project, arg), project, id: arg, canonical: `${project}/${arg}` };
  };

  return { root, callerProject, job };
}

/**
 * `unknown` marks a job that could not be examined (a failed read, not a missing or invalid file): it is not live,
 * and nothing may be inferred from it either, such as which machine queue is current.
 */
export type LiveJobResult = { ok: true; state: JobState } | { ok: false; reason: string; unknown?: true };

/**
 * Why "not found" from following a path is not yet "nothing there": null when nothing is at the path (entry.ts),
 * else the reason it is unknown, a link or junction that leads nowhere included.
 */
async function notFoundReason(path: string, name: string): Promise<string | null> {
  try {
    return (await lstatOrAbsent(path)) === null ? null : `${name} is a link or junction that leads nowhere`;
  } catch (err) {
    return (err as Error).message;
  }
}

/** null for a regular file, else why not: `missing` when nothing is there, `unknown` when it could not be examined. */
async function regularFile(path: string, name: string): Promise<{ reason: string; unknown?: true } | null> {
  try {
    return (await stat(path)).isFile() ? null : { reason: `${name} is not a regular file` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const why = await notFoundReason(path, name);
      return why === null ? { reason: `${name} is missing` } : { reason: why, unknown: true };
    }
    return { reason: `${name} could not be examined: ${(err as Error).message}`, unknown: true };
  }
}

/**
 * The live-job predicate (§5): an unarchived direct child whose name is a valid job
 * ID, whose `events.jsonl` and `plan.md` are readable regular files, and whose log
 * contains an accepted `job_open` plus a LATER accepted founding `join` by that
 * record's creator identity with `start_at:1` and `main` in its groups.
 *
 * "Creator identity" is compared as the FULL stored UUID. §5.2 enumerates the
 * comparisons that use the session component alone — membership, cursor,
 * authorship-exclusion and HOLD/RELEASE — and this predicate is not among them.
 * `init` writes both records in one append, so the readings never differ for a
 * conforming writer; they differ only for an externally edited log.
 */
export async function checkLiveJob(dir: string, loadState = replayFile): Promise<LiveJobResult> {
  if (!isValidJobId(basename(dir))) return { ok: false, reason: "directory name is not a valid job ID" };
  try {
    if (!(await stat(dir)).isDirectory()) return { ok: false, reason: "path is not a directory" };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const why = await notFoundReason(dir, "the job directory");
      return why === null ? { ok: false, reason: "job directory does not exist" } : { ok: false, reason: why, unknown: true };
    }
    return { ok: false, reason: `the job directory could not be examined: ${(err as Error).message}`, unknown: true };
  }
  for (const name of ["events.jsonl", "plan.md"]) {
    const bad = await regularFile(join(dir, name), name);
    if (bad) return { ok: false, ...bad };
  }
  // "Readable" is shown by reading: a regular plan the user cannot open would be published, or archived, unreadable.
  try {
    await (await openFile(join(dir, "plan.md"), "r")).close();
  } catch (err) {
    return { ok: false, reason: `plan.md could not be opened for reading: ${(err as Error).message}`, unknown: true };
  }

  let state: JobState;
  try {
    state = await loadState(join(dir, "events.jsonl"));
  } catch (err) {
    return { ok: false, reason: `events.jsonl could not be read: ${(err as Error).message}`, unknown: true };
  }
  const open = state.openRecord;
  if (!open) return { ok: false, reason: "log contains no accepted job_open record" };
  const founding = state.events.find(
    (e) => e.kind === "join" && e.seq > open.seq && e.by === open.by && e.start_at === 1 && (e.groups ?? []).includes("main"),
  );
  if (!founding) return { ok: false, reason: "log contains no accepted founding join by the job creator with start_at 1" };
  return { ok: true, state };
}

export interface JobDirRef {
  project: string;
  id: string;
  dir: string;
}

/**
 * Enumerate candidate job directories under a root, excluding every `_archive`.
 * An absent root is an empty successful no-op that creates nothing (§6.1, §8.3).
 * Invalid direct-child NAMES are logged and skipped here; directories with valid
 * names that fail the live-job predicate are the caller's to report.
 */
export async function enumerateJobDirs(root: string, log: (m: string) => void): Promise<JobDirRef[]> {
  const out: JobDirRef[] = [];
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ONLY absence is the specified empty successful no-op. A regular file in the
    // root's place is an unsuitable path kind, and any other failure is a real
    // filesystem error — neither may masquerade as an empty root (§6.5).
    if (code === "ENOENT") return out;
    if (code === "ENOTDIR") throw fail("VALIDATION", `ISC root is not a directory: ${root}`, { root });
    throw internal(`reading ISC root ${root}`, err);
  }
  for (const pe of projects) {
    if (!pe.isDirectory()) continue;
    if (!isValidProject(pe.name)) {
      log(`isc: skipping '${join(root, pe.name)}': not a valid project namespace name`);
      continue;
    }
    const pdir = join(root, pe.name);
    let jobs;
    try {
      jobs = await readdir(pdir, { withFileTypes: true });
    } catch (err) {
      // Warn rather than silently swallow: an unreadable namespace hides live jobs,
      // and §6.3.8 requires excluded namespaces to be reported.
      log(`isc: skipping '${pdir}': ${(err as Error).message}`);
      continue;
    }
    for (const je of jobs) {
      // A restore stages a job under a reserved temporary name beside its destination; it is no job, so no warning.
      if (!je.isDirectory() || je.name === "_archive" || RESERVED_TMP.test(je.name)) continue;
      if (!isValidJobId(je.name)) {
        log(`isc: skipping '${join(pdir, je.name)}': not a valid job ID`);
        continue;
      }
      out.push({ project: pe.name, id: je.name, dir: join(pdir, je.name) });
    }
  }
  return out;
}

export const archiveDirOf = (jobDir: string): string => join(dirname(jobDir), "_archive");
export const archivePathOf = (jobDir: string): string => join(archiveDirOf(jobDir), `${basename(jobDir)}.tar.gz`);
