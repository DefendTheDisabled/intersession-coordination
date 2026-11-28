/**
 * CLI end-to-end behaviour — specification §6.
 * Covers AC1, AC2, AC3, AC6, AC13, AC24 (output + mapping), AC29, AC33, and the
 * §6.5 invariant that stdout is EMPTY on every nonzero exit.
 *
 * These run the CLI as a real subprocess rather than importing it, because the
 * output-buffering and exit-code contracts are properties of the process, not of a
 * function. The parent environment is deliberately scrubbed so a stray ISC_SESSION or
 * ISC_ROOT cannot mask a missing-identity failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const BUN = process.execPath; // subprocesses use the runtime selected for this suite
const CLI = join(import.meta.dir, "..", "..", "src", "cli", "isc.ts");
const A = "Writer-Primary@demo:ses_alpha";
const B = "Writer-Second@demo:ses_beta";

interface Run { code: number; stdout: string; stderr: string }

let root: string;
let xdg: string;
let cwd: string;
let state: string;

/** Run the CLI with a scrubbed environment and an isolated config and state home, so no default root is the user's. */
function isc(args: string[], extraEnv: Record<string, string> = {}, cli = CLI): Promise<Run> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? "",
    XDG_CONFIG_HOME: xdg,
    XDG_STATE_HOME: state,
    ...extraEnv,
  };
  return new Promise((resolve, reject) => {
    const c = spawn(BUN, ["--no-env-file", "run", cli, ...args], { cwd, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => { stdout += String(d); });
    c.stderr.on("data", (d) => { stderr += String(d); });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Every nonzero exit must leave stdout empty (§6.5). Asserted on all failure paths. */
function expectFailure(r: Run, code: number): Run {
  expect(r.code).toBe(code);
  expect(r.stdout).toBe("");
  return r;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-cli-root-"));
  xdg = await mkdtemp(join(tmpdir(), "isc-cli-xdg-"));
  cwd = await mkdtemp(join(tmpdir(), "isc-cli-cwd-")); // deliberately NOT a Git repository
  state = await mkdtemp(join(tmpdir(), "isc-cli-state-"));
});
afterEach(async () => {
  for (const d of [root, xdg, cwd, state]) await rm(d, { recursive: true, force: true });
});

const R = (...args: string[]): string[] => ["--root", root, ...args];
const init = () => isc(R("init", "--job", "demo/j", "--uuid", A, "--title", "T"));
const joinB = (...extra: string[]) => isc(R("join", "--job", "demo/j", "--uuid", B, ...extra));

describe("close's recovery snapshot", () => {
  const dir = () => join(root, "demo", "j");
  const git = (...args: string[]) => spawnSync("git", [`--git-dir=${join(dir(), ".git")}`, ...args], { encoding: "utf8", windowsHide: true });

  test("a Git failure reading HEAD is reported, no commit is tried, the log is kept, and a later close completes", async () => {
    expect((await init()).code).toBe(0);
    const closed = await isc(R("close", "--job", "demo/j", "--uuid", A));
    expect(closed.code).toBe(0); expect(closed.stdout).toContain("git: committed");
    const log = await readFile(join(dir(), "events.jsonl"), "utf8");
    const head = join(dir(), ".git", "HEAD"), good = await readFile(head, "utf8");
    await writeFile(head, "not a reference\n", "utf8");
    const failed = expectFailure(await isc(R("close", "--job", "demo/j", "--uuid", A)), 1);
    expect(failed.stderr).toContain("git rev-parse HEAD failed");
    expect(await readFile(join(dir(), "events.jsonl"), "utf8")).toBe(log);
    await writeFile(head, good, "utf8");
    const again = await isc(R("close", "--job", "demo/j", "--uuid", A));
    expect(again.code).toBe(0); expect(again.stdout).toMatch(/already closed at seq \d+; git already-committed/);
  });

  test("with the close snapshot missing, a later close makes it", async () => {
    expect((await init()).code).toBe(0);
    expect((await isc(R("close", "--job", "demo/j", "--uuid", A))).code).toBe(0);
    expect(git("update-ref", "-d", "HEAD").status).toBe(0); // no commit at HEAD now
    const again = await isc(R("close", "--job", "demo/j", "--uuid", A));
    expect(again.code).toBe(0); expect(again.stdout).toMatch(/already closed at seq \d+; git committed-recovery/);
  });

  test("with the branch reference empty, close reports HEAD as unknown and stages nothing; with it removed, close recovers", async () => {
    expect((await init()).code).toBe(0);
    expect((await isc(R("close", "--job", "demo/j", "--uuid", A))).code).toBe(0);
    const branch = git("symbolic-ref", "HEAD").stdout.trim(), ref = join(dir(), ".git", ...branch.split("/"));
    await writeFile(ref, "", "utf8");
    const index = await readFile(join(dir(), ".git", "index"));
    const failed = expectFailure(await isc(R("close", "--job", "demo/j", "--uuid", A)), 1);
    expect(failed.stderr).toContain(`names the branch ${branch}, whose reference file Git could not read`);
    expect(await readFile(join(dir(), ".git", "index"))).toEqual(index);
    expect(await readFile(ref, "utf8")).toBe("");
    await rm(ref);
    const again = await isc(R("close", "--job", "demo/j", "--uuid", A));
    expect(again.code).toBe(0); expect(again.stdout).toMatch(/already closed at seq \d+; git committed-recovery/);
  });
});

describe("roots and job paths name one place from any drive", () => {
  test.if(process.platform === "win32")("a drive-less --root, ISC_ROOT, config root or --job path is refused before anything is written; with the drive, each works", async () => {
    const said = "must be a full path with its drive or share";
    expect(expectFailure(await isc(["--root", "\\fixture-root", "status"]), 5).stderr).toContain(`--root ${said}`);
    expect(expectFailure(await isc(["status"], { ISC_ROOT: "\\fixture-root" }), 5).stderr).toContain(`ISC_ROOT ${said}`);
    expect(expectFailure(await isc(["init", "--job", "\\fixture-root\\demo\\j", "--uuid", A, "--title", "T"]), 5).stderr).toContain(`a --job path ${said}`);
    await mkdir(join(xdg, "opencode"), { recursive: true });
    await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root: "\\fixture-root" }));
    expect(expectFailure(await isc(["status"]), 5).stderr).toContain(`config 'root' ${said}, not '\\fixture-root'`);
    await rm(join(xdg, "opencode", "isc.jsonc"));
    expect((await isc(["init", "--job", join(root, "demo", "j"), "--uuid", A, "--title", "T"])).code).toBe(0);
    expect((await isc(["status"], { ISC_ROOT: root })).code).toBe(0);
  });

  test.if(process.platform === "win32")("a device-namespace root or one with a . or .. part is refused with why and nothing is written; the same folder spelled plainly, with spaces and other letters, works", async () => {
    const plain = join(root, "Coördination root 状態");
    const device = `\\\\?\\${plain}`, dots = `${plain}\\x\\..\\..\\${basename(plain)}`;
    const d = expectFailure(await isc(["--root", device, "init", "--job", "demo/j", "--uuid", A, "--title", "T"]), 5).stderr;
    expect(d).toContain("ISC does not handle device-namespace paths; give the folder as C:\\… or \\\\server\\share\\…");
    const o = expectFailure(await isc(["--root", dots, "init", "--job", "demo/j", "--uuid", A, "--title", "T"]), 5).stderr;
    expect(o).toContain("it has a . or .. part, which ISC does not resolve");
    expect(existsSync(plain)).toBe(false);
    expect((await isc(["--root", plain, "init", "--job", "demo/j", "--uuid", A, "--title", "T"])).code).toBe(0);
    expect(existsSync(join(plain, "demo", "j", "events.jsonl"))).toBe(true);
  });
});

