/**
 * What ISC creates on Linux and other POSIX systems is private to the user whatever the
 * common umask: folders 0700 and files 0600, and a replaced plan keeps the target's own
 * permission bits.
 * Windows ignores these modes, so these run elsewhere only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "..", "src", "cli", "isc.ts");
const A = "Writer-Primary@demo:ses_alpha";
let base: string, root: string, previous: number;

function isc(args: string[]): Promise<{ code: number; stderr: string }> {
  const env = { PATH: process.env.PATH ?? "", HOME: base, XDG_CONFIG_HOME: join(base, "config") };
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--no-env-file", "run", CLI, "--root", root, ...args], { cwd: base, env, windowsHide: true });
    let stderr = "";
    c.stderr.on("data", (d) => { stderr += String(d); });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });
}
const mode = async (p: string) => (await stat(p)).mode & 0o777;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "isc-modes-"));
  root = join(base, "root"); // created by ISC
  previous = process.umask(0o022); // the common default, under which new files would be 0644 and folders 0755
});
afterEach(async () => {
  process.umask(previous);
  await rm(base, { recursive: true, force: true });
});

describe.if(process.platform !== "win32")("private access on POSIX", () => {
  test("init creates the root, namespace and job folders 0700 and the job's files 0600", async () => {
    expect((await isc(["init", "--job", "demo/j", "--uuid", A])).code).toBe(0);
    const job = join(root, "demo", "j");
    for (const d of [root, join(root, "demo"), job]) expect(await mode(d)).toBe(0o700);
    for (const f of [".gitignore", "events.jsonl", "plan.md"]) expect(await mode(join(job, f))).toBe(0o600);
  });

  test("an existing root keeps the mode its user chose", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(root, { mode: 0o750 }); await chmod(root, 0o750);
    expect((await isc(["init", "--job", "demo/j", "--uuid", A])).code).toBe(0);
    expect(await mode(root)).toBe(0o750);
    expect(await mode(join(root, "demo", "j"))).toBe(0o700);
  });

  test("claiming and releasing the plan keeps its mode: 0600 stays 0600, and a mode the user set, 0640, stays 0640", async () => {
    expect((await isc(["init", "--job", "demo/j", "--uuid", A])).code).toBe(0);
    const plan = join(root, "demo", "j", "plan.md");
    for (const wanted of [0o600, 0o640]) {
      await chmod(plan, wanted);
      expect((await isc(["edit", "--job", "demo/j", "--file", "plan.md", "--reason", "r", "--uuid", A])).code).toBe(0);
      expect(await mode(plan)).toBe(wanted);
      expect((await isc(["edit-done", "--job", "demo/j", "--file", "plan.md", "--uuid", A])).code).toBe(0);
      expect(await mode(plan)).toBe(wanted);
    }
  });

  test("a full export with view --out is 0600", async () => {
    expect((await isc(["init", "--job", "demo/j", "--uuid", A])).code).toBe(0);
    const out = join(base, "export.md");
    expect((await isc(["view", "--job", "demo/j", "--out", out])).code).toBe(0);
    expect(await mode(out)).toBe(0o600);
  });
});
