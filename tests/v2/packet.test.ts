/**
 * CP-int-002 C-7 as amended by phase 2 (A): scripts/v2-packet.ts writes, regenerates and checks the COMMITTED packet/v2.
 * Every test drives the real script as a subprocess inside a throwaway Git repository, never this one.
 *
 * Confusable cases are kept apart by EXACT finding sets: a packet edit vs a MANIFEST edit vs a consistent rewrite of both;
 * a stale packet (source moved on) vs a tampered one; a packet edit vs dirty source; a missing file vs a missing row.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Each test spawns Bun and several Git processes, which Windows can slow badly under load. File-scoped in Bun 1.3.14
// (checked: another file's default stayed 5 s), so a full `bun test` run is unaffected; hooks get the same bound explicitly.
const LONG = 60_000;
setDefaultTimeout(LONG);

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "v2-packet.ts");
const ENTRY = 'export { default } from "./src/v2/plugin-entry.ts";\n';
/** Multi-byte text, an empty file, a file without a final newline, and a directory holding a single file (src/plugin). */
const sample = new Map<string, string>([
  ["src/v2/plugin-entry.ts", "export default { id: 'isc' };\n"],
  ["src/plugin-entry.ts", "export default async () => ({});\n"],
  ["src/plugin/startup.ts", "// shared startup\n"],
  ["src/core/model.ts", "// shared core \u2014 caf\u00e9 \u2713\n"],
  ["src/core/empty.ts", ""],
  ["src/cli/isc.ts", "// no final newline"],
  ["src/templates/skills/sub-intersession-coordination/SKILL.md", "# template\n"],
]);
/**
 * Environment for every child process. Ambient GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, left by a hook or
 * `git rebase --exec`) are dropped first: these tests run `reset --hard` and `clean -fdx`, which must only ever reach a fixture.
 */
const identity: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.toUpperCase().startsWith("GIT_")) identity[key] = value;
Object.assign(identity, {
  GIT_AUTHOR_NAME: "ISC test", GIT_AUTHOR_EMAIL: "isc-test@example.invalid",
  GIT_COMMITTER_NAME: "ISC test", GIT_COMMITTER_EMAIL: "isc-test@example.invalid",
});

interface Run { stdout: string; stderr: string; code: number }
interface Row { path: string; sha256: string; size: number; blob: string }

let scratch = "";  // holds every repository below; removed afterwards
let template = ""; // committed sources plus the script under test, no packet
let fixture = "";  // the repository the current test drives
let seq = 0;

const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);
const at = (...parts: string[]): string => join(fixture, ...parts);
const pk = (rel: string): string => at("packet", "v2", ...rel.split("/"));
const asc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const rows = (manifest: string): Row[] => manifest.trimEnd().split("\n").slice(3).map((l) => {
  const [sha256, size, blob, path] = l.split(" ") as [string, string, string, string];
  return { path, sha256, size: Number(size), blob };
});

async function run(cmd: string[]): Promise<Run> {
  const child = Bun.spawn(cmd, { cwd: fixture, stdout: "pipe", stderr: "pipe", env: identity });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}
