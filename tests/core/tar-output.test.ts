/**
 * tar's environment and error output. tar is given only the variables it needs, and no message ISC makes repeats tar's
 * error output: a real tar has printed pieces of its environment as a "file name" when a job folder vanished while it
 * read it, and ISC's messages reach the service log and, through the CLI, an agent's transcript. A stand-in tar
 * (helpers/fake-tar.ts) records what it was given and, for the operations a test names, fails with a message that holds
 * a canary from its environment and a literal canary of its own; every other operation goes to the real tar.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarEnv } from "../../src/core/archive.js";
import { archivePathOf } from "../../src/core/paths.js";
import { type FakeTar, makeFakeTar } from "../helpers/fake-tar.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts");
const PASS = join(import.meta.dir, "../helpers/tar-pass-worker.ts");
// Plain marker words, not key-shaped values, so a secret scanner reading this file has nothing to flag.
const ENV_CANARY = "canary-from-the-environment", LITERAL = "canary-printed-by-tar", STAND_IN = "canary-standing-in-for-a-service-variable";
const A = "Writer-Primary@demo:ses_a", B = "Worker-Next@demo:ses_b", T = "2026-10-01T00:00:00.000-05:00";
const LOG = [
  { seq: 1, kind: "job_open", by: A, title: "tar output" },
  { seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 },
  { seq: 3, kind: "join", by: B, groups: ["main"], start_at: 1 },
  { seq: 4, kind: "message", by: A, group: "main", tag: "NOTE", body: "done" },
  { seq: 5, kind: "read", by: B, through: 4 },
  { seq: 6, kind: "job_close", by: A, note: "done" },
].map((e) => JSON.stringify({ ...e, ts: T }) + "\n").join("");
const CAUSE = "likely cause: a file or folder went missing while tar read it";

let base = "", fake: FakeTar | { skip: string } = { skip: "not made" };
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "isc-fake-tar-"));
  fake = await makeFakeTar(base, LITERAL);
});
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

const made = (): FakeTar => { if ("skip" in fake) throw new Error(fake.skip); return fake; };
async function failing(...ops: string[]) {
  const f = made();
  await writeFile(join(f.folder, "tar-fail.txt"), ops.join("\n"));
  await rm(join(f.folder, "tar-env.txt"), { force: true });
  await rm(join(f.folder, "tar-said.txt"), { force: true });
}
const record = async (name: string) => { try { return await readFile(join(made().folder, name), "utf8"); } catch { return ""; } };
async function newRoot() {
  const root = await mkdtemp(join(base, "root-")), dir = join(root, "demo", "j");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), LOG);
  await writeFile(join(dir, "plan.md"), "## plan\n");
  return { root, dir };
}
/** The CLI or the pass worker, with the stand-in tar, a canary and a password-like variable in its environment. */
async function child(program: string, args: string[], root: string) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", WINDIR: process.env.WINDIR ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? tmpdir(),
    XDG_CONFIG_HOME: join(root, "xdg"), ISC_CANARY: ENV_CANARY, OPENCODE_SERVER_PASSWORD: STAND_IN, TAR_OPTIONS: "--exclude=plan.md",
    ...made().env,
  };
  const c = spawn(process.execPath, ["--no-env-file", "run", program, ...args], { cwd: root, windowsHide: true, env });
  let stdout = "", stderr = "";
  c.stdout.on("data", (b) => { stdout += b; }); c.stderr.on("data", (b) => { stderr += b; });
  const code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
  return { code, stdout, stderr, all: stdout + stderr };
}
const isc = (root: string, ...args: string[]) => child(CLI, ["--root", root, ...args], root);
const clean = (text: string) => {
  expect(text).not.toContain(ENV_CANARY);
  expect(text).not.toContain(LITERAL);
  expect(text).not.toContain(STAND_IN);
  expect(text).not.toContain("Couldn't visit directory");
};

