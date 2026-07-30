/**
 * §13 shape-signal measurement — AC26.
 *
 * "All ISC production TypeScript — CLI, plugin, and every ISC-specific helper
 * combined" is measured TOGETHER, so splitting into helpers changes no total and
 * nothing hides behind small entry files. A physical line is every line a normal text
 * line reader returns, including blank and comment-only lines.
 *
 * §13 sets NO fixed limit on production TypeScript. The governing constraint is
 * fitness for agents: ISC must work for the sessions using it, and agents must be
 * able to work effectively on ISC itself. Measurement is a DIAGNOSTIC — an
 * unexplained jump is evidence to examine whether scope crept, behavior duplicated,
 * or dependencies were outsourced. It is not an acceptance limit and must never
 * pressure dense code.
 *
 * The code/comment/blank split is the useful part: §13 asks for comments that orient
 * or record a determination, not comments that restate the SPEC, so a rising comment
 * share is worth a look even when the total is stable.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(PKG, "src");

async function tsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "templates") continue; // markdown template, not production TypeScript
      out.push(...(await tsFiles(p)));
    } else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out.sort();
}

/**
 * Diagnostic split for the scope examination §13 asks for. Physical lines remain THE
 * measured criterion; this only decomposes them so an overage can be attributed to
 * evidence rather than impression.
 */
function classify(text: string): { code: number; comment: number; blank: number } {
  let code = 0, comment = 0, blank = 0, inBlock = false;
  for (const raw of text.split("\n").slice(0, -1)) {
    const line = raw.trim();
    if (inBlock) {
      comment++;
      if (line.includes("*/")) inBlock = false;
      continue;
    }
    if (line.length === 0) blank++;
    else if (line.startsWith("//")) comment++;
    else if (line.startsWith("/*")) { comment++; if (!line.includes("*/")) inBlock = true; }
    else code++;
  }
  return { code, comment, blank };
}

const files = await tsFiles(SRC);
let total = 0, codeTotal = 0, commentTotal = 0, blankTotal = 0;
console.log(" phys   code   cmt  blank  file");
for (const f of files) {
  const text = await readFile(f, "utf8");
  const n = text.split("\n").length - 1;
  const c = classify(text);
  total += n; codeTotal += c.code; commentTotal += c.comment; blankTotal += c.blank;
  console.log(
    `${String(n).padStart(5)}  ${String(c.code).padStart(5)} ${String(c.comment).padStart(5)} ${String(c.blank).padStart(6)}  ${relative(PKG, f).replace(/\\/g, "/")}`,
  );
}
console.log(
  `${String(total).padStart(5)}  ${String(codeTotal).padStart(5)} ${String(commentTotal).padStart(5)} ${String(blankTotal).padStart(6)}  TOTAL production TypeScript`,
);
const commentShare = Math.round((commentTotal / total) * 100);
console.log(`\n§13: no fixed limit on production TypeScript — measured ${total} physical lines`);
console.log(`     ${codeTotal} code · ${commentTotal} comment (${commentShare}%) · ${blankTotal} blank`);
console.log("     Diagnostic only. Examine growth not traceable to specified surface,");
console.log("     and comments that restate the SPEC rather than orient or record a determination.");

const skill = join(SRC, "templates", "skills", "sub-intersession-coordination", "SKILL.md");
try {
  const n = (await readFile(skill, "utf8")).split("\n").length - 1;
  console.log(`\nSkill SKILL.md: ${n} physical lines (§11 requires ≤200 — ${n <= 200 ? "within" : "OVER"}).`);
} catch {
  console.log("\nSkill SKILL.md: not present.");
}