async function git(...args: string[]): Promise<string> {
  const r = await run(["git", ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.replace(/\n$/, "");
}
const packet = (...args: string[]): Promise<Run> => run([process.execPath, "run", join(fixture, "scripts", "v2-packet.ts"), ...args]);
/** `kind: subject` of every finding line the script printed, sorted. */
const found = (r: Run): string[] => r.stderr.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.slice(2).split(" - ")[0]!).sort();
async function commit(message: string, ...paths: string[]): Promise<string> {
  await git("add", "--", ...(paths.length ? paths : ["."]));
  await git("-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}
async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
async function tree(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await tree(dir, p)));
    else out.push(p);
  }
  return out.sort();
}
/** Every file under `dir` with its digest: equal snapshots mean nothing was added, removed or rewritten. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all((await tree(dir)).map(async (p) => [p, sha(await readFile(join(dir, p)))] as const)));
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "isc-v2-packet-"));
  template = join(scratch, "template");
  fixture = template;
  await mkdir(join(template, "scripts"), { recursive: true });
  await copyFile(SCRIPT, join(template, "scripts", "v2-packet.ts"));
  for (const [name, text] of sample) await put(join(template, ...name.split("/")), text);
  await put(join(template, ".gitattributes"), "* -text\n");
  await put(join(template, ".gitignore"), "dist/\n"); // packet/ is deliberately NOT ignored: it is committed
  await git("init", "-q");
  await commit("source");
}, LONG);
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); }, LONG);

describe("build and regenerate", () => {
  beforeEach(async () => {
    fixture = join(scratch, `f${++seq}`);
    await cp(template, fixture, { recursive: true });
  }, LONG);

  test("builds packet/v2 from clean HEAD: HEAD's exact bytes, an LF-only MANIFEST with sha256/size/blob per file, header naming HEAD, nothing else", async () => {
    const head = await git("rev-parse", "HEAD");
    const r = await packet();
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toContain(`source ${head}`);
    const dir = at("packet", "v2");
    expect(await tree(dir)).toEqual(["MANIFEST", "server.ts", ...[...sample.keys()].sort()]); // in particular no package.json
    for (const [name, text] of sample) expect(Buffer.compare(await readFile(pk(name)), Buffer.from(text))).toBe(0);
    expect(await readFile(pk("server.ts"), "utf8")).toBe(ENTRY);
    const manifest = await readFile(pk("MANIFEST"), "utf8");
    expect(manifest.split("\n").slice(0, 3)).toEqual(["isc-v2-packet-manifest 1", `source-commit ${head}`, "fields: sha256 size git-blob path"]);
    expect(manifest.includes("\r")).toBe(false);
    const files: [string, string][] = [["server.ts", ENTRY], ...sample];
    expect(rows(manifest).map(({ path, sha256, size }) => ({ path, sha256, size }))).toEqual(
      files.sort(([a], [b]) => asc(a, b)).map(([path, text]) => ({ path, sha256: sha(text), size: Buffer.byteLength(text) })), // bytes, not characters
    );
    expect(Bun.resolveSync(join(dir, "server"), dir)).toBe(join(dir, "server.ts"));
    expect(((await import(pathToFileURL(join(dir, "server.ts")).href)) as { default: unknown }).default).toEqual({ id: "isc" });
    expect((await git("status", "--porcelain=v1", "--untracked-files=all")).split("\n").every((l) => l.startsWith("?? packet/v2/"))).toBe(true);
  });

  test("Git agrees: staged blob ids equal the MANIFEST rows and HEAD's src blobs, and every packet file is -text with LF-or-no line endings", async () => {
    expect((await packet()).code).toBe(0);
    await git("-c", "core.autocrlf=true", "add", "--", "packet/v2"); // the Windows default must not alter a byte
    const staged = new Map<string, string>();
    for (const l of (await git("ls-files", "-s", "--", "packet/v2")).split("\n")) {
      const [meta, path] = l.split("\t") as [string, string];
      staged.set(path.slice("packet/v2/".length), meta.split(" ")[1]!);
    }
    expect(staged.delete("MANIFEST")).toBe(true); // the manifest does not list itself
    expect(Object.fromEntries(rows(await readFile(pk("MANIFEST"), "utf8")).map((r) => [r.path, r.blob]))).toEqual(Object.fromEntries(staged));
    const head = new Map<string, string>();
    for (const l of (await git("ls-tree", "-r", "HEAD", "--", "src")).split("\n")) {
      const [meta, path] = l.split("\t") as [string, string];
      head.set(path, meta.split(" ")[2]!);
    }
    for (const [path, oid] of head) expect([path, staged.get(path)]).toEqual([path, oid]);
    expect(staged.size).toBe(head.size + 1); // + server.ts
    const eol = (await git("ls-files", "--eol", "--", "packet/v2")).split("\n");
    expect(eol).toHaveLength(head.size + 2); // + server.ts + MANIFEST
    for (const l of eol) expect(l).toMatch(/^i\/(lf|none)\s+w\/(lf|none)\s+attr\/-text\s+packet\/v2\//);
  });

  test("--check passes before the packet commit and after it, and after later test-only commits (the header keeps naming the source commit); rebuilding is then a no-op", async () => {
    const source = await git("rev-parse", "HEAD");
    expect((await packet()).code).toBe(0);
    const uncommitted = await packet("--check");
    expect([uncommitted.code, uncommitted.stdout.includes(`source=${source}`), uncommitted.stdout.includes("state=uncommitted")]).toEqual([0, true, true]);
    const packetCommit = await commit("packet", "packet/v2");
    const committed = await packet("--check");
    expect(committed.code).toBe(0);
    expect(committed.stdout).toContain(`source=${source} head=${packetCommit} state=committed`);
    await put(at("tests", "later.test.ts"), "// a later, src-neutral commit\n");
    const later = await commit("tests only", "tests");
    const afterLater = await packet("--check");
    expect([afterLater.code, later === source]).toEqual([0, false]);
    expect(afterLater.stdout).toContain(`source=${source} head=${later} state=committed`);
    const manifest = await readFile(pk("MANIFEST"), "utf8");
    const again = await packet();
    expect([again.code, again.stdout.includes("already current")]).toEqual([0, true]);
    expect(await readFile(pk("MANIFEST"), "utf8")).toBe(manifest);
    expect(await git("status", "--porcelain=v1", "--untracked-files=all")).toBe("");
  });

  test("a dirty working tree refuses and writes nothing: a modified file, an untracked source file, and a lookalike beside the owned path", async () => {
    const cases: [string, () => Promise<void>, string][] = [
      ["tracked file modified", () => writeFile(at("src", "core", "model.ts"), "changed\n"), "dirty: src/core/model.ts"],
      ["untracked file inside src", () => put(at("src", "new.ts"), "// new\n"), "dirty: src/new.ts"],
      // Only packet/v2 itself is generated output; a sibling whose name merely starts the same way is dirty source.
      ["untracked packet/v2-notes.txt", () => put(at("packet", "v2-notes.txt"), "scratch\n"), "dirty: packet/v2-notes.txt"],
    ];
    for (const [label, dirty, finding] of cases) {
      await git("reset", "--hard", "-q", "HEAD");
      await git("clean", "-fdq");
      await dirty();
      const r = await packet();
      expect([label, r.code, found(r), await exists(at("packet", "v2"))]).toEqual([label, 1, [finding], false]);
    }
  });

  test("a CRLF source blob is refused by name: nothing is written and nothing is normalized", async () => {
    await put(at("src", "core", "crlf.ts"), "export const x = 1;\r\n");
    await commit("crlf source");
    const r = await packet();
    expect([r.code, found(r), await exists(at("packet"))]).toEqual([1, ["lf: src/core/crlf.ts"], false]);
  });

  test("HEAD entries a packet cannot carry are refused: a symlink, a gitlink, a name with a space, a leading dot", async () => {
    // Index-only symlink and gitlink entries: no privilege is needed, and `git add .` must not run (it would drop them).
    const targetFile = join(scratch, `link-target-${seq}`);
    await writeFile(targetFile, "src/core/model.ts");
    await git("update-index", "--add", "--cacheinfo", `120000,${await git("hash-object", "-w", "--no-filters", "--", targetFile)},src/link`);
    await git("update-index", "--add", "--cacheinfo", `160000,${await git("rev-parse", "HEAD")},src/sub`);
    await put(at("src", "bad name.ts"), "// space\n");
    await put(at("src", ".hidden.ts"), "// dot\n");
    await git("add", "--", "src/bad name.ts", "src/.hidden.ts");
    await git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "unpackable entries");
    const r = await packet();
    expect(r.code).toBe(1);
    expect(found(r)).toEqual(expect.arrayContaining([
      "structure: src/link", "structure: src/sub", "structure: src/bad name.ts", "structure: src/.hidden.ts",
    ]));
    expect(await exists(at("packet"))).toBe(false);
  });

  test("a text attribute other than unset is refused before anything is written, set or merely unspecified (system autocrlf is true here)", async () => {
    const start = await git("rev-parse", "HEAD");
    for (const [label, drift] of [
      ["text set with eol=crlf", () => put(at(".gitattributes"), "* text eol=crlf\n")],
      ["no .gitattributes at all", () => rm(at(".gitattributes"))],
    ] as const) {
      await git("reset", "--hard", "-q", start);
      await drift();
      await commit("attribute drift");
      const r = await packet();
      expect([label, r.code, found(r), await exists(at("packet"))]).toEqual([label, 1, ["attr: packet/v2"], false]);
    }
  });

  test("the packet is a function of HEAD's blobs, not of the worktree: an edit hidden from `git status` cannot leak in", async () => {
    await git("update-index", "--assume-unchanged", "--", "src/core/model.ts");
    await writeFile(at("src", "core", "model.ts"), "LEAK: uncommitted\n");
    expect(await git("status", "--porcelain=v1", "--untracked-files=all")).toBe(""); // the dirty gate is blind here by construction
    expect((await packet()).code).toBe(0);
    expect(await readFile(pk("src/core/model.ts"), "utf8")).toBe(sample.get("src/core/model.ts")!);
    expect((await packet("--check")).code).toBe(0);
  });

  test("regeneration after the source moves adds, rewrites and removes exactly the differing files, prunes emptied directories and renames the source commit", async () => {
    const first = await git("rev-parse", "HEAD");
    expect((await packet()).code).toBe(0);
    await commit("packet", "packet/v2");
    await put(at("src", "core", "model.ts"), "// model v2\n");           // rewritten
    await rm(at("src", "plugin", "startup.ts"));                         // removed, emptying src/plugin
    await put(at("src", "v2", "deep", "new.ts"), "// new, nested\n");    // added in a new directory
    const second = await commit("source moves on", "src");
    const r = await packet();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`source ${second}`);
    expect(r.stdout).toContain("1 stale removed");
    const expected = new Map(sample);
    expected.set("src/core/model.ts", "// model v2\n");
    expected.delete("src/plugin/startup.ts");
    expected.set("src/v2/deep/new.ts", "// new, nested\n");
    expect(await tree(at("packet", "v2"))).toEqual(["MANIFEST", "server.ts", ...[...expected.keys()].sort()]);
    for (const [name, text] of expected) expect(await readFile(pk(name), "utf8")).toBe(text);
    expect(await exists(pk("src/plugin"))).toBe(false); // the emptied directory is gone with its only file
    expect(await git("status", "--porcelain=v1", "--untracked-files=all", "--", "packet/v2")).toBe(
      [" M packet/v2/MANIFEST", " M packet/v2/src/core/model.ts", " D packet/v2/src/plugin/startup.ts", "?? packet/v2/src/v2/deep/new.ts"].join("\n"),
    ); // unchanged files were not touched
    expect((await readFile(pk("MANIFEST"), "utf8")).split("\n")[1]).toBe(`source-commit ${second}`);
    expect(second).not.toBe(first);
    const verdict = await packet("--check");
    expect([verdict.code, verdict.stdout.includes(`source=${second}`), verdict.stdout.includes("state=uncommitted")]).toEqual([0, true, true]);
  });

  test("regeneration repairs a damaged packet: a deleted file, a deleted MANIFEST and an altered file", async () => {
    expect((await packet()).code).toBe(0);
    await commit("packet", "packet/v2");
    await rm(pk("src/core/model.ts"));
    await rm(pk("MANIFEST"));
    await writeFile(pk("src/plugin/startup.ts"), "tampered\n");
    const r = await packet();
    expect(r.code).toBe(0);
    expect((await packet("--check")).code).toBe(0);
    // Only the MANIFEST header differs from the committed packet: the repaired build names the packet commit, now HEAD.
    expect(await git("status", "--porcelain=v1", "--untracked-files=all")).toBe(" M packet/v2/MANIFEST");
  });

  test("unowned content in packet/v2 refuses regeneration and changes nothing", async () => {
    expect((await packet()).code).toBe(0);
    await commit("packet", "packet/v2");
    await put(pk("package.json"), '{"name":"hand-made"}\n');
    await put(pk("src/core/stray.ts"), "// somebody's file\n");
    await put(at("src", "core", "model.ts"), "// the source moves on, so a regeneration is really needed\n");
    await commit("source moves on", "src");
    const before = await snapshot(at("packet", "v2"));
    const r = await packet();
    expect([r.code, found(r)]).toEqual([1, ["unowned: package.json", "unowned: src/core/stray.ts"]]);
    expect(await snapshot(at("packet", "v2"))).toEqual(before);
  });

  test("a link inside packet/v2 is refused and never followed: its target is untouched", async () => {
    expect((await packet()).code).toBe(0);
    await commit("packet", "packet/v2");
    const outside = join(scratch, `outside-${seq}`);
    await put(join(outside, "model.ts"), "KEEP\n"); // the name regeneration writes into src/core
    await rm(pk("src/core"), { recursive: true });
    await symlink(outside, pk("src/core"), "junction");
    const r = await packet();
    expect([r.code, found(r)]).toEqual([1, ["structure: src/core"]]);
    expect(await readFile(join(outside, "model.ts"), "utf8")).toBe("KEEP\n");
    expect(await readdir(outside)).toEqual(["model.ts"]);
    const check = await packet("--check");
    expect(check.code).toBe(1);
    expect(found(check)).toContain("structure: src/core");
    await unlink(pk("src/core")); // detaches the link itself (a junction on Windows, a symlink elsewhere), never its contents
  });

  test("a damaged or hostile MANIFEST refuses regeneration, each variant failing only the rule it targets; a well-formed look-alike is accepted", async () => {
    expect((await packet()).code).toBe(0);
    await commit("packet", "packet/v2");
    const sentinel = join(scratch, "outside.txt"); // five `..` from packet/v2/src/zzz land here
    await writeFile(sentinel, "KEEP\n");
    const good = await readFile(pk("MANIFEST"), "utf8");
    const row = (path: string): string => `${"0".repeat(64)} 1 ${"0".repeat(40)} ${path}\n`;
    // Each variant must be rejected by the rule it targets, so the message is pinned too: the first version of this test
    // appended `src/../..` out of order, the ordering rule rejected it, and a mutant without the path rule escaped. Extra
    // rows now sort AFTER the real ones for the same reason.
    const variants: [label: string, text: string, rule: string][] = [
      ["not a manifest", "not a manifest\n", "header is not"],
      ["header only, no rows", good.split("\n").slice(0, 3).join("\n") + "\n", "lists no files"],
      ["CRLF manifest", good.replace(/\n/g, "\r\n"), "contains CR"],
      ["no final newline", good.slice(0, -1), "does not end with a newline"],
      ["path escaping the packet", `${good}${row("src/zzz/../../../../../outside.txt")}`, "malformed row"],
      ["path outside server.ts and src/", `${good}${row("zzz.json")}`, "malformed row"],
      ["rows out of order", `${good}${row("src/zzz/b.ts")}${row("src/zzz/a.ts")}`, "not strictly ascending"],
    ];
    const before = await snapshot(at("packet", "v2"));
    for (const [label, text, rule] of variants) {
      await writeFile(pk("MANIFEST"), text);
      const damaged = await snapshot(at("packet", "v2"));
      const r = await packet();
      expect([label, r.code, found(r), r.stderr.includes(rule)]).toEqual([label, 1, ["manifest: MANIFEST"], true]);
      expect(await snapshot(at("packet", "v2"))).toEqual(damaged);
      expect(await readFile(sentinel, "utf8")).toBe("KEEP\n");
    }
    await writeFile(pk("MANIFEST"), good);
    expect(await snapshot(at("packet", "v2"))).toEqual(before);
    // Control for the path variants above: the same shape with a safe, in-namespace, ascending path is a valid (merely
    // stale) MANIFEST, so regeneration proceeds and drops the phantom row.
    await writeFile(pk("MANIFEST"), `${good}${row("src/zzz/phantom.ts")}`);
    const control = await packet();
    expect([control.code, (await readFile(pk("MANIFEST"), "utf8")).includes("phantom")]).toEqual([0, false]);
  });

  test("a script that is not at the root of a Git repository with a commit fails without touching anything", async () => {
    const nested = at("nested"); // inside this repository but not its root
    const unborn = join(scratch, `unborn-${seq}`); // a repository without any commit
    for (const root of [nested, unborn]) {
      await mkdir(join(root, "scripts"), { recursive: true });
      await copyFile(SCRIPT, join(root, "scripts", "v2-packet.ts"));
    }
    await git("init", "-q", unborn);
    for (const [label, root, why] of [
      ["nested below the repository root", nested, "must sit at the root"],
      ["no commit yet", unborn, "HEAD"],
    ] as const) {
      const r = await run([process.execPath, "run", join(root, "scripts", "v2-packet.ts")]);
      expect([label, r.code, r.stderr.startsWith("isc: packet failed:"), r.stderr.includes(why), await exists(join(root, "packet"))]).toEqual([label, 1, true, true, false]);
    }
  });

  test("usage: a legacy output-path argument or extra arguments exit 2 and change nothing", async () => {
    for (const args of [["dist/v2-packet"], ["--check", "--check"], ["--build"]]) {
      const r = await packet(...args);
      expect([args.join(" "), r.code, r.stderr.startsWith("usage:")]).toEqual([args.join(" "), 2, true]);
    }
    expect([await exists(at("packet")), await exists(at("dist"))]).toEqual([false, false]);
  });

  test("directory resolution control: without server.* the src-only layout cannot be loaded", () => {
    for (const path of [join(fixture, "server"), fixture]) expect(() => Bun.resolveSync(path, fixture)).toThrow();
  });
});

describe("--check", () => {
  let armed = "";
  let base = ""; // the packet commit: HEAD of the armed repository

  beforeAll(async () => {
    armed = join(scratch, "armed");
    await cp(template, armed, { recursive: true });
    fixture = armed;
    expect((await packet()).code).toBe(0);
    base = await commit("packet", "packet/v2");
  }, LONG);
  beforeEach(() => { fixture = armed; });
  const reset = async (): Promise<void> => {
    await git("reset", "--hard", "-q", base);
    await git("clean", "-fdxq");
  };
  afterEach(reset, LONG);

  /** Mutate the committed packet and run --check; the caller resets before the next scenario. */
  async function scenario(label: string, mutate: () => Promise<void>) {
    await mutate();
    const r = await packet("--check");
    return { label, code: r.code, found: found(r), lines: r.stderr.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.slice(2)) };
  }
  async function expectFailures(cases: [string, () => Promise<void>, string[]][]): Promise<void> {
    for (const [i, [label, mutate, findings]] of cases.entries()) {
      if (i) await reset();
      const { code, found: seen } = await scenario(label, mutate);
      expect({ label, code, found: seen }).toEqual({ label, code: 1, found: [...findings].sort() });
    }
  }
  const model = "src/core/model.ts";
  const factsOf = async (path: string): Promise<Omit<Row, "path">> => {
    const bytes = await readFile(path);
    return { sha256: sha(bytes), size: bytes.length, blob: await git("hash-object", "--no-filters", "--", path) };
  };
  /** Rewrite MANIFEST rows (header kept, ascending order restored). */
  async function editRows(change: (all: Row[]) => Row[] | Promise<Row[]>): Promise<void> {
    const text = await readFile(pk("MANIFEST"), "utf8");
    const next = (await change(rows(text))).sort((a, b) => asc(a.path, b.path));
    await writeFile(pk("MANIFEST"), `${text.split("\n").slice(0, 3).join("\n")}\n${next.map((r) => `${r.sha256} ${r.size} ${r.blob} ${r.path}\n`).join("")}`);
  }
  const setHeader = async (commitId: string): Promise<void> => {
    const lines = (await readFile(pk("MANIFEST"), "utf8")).split("\n");
    lines[1] = `source-commit ${commitId}`;
    await writeFile(pk("MANIFEST"), lines.join("\n"));
  };

  test("altered blob: a packet edit, a MANIFEST edit and a consistent rewrite of both are three different answers", async () => {
    await expectFailures([
      // The edited file shows as modified inside packet/v2 in Git, yet is a packet finding, not dirty source.
      ["packet bytes only", () => writeFile(pk(model), "// tampered\n"), [`blob: ${model}`, `manifest: ${model}`]],
      // The MANIFEST agrees with the packet again, but HEAD's blob still disagrees: agreement with the MANIFEST is not enough.
      ["packet bytes and their MANIFEST row rewritten to agree", async () => {
        await writeFile(pk(model), "// tampered\n");
        const agreed = { path: model, ...(await factsOf(pk(model))) };
        await editRows((all) => all.map((r) => (r.path === model ? agreed : r)));
      }, [`blob: ${model}`]],
      // The packet still equals HEAD's blob; only the MANIFEST lies.
      ["MANIFEST row only", () => editRows((all) => all.map((r) => (r.path === model ? { ...r, sha256: "0".repeat(64) } : r))), [`manifest: ${model}`]],
      ["generated server.ts altered", () => writeFile(pk("server.ts"), "export {};\n"), ["blob: server.ts", "manifest: server.ts"]],
    ]);
  });

  test("every recorded field is verified on its own: sha256, size and Git blob id each name only themselves", async () => {
    const wrong = { sha256: "f".repeat(64), size: 999, blob: "f".repeat(40) } as const;
    for (const [i, field] of (["sha256", "size", "blob"] as const).entries()) {
      if (i) await reset();
      const { code, lines } = await scenario(field, () => editRows((all) => all.map((r) => (r.path === model ? { ...r, [field]: wrong[field] } : r))));
      expect([field, code, lines]).toEqual([field, 1, [`manifest: ${model} - ${field} differ from the packet file`]]);
    }
  });

  test("missing file: with its MANIFEST row still listed, and with the row removed too", async () => {
    await expectFailures([
      ["file deleted", () => rm(pk(model)), [`missing: ${model}`, `manifest: ${model}`]],
      ["file and its row deleted", async () => { await rm(pk(model)); await editRows((all) => all.filter((r) => r.path !== model)); }, [`missing: ${model}`]],
    ]);
  });

  test("extra file: unlisted, listed, and a package.json", async () => {
    const extra = "src/core/extra.ts";
    await expectFailures([
      ["unlisted file in src", () => put(pk(extra), "// extra\n"), [`extra: ${extra}`, `manifest: ${extra}`]],
      ["file in src with a matching MANIFEST row", async () => {
        await put(pk(extra), "// extra\n");
        await editRows(async (all) => [...all, { path: extra, ...(await factsOf(pk(extra))) }]);
      }, [`extra: ${extra}`]],
      ["package.json", () => put(pk("package.json"), '{"name":"isc"}\n'), ["extra: package.json", "manifest: package.json"]],
    ]);
  });

  test("read-only --check compares with HEAD even with uncommitted source or generated receipts; build still refuses them", async () => {
    for (const [i, change] of [
      () => writeFile(at("src", "core", "model.ts"), "// edited\n"),
      async () => { await writeFile(at("src", "core", "model.ts"), "// staged\n"); await git("add", "--", "src/core/model.ts"); },
      () => put(at("tests", "receipts", "result.json"), "{}\n"),
    ].entries()) {
      if (i) await reset();
      await change();
      expect((await packet("--check")).code).toBe(0);
      expect((await packet()).code).toBe(1);
    }
  });

  test("stale packet: source moved on without regeneration is a provenance finding, unlike tampering", async () => {
    const built = (await readFile(pk("MANIFEST"), "utf8")).split("\n")[1]!.split(" ")[1]!;
    await put(at("src", "core", "model.ts"), "// model v2\n");
    await rm(at("src", "plugin", "startup.ts"));
    await put(at("src", "core", "added.ts"), "// added\n");
    await commit("source moves on", "src");
    const r = await packet("--check");
    // No manifest finding: the packet is still consistent with its own MANIFEST, just no longer with HEAD.
    expect([r.code, found(r)]).toEqual([1, [`blob: ${model}`, "extra: src/plugin/startup.ts", "missing: src/core/added.ts", `source: ${built}`].sort()]);
  });

  test("provenance: HEAD may be later than the source commit; missing commits and different source trees fail until regenerated", async () => {
    const built = (await readFile(pk("MANIFEST"), "utf8")).split("\n")[1]!.split(" ")[1]!;
    const earlier = await packet("--check"); // as committed: the header names the PRECEDING source commit, HEAD is the packet commit
    expect([earlier.code, built === base, earlier.stdout.includes(`source=${built} head=${base}`)]).toEqual([0, false, true]);
    await setHeader(base); // naming HEAD itself is equally valid
    const itself = await packet("--check");
    expect([itself.code, itself.stdout.includes(`source=${base} head=${base}`), itself.stdout.includes("note:")]).toEqual([0, true, false]);

    // Even when bytes match, an unknown header cannot establish the required
    // source-commit provenance. Regeneration after a history rewrite re-pins it.
    await reset();
    const gone = "1".repeat(40);
    await setHeader(gone);
    const rewritten = await packet("--check");
    expect([rewritten.code, found(rewritten)]).toEqual([1, [`source: ${gone}`]]);
    // A rebuild is NOT a no-op here: it re-pins the header while changing nothing else.
    const repin = await packet();
    expect([repin.code, repin.stdout.includes("already current")]).toEqual([0, false]);
    expect((await readFile(pk("MANIFEST"), "utf8")).split("\n")[1]).toBe(`source-commit ${base}`);
    expect(await git("status", "--porcelain=v1", "--untracked-files=all")).toBe(" M packet/v2/MANIFEST");
    const pinned = await packet("--check");
    expect([pinned.code, pinned.stdout.includes("note:")]).toEqual([0, false]);

    // The confusable negative: a commit that EXISTS but holds a different src tree is a stale header, not an unknown one.
    await reset();
    await put(at("src", "core", "model.ts"), "// a commit that is no longer HEAD\n");
    const other = await commit("other src", "src");
    await git("reset", "--hard", "-q", base); // `other` stays in the object store, unreachable
    await setHeader(other);
    const stale = await packet("--check");
    expect([stale.code, found(stale), stale.stdout]).toEqual([1, [`source: ${other}`], ""]);

    await reset();
    await expectFailures([["header is not a full commit id", () => setHeader("abc123"), ["manifest: MANIFEST"]]]);
  });

  test("line endings, an absent packet and attribute drift", async () => {
    await expectFailures([
      ["CRLF written into a packet file", () => writeFile(pk(model), "// shared core\r\n"), [`blob: ${model}`, `lf: ${model}`, `manifest: ${model}`]],
      ["CRLF MANIFEST", async () => writeFile(pk("MANIFEST"), (await readFile(pk("MANIFEST"), "utf8")).replace(/\n/g, "\r\n")), ["lf: MANIFEST", "manifest: MANIFEST"]],
      ["packet directory removed", () => rm(at("packet"), { recursive: true }), ["structure: packet/v2"]],
      ["MANIFEST removed", () => rm(pk("MANIFEST")), ["manifest: MANIFEST"]],
      ["attribute drift committed", async () => { await put(at(".gitattributes"), "* text eol=crlf\n"); await commit("attribute drift", ".gitattributes"); }, ["attr: packet/v2"]],
    ]);
  });
});
