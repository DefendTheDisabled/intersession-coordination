/** Count event-file reads (both APIs) and parses of the founding record in an isolated CLI process. */
import { mock } from "bun:test";
import * as promises from "node:fs/promises";
import { basename, join } from "node:path";
import { type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";

const fs = { ...promises }, parse = JSON.parse;
let pathReads = 0, handleReads = 0, full = 0;
const report = () => {
  console.error(JSON.stringify({ pathReads, handleReads, full }));
  pathReads = handleReads = full = 0;
};
process.on("exit", report);
JSON.parse = (text, reviver) => {
  if (typeof text === "string" && text.startsWith('{"seq":1,"kind":"job_open"')) full++;
  return parse(text, reviver);
};
mock.module("node:fs/promises", () => ({ ...fs,
  async readFile(...args: Parameters<typeof fs.readFile>) {
    if (basename(String(args[0])) === "events.jsonl") pathReads++;
    return fs.readFile(...args);
  },
  async open(...args: Parameters<typeof fs.open>) {
    const fh = await fs.open(...args);
    if (basename(String(args[0])) === "events.jsonl") {
      const read = fh.readFile.bind(fh);
      fh.readFile = ((...options: Parameters<typeof read>) => { handleReads++; return read(...options); }) as typeof read;
    }
    return fh;
  },
}));

// Keep the CLI's own family check and locked read path; no starter or notification effects here.
const queue = await import("../../src/core/queue.js"), wait = queue.waitForTurn;
mock.module("../../src/core/queue.js", () => ({ ...queue,
  waitForTurn: (...args: Parameters<typeof wait>) => {
    const [dir, identity, timeout, warn, , check] = args;
    const path = join(dir, "events.jsonl");
    let t = 0;
    return wait(dir, identity, timeout, warn, {
      now: Date.now, monotonic: () => t, status: () => "alive", pollMs: 2000, refreshMs: 30_000,
      async sleep() {
        report();
        if (t === 0) { t = 30_000; return; }
        if (t > 32_000 || parse(await fs.readFile(join(dir, "../../owner.json"), "utf8")).kind !== "queue-cli-test")
          throw Error("unexpected poll or fixture");
        if (t === 32_000 && process.env.REWRITE_PREDECESSOR) {
          const old = join(dir, "../host-queue-1/events.jsonl");
          await fs.writeFile(old, (await fs.readFile(old, "utf8")).replace('"past"', '"edit"'));
        }
        const rows = (await fs.readFile(path, "utf8")).trimEnd().split("\n").map((line) => parse(line) as IscEvent);
        const claim = rows.filter((r) => r.kind === "claim")[t === 30_000 ? 1 : 0]!;
        await fs.appendFile(path, serializeEvent({ seq: rows.at(-1)!.seq + 1, ts: nowTs(), by: claim.by, claim: claim.seq,
          ...(t === 30_000 ? { kind: "wait", pid: process.pid } : { kind: "release" }) }) + "\n");
        t += 2000;
      },
    }, check);
  },
}));
await import("../../src/cli/isc.js");
