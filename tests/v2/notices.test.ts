import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// THIRD_PARTY_NOTICES names each file adapted from third-party source and the upstream file it follows. These checks
// keep that list and the files' own source comments together as files are renamed or edited.

const ROOT = resolve(import.meta.dir, "..", "..");
const NOTICES = readFileSync(join(ROOT, "THIRD_PARTY_NOTICES"), "utf8");
const sections = NOTICES.split(/^-{78}$/m);
const section = (title: string) => sections.find((s) => s.trimStart().startsWith(`${title}\n`)) ?? "";

/** The OpenCode entry's table: each ISC file and the upstream files it is adapted from (continuation lines included). */
function adaptedFiles(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let last: string | undefined;
  for (const line of text.split("\n")) {
    const row = /^ {2}(src\/\S+)\s+(packages\/\S+?),?$/.exec(line);
    if (row) { last = row[1]!; out.set(last, [row[2]!]); continue; }
    const more = /^ {20,}(packages\/\S+?),?$/.exec(line);
    if (more && last) out.get(last)!.push(more[1]!);
    else last = undefined;
  }
  return out;
}

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.name === "node_modules" ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);

test("each file the OpenCode entry lists exists and names, in its own text, every upstream file listed for it", () => {
  const listed = adaptedFiles(section("OpenCode"));
  expect(listed.size).toBe(10);
  for (const [file, upstream] of listed) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const source of upstream) expect([file, text.includes(source.split("/").at(-1)!)]).toEqual([file, true]);
  }
});

test("every source file that points to THIRD_PARTY_NOTICES is named there", () => {
  const listed = new Set(adaptedFiles(section("OpenCode")).keys());
  const pointing = walk(join(ROOT, "src")).filter((f) => /\.[cm]?[jt]sx?$/.test(f) && readFileSync(f, "utf8").includes("see THIRD_PARTY_NOTICES"))
    .map((f) => relative(ROOT, f).replaceAll("\\", "/"));
  expect(pointing.length).toBeGreaterThan(0);
  for (const f of pointing) expect([f, listed.has(f) || section("open 10.1.2").includes(f)]).toEqual([f, true]);
});

test("OpenCode's and open's entries each carry the MIT licence with their own copyright line", () => {
  const opencode = section("OpenCode"), open = section("open 10.1.2");
  expect(opencode).toContain("Copyright (c) 2025 opencode");
  expect(opencode).toContain("9bbb8ce18c80f099e0e448775f59d965ead40a21");
  expect(open).toContain("Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com)");
  expect(open).toContain("src/tui/core/shell.ts");
  expect(readFileSync(join(ROOT, "src/tui/core/shell.ts"), "utf8")).toContain("sindresorhus/open"); // the file names its source too
  for (const s of [opencode, open]) {
    expect(s).toContain("MIT License");
    expect(s.replace(/\s+/g, " ")).toContain("The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.");
  }
});

test("the table reader: a continuation line joins its file; a blank line ends it; an unlisted line is not a row", () => {
  const pad = " ".repeat(33), t = `  src/a.ts                       packages/x.ts,\n${pad}packages/y.ts\n\n${pad}packages/z.ts\n  src/b.ts x\n`;
  expect([...adaptedFiles(t)]).toEqual([["src/a.ts", ["packages/x.ts", "packages/y.ts"]]]);
});
