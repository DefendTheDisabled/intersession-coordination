/** Shared configuration startup and initialization archive pass. */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { archivedMeanwhile, archiveJob, clearLeftover, destinationOccupied, goneWithoutArchive, evaluateEligibility, refusedSinceSelection, leftoverLine, refusedKeptLive, withCollision } from "../core/archive.js";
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

/**
 * The eligibility rule a pass applies (§10). Activations join only a pass that applies the same rule, so after a hot
 * reload a build with another rule never takes an older build's pass for its own. Change it when the rule changes.
 */
// 1.3.0: a closed job archives once dormant, whatever agent sessions never read (CP-int-021).
export const ARCHIVE_RULE = "closed-dormant";

/**
 * The passes running in this service process, by physical root, dormancy and rule; an entry lives only while its pass
 * runs. The host evaluates a fresh copy of ISC's modules for each location it starts, so a map held by this module would
 * be one per location: the slot is on the process's global object, and it holds plain promises only, which every copy
 * can use without sharing a class.
 */
const SLOT = Symbol.for("intersession-coordination.archive-passes.v1");
const running = (): Map<string, Promise<void>> =>
  ((globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>)[SLOT] ??= new Map());

/** The key a pass is shared under: the root as the filesystem names it (its spelling when it cannot be resolved). */
export async function archivePassKey(cfg: IscConfig): Promise<string> {
  const root = await realpath(cfg.root).catch(() => resolve(cfg.root));
  return `${root}\n${cfg.archive.minDormantDays}\n${ARCHIVE_RULE}`;
}

/**
 * The automatic pass of one location activation (§10.4). An activation in this service process that starts while a pass
 * of the same root, dormancy and rule runs waits for that pass instead of running its own, and says so; a call after it
 * ends starts a new one. The pass logs to the activation that started it.
 */
export async function initializationArchivePass(cfg: IscConfig, log: (m: string) => void): Promise<void> {
  const key = await archivePassKey(cfg);
  const passes = running();
  const current = passes.get(key);
  if (current) {
    log(`isc: an archive pass of ${key.split("\n")[0]} is already running in this service; waiting for it`);
    return current;
  }
  const pass: Promise<void> = archivePass(cfg, log).finally(() => { if (passes.get(key) === pass) passes.delete(key); });
  passes.set(key, pass);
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
      if (!live.ok) {
        const left = live.unknown ? null : await clearLeftover(ref.dir);
        log(left ? leftoverLine(`${ref.project}/${ref.id}`, ref.dir, left) : `isc: skipping invalid job directory ${ref.dir}: ${live.reason}`);
        continue;
      }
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
        // A job selection would now skip (its folder is no longer a valid job, as an archived job's leftover is, or another
        // process has already published its archive) is skipped as selection would have skipped it.
        if (refusedSinceSelection(err)) {
          const left = destinationOccupied(err) ? null : await clearLeftover(c.dir);
          log(left ? leftoverLine(c.canonical, c.dir, left) : `isc: skipping ${c.canonical}: ${(err as Error).message}`);
          continue;
        }
        log(`isc: archive pass stopped at ${c.dir}: ${(err as Error).message}`);
        return;
      }
    }
  } catch (err) {
    log(`isc: initialization archive pass failed: ${(err as Error).message}`);
  }
}
