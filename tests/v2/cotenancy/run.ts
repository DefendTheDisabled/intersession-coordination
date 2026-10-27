/** TEST ONLY — CP-int-002 §8.4. Serial stock-harness walks and bounded text-receipt collection. */
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const pin = "8408fe5178787b83a9abb0d1d26c4c2acea2f482";
const sharedHost = "C:\\ai-work\\DTD\\_agent-worktrees\\opencode-pr\\opencode_main\\v2-harness-host\\worktree";
const harness = "C:\\ai-work\\DTD\\opencode-pr\\Artifacts_Agents\\scripts\\house08\\cotenancy";
const anchor = "ct-8408-good"; // control receipt anchoring the seven ct-8408-* calibration controls for `pin`
const repo = resolve(import.meta.dir, "../../.."), prefix = process.argv[2], staging = resolve(process.argv[3] ?? "");
const modes = (process.argv[4] ?? "shipped,good,lock,reseed,global,noCleanup,forward").split(",");
const items: Record<string, string[]> = { lock: ["identity", "locks"], reseed: ["identity", "locks"], global: ["singleton"], noCleanup: ["resources"], forward: ["resources"] };
if (!prefix || !/^[a-z0-9-]+$/.test(prefix) || !staging.toLowerCase().startsWith("c:\\ai-work\\testing\\_test-runs\\") ||
    modes.some((m) => !["shipped", "good", ...Object.keys(items)].includes(m))) throw new Error("pass a fresh label prefix, owned staging root and optional modes CSV");
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
if (json(join(staging, "test-root-owner.json")).owner !== "Partner-GPT ses_e880c7c9bffewSEjgOUMm1QSfb") throw new Error("staging owner differs");
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase();
const calibration = json(join(harness, "receipts", anchor, "result.json"));
const calibrationChecks = calibration.harness.map((entry: any) => {
  const path = resolve(harness, entry.file), rel = relative(resolve(harness, "../.."), path);
  if (rel.startsWith("..") || rel.includes(":") || entry.file.split(/[\\/]/).some((p: string) => /^\.env/i.test(p) || /^(auth|service-local)\.json$/i.test(p)) ||
      lstatSync(path).isSymbolicLink()) throw new Error("unsafe calibration source path");
  return { file: entry.file, expected: entry.sha256, actual: hash(path) };
});
const hashesMatch = (rows: typeof calibrationChecks) => rows.length === 18 && new Set(rows.map((r: any) => r.file)).size === 18 && rows.every((r: any) => r.actual === r.expected);
if (calibration.label !== anchor || calibration.code_commit !== pin || calibration.launcher?.pin !== pin ||
    String(calibration.code).toLowerCase() !== sharedHost.toLowerCase()) throw new Error("calibration anchor is not bound to the expected host pin");
if (!hashesMatch(calibrationChecks)) throw new Error("harness drift: run all seven calibration controls before proceeding");
const confusable = calibrationChecks.map((r: any, n: number) => n ? r : { ...r, actual: (r.actual[0] === "0" ? "1" : "0") + r.actual.slice(1) });
if (hashesMatch(confusable)) throw new Error("source-hash discriminator accepted one changed file");

const failedItem = (snapshot: any, item: string) => snapshot.external?.[item] === false ||
  (snapshot.results?.[item] ?? []).some((r: any) => r.value === "FAIL");
function passedItem(snapshot: any, item: string): boolean {
  if (item === "identity" || item === "locks") return snapshot.external?.[item] === true;
  const expected = Object.values(snapshot.observations ?? {}).reduce((n: number, o: any) => n + Number(o.generation), 0);
  const values = snapshot.results?.[item] ?? [];
  return expected > 0 && values.length >= expected && values.every((r: any) => r.value === "PASS");
}
function accepted(r: any, mode: string, samples: any[], global: any): boolean {
  const h4 = mode === "shipped" ? "UNESTABLISHED" : mode === "good" ? "PASS" : "FAIL";
  const h2 = mode === "lock" ? "FAIL" : "PASS"; // unchanged signal-0 liveness probe is classified H2 by this harness
  return !r.error && !r.cleanup_error && !r.disposal_error && r.home_removed === true && r.code_commit === pin &&
    r.H1 === "PASS" && r.H2 === h2 && r.H3 === "PASS" && r.H4 === h4 &&
    r.global_reload?.H1 === "PASS" && r.global_reload.H2 === h2 && r.global_reload.H3 === "PASS" && r.global_reload.H4 === h4 &&
    (items[mode] ?? []).every((item) => samples.some((s) => failedItem(s, item)) && failedItem(global, item)) &&
    (mode === "shipped" || [...samples, global].every((s) => ["identity", "locks", "singleton", "resources"]
      .filter((item) => !(items[mode] ?? []).includes(item)).every((item) => passedItem(s, item))));
}
const example = { code_commit: pin, home_removed: true, H1: "PASS", H2: "PASS", H3: "PASS", H4: "FAIL",
  global_reload: { H1: "PASS", H2: "PASS", H3: "PASS", H4: "FAIL" } };
