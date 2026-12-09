/**
 * Test-only: the real CLI, with one job's transition made to meet what another process's transition leaves, just before
 * this batch's own transition of the job runs: by default the job's leftover folder (another archiver published the job's
 * archive and removed it, but left its folder behind); with ISC_TEST_LEFTOVER_MODE=published, an archive already at its
 * final name while the job is still live (another archiver published it and has not yet removed the job).
 *
 *   ISC_TEST_LEFTOVER=<job id> [ISC_TEST_LEFTOVER_MODE=published] bun --no-env-file run tests/helpers/archive-leftover-cli.ts <isc arguments>
 */
import { mock } from "bun:test";
import { mkdir } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { archivePathOf } from "../../src/core/paths.js";
import * as archive from "../../src/core/archive.js";

const original = archive.archiveJob;
const id = process.env.ISC_TEST_LEFTOVER ?? "";
mock.module("../../src/core/archive.js", () => ({ ...archive,
  archiveJob: async (dir: string, days: number, warn: (s: string) => void): Promise<string> => {
    if (basename(dir) !== id) return original(dir, days, warn);
    if (process.env.ISC_TEST_LEFTOVER_MODE === "published") {
      await mkdir(archivePathOf(dir).replace(/[\\/][^\\/]+$/, ""), { recursive: true });
      await writeFile(archivePathOf(dir), "another process's archive");
      return original(dir, days, warn);
    }
    await original(dir, days, warn);
    await mkdir(dir);
    return original(dir, days, warn);
  },
}));
await import("../../src/cli/isc.js");
