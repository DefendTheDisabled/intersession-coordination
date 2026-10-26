/**
 * Skill synchronization — SPEC-ISC v0.5 §13.1 and AC27 (synchronization half).
 *
 * The authored skill has exactly TWO representations: the plugin-source template and
 * SPEC Appendix B. A change to either requires the other. The deployed skill is an
 * installation output, not a third authoring surface.
 *
 * This script mechanically extracts Appendix B's body and writes or verifies the
 * template, so the synchronization check requires zero judgment. AC27's OTHER half —
 * conformance to §5.3, §6.2, §6.3 and §11.1 — is a reading task and is deliberately
 * NOT automated here.
 *
 *   bun run scripts/sync-skill.ts           # write the template from the SPEC
 *   bun run scripts/sync-skill.ts --check [--spec <path>] # verify; explicit path for linked worktrees
 *   bun run scripts/sync-skill.ts --install # copy the template to the deployed skills dir
 *
 * Installation copies ONLY the SKILL.md template (§13.1, AC31). The deployed skill is
 * an installation output, not a third authoring surface, so it is always overwritten
 * from the template rather than edited in place.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const specFlag = process.argv.indexOf("--spec");
const explicitSpec = specFlag < 0 ? undefined : process.argv[specFlag + 1];
if (specFlag >= 0 && (!explicitSpec || explicitSpec.startsWith("--"))) throw new Error("--spec requires a SPEC path");
const SPEC = explicitSpec ?? join(PKG, "..", "Artifacts_Agents", "SPEC", "SPEC-ISC.md");
const TEMPLATE = join(PKG, "src", "templates", "skills", "sub-intersession-coordination", "SKILL.md");

/**
 * Extract the shipped skill body from Appendix B.
 *
 * It begins at the `---` frontmatter fence following the Appendix B heading — the
 * appendix's own introductory sentence is commentary and is not part of the skill —
 * and ends before the SPEC's closing `---` separator that precedes its final italic
 * line. The draft's authoring preamble likewise never ships (§13.1).
 */
export function extractAppendixB(specText: string): string {
  const lines = specText.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => l.startsWith("## Appendix B"));
  if (headingIdx < 0) throw new Error("SPEC has no '## Appendix B' heading");

  const start = lines.findIndex((l, i) => i > headingIdx && l.trim() === "---");
  if (start < 0) throw new Error("Appendix B has no opening frontmatter fence");

  let end = -1;
  for (let i = lines.length - 1; i > start; i--) {
    if (lines[i]?.trim() !== "---") continue;
    const next = lines.slice(i + 1).find((l) => l.trim().length > 0);
    if (/^\*This (?:v\d+(?:\.\d+)* )?SPEC/.test(next ?? "")) { end = i; break; }
  }
  if (end < 0) throw new Error("could not locate the SPEC's closing separator after Appendix B");

  const body = lines.slice(start, end);
  while (body.length > 0 && (body[body.length - 1] as string).trim().length === 0) body.pop();
  return `${body.join("\n")}\n`;
}

const specText = await readFile(SPEC, "utf8");
const body = extractAppendixB(specText);
const physicalLines = body.split("\n").length - 1;

if (process.argv.includes("--install")) {
  // Delegates to the SAME installer the plugin runs at initialization, so there is
  // exactly one installation implementation. This mode exists for CI and manual
  // verification; the plugin is the normal path and needs no manual step.
  const { installTemplates } = await import("../src/plugin/installer.js");
  for (const r of installTemplates()) {
    console.log(`isc: ${r.action} ${r.target}${r.error ? ` — ${r.error}` : ""}`);
  }
} else if (process.argv.includes("--check")) {
  let current: string;
  try {
    current = await readFile(TEMPLATE, "utf8");
  } catch {
    console.error(`isc: skill template is missing at ${TEMPLATE}`);
    process.exit(1);
  }
  if (current !== body) {
    console.error("isc: skill template and SPEC Appendix B have DIVERGED");
    const a = current.split("\n");
    const b = body.split("\n");
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) {
        console.error(`  first difference at line ${i + 1}`);
        console.error(`    template:  ${JSON.stringify(a[i])}`);
        console.error(`    AppendixB: ${JSON.stringify(b[i])}`);
        break;
      }
    }
    process.exit(1);
  }
  console.log(`isc: skill template is in sync with SPEC Appendix B (${physicalLines} physical lines)`);
} else {
  await mkdir(dirname(TEMPLATE), { recursive: true });
  await writeFile(TEMPLATE, body, "utf8");
  console.log(`isc: wrote ${TEMPLATE} (${physicalLines} physical lines)`);
}

if (physicalLines > 200) {
  console.error(`isc: WARNING skill is ${physicalLines} physical lines; §11 requires ≤200`);
  process.exit(1);
}