describe("help affordance (§6.3, AC29)", () => {
  test("bare --help lists all twenty commands and exits SUCCESS outside a Git repository", async () => {
    const r = await isc(["--help"]);
    expect(r.code).toBe(0);
    for (const c of ["init", "join", "write", "list", "read", "dismiss", "leave", "status",
      "view", "watch", "close", "reopen", "archive", "restore", "edit", "edit-done", "hold", "wait", "release", "queue"]) {
      expect(r.stdout).toContain(c);
    }
  });

  test("<command> --help works for every command, with no --uuid and no root resolution", async () => {
    for (const c of ["init", "join", "write", "list", "read", "dismiss", "leave", "status",
      "view", "watch", "close", "reopen", "archive", "restore", "edit", "edit-done", "hold", "wait", "release", "queue"]) {
      const r = await isc([c, "--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(c);
      expect(r.stdout).toContain("--job");
    }
  });

  test("help short-circuits even with otherwise invalid operational arguments present", async () => {
    const r = await isc(["read", "--help", "--job", "no/such", "--seq", "not-a-range", "--ids", "x"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("isc read");
  });

  test("list help distinguishes author substrings from non-consuming sequence ranges", async () => {
    const r = await isc(["list", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--from <author>");
    expect(r.stdout).toContain("author UUID substring, not a sequence");
    expect(r.stdout).toContain("read --seq A-B --no-advance");
    expect(r.stderr).toBe("");
  });
});

describe("initialization and creator membership (§6.3.1, AC1)", () => {
  test("init creates the job with exact .gitignore bytes and both founding records", async () => {
    const r = await init();
    expect(r.code).toBe(0);
    const dir = join(root, "demo", "j");
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(".lock\n.*.isc-tmp-*\n");
    expect(await readFile(join(dir, "plan.md"), "utf8")).toBe("");
    const log = (await readFile(join(dir, "events.jsonl"), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(log).toHaveLength(2);
    expect(log[0].kind).toBe("job_open");
    expect(log[1]).toMatchObject({ kind: "join", by: A, groups: ["main"], start_at: 1 });
  });

  test("init refuses an existing destination without changing it", async () => {
    await init();
    const before = await readFile(join(root, "demo", "j", "events.jsonl"), "utf8");
    expectFailure(await init(), 5);
    expect(await readFile(join(root, "demo", "j", "events.jsonl"), "utf8")).toBe(before);
  });

  test("a dangling link or junction at the job's name, or at its archive's name, occupies that name: init refuses and leaves it", async () => {
    const kind = process.platform === "win32" ? "junction" : "dir";
    await mkdir(join(root, "demo", "_archive"), { recursive: true });
    const job = join(root, "demo", "j");
    await symlink(join(root, "gone"), job, kind);
    const r = expectFailure(await init(), 5);
    expect(r.stderr).toContain(`destination already exists: ${job}`);
    expect((await lstat(job)).isSymbolicLink()).toBe(true);
    await rm(job, { recursive: true, force: true });

    const slot = join(root, "demo", "_archive", "j.tar.gz");
    await symlink(join(root, "gone"), slot, kind);
    const s = expectFailure(await init(), 5);
    expect(s.stderr).toContain("collides with an existing archive in demo");
    expect((await lstat(slot)).isSymbolicLink()).toBe(true);
    expect(await lstat(job).then(() => true, () => false)).toBe(false); // nothing was created
    await rm(slot, { recursive: true, force: true });
    expect((await init()).code).toBe(0); // the same names, once free, work
  });

  test.if(process.platform !== "win32" && process.getuid?.() !== 0)("a job name that cannot be examined is refused, not taken as free", async () => {
    await mkdir(join(root, "demo"), { recursive: true });
    const { chmod } = await import("node:fs/promises");
    await chmod(join(root, "demo"), 0o600); // readable and writable but not searchable: nothing in it can be examined
    try {
      const r = expectFailure(await init(), 1);
      expect(r.stderr).toContain("could not tell whether anything is at");
    } finally {
      await chmod(join(root, "demo"), 0o700);
    }
  });

  test("--plan is rejected as an unknown flag", async () => {
    expectFailure(await isc(R("init", "--job", "demo/j", "--uuid", A, "--plan", "x")), 2);
  });
});

describe("a claim saved by a Windows editor still holds a job open", () => {
  test("close refuses while a CRLF claim with a BOM is open, and closes once it is released", async () => {
    expect((await init()).code).toBe(0);
    const plan = join(root, "demo", "j", "plan.md");
    const block = `---\r\nisc-status: editing\r\nisc-editor: "${A}"\r\nisc-reason: "editing in Notepad"\r\nisc-since: "2026-07-28T09:00:00.000-06:00"\r\nisc-updated: "2026-07-28T09:00:00.000-06:00"\r\n---\r\n`;
    await writeFile(plan, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(block + "# Plan\r\n")]));
    const r = expectFailure(await isc(R("close", "--job", "demo/j", "--uuid", A)), 4);
    expect(r.stderr).toContain("1 outstanding edit claim(s) in demo/j");
    expect((await readFile(join(root, "demo", "j", "events.jsonl"), "utf8")).includes("job_close")).toBe(false);
    expect((await isc(R("edit-done", "--job", "demo/j", "--uuid", A, "--file", "plan.md"))).code).toBe(0);
    const after = await readFile(plan);
    expect(after.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(after.toString("utf8").endsWith("---\r\n# Plan\r\n")).toBe(true);
    expect((await isc(R("close", "--job", "demo/j", "--uuid", A))).code).toBe(0);
  });

  test("the same claim saved as UTF-16 refuses close and the plan commands as an unsupported encoding; saved back as UTF-8 it is the claim again", async () => {
    expect((await init()).code).toBe(0);
    const plan = join(root, "demo", "j", "plan.md"), log = join(root, "demo", "j", "events.jsonl");
    const block = `---\r\nisc-status: editing\r\nisc-editor: "${A}"\r\nisc-reason: "editing in Notepad"\r\nisc-since: "2026-07-28T09:00:00.000-06:00"\r\nisc-updated: "2026-07-28T09:00:00.000-06:00"\r\n---\r\n# Plan\r\n`;
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(block, "utf16le")]);
    const utf16be = Buffer.from(utf16le); utf16be.swap16();
    for (const bytes of [utf16le, utf16be, Buffer.from(`# Plan\n\u0000\n`)]) {
      await writeFile(plan, bytes);
      for (const args of [R("close", "--job", "demo/j", "--uuid", A), R("edit", "--job", "demo/j", "--uuid", A, "--file", "plan.md", "--reason", "x"), R("edit-done", "--job", "demo/j", "--uuid", A, "--file", "plan.md")]) {
        const r = expectFailure(await isc(args), 5);
        expect(r.stderr).toContain("unsupported encoding: save plan.md as UTF-8");
      }
      expect(await readFile(plan)).toEqual(bytes); // untouched
      expect((await readFile(log, "utf8")).includes("job_close")).toBe(false);
    }
    // Saved back as UTF-8, with or without a byte-order mark, the claim stops close as a claim.
    for (const lead of [Buffer.alloc(0), Buffer.from([0xef, 0xbb, 0xbf])]) {
      await writeFile(plan, Buffer.concat([lead, Buffer.from(block, "utf8")]));
      expect(expectFailure(await isc(R("close", "--job", "demo/j", "--uuid", A)), 4).stderr).toContain("1 outstanding edit claim(s) in demo/j");
    }
    expect((await isc(R("edit-done", "--job", "demo/j", "--uuid", A, "--file", "plan.md"))).code).toBe(0);
    expect((await isc(R("close", "--job", "demo/j", "--uuid", A))).code).toBe(0);
  });
});

describe("init writes only into the folder it created", () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";
  /** The root as a link to an empty volume, and a second volume already holding a job of the same name. */
  async function movingRoot() {
    const first = join(root, "volume-a"), second = join(root, "volume-b"), link = join(root, "linked-root");
    await mkdir(first);
    expect((await isc(["--root", second, "init", "--job", "demo/j", "--uuid", B, "--title", "the other job"])).code).toBe(0);
    await symlink(first, link, LINK);
    const files = ["events.jsonl", "plan.md", ".gitignore"], other = join(second, "demo", "j");
    const snapshot = async () => Promise.all(files.map((f) => readFile(join(other, f), "utf8")));
    const swap = `{ const fs = await import('node:fs/promises'); await (process.platform === 'win32' ? fs.rmdir : fs.unlink)(${JSON.stringify(link)}); await fs.symlink(${JSON.stringify(second)}, ${JSON.stringify(link)}, ${JSON.stringify(LINK)}); }`;
    const wrapper = async (name: string, module: string, fn: string) => {
      const path = join(root, name), url = pathToFileURL(join(import.meta.dir, "..", "..", "src", "core", module)).href;
      await writeFile(path, `import * as m from ${JSON.stringify(url)}; import {spyOn} from 'bun:test';
const original=m.${fn}; spyOn(m,'${fn}').mockImplementation(async (...a)=>{ ${swap} return original(...a); });
await import(${JSON.stringify(pathToFileURL(CLI).href)});`);
      return path;
    };
    const run = (cli: string) => isc(["--root", link, "init", "--job", "demo/j", "--uuid", A, "--title", "T"], {}, cli);
    return { first, other, snapshot, before: await snapshot(), wrapper, run };
  }

  test("a root moved after init found its new folder: init finishes there, and the job at the new target stays byte-identical", async () => {
    const m = await movingRoot();
    const r = await m.run(await m.wrapper("move-at-git.ts", "git.ts", "initJobRepo"));
    expect(r.code).toBe(0);
    expect(await m.snapshot()).toEqual(m.before);
    const made = (await readFile(join(m.first, "demo", "j", "events.jsonl"), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(made.map((e: { kind: string }) => e.kind)).toEqual(["job_open", "join"]);
  });

  test("a root moved before init found its new folder: init stops with nothing written, and the job at the new target stays byte-identical", async () => {
    const m = await movingRoot();
    const r = expectFailure(await m.run(await m.wrapper("move-at-bind.ts", "archive.ts", "physicalJob")), 5);
    expect(r.stderr).toContain("the root or namespace moved while init ran, so nothing more was written");
    expect(await m.snapshot()).toEqual(m.before);
  });
});

describe("round trip and selective-read safety (§6.3.3-§6.3.5, AC2, AC3)", () => {
  beforeEach(async () => {
    await init();
    await joinB("--start", "1");
  });

  test("numeric --from adds only a stderr hint; author filtering, stdout and exit stay unchanged", async () => {
    const author = "Agent@demo:ses_13818";
    expect((await isc(R("join", "--job", "demo/j", "--uuid", author))).code).toBe(0);
    expect((await isc(R("write", "--job", "demo/j", "--uuid", author, "--tag", "NOTE", "by numeric author"))).code).toBe(0);
    expect((await isc(R("write", "--job", "demo/j", "--uuid", A, "--tag", "NOTE", "13818 appears only in this body"))).code).toBe(0);
    const log = join(root, "demo", "j", "events.jsonl"), before = await readFile(log, "utf8");
    const hint = "isc: note: --from filters authors, not sequence numbers; for a range use: read --seq A-B --no-advance\n";
    for (const format of [[], ["--json"]]) {
      const args = R("list", "--job", "demo/j", "--uuid", B, ...format, "--from");
      const numeric = await isc([...args, "13818"]), named = await isc([...args, "ses_13818"]);
      expect(numeric.code).toBe(0); expect(named.code).toBe(0);
      expect(numeric.stdout).toBe(named.stdout);
      expect(numeric.stderr).toBe(hint); expect(named.stderr).toBe("");
      if (format.length) {
        const doc = JSON.parse(numeric.stdout);
        expect(doc.shown).toBe(2);
        expect(doc.events.map((e: { by: string }) => e.by)).toEqual([author, author]);
      }
      const absent = await isc([...args, "99999999"]), mixed = await isc([...args, "13818x"]);
      expect(absent.code).toBe(0); expect(mixed.code).toBe(0);
      expect(absent.stdout).toBe(mixed.stdout);
      expect(absent.stderr).toBe(hint); expect(mixed.stderr).toBe("");
    }
    expect(await readFile(log, "utf8")).toBe(before);
  });

  test("list never advances the cursor; a bare read consumes; --no-advance does not", async () => {
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "status", "hello"));

    const listed = await isc(R("list", "--job", "demo/j", "--uuid", "ses_beta", "--json"));
    expect(JSON.parse(listed.stdout)).toMatchObject({ command: "list", cursor: 0, unread: 1 });

    const peek = await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--no-advance", "--json"));
    const peeked = JSON.parse(peek.stdout);
    expect(peeked).toMatchObject({ advancing: false, readRecordSeq: null, cursorBefore: 0, cursorAfter: 0 });
    expect(peeked.messages).toHaveLength(1);
    expect(peeked.messages[0].tag).toBe("STATUS"); // uppercased on write

    const consume = await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--json"));
    const consumed = JSON.parse(consume.stdout);
    expect(consumed.advancing).toBe(true);
    expect(consumed.readRecordSeq).toBeGreaterThan(0);
    expect(consumed.cursorAfter).toBeGreaterThan(consumed.cursorBefore);
    expect(consumed.unreadRemaining).toBe(0);
  });

  test("--seq and --ids are mutually exclusive, and selective forms append nothing", async () => {
    for (let i = 0; i < 3; i++) {
      await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", `body ${i}`));
    }
    expectFailure(await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--seq", "1-3", "--ids", "4")), 2);

    const before = await readFile(join(root, "demo", "j", "events.jsonl"), "utf8");
    const sel = await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--ids", "4,6", "--json"));
    const out = JSON.parse(sel.stdout);
    expect(out.messages.map((m: { seq: number }) => m.seq)).toEqual([4, 6]);
    expect(out.advancing).toBe(false);
    expect(await readFile(join(root, "demo", "j", "events.jsonl"), "utf8")).toBe(before);
  });

  test("a missing --ids sequence is NOT_FOUND while an existing non-message sequence is VALIDATION", async () => {
    expectFailure(await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--ids", "999")), 3);
    expectFailure(await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--ids", "1")), 5); // job_open
  });
});

describe("dismissal (§6.3.6, AC6)", () => {
  test("backwards and beyond-high-water dismiss are VALIDATION; equal-to-cursor is a silent success", async () => {
    await init();
    await joinB("--start", "1");
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "x"));

    expectFailure(await isc(R("dismiss", "--job", "demo/j", "--uuid", "ses_beta", "--through", "9999")), 5);
    const ok = await isc(R("dismiss", "--job", "demo/j", "--uuid", "ses_beta", "--through", "4"));
    expect(ok.code).toBe(0);
    expectFailure(await isc(R("dismiss", "--job", "demo/j", "--uuid", "ses_beta", "--through", "2")), 5);

    const before = await readFile(join(root, "demo", "j", "events.jsonl"), "utf8");
    const noop = await isc(R("dismiss", "--job", "demo/j", "--uuid", "ses_beta", "--through", "4"));
    expect(noop.code).toBe(0);
    expect(await readFile(join(root, "demo", "j", "events.jsonl"), "utf8")).toBe(before);
  });
});

describe("identity surface (§6.2, AC33)", () => {
  beforeEach(async () => { await init(); await joinB("--start", "1"); });

  test("init and join reject a session-only value; later commands accept it", async () => {
    expectFailure(await isc(R("join", "--job", "demo/j", "--uuid", "ses_gamma")), 5);
    expect((await isc(R("list", "--job", "demo/j", "--uuid", "ses_beta"))).code).toBe(0);
  });

  test("a stale full UUID is VALIDATION; a never-joined session is NOT_FOUND", async () => {
    expectFailure(await isc(R("list", "--job", "demo/j", "--uuid", "Renamed@demo:ses_beta")), 5);
    expectFailure(await isc(R("list", "--job", "demo/j", "--uuid", "ses_nobody")), 3);
  });

  test("ISC_SESSION supplies identity, and explicit --uuid overrides it", async () => {
    expect((await isc(R("list", "--job", "demo/j"), { ISC_SESSION: "ses_beta" })).code).toBe(0);
    expectFailure(await isc(R("list", "--job", "demo/j")), 2); // neither source
    const r = await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--json"), { ISC_SESSION: "ses_beta" });
    expect(r.code).toBe(0);
  });

  test("--agent, --project and --as are unknown flags, not aliases", async () => {
    for (const f of ["--agent", "--project", "--as"]) {
      expectFailure(await isc(R("list", "--job", "demo/j", f, "x")), 2);
    }
  });
});

describe("exit-code mapping sweep (§6.5)", () => {
  test("USAGE for unknown command, unknown flag, and a missing flag argument", async () => {
    expectFailure(await isc(["nosuchcommand"]), 2);
    expectFailure(await isc(R("list", "--job", "demo/j", "--bogus")), 2);
    expectFailure(await isc(R("list", "--job")), 2);
  });

  test("NOT_FOUND for an absent job; VALIDATION for a malformed job id", async () => {
    expectFailure(await isc(R("status", "--job", "demo/absent")), 3);
    expectFailure(await isc(R("status", "--job", "demo/Not_A_Job")), 5);
  });

  test("VALIDATION for an over-limit body, counted in code points", async () => {
    await init();
    await writeFile(join(xdg, "opencode", "isc.jsonc"), "", "utf8").catch(() => {});
    // 8001 astral characters is 8001 code points but 16002 UTF-16 units.
    const body = "\u{1D54F}".repeat(8001);
    const r = expectFailure(await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", body)), 5);
    expect(r.stderr).toContain("8001");
    const ok = await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "\u{1D54F}".repeat(8000)));
    expect(ok.code).toBe(0);
  });

  test("a site's stricter caps (body 100, subject 32) admit up to the cap, refuse one more, and leave earlier longer posts readable", async () => {
    await init();
    const earlier = await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "--subject", "s".repeat(60), "b".repeat(150)));
    expect(earlier.code).toBe(0);
    await mkdir(join(xdg, "opencode"), { recursive: true });
    await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ message: { maxBodyChars: 100, maxSubjectChars: 32 } }), "utf8");
    const at = async (subject: string, body: string) => isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "--subject", subject, body));
    expect((await at("s".repeat(32), "b".repeat(100))).code).toBe(0);
    expect(expectFailure(await at("s".repeat(32), "b".repeat(101)), 5).stderr).toContain("body is 101 code points; limit is 100");
    expect(expectFailure(await at("s".repeat(33), "b".repeat(10)), 5).stderr).toContain("subject is 33 code points; limit is 32");
    const listed = await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--json"));
    expect(listed.code).toBe(0);
    // The earlier 60/150 post still replays under the new caps; the two refused posts appended nothing.
    const posts = JSON.parse(listed.stdout).events.filter((e: { kind: string }) => e.kind === "message");
    expect(posts.map((e: { subject: string; body: string }) => [e.subject.length, e.body.length])).toEqual([[60, 150], [32, 100]]);
  });

  test("--json failures end with the common stderr object and empty stdout", async () => {
    await init();
    const r = expectFailure(await isc(R("read", "--job", "demo/j", "--uuid", "ses_nobody", "--json")), 3);
    const last = r.stderr.trimEnd().split("\n").pop() as string;
    const obj = JSON.parse(last);
    expect(obj.ok).toBe(false);
    expect(obj.error.code).toBe("NOT_FOUND");
    expect(typeof obj.error.message).toBe("string");
    expect(obj.error.message.length).toBeGreaterThan(0);
  });

  test("with no root chosen, the root is isc in acf-opencode's state folder, wherever the command runs: outside Git a full address works there, and a bare job ID refuses, naming the full address", async () => {
    const isc_root = join(state, "opencode", "isc");
    const status = await isc(["status", "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout).root).toBe(isc_root);
    expect((await isc(["init", "--job", "demo/j", "--uuid", A, "--title", "T"])).code).toBe(0);
    expect((await stat(join(isc_root, "demo", "j", "events.jsonl"))).isFile()).toBe(true);
    const bare = expectFailure(await isc(["init", "--job", "j2", "--uuid", A, "--title", "T"]), 3);
    expect(bare.stderr).toContain("no Git project could be found here; give the job's full address, <project>/<job>");
    // Without Git on PATH the reason is that Git could not be run, not that the folder is outside a repository.
    const noGit = expectFailure(await isc(["init", "--job", "j2", "--uuid", A, "--title", "T"], { PATH: dirname(BUN) }), 3);
    expect(noGit.stderr).toContain("Git could not be run here; give the job's full address, <project>/<job>");
    // Nothing was written beside the command's own folder.
    expect(await readdir(cwd)).toEqual([]);
  });

  test("an empty XDG_STATE_HOME is unset, so the home's .local/state; a relative one is refused, not resolved against the command's folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "isc-cli-home-"));
    try {
      const empty = await isc(["status", "--json"], { XDG_STATE_HOME: "", HOME: home, USERPROFILE: home });
      expect(empty.code).toBe(0);
      expect(JSON.parse(empty.stdout).root).toBe(join(home, ".local", "state", "opencode", "isc"));
    } finally { await rm(home, { recursive: true, force: true }); }
    const driveless = process.platform === "win32" ? ["\\fixture-state", "/fixture-state", "C:fixture-state"] : [];
    for (const relative of ["state", "./state", join("..", "state"), ...driveless]) {
      const r = expectFailure(await isc(["init", "--job", "demo/j", "--uuid", A, "--title", "T"], { XDG_STATE_HOME: relative }), 5);
      expect(r.stderr).toContain(`XDG_STATE_HOME must be ${process.platform === "win32" ? "a full path with its drive or share" : "an absolute path"}, not '${relative}'`);
    }
    expect(await readdir(cwd)).toEqual([]);
  });
});