describe("tar's environment", () => {
  test("tarEnv keeps what tar needs and drops everything else, tar's option variables included", () => {
    const saved = { ...process.env };
    try {
      process.env.ISC_CANARY = ENV_CANARY; process.env.OPENCODE_SERVER_PASSWORD = STAND_IN; process.env.TAR_OPTIONS = "--exclude=x";
      process.env.COPYFILE_DISABLE = "caller-value";
      const env = tarEnv(), names = Object.keys(env).map((k) => k.toUpperCase());
      expect(names).toContain("PATH");
      expect(names).not.toContain("ISC_CANARY");
      expect(names).not.toContain("OPENCODE_SERVER_PASSWORD");
      expect(names).not.toContain("TAR_OPTIONS");
      expect(JSON.stringify(env)).not.toContain(ENV_CANARY);
      // macOS's tar checks only whether COPYFILE_DISABLE is set: there it is passed as a fixed value, never the caller's;
      // elsewhere it is not passed at all.
      expect(env.COPYFILE_DISABLE).toBe(process.platform === "darwin" ? "1" : undefined);
      for (const name of names) expect(["PATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", ...(process.platform === "darwin" ? ["COPYFILE_DISABLE"] : [])]).toContain(name);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("tar's error output never reaches a message", () => {
  test("the stand-in is a discriminating instrument: given the canary in its environment, it repeats both canaries", async () => {
    if ("skip" in fake) return void console.warn(`skipped: ${fake.skip}`);
    await failing("-czf");
    const said = await new Promise<string>((resolve) => {
      const c = spawn(made().exe, ["-czf", "x.tgz", "x"], { windowsHide: true, env: { ...process.env, ISC_CANARY: ENV_CANARY } });
      let err = ""; c.stderr.on("data", (b) => { err += b; }); c.on("close", () => resolve(err));
    });
    expect(said).toContain(ENV_CANARY);
    expect(said).toContain(LITERAL);
  });

  test("isc archive: a failed compression names the exit and a likely cause, never tar's text; tar was given no canary", async () => {
    if ("skip" in fake) return void console.warn(`skipped: ${fake.skip}`);
    const { root, dir } = await newRoot();
    await failing("-czf");
    const r = await isc(root, "archive", "--job", "demo/j");
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`isc: INTERNAL: tar failed to compress ${dir} (exit 1; ${CAUSE})`);
    clean(r.all);
    // The stand-in did fail with its literal canary, and was never given the environment's.
    expect(await record("tar-said.txt")).toContain(`: -: ${LITERAL}:`);
    const given = await record("tar-env.txt");
    expect(given).toContain("--- -czf");
    expect(given).not.toContain(ENV_CANARY);
    expect(given).not.toContain(STAND_IN);
    expect(given.toUpperCase()).not.toContain("TAR_OPTIONS=");
    expect(given.toUpperCase()).toContain("PATH=");
    expect(await readdir(dir)).toContain("events.jsonl");
  });

  test("the startup pass: its stop line names the exit and a likely cause, never tar's text", async () => {
    if ("skip" in fake) return void console.warn(`skipped: ${fake.skip}`);
    const { root, dir } = await newRoot();
    await failing("-czf");
    const r = await child(PASS, [root], root);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`isc: archive pass stopped at ${dir}: tar failed to compress ${dir} (exit 1; ${CAUSE})`);
    clean(r.all);
    expect(await record("tar-said.txt")).toContain(LITERAL);
  });

  test("view --archive: a failed listing, and a failed member read, name the exit and a likely cause, never tar's text", async () => {
    if ("skip" in fake) return void console.warn(`skipped: ${fake.skip}`);
    const { root, dir } = await newRoot();
    await failing();
    const archived = await isc(root, "archive", "--job", "demo/j");
    if (archived.code !== 0) throw new Error(archived.all);
    await failing("-tzf");
    const listed = await isc(root, "view", "--job", "demo/j", "--archive");
    expect(listed.code).not.toBe(0);
    expect(listed.stderr).toContain(`${archivePathOf(dir)}: tar -tzf exited 1; ${CAUSE}`);
    clean(listed.all);
    await failing("-xzOf");
    const read = await isc(root, "view", "--job", "demo/j", "--archive");
    expect(read.code).not.toBe(0);
    expect(read.stderr).toContain(`from ${archivePathOf(dir)} (byte limit `);
    expect(read.stderr).toContain(`): tar exit 1; ${CAUSE}`);
    clean(read.all);
    expect(await record("tar-said.txt")).toContain(LITERAL);
  });

  test("restore: a failed extraction names the exit and a likely cause, never tar's text; the archive is kept", async () => {
    if ("skip" in fake) return void console.warn(`skipped: ${fake.skip}`);
    const { root, dir } = await newRoot();
    await failing();
    expect((await isc(root, "archive", "--job", "demo/j")).code).toBe(0);
    await failing("-xzf");
    const r = await isc(root, "restore", "--job", "demo/j");
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`tar failed to extract ${archivePathOf(dir)} (exit 1; ${CAUSE}). The archive is retained and nothing was restored.`);
    clean(r.all);
    expect(await record("tar-said.txt")).toContain(LITERAL);
    expect(await readdir(join(root, "demo", "_archive"))).toEqual(["j.tar.gz"]);
  });
});
