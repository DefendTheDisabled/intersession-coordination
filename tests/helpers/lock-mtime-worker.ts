/** CP-int-003 U-7: fixed filesystem mtimes and exact production claim names. Child only. */
import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";

const real = { ...fs }, root = process.argv[2]!, DEAD = "2147483647";
assert.equal(JSON.parse(await real.readFile(join(root, "owner.json"), "utf8")).kind, "cp-int-003-unit");
const base = 1_700_000_000_000_000_000n;
// Windows FILETIME supports exact 100 ns ticks. The last two pre-boundary cases
// are 500 ns and 100 ns before the next second, not rounded JS Date fixtures.
const offsets = process.platform === "win32"
  ? [0n, 100n, 123_456_700n, 999_999_500n, 999_999_900n, 1_000_000_100n]
  : [0n, 1_000n, 123_456_000n, 999_999_000n, 1_000_001_000n];
const fixtures = offsets.map((n, i) => ({ name: `job-${i}`, ns: base + n, seconds: String((base + n) / 1_000_000_000n) }));
for (const f of fixtures) {
  const dir = join(root, f.name);
  await real.mkdir(dir); await real.writeFile(join(dir, "events.jsonl"), "");
  await real.writeFile(join(dir, ".lock"), `${DEAD}\n`);
}
if (process.platform === "win32") {
  const rows = fixtures.map((f) => ({ name: f.name, ticks: String(621_355_968_000_000_000n + f.ns / 100n) }));
  const script = join(root, "set-times.ps1");
  await real.writeFile(script, `param([string]$root)\n$ErrorActionPreference='Stop'\nforeach ($f in ('${JSON.stringify(rows)}' | ConvertFrom-Json)) { [System.IO.File]::SetLastWriteTimeUtc([System.IO.Path]::Combine($root,$f.name,'.lock'),[datetime]::new([long]$f.ticks,[System.DateTimeKind]::Utc)) }\n`);
  await new Promise<void>((resolve, reject) => execFile("pwsh", ["-NoProfile", "-NonInteractive", "-File", script, root], { timeout: 10_000 }, (err, _out, stderr) => err ? reject(new Error(`fixed-mtime setter failed: ${stderr}`, { cause: err })) : resolve()));
} else {
  for (const f of fixtures) {
    const seconds = Number(f.ns / 1_000_000_000n) + Number(f.ns % 1_000_000_000n) / 1e9;
    await real.utimes(join(root, f.name, ".lock"), seconds, seconds);
  }
}
const created: string[] = [];
mock.module("node:fs/promises", () => ({ ...real,
  async open(path: string, flags: string, ...args: unknown[]) {
    const handle = await (real.open as Function)(path, flags, ...args);
    if (flags === "wx" && basename(String(path)).startsWith(".lock.isc-tmp-break-")) created.push(String(path));
    return handle;
  },
}));
const kill = process.kill;
process.kill = ((pid: number) => {
  assert.equal(pid, Number(DEAD));
  throw Object.assign(new Error("ESRCH fixture"), { code: "ESRCH" });
}) as typeof process.kill;
const { withJobLock } = await import("../../src/core/store.js");
const rows: Record<string, string>[] = [];
try {
  for (const f of fixtures) {
    const dir = join(root, f.name), lock = join(dir, ".lock");
    const actual = (await real.stat(lock, { bigint: true })).mtimeNs;
    if (process.platform === "win32") assert.equal(actual, f.ns, "native fixture must preserve exact FILETIME ticks");
    const expected = join(dir, `.lock.isc-tmp-break-${DEAD}-${f.seconds}`);
    const at = created.length;
    await withJobLock(dir, () => {}, async () => {});
    assert.deepEqual(created.slice(at), [expected], "U-7 production claim name differs from the fixed expected name");
    assert.deepEqual(await real.readdir(dir), ["events.jsonl"]);
    rows.push({ requestedNs: String(f.ns), actualNs: String(actual), expected: basename(expected) });
  }
  console.log(JSON.stringify({ passed: true, scenario: "u7", bun: Bun.version, rows }));
} finally { process.kill = kill; }
