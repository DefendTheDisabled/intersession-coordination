/**
 * Concurrency-test worker (AC7). Appends `count` uniquely bodied messages to a job,
 * one append-lock transition each, exactly as the CLI's `write` path does.
 *
 * Usage: bun run tests/helpers/appender.ts <jobDir> <uuid> <count> <label>
 */
import { nowTs } from "../../src/core/model.js";
import { withJobLock } from "../../src/core/store.js";

const [jobDir, uuid, countRaw, label] = process.argv.slice(2);
const count = Number(countRaw);

for (let i = 0; i < count; i++) {
  await withJobLock(jobDir as string, () => {}, async (job) => {
    await job.append((seq) => ({
      seq,
      kind: "message",
      ts: nowTs(),
      by: uuid as string,
      group: "main",
      tag: "LOAD",
      body: `${label}-${i}`,
    }));
  });
}
