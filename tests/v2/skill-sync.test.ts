/** CP-int-002 C-5/C-8 — SPEC-ISC §13.1; linked-worktree SPEC selection and footer parsing. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PKG = join(import.meta.dir, "..", "..");
const SYNC = join(PKG, "scripts", "sync-skill.ts");
let scratch: string;
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), "isc-v2-skill-sync-")); });
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

async function check(footer: string) {
  const template = await readFile(join(PKG, "src", "templates", "skills", "sub-intersession-coordination", "SKILL.md"), "utf8");
  const spec = join(scratch, "SPEC.md");
  await writeFile(spec, `# Fixture\n\n## Appendix B — Draft agent-facing skill\n\n${template}\n---\n${footer}\n`);
  const child = Bun.spawn([process.execPath, "run", SYNC, "--check", "--spec", spec], {
    cwd: scratch, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code, lines: template.split("\n").length - 1 };
}

for (const footer of ["*This SPEC is released.*", "*This v0.7 SPEC is a draft for review.*"]) {
  test(`explicit SPEC path accepts the closing marker ${footer}`, async () => {
    const result = await check(footer);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`skill template is in sync with SPEC Appendix B (${result.lines} physical lines)`);
  });
}

test("a confusable nonnumeric version is not a SPEC closing marker", async () => {
  const result = await check("*This v0.7x SPEC is not the versioned marker.*");
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("could not locate the SPEC's closing separator");
});
