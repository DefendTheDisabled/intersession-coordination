import { withJobLock } from "../../../src/core/store.js";

// Parent test owns this exact child; ending it makes the existing lock-death rule observable.
await withJobLock(process.argv[2]!, () => {}, async () => {
  process.stdout.write("held\n");
  await new Promise<void>((resolve) => { process.stdin.resume(); process.stdin.once("end", resolve); });
});
