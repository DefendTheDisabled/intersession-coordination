/** CP-int-003 R-1–R-8: named tests on private source copies, red then byte-restored green. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../.."), label = process.argv[2];
assert(label && /^[a-z0-9-]+$/.test(label), "unique evidence label required");
const owner = "ses_e8e2a4f79ffeKyIqX9Vijwv5D3", sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const clock = () => {
  const p = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'"], { encoding: "utf8", windowsHide: true });
  assert.equal(p.status, 0); assert(/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}\s*$/.test(p.stdout));
  return p.stdout.trim();
};
const git = (...args: string[]) => {
  const p = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(p.status, 0, p.stderr); return p.stdout.trim();
};
assert.equal(git("branch", "--show-current"), "agent/isc-cp-int-003");
const head = git("rev-parse", "HEAD"), started = clock();
const outParent = join(root, "tests/receipts/cp-int-003/reverts");
await mkdir(outParent, { recursive: true });
const output = join(outParent, label); await mkdir(output); // exclusive label: no old evidence overwritten
const scratch = await mkdtemp(join(tmpdir(), "isc-cp003-controls-"));
await writeFile(join(scratch, "owner.json"), JSON.stringify({ kind: "cp-int-003-reverts", owner, root, head }));
const snapshots = new Map<string, Buffer>();
async function snapshotTree(rel: string) {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    const path = `${rel}/${entry.name}`;
    assert(!/^\.env(?:\.|$)/i.test(entry.name), "environment files are never read or copied");
    if (entry.isDirectory()) await snapshotTree(path);
    else { assert(entry.isFile(), `non-regular source refused: ${path}`); snapshots.set(path, await readFile(join(root, path))); }
  }
}
await snapshotTree("src");
const tests = ["tests/core/lock-break.test.ts", "tests/core/archive.test.ts", "tests/helpers/lock-break-worker.ts",
  "tests/helpers/lock-mtime-worker.ts", "tests/helpers/archive-race-worker.ts"];
for (const path of tests) snapshots.set(path, await readFile(join(root, path)));
const inputSha256 = Object.fromEntries([...snapshots].map(([path, b]) => [path, sha(b)]));
const once = (s: string, before: string, after: string) => {
  const pieces = s.split(before); assert.equal(pieces.length, 2, `mutation anchor must occur once: ${before}`); return pieces.join(after);
};
const span = (s: string, start: string, end: string, after: string) => {
  const a = s.indexOf(start), b = s.indexOf(end, a + start.length);
  assert(a >= 0 && b > a && s.indexOf(start, a + start.length) === -1, "mutation span must be unique");
  return s.slice(0, a) + after + s.slice(b);
};
type Control = { id: string; file: string; test: string; pattern: string; mutate: (s: string) => string; signals: RegExp[] };
const lockTest = "tests/core/lock-break.test.ts", archiveTest = "tests/core/archive.test.ts";
const initialStat = ["      let identity;", "      try {", "        identity = await stat(lockPath, { bigint: true });",
  "      } catch {", "        continue; // the lock vanished between attempts; retry immediately", "      }"];
const controls: Control[] = [
  { id: "r1", file: "src/core/store.ts", test: lockTest, pattern: "U-1 two dead-lock breakers", signals: [/U-1 overlapping critical sections/],
    mutate: (s) => span(s, "        // All writers must use this rule:", "      }\n    }\n    await new Promise", [
      "        const current = await stat(lockPath, { bigint: true }).catch(() => null);",
      "        if (current?.mtimeNs !== identity.mtimeNs || (await readOwner(lockPath)) !== lastOwner) continue;",
      '        warn(`isc: breaking append lock ${lockPath}; owner pid ${lastOwner} does not exist`);',
      "        await rm(lockPath, { force: true });", "        continue;", "",
    ].join("\n")) },
  { id: "r2", file: "src/core/store.ts", test: lockTest, pattern: "U-2 a late claimant", signals: [/U-2 late claimant removed the held replacement/],
    mutate: (s) => once(s, 'if (current?.mtimeNs === identity.mtimeNs && (await readFile(lockPath, "utf8")).trim() === lastOwner)', "if (true)") },
  { id: "r3", file: "src/core/store.ts", test: lockTest, pattern: "U-3 a successful dead-lock break", signals: [/claim must be released/],
    mutate: (s) => once(s, ['            await rm(claim, { force: true }).catch((err) => {',
      '              warn(`isc: could not remove break claim ${claim}: ${String(err)}`);', '            });'].join("\n"), "            // R-3: claim deletion deliberately omitted.") },
  { id: "r4", file: "src/core/store.ts", test: archiveTest, pattern: "U-9 confirmed-absent job", signals: [/NOT_FOUND/, /INTERNAL/],
    mutate: (s) => once(s, '        if (present === null) throw fail("NOT_FOUND", `no live job at ${job}`, { job });', '        if (present === null) throw internal("append-lock acquisition", err);') },
  { id: "r5", file: "src/core/store.ts", test: lockTest, pattern: "U-5 algorithm-produced residue", signals: [/U-5 prior algorithm-produced residue blocked a later same-PID dead lock/],
    mutate: (s) => once(s, '        const claim = `${lockPath}.isc-tmp-break-${lastOwner}-${identity.mtimeNs / 1_000_000_000n}`;', '        const claim = `${lockPath}.isc-tmp-break-fixed`;') },
  { id: "r5-pid", file: "src/core/store.ts", test: lockTest, pattern: "U-5 algorithm-produced residue", signals: [/U-5 prior algorithm-produced residue blocked a later same-PID dead lock/],
    mutate: (s) => once(s, '        const claim = `${lockPath}.isc-tmp-break-${lastOwner}-${identity.mtimeNs / 1_000_000_000n}`;', '        const claim = `${lockPath}.isc-tmp-break-${lastOwner}`;') },
  { id: "r6", file: "src/core/archive.ts", test: archiveTest, pattern: "U-10 ownership-lost:",
    signals: [/CP-int-003 U-10 observed countercase/, /eventsAtLockRemoval.{0,8}true/, /appendOpens.{0,8}1/, /calledBack.{0,8}true/],
    mutate: (s) => once(s, ['        for (const name of await readdir(jobDir)) {',
      '          if (name !== ".lock") await rm(join(jobDir, name), { recursive: true, force: true });',
      '        }', '        await rm(job.lockPath, { force: true });', '        await rmdir(jobDir);'].join("\n"), '        await rm(jobDir, { recursive: true, force: true });') },
  { id: "r7", file: "src/core/store.ts", test: lockTest, pattern: "U-12 one-shot lock EPERM", signals: [/U-12 one-shot lock EPERM did not retry/],
    mutate: (s) => once(s, '        if (fh || !present?.isDirectory() || !["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw internal("append-lock acquisition", err);',
      '        throw internal("append-lock acquisition", err);') },
  { id: "r8", file: "src/core/store.ts", test: lockTest, pattern: "U-13 a sample across a claimed break", signals: [/U-13 sample across a break returned spurious LOCKED/],
    mutate: (s) => once(s, ["      lastOwner = await readOwner(lockPath);", ...initialStat].join("\n"),
      [...initialStat, "      lastOwner = await readOwner(lockPath);"].join("\n")) },
];
const requested = process.argv.slice(3);
assert(requested.every((id) => controls.some((c) => c.id === id)), "unknown control requested");
const selected = requested.length ? controls.filter((c) => requested.includes(c.id)) : controls;
const driverSha256 = sha(await readFile(import.meta.path));
let abnormal = false, mainUnchanged = false, removed = false, failure: unknown;
const pairs: Record<string, unknown>[] = [];
async function run(c: Control, dir: string, color: string, codeSha256: string) {
  // Exactly one named test is selected. --bail omits Bun's pass/fail summary on red;
  // retain the normal report rather than guessing counts from a silent footer.
  const args = ["--no-env-file", "test", c.test, "--test-name-pattern", c.pattern];
  const at = clock(), start = performance.now();
  const p = spawnSync(process.execPath, args, { cwd: dir, env: process.env, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 8 << 20 });
  const elapsedMs = performance.now() - start, ended = clock();
  const stdout = p.stdout ?? "", stderr = p.stderr ?? "";
  const pass = Number(/\b(\d+) pass\b/.exec(stderr)?.[1] ?? -1), fail = Number(/\b(\d+) fail\b/.exec(stderr)?.[1] ?? -1);
  if (p.error || p.signal || p.status === null) abnormal = true;
  const receipt = { control: c.id, color, started: at, ended, runtime: process.execPath, version: Bun.version,
    args, cwd: dir, sourceRoot: root, sourceHead: head, driverSha256, inputSha256, mutatedFile: c.file, codeSha256,
    exitCode: p.status, signal: p.signal, error: p.error?.message ?? null, pass, fail, elapsedMs,
    timing: "descriptive/load-affected, not an acceptance criterion", stdout, stderr };
  await writeFile(join(output, `${c.id}-${color}.stdout.txt`), stdout, { flag: "wx" });
  await writeFile(join(output, `${c.id}-${color}.stderr.txt`), stderr, { flag: "wx" });
  await writeFile(join(output, `${c.id}-${color}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  return receipt;
}
try {
  for (const c of selected) {
    const dir = join(scratch, c.id); await mkdir(dir);
    for (const [path, bytes] of snapshots) { const dest = join(dir, path); await mkdir(resolve(dest, ".."), { recursive: true }); await writeFile(dest, bytes); }
    const target = join(dir, c.file), before = snapshots.get(c.file)!;
    const after = c.mutate(before.toString("utf8")); assert.notEqual(sha(after), sha(before));
    let red: Awaited<ReturnType<typeof run>>;
    try { await writeFile(target, after); red = await run(c, dir, "red", sha(await readFile(target))); }
    finally { await writeFile(target, before); }
    const restored = sha(await readFile(target)); assert.equal(restored, sha(before), "restoration must be byte-exact");
    const green = await run(c, dir, "green", restored);
    const text = `${red.stdout}\n${red.stderr}`;
    const redNamed = red.exitCode === 1 && red.signal === null && red.error === null && red.fail === 1 && red.pass === 0 && c.signals.every((re) => re.test(text));
    const greenNamed = green.exitCode === 0 && green.signal === null && green.error === null && green.pass === 1 && green.fail === 0;
    const pair = { id: c.id, file: c.file, pattern: c.pattern, beforeSha256: sha(before), mutantSha256: sha(after), restoredSha256: restored,
      before: before.toString("utf8"), mutant: after, redNamed, greenNamed, passed: redNamed && greenNamed };
    pairs.push(pair); await writeFile(join(output, `${c.id}-pair.json`), `${JSON.stringify(pair, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify({ control: c.id, redNamed, greenNamed, restoredSha256: restored }));
    assert(pair.passed, `${c.id}: named red/green discrimination failed; inspect the saved evidence before any fix`);
  }
} catch (err) { failure = err; }
finally {
  mainUnchanged = true;
  for (const [path, bytes] of snapshots) if (sha(await readFile(join(root, path))) !== sha(bytes)) mainUnchanged = false;
  assert.equal(JSON.parse(await readFile(join(scratch, "owner.json"), "utf8")).owner, owner);
  assert(basename(scratch).startsWith("isc-cp003-controls-"));
  if (!abnormal) { await rm(scratch, { recursive: true, force: true }); removed = true; }
  const summary = { label, started, ended: clock(), runtime: process.execPath, version: Bun.version, sourceRoot: root, head, driverSha256,
    inputSha256, selected: selected.map((c) => c.id), pairs: pairs.map(({ before, mutant, ...rest }) => rest),
    mainUnchanged, scratch, scratchRemoved: removed, abnormal, passed: failure === undefined && mainUnchanged && removed,
    error: failure === undefined ? null : String((failure as Error).stack ?? failure) };
  await writeFile(join(output, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
}
if (failure !== undefined) throw failure;
assert(mainUnchanged && removed, "main tree drifted or child settlement/cleanup is unestablished");
