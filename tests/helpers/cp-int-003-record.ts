/** CP-int-003 unit evidence collector; no host launch, mutation, or resource admission. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";

const [label, executable, ...args] = process.argv.slice(2);
if (!label || !/^[a-z0-9-]+$/.test(label) || !executable || args.length === 0) throw new Error("label and exact command required");
const root = resolve(import.meta.dir, "../..");
const output = join(root, "tests", "receipts", "cp-int-003", "unit", `${label}.json`);
const git = (...argv: string[]) => {
  const p = spawnSync("git", argv, { cwd: root, encoding: "utf8", windowsHide: true });
  if (p.status !== 0) throw new Error(`git failed: ${p.stderr}`);
  return p.stdout.trim();
};
const clock = () => {
  const p = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'"], { encoding: "utf8", windowsHide: true });
  if (p.status !== 0 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}\s*$/.test(p.stdout)) throw new Error("local clock source failed");
  return p.stdout.trim();
};
const files = ["src/core/store.ts", "src/core/archive.ts", "src/core/errors.ts", "src/core/plan.ts",
  "tests/helpers/lock-break-worker.ts", "tests/helpers/lock-mtime-worker.ts", "tests/core/lock-break.test.ts",
  "tests/helpers/archive-race-worker.ts", "tests/core/archive.test.ts", "tests/core/plan.test.ts", "tests/core/git.test.ts",
  "tests/core/store.test.ts", "tests/cli/cli.test.ts", "tests/cli/schema.test.ts", "tests/v2/plugin.test.ts", "tests/helpers/cp-int-003-record.ts",
  "tests/helpers/cp-int-003-reverts.ts"];
const hashes: Record<string, string> = {};
for (const path of files) hashes[path] = createHash("sha256").update(await readFile(join(root, path))).digest("hex");
const branch = git("branch", "--show-current");
if (branch !== "agent/isc-cp-int-003") throw new Error(`wrong evidence worktree: ${branch}`);
const head = git("rev-parse", "HEAD");
const iscSpecPath = process.env.ISC_SPEC_PATH ?? null;
const specHash = async () => iscSpecPath ? createHash("sha256").update(await readFile(iscSpecPath)).digest("hex") : null;
const iscSpecSha256Before = await specHash();
const version = spawnSync(executable, ["--no-env-file", "--version"], { cwd: root, encoding: "utf8", windowsHide: true });
if (version.status !== 0) throw new Error("selected runtime unavailable");
const started = clock();
const begin = performance.now();
const child = spawnSync(executable, args, { cwd: root, env: process.env, encoding: "utf8", windowsHide: true, timeout: 180_000, maxBuffer: 16 << 20 });
const elapsedMs = performance.now() - begin;
const ended = clock();
const iscSpecSha256After = await specHash();
const receipt = { label, started, ended, executable, runtimeVersion: version.stdout.trim(), args, branch, head,
  sourceSha256: hashes, iscSpecPath, iscSpecSha256Before, iscSpecSha256After, exitCode: child.status, signal: child.signal,
  elapsedMs, timing: "descriptive/load-affected; not an acceptance criterion", error: child.error?.message ?? null,
  stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
await mkdir(resolve(output, ".."), { recursive: true });
await writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify({ receipt: output, exitCode: child.status, error: receipt.error, elapsedMs }));
if (child.status !== 0 || child.error) process.exitCode = child.status ?? 1;
