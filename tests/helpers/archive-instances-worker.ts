/**
 * Two location activations in one service process, as the host makes them: it evaluates a fresh copy of every local
 * module of the plugin for each location (acf-opencode's source.bun.ts deletes each file's require.cache entry before
 * importing the entry again). Loads ISC's startup module twice that way, runs both copies' startup passes on one root at
 * once, and prints what each logged and whether the two copies are distinct.
 *
 *   bun --no-env-file run tests/helpers/archive-instances-worker.ts <root>
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const [root = ""] = process.argv.slice(2);
if (!root) { process.stderr.write("archive-instances-worker: a root is required\n"); process.exit(2); }

const src = resolve(import.meta.dir, "../../src");
const files: string[] = [];
const walk = (dir: string): void => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(path); } else if (/\.[cm]?tsx?$/.test(e.name)) files.push(path);
  }
};
walk(src);

type Startup = typeof import("../../src/plugin/startup.js");
const fresh = async (): Promise<Startup> => {
  for (const file of files) delete require.cache[file];
  return await import(join(src, "plugin", "startup.ts")) as Startup;
};
const a = await fresh();
const b = await fresh();
const { DEFAULT_VALUES } = await import(join(src, "core", "config.ts")) as typeof import("../../src/core/config.js");
const cfg = { ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } };
const logs1: string[] = [], logs2: string[] = [];
await Promise.all([a.initializationArchivePass(cfg, (m) => void logs1.push(m)), b.initializationArchivePass(cfg, (m) => void logs2.push(m))]);
process.stdout.write(`${JSON.stringify({ distinct: a.archivePass !== b.archivePass, logs1, logs2 })}\n`);
