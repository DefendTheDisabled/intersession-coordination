/**
 * Job-local Git recovery snapshots — specification §10.5.
 * Covers AC36 and the `close` HEAD-inspection half of AC12.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IscError } from "../../src/core/errors.js";
import * as execModule from "../../src/core/exec.js";
import { run } from "../../src/core/exec.js";
import { commitBoundary, gitAvailable, headHasCloseSeq, initJobRepo, snapshotEnv } from "../../src/core/git.js";

const A = "Writer-Primary@proj:ses_a";
const B = "Writer-Second@proj:ses_b";
const CLAIM = ".lock.isc-tmp-break-2147483647-1700000000";
const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

/** An opened, joined, closed log whose accepted `job_close` is seq 3. */
const CLOSED_LOG =
  L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
  L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
  L({ seq: 3, kind: "job_close", ts: ts(2), by: A });

const noop = () => {};
const collect = (out: string[]) => (m: string) => void out.push(m);

const roots: string[] = [];
afterEach(async () => {
  for (const d of roots.splice(0)) await rm(d, { recursive: true, force: true });
});

/** Direct Git, used only to ASSERT on what the module produced. */
function git(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) =>
    execFile("git", args, { cwd, windowsHide: true, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
      res({ code: err ? ((err as unknown as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    ),
  );
}

async function newJob(log = CLOSED_LOG): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "isc-git-"));
  roots.push(root);
  const dir = join(root, "proj", "job-a");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), log, "utf8");
  await writeFile(join(dir, "plan.md"), "# plan\n", "utf8");
  await writeFile(join(dir, ".gitignore"), ".lock\n.*.isc-tmp-*\n", "utf8");
  return dir;
}

const isDir = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Run `fn` with the `git` executable unreachable, which is how §10.5 absence is
 * simulated: `exec.ts` reports `missing:true` only on a real spawn ENOENT.
 *
 * PATH is ASSIGNED back, never deleted. `process.env` is case-insensitive on Windows, so
 * writing `process.env.Path` and then deleting it removes the one real PATH entry for
 * the rest of the process.
 */
async function withoutGit<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.env.PATH as string;
  process.env.PATH = join(tmpdir(), "isc-no-such-directory-for-git");
  try {
    return await fn();
  } finally {
    process.env.PATH = original;
  }
}

