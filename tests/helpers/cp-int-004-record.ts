/** Evidence collector: exact runtime/command, local clock, input hashes and retained output. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../.."), [label, executable, ...args] = process.argv.slice(2);
assert(label && /^[a-z0-9-]+$/.test(label) && executable && args.length, "unique label, executable and command required");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const git = (...argv: string[]) => {
  const p = spawnSync("git", argv, { cwd: root, encoding: "utf8", windowsHide: true }); assert.equal(p.status, 0, p.stderr); return p.stdout.trim();
};
const clock = () => {
  const p = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'"], { encoding: "utf8", windowsHide: true });
  assert.equal(p.status, 0); assert(/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}\s*$/.test(p.stdout)); return p.stdout.trim();
};
assert.equal(git("branch", "--show-current"), "agent/isc-cp-int-004");
const hashes: Record<string, string> = {};
async function collect(rel: string) {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    assert(!/^\.env(?:\.|$)/i.test(entry.name), "environment files are never read");
    if (entry.name === "receipts") continue;
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await collect(path);
    else if (entry.isFile()) hashes[path] = sha(await readFile(join(root, path)));
    else throw new Error(`non-regular input refused: ${path}`);
  }
}
await collect("src"); await collect("tests"); await collect("scripts");
const spec = process.env.ISC_SPEC_PATH ?? null;
const specHash = async () => spec ? sha(await readFile(spec)) : null;
const specBefore = await specHash(), head = git("rev-parse", "HEAD");
const runtime = spawnSync(executable, ["--no-env-file", "--version"], { encoding: "utf8", windowsHide: true }); assert.equal(runtime.status, 0);
const started = clock();
const child = spawnSync(executable, args, { cwd: root, env: process.env, encoding: "utf8", windowsHide: true, timeout: 240_000, maxBuffer: 16 << 20 });
const stdout = child.stdout ?? "", stderr = child.stderr ?? "";
const receipt = { label, started, ended: clock(), executable, runtimeVersion: runtime.stdout.trim(), args, root, head, inputSha256: hashes,
  spec, specBefore, specAfter: await specHash(), exitCode: child.status, signal: child.signal, error: child.error?.message ?? null,
  pass: Number(/\b(\d+) pass\b/.exec(stderr)?.[1] ?? -1), fail: Number(/\b(\d+) fail\b/.exec(stderr)?.[1] ?? -1), stdout, stderr };
const dir = join(root, "tests/receipts/cp-int-004/gates"); await mkdir(dir, { recursive: true });
const path = join(dir, `${label}.json`); await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify({ path, exitCode: child.status, pass: receipt.pass, fail: receipt.fail, error: receipt.error }));
if (child.status !== 0 || child.error) process.exitCode = child.status ?? 1;
