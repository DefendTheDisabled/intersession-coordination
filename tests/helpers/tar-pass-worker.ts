/**
 * One startup archive pass over a root, logging to stdout, in a process of its own: on Windows ISC finds tar through
 * the SystemRoot variable when its modules load, so a test that uses a stand-in tar runs the pass here.
 *
 *   bun --no-env-file run tests/helpers/tar-pass-worker.ts <root>
 */
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { archivePass } from "../../src/plugin/startup.js";

const [root = ""] = process.argv.slice(2);
if (!root) { process.stderr.write("tar-pass-worker: a root is required\n"); process.exit(2); }
await archivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, (m) => void process.stdout.write(`${m}\n`));
