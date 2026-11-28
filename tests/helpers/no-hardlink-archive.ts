/**
 * Archives one job in a child whose filesystem makes no hard link (every `link` fails as on a volume that has none),
 * and prints the outcome as one JSON line. The parent owns the job; this child changes nothing else.
 */
import { mock } from "bun:test";
import * as fsp from "node:fs/promises";

const real = { ...fsp }; // snapshot before mock.module updates the live bindings
mock.module("node:fs/promises", () => ({
  ...real,
  link: async () => { throw Object.assign(new Error("hard links are not supported here"), { code: "EPERM" }); },
}));
const { archiveJob } = await import("../../src/core/archive.js");
const [dir = ""] = process.argv.slice(2);
try {
  console.log(JSON.stringify({ ok: true, path: await archiveJob(dir, 1, () => {}) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: (e as { code?: string }).code, message: (e as Error).message }));
}