describe("resolved specification ambiguities (§14)", () => {
  test("O-5: a present but RELATIVE ISC_ROOT fails loudly rather than being ignored", async () => {
    // Silently ignoring it is the worst outcome: the operator believes storage was
    // redirected and jobs are created somewhere else entirely.
    const r = expectFailure(await isc(["status"], { ISC_ROOT: "relative/not/absolute" }), 5);
    expect(r.stderr).toContain("absolute");
    // An absolute value is still honoured.
    expect((await isc(["status", "--json"], { ISC_ROOT: root })).code).toBe(0);
  });

  test("O-7: archive --check reports an existing final archive as INELIGIBLE, not eligible", async () => {
    // A terminal job dormant well past the default window.
    const jobDir = join(root, "demo", "old");
    const old = (i: number) => `2026-07-01T09:0${i}:00.000-06:00`;
    await writeFile(join(root, ".keep"), "", "utf8").catch(() => {});
    const { mkdir } = await import("node:fs/promises");
    await mkdir(jobDir, { recursive: true });
    await writeFile(join(jobDir, "plan.md"), "", "utf8");
    await writeFile(join(jobDir, "events.jsonl"),
      `${JSON.stringify({ seq: 1, kind: "job_open", ts: old(0), by: A, title: "t" })}\n` +
      `${JSON.stringify({ seq: 2, kind: "join", ts: old(1), by: A, groups: ["main"], start_at: 1 })}\n` +
      `${JSON.stringify({ seq: 3, kind: "job_close", ts: old(2), by: A })}\n`, "utf8");

    const before = await isc(R("archive", "--job", "demo/old", "--check"));
    expect(before.code).toBe(0);
    expect(before.stdout).toContain("eligible");
    expect(before.stdout).not.toContain("ineligible");

    // Now place a colliding final archive; a mutating run would fail VALIDATION, so
    // the preview must say so rather than promising success.
    await mkdir(join(root, "demo", "_archive"), { recursive: true });
    await writeFile(join(root, "demo", "_archive", "old.tar.gz"), "not really an archive", "utf8");

    const after = await isc(R("archive", "--job", "demo/old", "--check"));
    expect(after.code).toBe(0); // --check still exits SUCCESS for either verdict
    expect(after.stdout).toContain("ineligible");
    expect(after.stdout).toContain("already exists");
  });
});

