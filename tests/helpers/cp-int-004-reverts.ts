/** CP-int-004 controls: admission, metadata, notice keys and creator collision; private red/green copies. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../.."), label = process.argv[2];
assert(label && /^[a-z0-9-]+$/.test(label), "unique evidence label required");
const owner = "ses_e880c7c9bffewSEjgOUMm1QSfb", sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const clock = () => {
  const p = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'"], { encoding: "utf8", windowsHide: true });
  assert.equal(p.status, 0); assert(/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}\s*$/.test(p.stdout)); return p.stdout.trim();
};
const git = (...args: string[]) => {
  const p = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }); assert.equal(p.status, 0, p.stderr); return p.stdout.trim();
};
assert.equal(git("branch", "--show-current"), "agent/isc-cp-int-004");
const head = git("rev-parse", "HEAD"), started = clock();
const parent = join(root, "tests/receipts/cp-int-004/reverts"); await mkdir(parent, { recursive: true });
const output = join(parent, label); await mkdir(output);
const scratch = await mkdtemp(join(tmpdir(), "isc-cp004-controls-"));
await writeFile(join(scratch, "owner.json"), JSON.stringify({ owner, kind: "cp-int-004-reverts", root, head }));
const snapshots = new Map<string, Buffer>();
async function snapshot(rel: string) {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    assert(!/^\.env(?:\.|$)/i.test(entry.name), "environment files are never read or copied");
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await snapshot(path);
    else { assert(entry.isFile()); snapshots.set(path, await readFile(join(root, path))); }
  }
}
await snapshot("src");
const testFile = "tests/core/queue.test.ts";
snapshots.set(testFile, await readFile(join(root, testFile)));
const metadataWorker = "tests/helpers/queue-metadata-worker.ts";
snapshots.set(metadataWorker, await readFile(join(root, metadataWorker)));
const queueNoticeTest = "tests/plugin/queue-notice.test.ts";
snapshots.set(queueNoticeTest, await readFile(join(root, queueNoticeTest)));
const queueFamilyTest = "tests/core/queue-family.test.ts";
snapshots.set(queueFamilyTest, await readFile(join(root, queueFamilyTest)));
const queueCliTest = "tests/cli/queue.test.ts";
for (const path of [queueCliTest, "tests/helpers/queue-fast-cli.ts", "tests/helpers/queue-rollover-cli.ts"]) snapshots.set(path, await readFile(join(root, path)));
const once = (s: string, before: string, after: string) => {
  const pieces = s.split(before); assert.equal(pieces.length, 2, `mutation anchor must occur once: ${before}`); return pieces.join(after);
};
interface Control { id: string; file: string; pattern: string; signal: string; test?: string; mutate(s: string): string }
const controls: Control[] = [
  { id: "r1", file: "src/core/queue.ts", pattern: "Q-R1 fresh locked lapse check", signal: "Q-R1 started holder was lapse-released",
    mutate: (s: string) => once(s, "    await observeQueue(job, me.by, runtime);", "    job.state = { ...job.state, claims: state?.claims ?? job.state.claims }; // mutant: use the earlier unlocked claim view\n    await observeQueue(job, me.by, runtime);") },
  { id: "r2", file: "src/core/queue.ts", pattern: "Q-R2 nonholder wait", signal: "Q-R2 queue command appended a replay-rejected record",
    mutate: (s: string) => once(s, "if (!c.start && job.state.claims[0]?.record.seq === c.record.seq)", "if (!c.start)") },
  { id: "r3", file: "src/core/replay.ts", pattern: "Q-R3 randomized exclusion", signal: "toBeLessThanOrEqual",
    mutate: (s: string) => once(s, '      if (e.kind === "start" && st.claims[0] !== c) return "only the holder may start";', "      // mutant: start does not require the holder") },
  { id: "r4", file: "src/core/queue.ts", pattern: "Q-R4 exited-process release", signal: "ses_a",
    mutate: (s: string) => once(s, 'if (c?.record.host_pid && runtime.status(c.record.host_pid) === "gone")', "if (false)") },
  { id: "r5", file: "src/core/replay.ts", pattern: "Q-R5 reasonless forced release", signal: "VALIDATION",
    mutate: (s: string) => once(s, '      if (e.kind === "release") return !own && !e.reason ? "releasing another session\'s claim requires a reason" : null;', '      if (e.kind === "release") return null;') },
  { id: "metadata-gap", file: "src/core/queue.ts", pattern: "metadata sampled under the lock", signal: "metadata gap hid a release beyond the first poll",
    mutate: (s: string) => once(once(s, "    metadata = await stat(eventsPath);\n", ""), "  if (grant) return grant;\n  for (;;) {", "  if (grant) return grant;\n  metadata = await stat(eventsPath); // mutant: after unlock, not tied to the replay\n  for (;;) {") },
  { id: "queue-key", file: "src/plugin/stored-notice.ts", test: queueNoticeTest, pattern: "Q-R7 queue key stores", signal: "Q-R7 new turn was lost",
    mutate: (s: string) => once(s, '[...unread].sort().join("\\n")', '[...unread].filter((m) => !/#(?:turn|lapsed):/.test(m)).sort().join("\\n")') },
  { id: "creator-validation", file: "src/core/queue.ts", test: queueFamilyTest, pattern: "same-number exclusive-create collision.*CLI VALIDATION", signal: "Q-R8 actual CLI collision did not converge",
    mutate: (s: string) => once(s, 'e instanceof IscError ? e.code !== "VALIDATION"', "e instanceof IscError ? true") },
  { id: "warning-close-replay", file: "src/core/replay.ts", test: queueFamilyTest, pattern: "Q-R9 pending warning prevents closing", signal: "Q-R9 pending warning was discarded by close",
    mutate: (s: string) => once(s, '      if (st.pendingWarning) return "the job has a pending leftover-load warning; a claimant must start and release first";\n', "") },
  { id: "warning-close-command", file: "src/cli/isc.ts", test: queueCliTest, pattern: "Q-R10 manual close refuses a pending warning", signal: "Q-R10 pending warning close was not refused",
    mutate: (s: string) => once(s, "    if (job.state.pendingWarning) {", "    if (false) {") },
];
const hashes = Object.fromEntries([...snapshots].map(([p, b]) => [p, sha(b)]));
const driverSha256 = sha(await readFile(import.meta.path));
let abnormal = false, failure: unknown, removed = false, unchanged = true;
const pairs: Record<string, unknown>[] = [];
async function run(dir: string, c: typeof controls[number], color: string, code: string) {
  const args = ["--no-env-file", "test", c.test ?? testFile, "--test-name-pattern", c.pattern];
  const at = clock();
  const child = spawnSync(process.execPath, args, { cwd: dir, env: process.env, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 << 20 });
  const stdout = child.stdout ?? "", stderr = child.stderr ?? "";
  if (child.error || child.signal || child.status === null) abnormal = true;
  const receipt = { control: c.id, color, started: at, ended: clock(), runtime: process.execPath, version: Bun.version, args,
    cwd: dir, sourceRoot: root, sourceHead: head, driverSha256, inputSha256: hashes, mutatedFile: c.file, codeSha256: sha(code),
    exitCode: child.status, signal: child.signal, error: child.error?.message ?? null,
    pass: Number(/\b(\d+) pass\b/.exec(stderr)?.[1] ?? -1), fail: Number(/\b(\d+) fail\b/.exec(stderr)?.[1] ?? -1), stdout, stderr };
  await writeFile(join(output, `${c.id}-${color}.json`), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  // JSON retains the exact streams without redundant, whitespace-sensitive text copies.
  return receipt;
}
try {
  for (const c of controls) {
    const dir = join(scratch, c.id); await mkdir(dir);
    for (const [path, bytes] of snapshots) { const dest = join(dir, path); await mkdir(resolve(dest, ".."), { recursive: true }); await writeFile(dest, bytes); }
    const target = join(dir, c.file), before = snapshots.get(c.file)!, mutant = c.mutate(before.toString());
    assert.notEqual(sha(before), sha(mutant));
    let red: Awaited<ReturnType<typeof run>>;
    try { await writeFile(target, mutant); red = await run(dir, c, "red", mutant); }
    finally { await writeFile(target, before); }
    const restored = await readFile(target); assert.equal(sha(restored), sha(before));
    const green = await run(dir, c, "green", restored.toString());
    const redNamed = red.exitCode === 1 && red.error === null && red.signal === null && red.pass === 0 && red.fail === 1 && `${red.stdout}\n${red.stderr}`.includes(c.signal);
    const greenNamed = green.exitCode === 0 && green.error === null && green.signal === null && green.pass === 1 && green.fail === 0;
    const pair = { control: c.id, file: c.file, pattern: c.pattern, beforeSha256: sha(before), mutantSha256: sha(mutant), restoredSha256: sha(restored), redNamed, greenNamed,
      passed: redNamed && greenNamed, before: before.toString(), mutant };
    pairs.push(pair); await writeFile(join(output, `${c.id}-pair.json`), `${JSON.stringify(pair, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify({ control: c.id, redNamed, greenNamed })); assert(pair.passed, `${c.id} did not discriminate its named mutation`);
  }
} catch (e) { failure = e; }
finally {
  for (const [path, bytes] of snapshots) if (sha(await readFile(join(root, path))) !== sha(bytes)) unchanged = false;
  assert.equal(JSON.parse(await readFile(join(scratch, "owner.json"), "utf8")).owner, owner);
  if (!abnormal) { await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); removed = true; }
  const summary = { label, started, ended: clock(), runtime: process.execPath, version: Bun.version, sourceRoot: root, sourceHead: head, driverSha256,
    inputSha256: hashes, pairs: pairs.map(({ before, mutant, ...rest }) => rest), mainUnchanged: unchanged, scratch, scratchRemoved: removed, abnormal,
    passed: failure === undefined && unchanged && removed, error: failure === undefined ? null : String((failure as Error).stack ?? failure) };
  await writeFile(join(output, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
}
if (failure !== undefined) throw failure;
assert(unchanged && removed, "source drift or child cleanup is unestablished");
