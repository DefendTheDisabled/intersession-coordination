/** TEST ONLY — reproducible wrapper/control copies, never the shipped packet. */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
const target = resolve(process.argv[2] ?? "");
const base = "C:\\ai-work\\testing\\_test-runs\\";
if (!process.argv[2] || !target.toLowerCase().startsWith(base.toLowerCase())) throw new Error("pass a fresh staging root under testing/_test-runs");
mkdirSync(target); // exclusive: never replace another test's packet set
writeFileSync(join(target, "test-root-owner.json"), JSON.stringify({ owner: "Partner-GPT ses_e8e2a4f79ffeKyIqX9Vijwv5D3",
  purpose: "CP-int-002 reproducible test-only wrapper copies", credentials: "none", created: new Date().toISOString() }) + "\n");
const repo = resolve(import.meta.dir, "../../.."), packet = join(repo, "packet/v2");
const template = readFileSync(join(import.meta.dir, "wrapper.ts"), "utf8").replaceAll('"../../../src/', '"./src/');
const records = [];
for (const mode of ["", "lock", "reseed", "global", "noCleanup", "forward"]) {
  const dir = join(target, mode || "good"); cpSync(packet, dir, { recursive: true });
  const text = template.replace('const BREAK = "" as Mode;', `const BREAK = ${JSON.stringify(mode)} as Mode;`);
  if (!text.includes(`const BREAK = ${JSON.stringify(mode)} as Mode;`)) throw new Error("template BREAK substitution failed");
  if (!text.includes('"./src/v2/plugin.js"')) throw new Error("template import relocation failed");
  writeFileSync(join(dir, "server.ts"), text);
  records.push({ mode: mode || "good", path: dir, server_sha256: createHash("sha256").update(text).digest("hex") });
}
writeFileSync(join(target, "derivation.json"), JSON.stringify({ neverShips: true, baseManifest: readFileSync(join(packet, "MANIFEST"), "utf8"), records }, null, 2) + "\n");
console.log(JSON.stringify(records));