describe("leave and departed retrieval (§6.3.7, AC13)", () => {
  test("leave removes the session from status; retrieval survives but mutation does not", async () => {
    await init();
    await joinB("--start", "1");
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "x"));
    expect((await isc(R("leave", "--job", "demo/j", "--uuid", "ses_beta"))).code).toBe(0);

    const st = JSON.parse((await isc(R("status", "--job", "demo/j", "--json"))).stdout);
    expect(st.job.participantCount).toBe(1);
    expect(st.participants.map((p: { sessionId: string }) => p.sessionId)).toEqual(["ses_alpha"]);

    // Retrieval-only forms remain available to a departed participant.
    expect((await isc(R("list", "--job", "demo/j", "--uuid", "ses_beta", "--unread"))).code).toBe(0);
    // Consuming read and every mutation reject it as known but inactive.
    expectFailure(await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta")), 5);
    expectFailure(await isc(R("write", "--job", "demo/j", "--uuid", "ses_beta", "--tag", "T", "y")), 5);

    // A repeat leave is a success no-op that appends nothing.
    const before = await readFile(join(root, "demo", "j", "events.jsonl"), "utf8");
    expect((await isc(R("leave", "--job", "demo/j", "--uuid", "ses_beta"))).code).toBe(0);
    expect(await readFile(join(root, "demo", "j", "events.jsonl"), "utf8")).toBe(before);

    // Rejoining reactivates without rewinding the cursor.
    expect((await joinB()).code).toBe(0);
    const after = JSON.parse((await isc(R("status", "--job", "demo/j", "--json"))).stdout);
    expect(after.job.participantCount).toBe(2);
  });
});

