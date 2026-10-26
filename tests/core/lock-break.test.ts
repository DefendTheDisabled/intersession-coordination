/** CP-int-003 deterministic interleavings. Every module mock lives in its own process. */
import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const worker = join(import.meta.dir, "..", "helpers", "lock-break-worker.ts");
const cases = [
  ["u1", "U-1 two dead-lock breakers hold/resume without displacement"],
  ["u1-three", "U-1 three breakers plus an ordinary acquirer/releaser serialize"],
  ["u2", "U-2 a late claimant cannot remove the held replacement"],
  ["u3", "U-3 a successful dead-lock break leaves no claim"],
  ["u4-gone", "U-4 a gone claimant is reported, never automatically removed"],
  ["u4-live", "U-4 a live claimant is not declared abandoned"],
  ["u4-empty", "U-4 an empty claim has unknown claimant and no positive-death result"],
  ["u4-unparseable", "U-4 unparseable claim content has unknown claimant"],
  ["u4-changed", "U-4 an identity change clears the obsolete claim diagnostic"],
  ["u5", "U-5 algorithm-produced residue does not block a later same-PID dead lock"],
  ["u6", "U-6 write/sync/close/stat/read/unlink failures close and clean up, preserving first error"],
  ["u8-fresh", "U-8 fresh same-PID contention is the confusable serialization control"],
  ["u8-live", "U-8 a live owner's old lock is not breakable"],
  ["u8-indeterminate", "U-8 indeterminate liveness is not breakable"],
  ["u13-sampled-change", "U-13 a sample across a claimed break retries without spurious LOCKED (R-8)"],
  ["u9-permission", "U-9/U-12 persistent EPERM with a present directory remains INTERNAL after the budget"],
  ["u9-stat-error", "U-9 indeterminate directory inspection preserves original INTERNAL"],
  ["u12-lock-eperm", "U-12 one-shot lock EPERM retries and acquires normally (R-7)"],
  ["u12-lock-eacces", "U-12 one-shot lock EACCES retries and acquires normally"],
  ["u12-claim-eperm", "U-12 one-shot claim EPERM retries and acquires normally"],
  ["u12-claim-eacces", "U-12 one-shot claim EACCES retries and acquires normally"],
  ["u12-claim-persistent", "U-12 persistent claim permission failure is INTERNAL without a claim-present diagnostic"],
  ["u12-write-eperm", "U-12 permission errors after exclusive-create are not transient-create retries"],
] as const;

async function run(scenario: string, program = worker) {
  const root = await mkdtemp(join(tmpdir(), "isc-cp003-lock-"));
  await writeFile(join(root, "owner.json"), JSON.stringify({ kind: "cp-int-003-unit", owner: "ses_e8e2a4f79ffeKyIqX9Vijwv5D3", scenario }));
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ["--no-env-file", "run", program, root, scenario], { timeout: 30_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
        resolve({ code: err ? Number((err as unknown as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });
    if (result.code !== 0) { process.stderr.write(result.stdout); process.stderr.write(result.stderr); }
    expect(`${result.stdout}\n${result.stderr}`).toContain('"passed":true');
    expect(result.code).toBe(0);
    if (scenario === "u13-sampled-change" || scenario.startsWith("u12-")) process.stdout.write(result.stdout);
  } finally { await rm(root, { recursive: true, force: true }); }
}
for (const [scenario, title] of cases) test(title, () => run(scenario), 40_000);
test("U-7 fixed nanosecond mtimes, including 100 ns before a second boundary, produce exact claim names", () =>
  run("u7", join(import.meta.dir, "..", "helpers", "lock-mtime-worker.ts")), 40_000);
