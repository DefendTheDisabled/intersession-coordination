/** CP-int-002 §8.3. TEST ONLY: expected assertion failures, not arbitrary nonzero exits. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const definitions = [
  ["no-write", "1", "C1 expected one stored ISC row"],
  ["no-admission", "2", "C2 expected one stored ISC row"],
  ["no-revert", "4", "C4 revert consumer did not reannounce"],
  ["no-cancel", "5", "C5 cancellation handling did not rewrite"],
  ["no-boundary", "6", "C6 expected one new stored notice"],
  ["absent", "1", "C1 expected one stored ISC row"],
  ["absent", "2", "C2 expected one stored ISC row"],
  ["splice", "8", "C8 ISC changed model-request fields"],
] as const;
const prefix = process.argv[2];
if (!prefix || !/^[a-z0-9-]+$/.test(prefix)) throw new Error("supply a fresh receipt-label prefix");
const records: object[] = [];
for (const [variant, cases, expected] of definitions) {
  const label = `${prefix}-${variant}-${cases}`;
  const child = Bun.spawn(["pwsh", "-NoProfile", "-File", join(import.meta.dir, "Invoke-IscHost.ps1"), "-Label", label,
    "-Cases", cases, "-Variant", variant], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const dir = join(import.meta.dir, "receipts", label);
  const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  const walk = JSON.parse(readFileSync(join(dir, "walk.json"), "utf8"));
  const observed = String(walk.cases[0]?.error ?? "");
  const killed = exit === 1 && observed.includes(expected) && result.home_removed === true && result.end_pin_clean === true &&
    !result.error && !result.cleanup_error;
  records.push({ variant, cases, label, exit, killed, expected, observed, result: `receipts/${label}/result.json` });
  console.log(JSON.stringify(records.at(-1)));
  if (!killed) { console.error(stdout, stderr); process.exitCode = 1; break; }
}
const dir = join(import.meta.dir, "receipts", prefix); mkdirSync(dir);
writeFileSync(join(dir, "controls.json"), JSON.stringify({ records, pass: records.length === definitions.length && !process.exitCode }, null, 2) + "\n");