describe("status output contract (§6.3.8, AC37)", () => {
  test("job-scope status carries the same resolved absolute path in human and JSON form", async () => {
    await init();
    const dir = join(root, "demo", "j");
    const human = await isc(R("status", "--job", "demo/j"));
    const json = JSON.parse((await isc(R("status", "--job", "demo/j", "--json"))).stdout);
    expect(human.stdout).toContain(dir);
    expect(json.job.path).toBe(dir);
    // The same job addressed by absolute path yields the identical value.
    const abs = JSON.parse((await isc(["--root", root, "status", "--job", dir, "--json"])).stdout);
    expect(abs.job.path).toBe(dir);
  });

  test("root-scope status reports an empty set for an absent root and excludes _archive", async () => {
    const r = await isc(["--root", join(root, "nothing-here"), "status", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ scope: "root", jobs: [], jobCount: 0 });
  });
});
describe("edit target refusal (§5.3, §6.3.14; lock-break claim)", () => {
  test("a lock-break claim name is refused as ISC-reserved without a file or log change", async () => {
    await init();
    const jobDir = join(root, "demo", "j");
    const claim = ".lock.isc-tmp-break-2147483647-1700000000";
    await writeFile(join(jobDir, claim), "2147483647\n", "utf8");
    const before = await readFile(join(jobDir, "events.jsonl"), "utf8");
    const r = expectFailure(await isc(R("edit", "--job", "demo/j", "--uuid", "ses_alpha", "--file", claim, "--reason", "claim fixture")), 5);
    expect(r.stderr).toContain("ISC-reserved temporary name pattern");
    expect(await readFile(join(jobDir, claim), "utf8")).toBe("2147483647\n");
    expect(await readFile(join(jobDir, "events.jsonl"), "utf8")).toBe(before);
  });
});
describe("a checkout whose folder name is not a project name", () => {
  test("a bare job ID is refused with the reason and the remedy; the full address works from the same checkout and root", async () => {
    const top = cwd;
    try { for (const name of ["Team Tools", "日本語"]) {
      const repo = join(top, name);
      await mkdir(repo, { recursive: true });
      expect(spawnSync("git", ["init", "-q", repo], { windowsHide: true }).status).toBe(0);
      cwd = repo;
      const bare = expectFailure(await isc(R("init", "--job", "demo", "--uuid", "a@team-tools:ses_alpha", "--title", "T")), 5);
      expect(bare.stderr).toContain(`repository basename '${name}' is not a valid ISC project name; give the job's full address, <project>/<job>, instead`);
      expect((await isc(R("init", "--job", `team-tools/demo-${name === "Team Tools" ? "a" : "b"}`, "--uuid", "a@team-tools:ses_alpha", "--title", "T"))).code).toBe(0);
      cwd = top;
    } } finally { cwd = top; }
  });
});