/** Exclude ambient configuration/identity and Git's platform-dependent identity guess. */
async function withoutGitIdentity<T>(fn: () => Promise<T>): Promise<T> {
  const nowhere = join(tmpdir(), "isc-no-such-gitconfig");
  const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_TEMPLATE_DIR", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = nowhere;
  process.env.GIT_CONFIG_SYSTEM = nowhere;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "user.useConfigOnly";
  process.env.GIT_CONFIG_VALUE_0 = "true";
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("boundary commits with Git available (§10.5, AC36)", () => {
  test("the environment under test actually has Git", async () => {
    expect(await gitAvailable()).toBe(true);
  });

  test("init creates the job-local repository and makes no commit", async () => {
    const dir = await newJob();
    const warns: string[] = [];
    expect(await initJobRepo(dir, collect(warns))).toBe(true);
    expect(warns).toEqual([]);
    expect(await isDir(join(dir, ".git"))).toBe(true);
    expect((await git([`--git-dir=${join(dir, ".git")}`, "rev-parse", "HEAD"])).code).not.toBe(0);
  });

  test("the close commit has the exact §10.5 subject and trailer fields and contains the close event", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const warns: string[] = [];
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns))).toBe("committed");
    expect(warns).toEqual([]);

    const gd = `--git-dir=${join(dir, ".git")}`;
    expect((await git([gd, "log", "-1", "--format=%s"])).stdout.trimEnd()).toBe("ISC close: proj/job-a");
    expect((await git([gd, "log", "-1", "--format=%B"])).stdout.replace(/\n+$/, "")).toBe(
      `ISC close: proj/job-a\n\nISC-UUID: ${A}`,
    );
    // "The close snapshot contains `job_close`" — the commit is made after the append.
    expect((await git([gd, "show", "HEAD:events.jsonl"])).stdout).toBe(CLOSED_LOG);
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
  });

  test("the forced edit-done commit renders all three §10.5 trailers in order", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC edit-done --force: plan.md", [`ISC-UUID: ${B}`, `Claimed-By: ${A}`, "Reason: abandoned claim"], noop);
    expect((await git([`--git-dir=${join(dir, ".git")}`, "log", "-1", "--format=%B"])).stdout.replace(/\n+$/, "")).toBe(
      `ISC edit-done --force: plan.md\n\nISC-UUID: ${B}\nClaimed-By: ${A}\nReason: abandoned claim`,
    );
  });

  test("a reason keeps its exact bytes, including a leading '#' and trailing whitespace", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const reason = "Reason: #1 rewrite of \"plan\" with \\ and é   ";
    await commitBoundary(dir, "ISC edit-done: plan.md", [`ISC-UUID: ${A}`, reason], noop);
    const body = (await git([`--git-dir=${join(dir, ".git")}`, "log", "-1", "--format=%B"])).stdout;
    expect(body.startsWith(`ISC edit-done: plan.md\n\nISC-UUID: ${A}\n${reason}\n`)).toBe(true);
  });

  test("the snapshot excludes .lock, front-matter temporaries and a break claim, and includes concurrent bytes", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    await writeFile(join(dir, ".lock"), "4321", "utf8");
    await writeFile(join(dir, ".plan.md.isc-tmp-9"), "partial", "utf8");
    await writeFile(join(dir, CLAIM), "2147483647\n", "utf8");
    // A different participant's file, written before this actor's boundary commit.
    await writeFile(join(dir, "user-notes.txt"), "written by the other session\n", "utf8");

    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    const tracked = (await git([`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "ls-files"])).stdout.trim().split("\n").sort();
    expect(tracked).toEqual([".gitignore", "events.jsonl", "plan.md", "user-notes.txt"]);
    const gd = `--git-dir=${join(dir, ".git")}`, wt = `--work-tree=${dir}`;
    expect((await git([gd, wt, "check-ignore", "-q", CLAIM], dir)).code).toBe(0);
    expect((await git([gd, wt, "check-ignore", "-q", "user-notes.txt"], dir)).code).toBe(1);
  });

  test("deterministic -c identity succeeds where a repository with no configured committer otherwise fails", async () => {
    const dir = await newJob();
    await withoutGitIdentity(async () => {
      await initJobRepo(dir, noop);
      const gd = `--git-dir=${join(dir, ".git")}`;

      // Control: prove the environment is genuinely identity-less, or the assertion below
      // would pass on ambient configuration rather than on the -c overrides.
      await git([gd, `--work-tree=${dir}`, "add", "-A"], dir);
      const bare = await git([gd, `--work-tree=${dir}`, "commit", "-m", "control"], dir);
      expect(bare.code).not.toBe(0);
      expect(bare.stderr).toMatch(/unable to auto-detect email address|Author identity unknown/);

      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      expect((await git([gd, "log", "-1", "--format=%an|%ae|%cn|%ce"])).stdout.trim()).toBe(
        "ISC|isc@local.invalid|ISC|isc@local.invalid",
      );
    });
  });
});

/** Run `fn` with these variables set in ISC's own environment, restoring them afterwards. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

describe("the snapshot runs only Git, in the job's own repository", () => {
  test("an inherited GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE leave another repository untouched; the job still gets its own", async () => {
    const dir = await newJob(), other = join(dir, "..", "..", "other");
    await git(["init", "-q", other]);
    await writeFile(join(other, "theirs.txt"), "the other repository's file\n", "utf8");
    const routed = { GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, ".git", "index") };
    await withEnv(routed, async () => {
      expect(await initJobRepo(dir, noop)).toBe(true);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
    });
    expect(await isDir(join(dir, ".git"))).toBe(true);
    const og = `--git-dir=${join(other, ".git")}`;
    expect((await git([og, "rev-parse", "--verify", "-q", "HEAD"])).code).not.toBe(0); // no commit landed there
    expect(await exists(join(other, ".git", "index"))).toBe(false); // and nothing was staged there
  });

  test("a user's hooks folder and template run nothing; the same settings do run a hook in an ordinary commit", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const hooks = join(base, "user-hooks"), template = join(base, "user-template"), marks = join(base, "marks");
    await mkdir(hooks, { recursive: true }); await mkdir(join(template, "hooks"), { recursive: true }); await mkdir(marks);
    const hook = (name: string) => `#!/bin/sh\necho ran > "${join(marks, name).replaceAll("\\", "/")}"\n`;
    for (const name of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-index-change"]) {
      await writeFile(join(hooks, name), hook(name), { mode: 0o755 });
      await writeFile(join(template, "hooks", name), hook(`template-${name}`), { mode: 0o755 });
    }
    const config = join(base, "user.gitconfig");
    await writeFile(config, `[core]\n\thooksPath = ${hooks.replaceAll("\\", "/")}\n[init]\n\ttemplateDir = ${template.replaceAll("\\", "/")}\n[user]\n\tname = U\n\temail = u@u.invalid\n`);
    await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
      expect(await initJobRepo(dir, noop)).toBe(true);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      expect(await readdir(marks)).toEqual([]);
      expect(await exists(join(dir, ".git", "hooks", "post-commit"))).toBe(false); // the template was not copied
      // Calibration: the same configuration does run the user's hook in an ordinary repository.
      const plain = join(base, "plain");
      await git(["init", "-q", plain]); await writeFile(join(plain, "f.txt"), "x\n");
      await git(["add", "f.txt"], plain); await git(["commit", "-q", "-m", "c"], plain);
      expect(await readdir(marks)).toContain("post-commit");
    });
  });

  test("hooks in the job repository's own hooks folder, or in a folder ISC named before, do not run; Git pointed at that folder runs them", async () => {
    const dir = await newJob(), marks = join(dir, "..", "..", "repo-marks");
    await mkdir(marks);
    await initJobRepo(dir, noop);
    const hook = (name: string) => `#!/bin/sh\necho ran > "${join(marks, name).replaceAll("\\", "/")}"\n`;
    for (const folder of ["hooks", "isc-no-hooks"]) {
      await mkdir(join(dir, ".git", folder), { recursive: true });
      await writeFile(join(dir, ".git", folder, "post-commit"), hook(folder), { mode: 0o755 });
    }
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect(await readdir(marks)).toEqual([]);
    // Calibration: Git pointed at that folder runs the hook.
    await writeFile(join(dir, "note.txt"), "n\n");
    await git(["add", "note.txt"], dir);
    await git(["-c", `core.hooksPath=${join(dir, ".git", "isc-no-hooks").replaceAll("\\", "/")}`, "-c", "user.name=U", "-c", "user.email=u@u.invalid", "commit", "-q", "-m", "c"], dir);
    expect(await readdir(marks)).toEqual(["isc-no-hooks"]);
  });

  test("a user's commit.gpgsign=true neither prompts nor blocks: the snapshot is made unsigned; an ordinary commit with it fails", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const config = join(base, "signing.gitconfig");
    await writeFile(config, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${join(base, "no-such-gpg").replaceAll("\\", "/")}\n[user]\n\tname = U\n\temail = u@u.invalid\n`);
    await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
      await initJobRepo(dir, noop);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      const plain = join(base, "plain");
      await git(["init", "-q", plain]); await writeFile(join(plain, "f.txt"), "x\n"); await git(["add", "f.txt"], plain);
      expect((await git(["commit", "-q", "-m", "c"], plain)).code).not.toBe(0); // calibration: signing is armed
    });
    expect((await git([`--git-dir=${join(dir, ".git")}`, "log", "-1", "--format=%G?"])).stdout.trim()).toBe("N");
  });

  test("snapshotEnv drops every Git variable, in any letter case, and reads no user or system configuration", () => {
    const env = { PATH: "p", GIT_DIR: "d", git_work_tree: "w", GIT_INDEX_FILE: "i", GIT_CONFIG_PARAMETERS: "'core.hookspath=/x'",
      GIT_CONFIG_COUNT: "1", GIT_EXEC_PATH: "e", GIT_AUTHOR_NAME: "a", GIT_TEMPLATE_DIR: "t",
      GIT_CONFIG_GLOBAL: "g", git_config_system: "s", GIT_CONFIG_NOSYSTEM: "0", GITHUB_TOKEN: "kept: not Git's own" };
    expect(snapshotEnv(env)).toEqual({ PATH: "p", GITHUB_TOKEN: "kept: not Git's own",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" });
  });

  test("a reference-transaction hook in the user's hooks folder runs for an ordinary init and commit, never for the snapshot's", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const hooks = join(base, "ref-hooks"), marks = join(base, "ref-marks");
    await mkdir(hooks); await mkdir(marks);
    await writeFile(join(hooks, "reference-transaction"), `#!/bin/sh\necho "$1" >> "${join(marks, "ref").replaceAll("\\", "/")}"\n`, { mode: 0o755 });
    const config = join(base, "ref.gitconfig");
    await writeFile(config, `[core]\n\thooksPath = ${hooks.replaceAll("\\", "/")}\n[user]\n\tname = U\n\temail = u@u.invalid\n`);
    await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
      expect(await initJobRepo(dir, noop)).toBe(true);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      expect(await readdir(marks)).toEqual([]);
      // Calibration: the same configuration runs the hook for an ordinary repository's init and commit.
      const plain = join(base, "plain");
      await git(["init", "-q", plain]); await writeFile(join(plain, "f.txt"), "x\n");
      await git(["add", "f.txt"], plain); await git(["commit", "-q", "-m", "c"], plain);
      expect(await readdir(marks)).toEqual(["ref"]);
    });
  });

  test("a required filter in the user's configuration is never started, so a job naming it still commits its bytes; an ordinary add fails on it", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const config = join(base, "filter.gitconfig");
    await writeFile(config, `[filter "probe"]\n\tclean = ${join(base, "no-such-filter").replaceAll("\\", "/")}\n\trequired = true\n[user]\n\tname = U\n\temail = u@u.invalid\n`);
    await writeFile(join(dir, ".gitattributes"), "*.md filter=probe\n", "utf8");
    await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
      await initJobRepo(dir, noop);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      // Calibration: in an ordinary repository the same configuration does start the filter, and it fails.
      const plain = join(base, "plain");
      await git(["init", "-q", plain]); await writeFile(join(plain, ".gitattributes"), "*.md filter=probe\n"); await writeFile(join(plain, "p.md"), "x\n");
      expect((await git(["add", "-A"], plain)).code).not.toBe(0);
    });
    expect((await git([`--git-dir=${join(dir, ".git")}`, "show", "HEAD:plan.md"])).stdout).toBe("# plan\n");
  });

  test("a job's own harmless attributes still apply and commit", async () => {
    const dir = await newJob();
    await writeFile(join(dir, ".gitattributes"), "* -text\n*.md diff=markdown\n", "utf8");
    await writeFile(join(dir, "notes.txt"), "line one\r\nline two\r\n", "utf8");
    await initJobRepo(dir, noop);
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    const kept = await git([`--git-dir=${join(dir, ".git")}`, "cat-file", "blob", "HEAD:notes.txt"]);
    expect(kept.stdout).toBe("line one\r\nline two\r\n");
  });

  test("the user's default ignore file leaves nothing out of the snapshot; it does for ordinary Git", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const xdg = join(base, "xdg"), empty = join(base, "empty.gitconfig");
    await mkdir(join(xdg, "git"), { recursive: true });
    await writeFile(join(xdg, "git", "ignore"), "plan.md\n", "utf8");
    await writeFile(empty, "", "utf8");
    await withEnv({ XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: empty }, async () => {
      await initJobRepo(dir, noop);
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
      // Calibration: ordinary Git with the same environment ignores the plan.
      const check = await git([`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "check-ignore", "-q", "--no-index", "plan.md"], dir);
      expect(check.code).toBe(0);
    });
    const tracked = (await git([`--git-dir=${join(dir, ".git")}`, "ls-tree", "--name-only", "HEAD"])).stdout.trim().split("\n");
    expect(tracked).toContain("plan.md");
  });

  test("automatic maintenance the job's own settings ask for never runs in the snapshot; an ordinary commit runs it", async () => {
    // Two loose objects in the sampled folder `objects/17` exceed gc.auto=1, so Git packs on commit.
    const blob = (body: string) => createHash("sha1").update(`blob ${Buffer.byteLength(body)}\0${body}`).digest("hex");
    const seventeen: string[] = [];
    for (let i = 0; seventeen.length < 3; i++) if (blob(`filler ${i}\n`).startsWith("17")) seventeen.push(`filler ${i}\n`);
    const settle = async (repo: string, gitDir: string) => {
      await git([`--git-dir=${gitDir}`, "config", "gc.auto", "1"]);
      await git([`--git-dir=${gitDir}`, "config", "gc.autoDetach", "false"]);
      await git([`--git-dir=${gitDir}`, "config", "maintenance.autoDetach", "false"]);
      for (const [i, body] of seventeen.entries()) await writeFile(join(repo, `filler-${i}.txt`), body, "utf8");
      await git([`--git-dir=${gitDir}`, `--work-tree=${repo}`, "add", "-A"], repo);
    };
    const packs = async (gitDir: string) => (await readdir(join(gitDir, "objects", "pack")).catch(() => [])).filter((n) => n.endsWith(".pack"));
    const dir = await newJob(), base = join(dir, "..", "..");
    await initJobRepo(dir, noop);
    await settle(dir, join(dir, ".git"));
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect(await packs(join(dir, ".git"))).toEqual([]);
    // Calibration: the same settings make an ordinary commit pack the repository.
    const plain = join(base, "plain");
    await git(["init", "-q", plain]);
    await settle(plain, join(plain, ".git"));
    await git(["-c", "user.name=U", "-c", "user.email=u@u.invalid", "commit", "-q", "-m", "c"], plain);
    expect((await packs(join(plain, ".git"))).length).toBeGreaterThan(0);
  });

  test("a child that outlives its time limit is stopped and reported as timed out; one that finishes is not", async () => {
    const slow = await run(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], undefined, { timeoutMs: 300 });
    expect(slow.timedOut).toBe(true);
    const quick = await run(process.execPath, ["-e", "0"], undefined, { timeoutMs: 20_000 });
    expect(quick.timedOut).toBe(false); expect(quick.code).toBe(0);
  });

});

describe("graceful absence of the executable (§10.5, AC36)", () => {
  test("init warns exactly once, reports absence, and creates no repository", async () => {
    const dir = await newJob();
    const warns: string[] = [];
    const created = await withoutGit(() => initJobRepo(dir, collect(warns)));
    expect(created).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/git executable not found/);
    expect(await isDir(join(dir, ".git"))).toBe(false);
  });

  test("a boundary commit on a repository-bearing job warns once and reports unavailable", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const warns: string[] = [];
    const outcome = await withoutGit(() => commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns)));
    expect(outcome).toBe("unavailable");
    expect(warns).toHaveLength(1);
  });

  test("each affected invocation warns once — never a marker file, never altered later behavior", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const first: string[] = [];
    const second: string[] = [];
    await withoutGit(async () => {
      await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(first));
      await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(second));
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    // The later, Git-available invocation behaves normally: absence left nothing behind.
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
  });

  test("headHasCloseSeq reports unavailable, warning once, without a job repository or without Git", async () => {
    const dir = await newJob();
    const none: string[] = [], absent: string[] = [];
    expect(await headHasCloseSeq(dir, 3, collect(none))).toBe("unavailable");
    expect(none).toHaveLength(1); expect(none[0]).toMatch(/\.git is absent/);
    await initJobRepo(dir, noop);
    expect(await withoutGit(() => headHasCloseSeq(dir, 3, collect(absent)))).toBe("unavailable");
    expect(absent).toHaveLength(1); expect(absent[0]).toMatch(/git executable not found/);
  });
});

describe("a job initialized without Git stays degraded (§10.5, AC36)", () => {
  test("a boundary commit warns once, skips, and never lazily initializes the repository", async () => {
    const dir = await newJob();
    await withoutGit(() => initJobRepo(dir, noop)); // validly initialized while Git was absent

    expect(await gitAvailable()).toBe(true); // Git has since appeared
    const warns: string[] = [];
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns))).toBe("unavailable");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/\.git.*absent/);
    expect(await isDir(join(dir, ".git"))).toBe(false);
  });

  test("the containing repository is never staged when the job has no .git", async () => {
    const dir = await newJob();
    // A job placed beneath another repository, which §10.5 permits under an explicit root.
    const outer = join(dir, "..", "..");
    await git(["init", "-q", outer]);
    await writeFile(join(outer, "outer-file.txt"), "belongs to the containing repository\n", "utf8");

    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("unavailable");
    expect((await git([`--git-dir=${join(outer, ".git")}`, `--work-tree=${outer}`, "ls-files"])).stdout.trim()).toBe("");
  });
});

/** A folder link: a junction on Windows, which needs no privilege; a symbolic link elsewhere. */
const linkFolder = (target: string, path: string) => symlink(target, path, process.platform === "win32" ? "junction" : "dir");

describe("only the job's own repository is used", () => {
  /** Another repository holding an accepted close of its own, and a way to see whether anything touched it. */
  async function otherRepo(base: string): Promise<{ gitDir: string; state: () => Promise<string> }> {
    const other = join(base, "other");
    await mkdir(other);
    await writeFile(join(other, "events.jsonl"), CLOSED_LOG, "utf8");
    await git(["init", "-q", other]); await git(["add", "-A"], other);
    await git(["-c", "user.name=O", "-c", "user.email=o@o.invalid", "commit", "-q", "-m", "theirs"], other);
    const gitDir = join(other, ".git");
    const state = async () => [
      (await git([`--git-dir=${gitDir}`, "rev-parse", "HEAD"])).stdout.trim(),
      (await git([`--git-dir=${gitDir}`, `--work-tree=${other}`, "ls-files", "--stage"], other)).stdout,
      String((await stat(join(gitDir, "index"))).mtimeMs),
    ].join("|");
    return { gitDir, state };
  }

  test("a job reached through a linked folder uses its own repository there", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    await initJobRepo(dir, noop);
    const alias = join(base, "alias");
    await linkFolder(join(base, "proj"), alias);
    const viaAlias = join(alias, "job-a"), warns: string[] = [];
    expect(await commitBoundary(viaAlias, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns))).toBe("committed");
    expect(warns).toEqual([]);
    expect(await headHasCloseSeq(viaAlias, 3, noop)).toBe("present");
  });

  test("a linked .git is another repository: nothing is read from it or written to it; the job's own repository is used as usual", async () => {
    const dir = await newJob(), base = join(dir, "..", "..");
    const other = await otherRepo(base);
    const before = await other.state();
    await linkFolder(other.gitDir, join(dir, ".git"));
    const head: string[] = [], commit: string[] = [];
    // The other repository's HEAD holds an accepted close at seq 3: reading it would answer "present".
    expect(await headHasCloseSeq(dir, 3, collect(head))).toBe("unavailable");
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(commit))).toBe("unavailable");
    for (const w of [head, commit]) { expect(w).toHaveLength(1); expect(w[0]).toMatch(/is not this job's own repository \(it is a link\)/); }
    expect(await other.state()).toBe(before);
    expect((await git([`--git-dir=${other.gitDir}`, "log", "--format=%s"])).stdout.trim()).toBe("theirs");
  });

  test("a .git file pointing at another repository, and a .git folder sharing or borrowing from one, are skipped", async () => {
    const base = join(await newJob(), "..", "..");
    const other = await otherRepo(base);
    const before = await other.state();
    const cases: [string, (dir: string) => Promise<void>, RegExp][] = [
      ["gitfile", (dir) => writeFile(join(dir, ".git"), `gitdir: ${other.gitDir}\n`, "utf8"), /it is a file/],
      ["commondir", async (dir) => { await initJobRepo(dir, noop); await writeFile(join(dir, ".git", "commondir"), `${other.gitDir}\n`, "utf8"); }, /commondir/],
      ["alternates", async (dir) => { await initJobRepo(dir, noop); await mkdir(join(dir, ".git", "objects", "info"), { recursive: true }); await writeFile(join(dir, ".git", "objects", "info", "alternates"), `${join(other.gitDir, "objects")}\n`, "utf8"); }, /borrows objects/],
    ];
    for (const [name, make, why] of cases) {
      const dir = join(base, "proj", `job-${name}`);
      await mkdir(dir); await writeFile(join(dir, "events.jsonl"), CLOSED_LOG, "utf8");
      await make(dir);
      const warns: string[] = [];
      expect(await headHasCloseSeq(dir, 3, collect(warns))).toBe("unavailable");
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns))).toBe("unavailable");
      expect(warns).toHaveLength(2);
      for (const w of warns) expect(w).toMatch(why);
    }
    expect(await other.state()).toBe(before);
  });
});

describe("a present Git that fails is not absence (§10.5, AC36)", () => {
  test("a corrupt job repository fails with INTERNAL naming the operation, before anything is staged", async () => {
    const dir = await newJob();
    await mkdir(join(dir, ".git"), { recursive: true }); // present, but not a repository
    const warns: string[] = [];
    const err = await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns)).catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toMatch(/git rev-parse HEAD failed/); // HEAD is read before anything is staged
    expect(warns).toEqual([]); // a failure is reported, not degraded into a warning
  });

  test("a failing commit is INTERNAL naming the commit operation", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    // Nothing changed since, so Git refuses the second commit.
    const err = await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop).catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toMatch(/git commit failed/);
  });
});

describe("a probe that could not run is not a probe that found nothing", () => {
  /** Run `fn` with the Git call whose arguments include `marker` started in a working folder that is gone. */
  async function failing<T>(marker: string, fn: () => Promise<T>): Promise<T> {
    const original = execModule.run, gone = join(tmpdir(), `isc-gone-${process.pid}-${Date.now()}`);
    const spy = spyOn(execModule, "run").mockImplementation((file, args, cwd, options) =>
      original(file, args, args.includes(marker) ? gone : cwd, options));
    try { return await fn(); } finally { spy.mockRestore(); }
  }
  const index = async (dir: string) => (await readFile(join(dir, ".git", "index")).catch(() => null))?.toString("hex") ?? null;

  test("an unborn repository commits; the same, with the HEAD probe or the reference-store probe unable to run, stages nothing", async () => {
    for (const marker of ["HEAD", "extensions.refStorage"]) {
      const dir = await newJob();
      await initJobRepo(dir, noop);
      const before = await index(dir);
      const err = await failing(marker, () => commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).catch((e) => e);
      expect(err).toBeInstanceOf(IscError);
      expect((err as IscError).code).toBe("INTERNAL");
      expect((err as IscError).message).toMatch(/could not be run: the working folder .* could not be found/);
      expect(await index(dir)).toBe(before);
      expect((await git(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code).not.toBe(0);
      await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop); // the same, able to run
      expect((await git(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code).toBe(0);
    }
  });

  test.if(process.platform !== "win32" && process.getuid?.() !== 0)("a repository part that cannot be examined skips the snapshot with the reason; examined, the same repository commits", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const info = join(dir, ".git", "objects", "info");
    await chmod(info, 0o000); // whether it borrows objects from another repository cannot be seen
    const warns: string[] = [];
    try {
      expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], collect(warns))).toBe("unavailable");
    } finally {
      await chmod(info, 0o755);
    }
    expect(warns.some((w) => w.includes("could not be checked: could not tell whether anything is at"))).toBe(true);
    expect((await git(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code).not.toBe(0);
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
  });
});

describe("HEAD close-sequence inspection (§6.3.11, AC12)", () => {
  test("an unborn HEAD and a HEAD without the log both read as absent", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent"); // no commit at all

    await git([`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "add", "plan.md"], dir);
    await git(
      ["-c", "user.name=T", "-c", "user.email=t@t.invalid", `--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`, "commit", "-m", "plan only"],
      dir,
    );
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent"); // HEAD lacks events.jsonl
  });

  test("a HEAD whose committed log predates the close reads as absent, and the recovery snapshot repairs it", async () => {
    const dir = await newJob(CLOSED_LOG.split("\n").slice(0, 2).join("\n") + "\n"); // open + join only
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC edit-done: plan.md", [`ISC-UUID: ${A}`], noop);
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent");

    await writeFile(join(dir, "events.jsonl"), CLOSED_LOG, "utf8"); // the durable close event
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent"); // still uncommitted

    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
  });

  test("a HEAD Git cannot read is a failure, not an absent snapshot, and no commit is tried on it", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    const head = join(dir, ".git", "HEAD"), good = await readFile(head, "utf8");
    await writeFile(head, "not a reference\n", "utf8");
    const err = await headHasCloseSeq(dir, 3, noop).catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toMatch(/git rev-parse HEAD failed/);
    await writeFile(head, good, "utf8");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
  });

  test("a HEAD that names a commit the repository does not hold is unknown, not absent: nothing is committed; a HEAD that names nothing yet is absent", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    // A repository with no commit yet: absent, so a recovery commit may follow.
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent");
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    const branch = (await readFile(join(dir, ".git", "HEAD"), "utf8")).trim().replace(/^ref: /, "");
    const ref = join(dir, ".git", ...branch.split("/")), good = await readFile(ref, "utf8");
    await writeFile(ref, "1".repeat(40) + "\n", "utf8"); // names an object the repository does not hold
    const err = await headHasCloseSeq(dir, 3, noop).catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toContain(`names ${"1".repeat(40)}, which is not a commit in its repository`);
    expect(await readFile(ref, "utf8")).toBe("1".repeat(40) + "\n"); // nothing committed on it
    await writeFile(ref, good, "utf8");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
  });

  test("an empty or damaged branch reference is unknown, not a branch with no commit: nothing is staged or committed; a branch with no reference at all is new and recovers", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    const branch = (await readFile(join(dir, ".git", "HEAD"), "utf8")).trim().replace(/^ref: /, "");
    const ref = join(dir, ".git", ...branch.split("/")), good = await readFile(ref, "utf8");
    await writeFile(join(dir, "plan.md"), "# a change a snapshot would stage\n", "utf8");
    const index = join(dir, ".git", "index"), staged = await readFile(index);
    for (const damaged of ["", "garbage\n"]) {
      await writeFile(ref, damaged, "utf8");
      // Git's own answer is the same as for a branch with no commit: rev-parse exits 1 and says nothing.
      expect((await git(["rev-parse", "--verify", "--quiet", "HEAD"], dir)).code).toBe(1);
      for (const act of [() => headHasCloseSeq(dir, 3, noop), () => commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)]) {
        const err = await act().catch((e) => e);
        expect(err).toBeInstanceOf(IscError);
        expect((err as IscError).code).toBe("INTERNAL");
        expect((err as IscError).message).toContain(`names the branch ${branch}, whose reference file Git could not read`);
        expect((err as IscError).message).toContain("nothing was staged or committed");
      }
      expect(await readFile(index)).toEqual(staged); // nothing staged
      expect(await readFile(ref, "utf8")).toBe(damaged); // nothing committed
    }
    // The branch's reference removed: a branch with no commit, shown by its absence, so recovery commits.
    await rm(ref);
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent");
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
    expect(good.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a branch packed-refs lists with no commit, or a HEAD naming no branch, is unknown too", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const branch = (await readFile(join(dir, ".git", "HEAD"), "utf8")).trim().replace(/^ref: /, "");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent"); // no commit yet, nothing listed anywhere
    await writeFile(join(dir, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${"0".repeat(40)} ${branch}\n`, "utf8");
    const listed = await headHasCloseSeq(dir, 3, noop).catch((e) => e);
    expect(listed).toBeInstanceOf(IscError);
    expect((listed as IscError).code).toBe("INTERNAL");
    expect((listed as IscError).message).toContain("nothing was staged or committed");
    await rm(join(dir, ".git", "packed-refs"));
    await writeFile(join(dir, ".git", "HEAD"), "1".repeat(40) + "\n", "utf8"); // detached at an object that is not there
    const detached = await headHasCloseSeq(dir, 3, noop).catch((e) => e);
    expect(detached).toBeInstanceOf(IscError);
    expect((detached as IscError).code).toBe("INTERNAL");
  });

  test("HEAD must name a branch Git accepts: a new nested branch recovers; a malformed name, a tag, a detached HEAD or another reference store stages nothing", async () => {
    const dir = await newJob();
    await initJobRepo(dir, noop);
    const gitDir = join(dir, ".git"), head = join(gitDir, "HEAD"), index = join(gitDir, "index");
    // A valid new branch below a folder that does not exist yet: no reference anywhere, so recovery commits on it.
    await writeFile(head, "ref: refs/heads/feature/nested\n", "utf8");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("absent");
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
    const sha = (await readFile(join(gitDir, "refs", "heads", "feature", "nested"), "utf8")).trim();
    await writeFile(join(dir, "plan.md"), "# a change a snapshot would stage\n", "utf8");
    const staged = await readFile(index), refs = async () => (await git([`--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname)"])).stdout;
    const before = await refs();
    const unknown = async (headText: string, why: string): Promise<void> => {
      await writeFile(head, headText, "utf8");
      for (const act of [() => headHasCloseSeq(dir, 3, noop), () => commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)]) {
        const err = await act().catch((e) => e);
        expect(err).toBeInstanceOf(IscError);
        expect((err as IscError).code).toBe("INTERNAL");
        expect((err as IscError).message).toContain(why);
        expect((err as IscError).message).toContain("nothing was staged or committed");
      }
      expect(await readFile(index)).toEqual(staged); // nothing staged
      expect(await refs()).toBe(before); // no reference made
      expect(await readFile(head, "utf8")).toBe(headText);
    };
    // Calibration: Git itself accepts the tag and the malformed name as "no commit yet", which once let a snapshot go ahead.
    await writeFile(head, "ref: refs/heads/review~invalid\n", "utf8");
    expect((await git([`--git-dir=${gitDir}`, "rev-parse", "--verify", "--quiet", "HEAD"])).code).toBe(1);
    await writeFile(head, "ref: refs/tags/review\n", "utf8");
    expect((await git([`--git-dir=${gitDir}`, "rev-parse", "--verify", "--quiet", "HEAD"])).code).toBe(1);
    await unknown("ref: refs/heads/review~invalid\n", "names refs/heads/review~invalid, which is not a valid branch name");
    await unknown("ref: refs/tags/review\n", "names refs/tags/review, which is not a branch");
    await unknown(`${sha}\n`, `is detached at ${sha}, not on a branch`);
    // A store Git is told to keep references in, other than files, where a missing branch file proves nothing.
    await writeFile(head, "ref: refs/heads/other\n", "utf8");
    const config = join(gitDir, "config"), plain = await readFile(config, "utf8");
    await writeFile(config, plain.replace(/repositoryformatversion = 0/, "repositoryformatversion = 1") + "[extensions]\n\trefStorage = reftable\n", "utf8");
    for (const act of [() => headHasCloseSeq(dir, 3, noop), () => commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)]) {
      const err = await act().catch((e) => e);
      expect(err).toBeInstanceOf(IscError);
      expect((err as IscError).code).toBe("INTERNAL");
    }
    expect(await readFile(index)).toEqual(staged);
    await writeFile(config, plain, "utf8");
    expect(await refs()).toBe(before);
    // The same new branch with the repository as Git made it: recovery commits.
    expect(await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop)).toBe("committed");
    expect((await git([`--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname)"])).stdout).toContain("refs/heads/other");
  });

  test("the check uses tolerant replay, so a committed but replay-REJECTED job_close is absent", async () => {
    // seq 4 is a duplicate close: present in the bytes at HEAD, rejected by replay.
    const dir = await newJob(CLOSED_LOG + L({ seq: 4, kind: "job_close", ts: ts(3), by: A }));
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);
    expect(await headHasCloseSeq(dir, 3, noop)).toBe("present");
    expect(await headHasCloseSeq(dir, 4, noop)).toBe("absent");
  });
});
