/** Shared configuration startup and initialization archive pass. */
import { resolve } from "node:path";
import { archivedMeanwhile, archiveJob, goneWithoutArchive, evaluateEligibility, refusedKeptLive, withCollision } from "../core/archive.js";
import { type IscConfig, loadConfig } from "../core/config.js";
import { entryAt } from "../core/entry.js";
import { tsToInstant } from "../core/model.js";
import { checkLiveJob, defaultRoot, enumerateJobDirs } from "../core/paths.js";

/**
 * The plugin has no --root: it uses the configured root, else the default root in the service's own state folder.
 * It writes no settings file: one written by an activation would fix a choice for every later session of the home.
 */
export async function resolveConfig(log: (m: string) => void): Promise<IscConfig | null> {
  let cfg: IscConfig | null = null;
  try {
    const loaded = await loadConfig(log);
    cfg = { root: loaded.explicitRoot ?? defaultRoot(), ...loaded.values };
  } catch (err) {
    // Fail closed (§9.2): no root scan, notice transform, initialization archive
    // pass, or shell.env export for this invocation. Never guess a root.
    log(`isc: disabled for this invocation: ${(err as Error).message}`);
    cfg = null;
  }
  return cfg;
}

/** The passes running in this module instance, by root and dormancy; an entry lives only while its pass runs. */
const running = new Map<string, Promise<void>>();

/**
 * The automatic pass of one location activation (§10.4). Activations of this module instance that start while a pass of
 * the same root runs wait for that pass instead of running their own; a call after it ends starts a new one. The pass logs
 * to the activation that started it.
 */
export function initializationArchivePass(cfg: IscConfig, log: (m: string) => void): Promise<void> {
  const key = `${resolve(cfg.root)}\n${cfg.archive.minDormantDays}`;
  const current = running.get(key);
  if (current) return current;
  const pass: Promise<void> = archivePass(cfg, log).finally(() => { if (running.get(key) === pass) running.delete(key); });
  running.set(key, pass);
  return pass;
}

/**
 * One root-wide pass of its own. Passes that are not shared, in other processes or module instances, are kept apart only
 * by §10.2's lock and rechecks: one archives a job, the other finds it archived and skips it.
 */
export async function archivePass(cfg: IscConfig, log: (m: string) => void): Promise<void> {
  try {
    // An absent root is an empty successful no-op that creates nothing; one that cannot be examined is reported below.
    if (!(await entryAt(cfg.root))) return;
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
        if (archivedMeanwhile(err)) {
          log(`isc: skipping ${c.canonical}: already archived by a concurrent pass`);
          continue;
        }
        if (goneWithoutArchive(err)) { log(`isc: skipping ${c.canonical}: ${(err as Error).message}`); continue; }
        if (refusedKeptLive(err)) { log(`isc: skipping ${c.canonical}: ${(err as Error).message}`); continue; }
        log(`isc: archive pass stopped at ${c.dir}: ${(err as Error).message}`);
        return;
      }
    }
  } catch (err) {
    log(`isc: initialization archive pass failed: ${(err as Error).message}`);
  }
}