const right = { external: { identity: true, locks: true }, observations: { a: { generation: 1 } },
  results: { singleton: [{ value: "FAIL" }], resources: [{ value: "PASS" }] } };
const wrong = { ...right, results: { singleton: [{ value: "PASS" }], resources: [{ value: "FAIL" }] } };
const extraFailure = { ...right, results: { ...right.results, resources: [{ value: "FAIL" }] } };
if (!accepted(example, "global", [right], right) || accepted(example, "global", [wrong], wrong) || accepted(example, "global", [extraFailure], extraFailure) ||
    accepted({ ...example, cleanup_error: "confusable incomplete receipt" }, "global", [right], right)) throw new Error("owner-result discriminator failed its opposite cases");

// Only known text receipt shapes from the stock driver. Never copy a database,
// registration/auth file, link, or a path outside this exact run's receipt root.
function collect(source: string, target: string): void {
  mkdirSync(target);
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), rel = relative(source, path).replaceAll("\\", "/"), stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`linked receipt refused: ${rel}`);
      if (stat.isDirectory()) { if (rel !== "provider") throw new Error(`unexpected receipt directory: ${rel}`); visit(path); continue; }
      const allowed = /^(result|processes|owner-manifest|before|activated|reload-[1-4]|disposed|before-global|global-reload|context-[a-z0-9-]+|plugins-[a-z0-9-]+)\.json$/.test(rel) ||
        /^provider\/(req-\d+\.json|index\.jsonl)$/.test(rel) || /^(events\.jsonl|[a-z0-9-]+\.(stdout|stderr)\.txt)$/.test(rel);
      if (!allowed || stat.size > 5_000_000) throw new Error(`unexpected/oversized receipt refused: ${rel}`);
      const to = join(target, rel); mkdirSync(dirname(to), { recursive: true }); copyFileSync(path, to);
    }
  };
  visit(source);
}

mkdirSync(join(import.meta.dir, "receipts"), { recursive: true });
const out = join(import.meta.dir, "receipts", prefix); mkdirSync(out, { recursive: false });
save(join(out, "calibration-binding.json"), { anchor, anchorResultSha256: hash(join(harness, "receipts", anchor, "result.json")), host: sharedHost, code_commit: pin,
  anchorLauncher: calibration.launcher, checks: calibrationChecks, oppositeCaseRejected: true });
copyFileSync(join(staging, "derivation.json"), join(out, "derivation.json"));
const runs: any[] = [];
try {
  for (const mode of modes) {
    const label = `${prefix}-${mode.toLowerCase()}`, args = ["pwsh", "-NoProfile", "-File", join(harness, "Invoke-PluginCoTenancy.ps1"),
      "-Plugin", mode === "shipped" ? join(repo, "packet/v2") : join(staging, mode), "-Label", label, "-Code", sharedHost];
    if (mode !== "shipped") args.push("-Manifest", join(import.meta.dir, "manifest.json"));
    const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const source = join(harness, "receipts", label), target = join(import.meta.dir, "receipts", label);
    collect(source, target);
    const r = json(join(target, "result.json"));
    const samples = ["activated", "reload-1", "reload-2", "reload-3", "reload-4", "disposed"].map((s) => json(join(target, `${s}.json`)));
    const global = json(join(target, "global-reload.json"));
    const ok = exit === 0 && accepted(r, mode, samples, global) && r.harness.length === calibrationChecks.length && new Set(r.harness.map((e: any) => e.file)).size === 18 &&
      r.harness.every((entry: any) => calibrationChecks.some((c: any) => c.file === entry.file && c.actual === entry.sha256));
    const collateral = mode !== "lock" || [samples.at(-1), global].every((s) => {
      const h2 = s.events.filter((e: any) => e.kind === "H2");
      return h2.length > 0 && h2.every((e: any) => e.detail === "kill" && /src[\\/]core[\\/]store\.ts:50/.test(e.stack));
    });
    runs.push({ mode, label, exit, accepted: ok && collateral, main: [r.H1, r.H2, r.H3, r.H4], global: r.global_reload,
      expectedFalseItems: items[mode] ?? [], signal0Collateral: mode === "lock", result: `receipts/${label}/result.json` });
    save(join(out, "runs.json"), { runs, pass: false }); console.log(JSON.stringify(runs.at(-1)));
    if (!ok || !collateral) { console.error(stdout, stderr); throw new Error(`unexpected ${mode} harness result; stop before repair`); }
  }
  if (calibrationChecks.some((c: any) => hash(resolve(harness, c.file)) !== c.actual)) throw new Error("harness source changed during runs");
  save(join(out, "runs.json"), { runs, pass: true });
} catch (error) { process.exitCode = 1; save(join(out, "runs.json"), { runs, pass: false, error: String(error) }); console.error(error); }
