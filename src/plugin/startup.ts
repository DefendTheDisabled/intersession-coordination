/** Shared configuration startup and initialization archive pass. */
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { archiveJob, evaluateEligibility, refusedKeptLive, withCollision } from "../core/archive.js";
import { configPath, type IscConfig, loadConfig, renderConfigFile } from "../core/config.js";
import { IscError } from "../core/errors.js";
import { tsToInstant } from "../core/model.js";
import { archivePathOf, checkLiveJob, deriveGitRoots, enumerateJobDirs } from "../core/paths.js";

const exists = async (p: string): Promise<boolean> => {
  try { await access(p); return true; } catch { return false; }
};

export async function resolveConfig(directory: string, log: (m: string) => void): Promise<IscConfig | null> {
  let cfg: IscConfig | null = null;
  try {
    const loaded = await loadConfig(log);
    // The plugin has no --root; it uses a valid config root when present and
    // otherwise the central default derived from PluginInput.directory (§6.1).
    const root = loaded.explicitRoot ?? (await deriveGitRoots(directory)).defaultRoot;
    cfg = { root, ...loaded.values };
    if (!loaded.present) {
      const path = configPath();
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, renderConfigFile(root), "utf8");
      log(`isc: created ${path}`);
    }
  } catch (err) {
    // Fail closed (§9.2): no root scan, notice transform, initialization archive
    // pass, or shell.env export for this invocation. Never guess a root.
    log(`isc: disabled for this invocation: ${(err as Error).message}`);
    cfg = null;
  }
  return cfg;
}

/** One root-wide automatic pass per plugin-service initialization (§10.4). */
export async function initializationArchivePass(cfg: IscConfig, log: (m: string) => void): Promise<void> {
  try {
    await access(cfg.root);
  } catch {
    return; // an absent root is an empty successful no-op that creates nothing
  }
  try {
    // §10.4: "The factory uses exactly the CLI transition and batch-failure rules."
    // That includes selecting the whole finite batch FIRST and processing it oldest
    // activity first, then canonical address — not raw enumeration order.
    const refs = await enumerateJobDirs(cfg.root, log);
    const candidates: { canonical: string; dir: string; ts: string }[] = [];
    for (const ref of refs) {
      const live = await checkLiveJob(ref.dir);
      if (!live.ok) { log(`isc: skipping invalid job directory ${ref.dir}: ${live.reason}`); continue; }
      const eligibility = evaluateEligibility(live.state, cfg.archive.minDormantDays);
      const verdict = await withCollision(ref.dir, eligibility);
      if (!verdict.eligible) {
        if (eligibility.eligible) log(`isc: skipping ${ref.project}/${ref.id}: ${verdict.reason}`);
        continue;
      }
      candidates.push({ canonical: `${ref.project}/${ref.id}`, dir: ref.dir, ts: live.state.lastActivityTs ?? "" });
    }
    candidates.sort((a, b) => {
      const d = tsToInstant(a.ts) - tsToInstant(b.ts);
      return d !== 0 ? d : a.canonical.localeCompare(b.canonical);
    });

    for (const c of candidates) {
      try {
        log(`isc: archived ${await archiveJob(c.dir, cfg.archive.minDormantDays, log)}`);
      } catch (err) {
        // Two initializations may race. Once one transition completes, the other
        // observes the job is no longer live and skips it as a SUCCESSFUL no-op
        // (§10.2) — confirmed by the final archive actually being present. Any other
        // failure aborts the batch without disturbing the host.
        if (err instanceof IscError && err.code === "NOT_FOUND" && (await exists(archivePathOf(c.dir)))) {
          log(`isc: skipping ${c.canonical}: already archived by a concurrent pass`);
          continue;
        }
        if (refusedKeptLive(err)) { log(`isc: skipping ${c.canonical}: ${(err as Error).message}`); continue; }
        log(`isc: archive pass stopped at ${c.dir}: ${(err as Error).message}`);
        return;
      }
    }
  } catch (err) {
    log(`isc: initialization archive pass failed: ${(err as Error).message}`);
  }
}
