/**
 * Archive and restore — specification §10.1–§10.4. Covers AC16, AC17, and §10.2's
 * conservative-failure, high-water and concurrency rules.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as archiveModule from "../../src/core/archive.js";
import * as execModule from "../../src/core/exec.js";
import { archiveJob, evaluateEligibility, plainTree, publishExclusive, readArchive, removeVerifiedTree, restoreJob, withCollision } from "../../src/core/archive.js";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { IscError } from "../../src/core/errors.js";
import { commitBoundary, initJobRepo } from "../../src/core/git.js";
import { nowTs, tsToInstant } from "../../src/core/model.js";
import { archivePathOf, checkLiveJob } from "../../src/core/paths.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { withJobLock } from "../../src/core/store.js";
import { resetCache, scanRoot } from "../../src/plugin/notice.js";
import { ARCHIVE_RULE, archivePassKey, initializationArchivePass } from "../../src/plugin/startup.js";

const A = "Writer-Primary@proj:ses_a";
const B = "Writer-Second@proj:ses_b";
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const DAY = 86_400_000;
const tsDaysAgo = (d: number): string => nowTs(new Date(Date.now() - d * DAY));

const noop = () => {};
const collect = (out: string[]) => (m: string) => void out.push(m);
const CLAIM = ".lock.isc-tmp-break-2147483647-1700000000";

const TAR = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

function tar(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) =>
    execFile(TAR, args, { windowsHide: true, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
      res({ code: err ? ((err as unknown as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    ),
  );
}

/** Member names as stored, with bsdtar's Windows CRLF stripped. */
async function listMembers(archivePath: string): Promise<string[]> {
  const r = await tar(["-tzf", archivePath]);
  expect(r.code).toBe(0);
  return r.stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
}

// ---------------------------------------------------------------------------
// Log fixtures. Each is a complete, replay-valid log; only the shape under test varies.
// ---------------------------------------------------------------------------

/** Closed with every active participant's unread drained — terminal (§5.4). */
function terminalLog(days: number): string {
  const t = tsDaysAgo(days);
  return (
    L({ seq: 1, kind: "job_open", ts: t, by: A, title: "coordination" }) +
    L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 }) +
    L({ seq: 3, kind: "join", ts: t, by: B, groups: ["main"], start_at: 3 }) +
    L({ seq: 4, kind: "message", ts: t, by: A, group: "main", tag: "NOTE", body: "hello" }) +
    L({ seq: 5, kind: "read", ts: t, by: B, through: 4 }) +
    L({ seq: 6, kind: "job_close", ts: t, by: A })
  );
}

/** Closed, but B never read the message it is owed — NOT terminal. */
function owedLog(days: number): string {
  const t = tsDaysAgo(days);
  return (
    L({ seq: 1, kind: "job_open", ts: t, by: A, title: "coordination" }) +
    L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 }) +
    L({ seq: 3, kind: "join", ts: t, by: B, groups: ["main"], start_at: 3 }) +
    L({ seq: 4, kind: "message", ts: t, by: A, group: "main", tag: "NOTE", body: "hello" }) +
    L({ seq: 5, kind: "job_close", ts: t, by: A })
  );
}

const USER = "user@human:user";

/**
 * Closed with the user's console membership still active and owed — an interrupted post (§6.3.3) — and B owed too.
 * `user` "read" drains the user's unread before the close; `user` "left" departs it instead.
 */
function userLog(days: number, user: "owed" | "read" | "left" = "owed"): string {
  const t = tsDaysAgo(days);
  return (
    L({ seq: 1, kind: "job_open", ts: t, by: A, title: "coordination" }) +
    L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 }) +
    L({ seq: 3, kind: "join", ts: t, by: B, groups: ["main"], start_at: 3 }) +
    L({ seq: 4, kind: "join", ts: t, by: USER, groups: ["main"], start_at: 4 }) +
    L({ seq: 5, kind: "message", ts: t, by: A, group: "main", tag: "NOTE", body: "hello" }) +
    (user === "read" ? L({ seq: 6, kind: "read", ts: t, by: USER, through: 5 }) : "") +
    (user === "left" ? L({ seq: 6, kind: "leave", ts: t, by: USER }) : "") +
    L({ seq: user === "owed" ? 6 : 7, kind: "job_close", ts: t, by: A })
  );
}

/** Closed with an owed message but an EMPTY active roster — vacuously terminal. */
function vacuousLog(days: number): string {
  const t = tsDaysAgo(days);
  return (
    owedLog(days) +
    L({ seq: 6, kind: "leave", ts: t, by: B }) +
    L({ seq: 7, kind: "leave", ts: t, by: A })
  );
}

/** Still open. */
function openLog(days: number): string {
  const t = tsDaysAgo(days);
  return (
    L({ seq: 1, kind: "job_open", ts: t, by: A, title: "coordination" }) +
    L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 })
  );
}

const roots: string[] = [];
async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "isc-arch-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const d of roots.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeJob(root: string, log: string, id = "job-a", project = "proj"): Promise<string> {
  const dir = join(root, project, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), log, "utf8");
  await writeFile(join(dir, "plan.md"), "# plan\n", "utf8");
  return dir;
}

const exists = async (p: string): Promise<boolean> => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

/** A PID that certainly no longer exists, so a stale `.lock` is safe to break (§7.1). */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid as number;
  await new Promise((r) => child.on("exit", r));
  await new Promise((r) => setTimeout(r, 150));
  return pid;
}

/**
 * A hand-built gzipped ustar archive. Real `tar` will not readily PRODUCE the hostile
 * member names §10.3 has to reject, and `tar -tzf` was verified not to normalize them
 * away, so the safety gate is tested against archives built byte-by-byte here.
 */
function tarball(entries: { name: string; content?: string; dir?: true; hardlink?: string }[], dirMode = "0000755"): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content ?? "", "utf8");
    const h = Buffer.alloc(512);
    h.write(e.name.slice(0, 100), 0, "utf8");
    // Directories carry the owner's search bit, as ISC's own archives of its job folders do.
    h.write(`${e.dir ? dirMode : "0000644"}\0`, 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write((e.dir ? 0 : data.length).toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(e.dir ? "5" : e.hardlink ? "1" : "0", 156);
    if (e.hardlink) h.write(e.hardlink.slice(0, 100), 157, "utf8");
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h);
    if (!e.dir) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

async function writeArchive(jobDir: string, bytes: Buffer): Promise<string> {
  const path = archivePathOf(jobDir);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

// ===========================================================================
// AC17 — eligibility
// ===========================================================================

describe("terminal archive eligibility (§10, AC17)", () => {
  test("an open job is never eligible, however old", () => {
    const r = evaluateEligibility(replay(openLog(500)), 10);
    expect(r.eligible).toBe(false);
    expect(r.reason).toBe("the job is open");
  });

  test("a closed, dormant job still owed to an agent session is eligible (CP-int-021)", () => {
    const r = evaluateEligibility(replay(owedLog(500)), 1);
    expect(r.eligible).toBe(true);
    expect(r.reason).toMatch(/^closed with 1 active participant\(s\) still owed and dormant for 500\.00 day\(s\) since /);
    expect(evaluateEligibility(replay(owedLog(10.5)), 10).eligible).toBe(true);
  });

  test("an agent's unread does not shorten the quiet period", () => {
    const r = evaluateEligibility(replay(owedLog(9.5)), 10);
    expect(r.eligible).toBe(false);
    expect(r.reason).toMatch(/^closed with 1 active participant\(s\) still owed, but dormant for only 9\.50 of the required 10 day\(s\) since /);
  });

  test("the quiet period ends exactly minDormantDays after the last record, owed agents or not", () => {
    for (const log of [owedLog(0), terminalLog(0)]) {
      const state = replay(log), last = tsToInstant(state.lastActivityTs as string);
      expect(evaluateEligibility(state, 10, last + 10 * DAY - 1).eligible).toBe(false);
      expect(evaluateEligibility(state, 10, last + 10 * DAY).eligible).toBe(true);
    }
  });

  test("a record inside the quiet period keeps an owed job live: one owed reader's receipt", () => {
    // B and a third session C are owed; C's consuming read lands today, B stays owed.
    const C = "Writer-Third@proj:ses_c", t = tsDaysAgo(30);
    const log =
      L({ seq: 1, kind: "job_open", ts: t, by: A, title: "c" }) +
      L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 }) +
      L({ seq: 3, kind: "join", ts: t, by: B, groups: ["main"], start_at: 3 }) +
      L({ seq: 4, kind: "join", ts: t, by: C, groups: ["main"], start_at: 4 }) +
      L({ seq: 5, kind: "message", ts: t, by: A, group: "main", tag: "NOTE", body: "hello" }) +
      L({ seq: 6, kind: "job_close", ts: t, by: A });
    expect(evaluateEligibility(replay(log), 10).eligible).toBe(true);
    const later = log + L({ seq: 7, kind: "read", ts: tsDaysAgo(0), by: C, through: 5 });
    const r = evaluateEligibility(replay(later), 10);
    expect(r.eligible).toBe(false);
    expect(r.reason).toMatch(/^closed with 1 active participant\(s\) still owed, but dormant for only 0\.00 /);
  });

  test("unread owed to the user's active membership keeps a closed job live, however old", () => {
    const r = evaluateEligibility(replay(userLog(500)), 1);
    expect(r.eligible).toBe(false);
    expect(r.reason).toBe("closed, but the user is still owed 1 message(s)");
  });

  test("the user's active membership with nothing unread, or a departed one, does not keep it live", () => {
    for (const user of ["read", "left"] as const) {
      const r = evaluateEligibility(replay(userLog(20, user)), 10);
      expect(r.eligible).toBe(true);
      expect(r.reason).toMatch(/^closed with 1 active participant\(s\) still owed and dormant for 20\.00 /); // B, not the user
    }
  });

  test("an older log's session named 'user' under another identity is treated as the user", () => {
    const state = replay(userLog(500));
    const legacy = state.participants.map((p) => (p.sessionId === "user" ? { ...p, by: "Old-Agent@proj:user" } : p));
    const r = evaluateEligibility({ ...state, participants: legacy }, 1);
    expect(r.eligible).toBe(false);
    expect(r.reason).toMatch(/the user is still owed 1 message/);
  });

  test("a closed job with an empty active roster is vacuously terminal", () => {
    expect(evaluateEligibility(replay(vacuousLog(5)), 1).eligible).toBe(true);
  });

  test("self-authored and unsubscribed messages do not prevent terminality", () => {
    const t = tsDaysAgo(5);
    const log =
      L({ seq: 1, kind: "job_open", ts: t, by: A, title: "c" }) +
      L({ seq: 2, kind: "join", ts: t, by: A, groups: ["main"], start_at: 1 }) +
      L({ seq: 3, kind: "join", ts: t, by: B, groups: ["main"], start_at: 3 }) +
      L({ seq: 4, kind: "message", ts: t, by: A, group: "side", tag: "NOTE", body: "unsubscribed" }) +
      L({ seq: 5, kind: "job_close", ts: t, by: A });
    expect(evaluateEligibility(replay(log), 1).eligible).toBe(true);
  });

  test("a same-day terminal job is ineligible and a one-day-old terminal job qualifies at the floor", () => {
    expect(evaluateEligibility(replay(terminalLog(0)), 1).eligible).toBe(false);
    expect(evaluateEligibility(replay(terminalLog(0)), 1).reason).toMatch(/dormant for only/);
    expect(evaluateEligibility(replay(terminalLog(1.001)), 1).eligible).toBe(true);
    // The same job under the default policy is still far too recent.
    expect(evaluateEligibility(replay(terminalLog(1.001)), 10).eligible).toBe(false);
  });

  test("dormancy is measured from the highest-sequence record, including a post-close receipt", () => {
    // Closed five days ago, but a `leave` receipt landed moments ago (§5.4 Last activity).
    const log = terminalLog(5) + L({ seq: 7, kind: "leave", ts: tsDaysAgo(0), by: B });
    expect(evaluateEligibility(replay(log), 1).eligible).toBe(false);
    expect(evaluateEligibility(replay(terminalLog(5)), 1).eligible).toBe(true);
  });

  /**
   * Both guards are defensive: replay only ever sets `lastActivityTs` from an accepted
   * record, and `isValidTs` rejects an impossible calendar date at shape validation. They
   * are kept because this value authorizes deleting live bytes, and the states are
   * therefore constructed directly.
   *
   * Worth recording, because it is NOT what `model.ts` documents: `Date.parse` does not
   * return NaN for an impossible date. Under Bun 1.3.5 it silently ROLLS OVER an
   * out-of-range day — `2026-02-30…` parses to 2026-03-02 and `2026-04-31…` to
   * 2026-05-01 — and only an out-of-range month yields NaN. `isValidTs`'s calendar check
   * is consequently the sole thing standing between an impossible date and a wrong
   * instant, for every RE_TS-shaped string.
   */
  test("an undateable last activity is conservatively ineligible rather than maximally old", () => {
    const state = replay(terminalLog(500));
    expect(evaluateEligibility({ ...state, lastActivityTs: null }, 1).eligible).toBe(false);
    expect(evaluateEligibility({ ...state, lastActivityTs: null }, 1).reason).toMatch(/no valid record to date/);
    expect(evaluateEligibility({ ...state, lastActivityTs: "whenever" }, 1).eligible).toBe(false);
    expect(evaluateEligibility({ ...state, lastActivityTs: "whenever" }, 1).reason).toMatch(/not a parseable instant/);
  });

  test("a clock-skewed future last activity is ineligible", () => {
    expect(evaluateEligibility(replay(terminalLog(-3)), 1).eligible).toBe(false);
  });

  test("a final archive does not replace an already-ineligible verdict", async () => {
    const root = await newRoot(), dir = await makeJob(root, openLog(20));
    await writeArchive(dir, Buffer.from("retained archive"));
    const verdict = evaluateEligibility(replay(openLog(20)), 1);
    expect(await withCollision(dir, verdict)).toBe(verdict);
    expect(verdict.reason).toBe("the job is open");
  });
});

// ===========================================================================
// AC16 — round trip
// ===========================================================================

describe("archive and restore round trip (§10.1-§10.3, AC16)", () => {
  const BINARY = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  async function richJob(root: string, log: string): Promise<string> {
    const dir = await makeJob(root, log);
    await mkdir(join(dir, "sub", "deep"), { recursive: true });
    await writeFile(join(dir, "user-notes.txt"), "operator notes\nsecond line\n", "utf8");
    await writeFile(join(dir, "sub", "nested.md"), "# nested\n", "utf8");
    await writeFile(join(dir, "sub", "deep", "payload.bin"), BINARY);

    // A user's own files named `.lock` in subfolders, which are kept, and orphaned front-matter temporaries (§10.1).
    await writeFile(join(dir, "sub", ".lock"), "111", "utf8");
    await writeFile(join(dir, "sub", "deep", ".lock"), "222", "utf8");
    await writeFile(join(dir, ".plan.md.isc-tmp-1a2b"), "incomplete replacement", "utf8");
    await writeFile(join(dir, "sub", ".nested.md.isc-tmp-9"), "incomplete replacement", "utf8");
    await writeFile(join(dir, CLAIM), "2147483647\n", "utf8");

    // Near misses that MUST survive: neither is a `.lock` basename or a dotted temporary.
    await writeFile(join(dir, "keep.lock.md"), "keep me\n", "utf8");
    await writeFile(join(dir, "sub", "plan.md.isc-tmp-3"), "keep me too\n", "utf8");

    await writeFile(join(dir, ".gitignore"), ".lock\n.*.isc-tmp-*\n", "utf8");
    await initJobRepo(dir, noop);
    await commitBoundary(dir, "ISC close: proj/job-a", [`ISC-UUID: ${A}`], noop);

    // A top-level `.lock` left by a crashed writer: excluded from the archive by pattern,
    // and broken by the transition's own lock acquisition because its owner is dead.
    const lock = join(dir, ".lock");
    await writeFile(lock, `${await deadPid()}\n`, "utf8");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    return dir;
  }

  test("archives the whole tree except the job's own lock and temporaries, then restores every byte", async () => {
    const root = await newRoot();
    const log = terminalLog(5);
    const dir = await richJob(root, log);
    const warns: string[] = [];

    const archive = await archiveJob(dir, 1, collect(warns));
    expect(archive).toBe(archivePathOf(dir));
    expect(await exists(archive)).toBe(true);
    expect(await exists(dir)).toBe(false); // the live source is gone

    const members = await listMembers(archive);
    expect(members).toContain("job-a/user-notes.txt");
    expect(members).toContain("job-a/sub/deep/payload.bin");
    expect(members).toContain("job-a/keep.lock.md");
    expect(members).toContain("job-a/sub/plan.md.isc-tmp-3");
    expect(members.some((m) => m.startsWith("job-a/.git/"))).toBe(true);
    expect(members).toContain("job-a/.gitignore");

    const basenames = members.map((m) => m.replace(/\/+$/, "").split("/").pop() as string);
    expect(members.filter((m) => m.endsWith("/.lock")).sort()).toEqual(["job-a/sub/.lock", "job-a/sub/deep/.lock"]);
    expect(basenames.filter((b) => /^\..*\.isc-tmp-/.test(b))).toEqual([]);
    expect(basenames).not.toContain(CLAIM);

    // ---- restore ----
    const dest = await restoreJob(dir, noop);
    expect(dest).toBe(dir);
    expect(await exists(archive)).toBe(true); // the archive is retained
    expect(await exists(join(dir, "job-a"))).toBe(false); // no nested <id>/<id>/

    expect(await readFile(join(dir, "user-notes.txt"), "utf8")).toBe("operator notes\nsecond line\n");
    expect(await readFile(join(dir, "sub", "nested.md"), "utf8")).toBe("# nested\n");
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
    expect(Buffer.compare(await readFile(join(dir, "sub", "deep", "payload.bin")), BINARY)).toBe(0);
    expect(await readFile(join(dir, "sub", ".lock"), "utf8")).toBe("111");
    expect(await readFile(join(dir, "sub", "deep", ".lock"), "utf8")).toBe("222");
    expect(await exists(join(dir, ".lock"))).toBe(false);
    expect(await exists(join(dir, ".plan.md.isc-tmp-1a2b"))).toBe(false);
    expect(await exists(join(dir, CLAIM))).toBe(false);

    const history = await new Promise<string>((res) =>
      execFile("git", [`--git-dir=${join(dir, ".git")}`, "log", "--format=%s"], { windowsHide: true }, (_e, so) => res(String(so))),
    );
    expect(history.trim()).toBe("ISC close: proj/job-a");
  });
});

// ===========================================================================
// §10.3 — restore safety
// ===========================================================================

describe("restore safety (§10.3, AC16)", () => {
  const cases: [string, { name: string; content?: string; dir?: true }[], RegExp][] = [
    ["an absolute member path", [{ name: "job-a/", dir: true }, { name: "/etc/passwd", content: "x" }], /absolute member path/],
    ["a drive-absolute member path", [{ name: "job-a/", dir: true }, { name: "C:/windows/x", content: "x" }], /drive-absolute/],
    ["a '..' component", [{ name: "job-a/", dir: true }, { name: "job-a/../evil", content: "x" }], /'\.\.' component/],
    ["a backslash '..' escape", [{ name: "job-a/", dir: true }, { name: "job-a\\..\\evil", content: "x" }], /'\.\.' component/],
    ["a second top-level name", [{ name: "job-a/", dir: true }, { name: "other/x", content: "x" }], /outside the single 'job-a\/' tree/],
    ["a wholly foreign tree", [{ name: "other/x", content: "x" }], /outside the single 'job-a\/' tree/],
    ["a './'-prefixed tree", [{ name: "./job-a/f", content: "x" }], /outside the single 'job-a\/' tree/],
  ];

  for (const [label, entries, pattern] of cases) {
    test(`rejects ${label} before extracting anything`, async () => {
      const root = await newRoot();
      const dir = join(root, "proj", "job-a");
      await writeArchive(dir, tarball(entries));

      const err = await restoreJob(dir, noop).catch((e) => e);
      expect(err).toBeInstanceOf(IscError);
      expect((err as IscError).code).toBe("VALIDATION");
      expect((err as IscError).message).toMatch(pattern);
      // Nothing was reserved or written: the gate runs before extraction.
      expect(await exists(dir)).toBe(false);
      expect(await readdir(join(root, "proj"))).toEqual(["_archive"]);
    });
  }

  test("a missing archive is NOT_FOUND and a corrupt one is VALIDATION", async () => {
    const root = await newRoot();
    const dir = join(root, "proj", "job-a");
    await mkdir(join(root, "proj"), { recursive: true });

    const missing = await restoreJob(dir, noop).catch((e) => e);
    expect((missing as IscError).code).toBe("NOT_FOUND");

    await writeArchive(dir, Buffer.from("this is not a tarball at all", "utf8"));
    const corrupt = await restoreJob(dir, noop).catch((e) => e);
    expect((corrupt as IscError).code).toBe("VALIDATION");
    expect((corrupt as IscError).message).toMatch(/not a valid archive/);
    expect(await exists(dir)).toBe(false);
  });

  test("an existing live destination is refused, before and after a successful restore", async () => {
    const root = await newRoot();
    const log = terminalLog(5);
    const dir = await makeJob(root, log);
    await archiveJob(dir, 1, noop);
    expect(await restoreJob(dir, noop)).toBe(dir);

    const again = await restoreJob(dir, noop).catch((e) => e);
    expect((again as IscError).code).toBe("VALIDATION");
    expect((again as IscError).message).toMatch(/already exists/);
    // The retained archive and the restored live job both survive the refusal intact.
    expect(await exists(archivePathOf(dir))).toBe(true);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
  });

  test("two concurrent restores each publish with one verified rename: one wins, the loser is VALIDATION", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    await archiveJob(dir, 1, noop);

    const results = await Promise.allSettled([restoreJob(dir, noop), restoreJob(dir, noop)]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(((lost[0] as PromiseRejectedResult).reason as IscError).code).toBe("VALIDATION");
    expect(await exists(join(dir, "events.jsonl"))).toBe(true);
    expect((await readdir(join(root, "proj"))).sort()).toEqual(["_archive", "job-a"]); // neither temporary remains
  });
});

// ===========================================================================
// Atomic restore: a restore stages out of sight beside its destination and publishes in one rename, so
// no failure, interruption or concurrent reader ever meets a partly restored job
// ===========================================================================

describe("restore requires a plan the user can read", () => {
  test.if(process.platform === "linux" && process.getuid?.() !== 0)("an archive whose plan.md would restore unreadable is refused and kept; the same archive with a readable plan restores", async () => {
    for (const mode of ["a-rwx", "u=rw,go="]) {
      const root = await newRoot();
      await makeJob(root, terminalLog(5), "job-a", "src");
      const plain = join(root, "x.tar"), store = join(root, "proj", "_archive"), archive = join(store, "job-a.tar.gz");
      await mkdir(store, { recursive: true });
      // GNU tar: the job without its plan, then the plan appended with the mode under test.
      expect((await tar(["-cf", plain, "-C", join(root, "src"), "--exclude=job-a/plan.md", "job-a"])).code).toBe(0);
      expect((await tar(["-rf", plain, "-C", join(root, "src"), `--mode=${mode}`, "job-a/plan.md"])).code).toBe(0);
      await writeFile(archive, gzipSync(await readFile(plain)));
      const dest = join(root, "proj", "job-a"), before = await readFile(archive);
      const r = await restoreJob(dest, noop).catch((e) => e);
      if (mode === "a-rwx") {
        expect((r as IscError).code).toBe("VALIDATION");
        expect((r as IscError).message).toMatch(/does not restore to a valid job: plan\.md could not be opened for reading/);
        expect(await exists(dest)).toBe(false);
        expect(await readFile(archive)).toEqual(before);
      } else {
        expect(r).toBe(dest);
        expect((await checkLiveJob(dest)).ok).toBe(true);
      }
    }
  });
});

describe("restore staging (CP-int-015 Part R)", () => {
  const job = () => [
    { name: "job-a/", dir: true as const },
    { name: "job-a/events.jsonl", content: terminalLog(5) },
    { name: "job-a/plan.md", content: "# plan\n" },
  ];
  // What a reader lists in the namespace: a restore's reserved staging name is never a job.
  const visible = async (root: string) => (await readdir(join(root, "proj"))).filter((n) => !n.startsWith(".")).sort();
  const staged = async (root: string) => (await readdir(join(root, "proj"))).filter((n) => n.startsWith(".job-a.isc-tmp-restore-"));

  test("an archive that lists cleanly but fails to extract leaves no job and no temporary", async () => {
    const root = await newRoot();
    const dir = join(root, "proj", "job-a");
    // An in-tree hard link to a member the archive lacks: listing and the link check pass, extraction fails.
    await writeArchive(dir, tarball([...job(), { name: "job-a/notes.md", hardlink: "job-a/missing.md" }]));
    const err = await restoreJob(dir, noop).catch((e) => e);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toMatch(/nothing was restored/);
    expect(await exists(dir)).toBe(false);
    expect(await visible(root)).toEqual(["_archive"]);
    expect(await staged(root)).toEqual([]); // the staging beside the destination is removed too
    expect(await readdir(join(root, "proj", "_archive"))).toEqual(["job-a.tar.gz"]);
  });

  test("an archive that extracts but is not a valid job is refused before anything becomes visible", async () => {
    const root = await newRoot();
    const dir = join(root, "proj", "job-a");
    await writeArchive(dir, tarball([{ name: "job-a/", dir: true }, { name: "job-a/plan.md", content: "# plan\n" }]));
    const err = await restoreJob(dir, noop).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/does not restore to a valid job: events\.jsonl is missing/);
    expect(await exists(dir)).toBe(false);
    expect(await staged(root)).toEqual([]);
    expect(await readdir(join(root, "proj", "_archive"))).toEqual(["job-a.tar.gz"]);
    // The archive is untouched, so a later restore of a repaired archive is not blocked.
    await writeArchive(dir, tarball(job()));
    expect(await restoreJob(dir, noop)).toBe(dir);
  });

  // An ordinary POSIX user can neither enter nor remove a directory that denies its owner;
  // root and Windows never notice. Only a hand-made archive has one. The restore is still
  // refused before anything becomes visible, and the staging it cannot remove is named.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "as an ordinary POSIX user, an archive whose directory denies its owner is refused unseen, and the staging left behind is named",
    async () => {
      const root = await newRoot();
      const dir = join(root, "proj", "job-a");
      const namespace = join(root, "proj");
      await writeArchive(dir, tarball(job(), "0000644"));
      const logs: string[] = [];
      const err = await restoreJob(dir, collect(logs)).catch((e) => e);
      expect((err as IscError).code).toBe("VALIDATION");
      expect(await exists(dir)).toBe(false);
      expect(await visible(root)).toEqual(["_archive"]);
      const left = (await readdir(namespace)).filter((n) => n.startsWith(".job-a.isc-tmp-restore-"));
      expect(left).toHaveLength(1);
      expect(logs.some((l) => l.includes(left[0]!) && /could not remove the restore temporary/.test(l))).toBe(true);
      await chmod(join(namespace, left[0]!, "job-a"), 0o755); // so the test's own cleanup can remove it
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "as an ordinary POSIX user, a project folder it cannot write fails before extraction even though `_archive` is writable; the writable control restores",
    async () => {
      const root = await newRoot();
      const dir = await makeJob(root, terminalLog(5));
      await archiveJob(dir, 1, noop);
      const project = join(root, "proj"), archiveDir = join(project, "_archive");
      await chmod(project, 0o555);
      try {
        const err = await restoreJob(dir, noop).catch((e) => e);
        expect((err as IscError).code).toBe("INTERNAL");
        expect((err as IscError).message).toContain("creating the restore temporary");
        expect(await exists(dir)).toBe(false);
        expect(await readdir(archiveDir)).toEqual(["job-a.tar.gz"]); // `_archive` stayed writable and untouched
      } finally {
        await chmod(project, 0o755);
      }
      expect(await staged(root)).toEqual([]);
      expect(await restoreJob(dir, noop)).toBe(dir);
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "as an ordinary POSIX user, a read-only `_archive` with a writable project folder restores and keeps the archive, since the archive is only read",
    async () => {
      const root = await newRoot();
      const log = terminalLog(5);
      const dir = await makeJob(root, log);
      await archiveJob(dir, 1, noop);
      const archiveDir = join(root, "proj", "_archive");
      await chmod(archiveDir, 0o555);
      try {
        expect(await restoreJob(dir, noop)).toBe(dir);
        expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
        expect(await readdir(archiveDir)).toEqual(["job-a.tar.gz"]);
      } finally {
        await chmod(archiveDir, 0o755);
      }
      expect(await staged(root)).toEqual([]);
    },
  );

  test("a crashed restore's leftover is invisible to job listing, never removed by another restore, and named as possibly still in use", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    await archiveJob(dir, 1, noop);
    const namespace = join(root, "proj");
    // A locally absent PID may be a live restorer in another PID namespace on a shared root,
    // or a dead restorer whose extractor still writes: neither leftover is ISC's to delete.
    const dead = join(namespace, `.job-a.isc-tmp-restore-${await deadPid()}-0a1b2c`);
    const live = join(namespace, `.job-a.isc-tmp-restore-${process.pid}-3d4e5f`);
    for (const t of [dead, live]) {
      await mkdir(join(t, "job-a"), { recursive: true });
      await writeFile(join(t, "job-a", "events.jsonl"), terminalLog(5).slice(0, 40), "utf8"); // a partial log
    }
    const logs: string[] = [];
    const { enumerateJobDirs } = await import("../../src/core/paths.js");
    expect(await enumerateJobDirs(root, collect(logs))).toEqual([]);
    expect(logs).toEqual([]);
    expect(await restoreJob(dir, collect(logs))).toBe(dir);
    expect(await exists(join(dead, "job-a", "events.jsonl"))).toBe(true);
    expect(await exists(join(live, "job-a", "events.jsonl"))).toBe(true);
    // Presence proves neither activity nor interruption, so both are named alike, never as abandoned.
    for (const t of [dead, live]) expect(logs.filter((l) => l.includes(t) && /is another restore's staging folder for job-a, still in use or left by an interrupted restore; ISC ignores it\. Remove it by hand only once no restore of job-a is running and its extraction has ended\./.test(l))).toHaveLength(1);
    expect(logs.some((l) => /was left by an interrupted restore/.test(l))).toBe(false);
    expect((await checkLiveJob(dir)).ok).toBe(true);
  });

  test("a restore killed during extraction, before publication, leaves no visible job; the rerun completes", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    const { randomBytes } = await import("node:crypto");
    for (let i = 0; i < 6; i++) await writeFile(join(dir, `payload-${i}.bin`), randomBytes(4 << 20)); // incompressible
    await archiveJob(dir, 1, noop);
    const namespace = join(root, "proj");
    const child = spawn(process.execPath, ["-e",
      `const { restoreJob } = await import(${JSON.stringify(join(import.meta.dir, "../../src/core/archive.ts"))}); await restoreJob(${JSON.stringify(dir)}, () => {});`],
      { stdio: "ignore" });
    const staging = new RegExp(`^\\.job-a\\.isc-tmp-restore-${child.pid}-`);
    let killedTemp: string | undefined, stagedAtKill = -1;
    for (const until = Date.now() + 20_000; Date.now() < until && !killedTemp;) {
      const temp = (await readdir(namespace)).find((n) => staging.test(n));
      const tree = temp && join(namespace, temp, "job-a");
      const names = tree ? await readdir(tree).catch(() => undefined) : undefined;
      // Kill only while extraction is visibly incomplete, so publication cannot yet have happened.
      if (names && names.filter((n) => n.endsWith(".bin")).length < 6 && !(await exists(dir))) {
        stagedAtKill = names.length;
        child.kill("SIGKILL");
        killedTemp = join(namespace, temp!);
      } else if (child.exitCode !== null) break;
      else await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r(null) : child.on("exit", r)));
    expect(killedTemp).toBeDefined(); // the interruption landed during extraction
    expect(stagedAtKill).toBeGreaterThanOrEqual(0);
    expect(await exists(dir)).toBe(false); // killed before publication: no job at all
    const logs: string[] = [];
    expect(await restoreJob(dir, collect(logs))).toBe(dir);
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await exists(killedTemp!)).toBe(true); // hidden and kept, not deleted on a PID's say-so
    expect(logs.some((l) => l.includes(killedTemp!))).toBe(true);
  }, 60_000);

  test("anything already at the destination, even a dangling link, is VALIDATION and is left alone", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    await archiveJob(dir, 1, noop);
    await writeFile(dir, "a file", "utf8");
    const file = await restoreJob(dir, noop).catch((e) => e);
    expect((file as IscError).code).toBe("VALIDATION");
    expect((file as IscError).message).toMatch(/already exists/);
    expect(await readFile(dir, "utf8")).toBe("a file");
    await rm(dir);
    const { lstat, symlink } = await import("node:fs/promises");
    // A junction needs no privilege on Windows; both kinds dangle, so `stat` cannot see them.
    await symlink(join(root, "missing-target"), dir, process.platform === "win32" ? "junction" : "dir");
    const link = await restoreJob(dir, noop).catch((e) => e);
    expect((link as IscError).code).toBe("VALIDATION");
    expect((link as IscError).message).toMatch(/already exists/);
    expect((await lstat(dir)).isSymbolicLink()).toBe(true);
    expect(await exists(join(root, "missing-target"))).toBe(false);
    expect(await readdir(join(root, "proj", "_archive"))).toEqual(["job-a.tar.gz"]);
  });

  test("a reader polling during a successful restore sees no job, then the whole job, never part of it", async () => {
    const root = await newRoot();
    const log = terminalLog(5);
    const dir = await makeJob(root, log);
    const { randomBytes } = await import("node:crypto");
    const payload = 4 << 20;
    for (let i = 0; i < 6; i++) await writeFile(join(dir, `payload-${i}.bin`), randomBytes(payload)); // incompressible
    const expected = (await readdir(dir)).sort();
    await archiveJob(dir, 1, noop);
    const archiveDir = join(root, "proj", "_archive"), namespace = join(root, "proj");
    const staging = /^\.job-a\.isc-tmp-restore-/;
    let done = false, stagedInArchive = 0;
    const restored = restoreJob(dir, noop).finally(() => { done = true; });
    let overlapped = 0; // samples taken while extraction was under way
    const partial: string[] = [];
    while (!done) {
      const inProgress = (await readdir(namespace)).some((n) => staging.test(n));
      if ((await readdir(archiveDir)).some((n) => staging.test(n))) stagedInArchive++;
      if (await exists(dir)) {
        const names = (await readdir(dir)).sort();
        if (JSON.stringify(names) !== JSON.stringify(expected)) partial.push(`names ${names.join(",")}`);
        else {
          for (const n of names.filter((x) => x.endsWith(".bin")))
            if ((await stat(join(dir, n))).size !== payload) partial.push(`short ${n}`);
          if ((await readFile(join(dir, "events.jsonl"), "utf8")) !== log) partial.push("events.jsonl differs");
        }
      } else if (inProgress) overlapped++;
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(await restored).toBe(dir);
    expect(partial).toEqual([]);
    expect(overlapped).toBeGreaterThan(0); // the reader really ran during extraction, staged beside the destination
    expect(stagedInArchive).toBe(0); // never inside `_archive`, which may be another filesystem
    expect((await readdir(dir)).sort()).toEqual(expected);
    expect((await checkLiveJob(dir)).ok).toBe(true);
  }, 60_000);

  // A second filesystem needs a mount. Being root is not enough (a container may forbid it), so a probe mount is
  // attempted once; without one the test is skipped with that reason. Staging inside `_archive` would need a rename
  // across filesystems, which fails (EXDEV) and restores nothing.
  const mountable = ((): string | null => {
    if (process.platform !== "linux") return "a second filesystem is mounted only on Linux";
    if (process.getuid?.() !== 0) return "mounting a second filesystem needs root";
    const { mkdtempSync, rmdirSync, statSync } = require("node:fs") as typeof import("node:fs");
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const probe = mkdtempSync(join(tmpdir(), "isc-mount-probe-"));
    // The probe folder is removed only once it is shown to be on its parent's filesystem again: never through a mount.
    const onParent = () => statSync(probe).dev === statSync(tmpdir()).dev;
    const mounted = spawnSync("mount", ["-t", "tmpfs", "-o", "size=1m", "isc-mount-probe", probe]);
    if (mounted.status === 0) spawnSync("umount", [probe]);
    if (!onParent()) return `the probe mount at ${probe} could not be shown removed; it is kept: unmount it, then remove the folder`;
    rmdirSync(probe);
    return mounted.status === 0 ? null : `mount refused: ${String(mounted.stderr).trim() || `exit ${mounted.status}`}`;
  })();
  if (mountable && process.platform === "linux") console.log(`skipping the second-filesystem restore test: ${mountable}`);
  test.skipIf(mountable !== null)(
    "with `_archive` on another filesystem, a restore still publishes the whole job and keeps the archive",
    async () => {
      const { spawnSync } = await import("node:child_process");
      const root = await newRoot();
      const log = terminalLog(5);
      const dir = await makeJob(root, log);
      const project = join(root, "proj"), archiveDir = join(project, "_archive");
      await mkdir(archiveDir);
      // Until the unmount is verified, the root leaves the cleanup list, so cleanup can never delete through the mount.
      roots.splice(roots.indexOf(root), 1);
      if (spawnSync("mount", ["-t", "tmpfs", "-o", "size=64m", "isc-test-archive", archiveDir]).status !== 0) {
        // A failed mount may still have left one: back on the cleanup list only when `_archive` is on the project's filesystem.
        if ((await stat(archiveDir)).dev === (await stat(project)).dev) roots.push(root);
        else console.error(`kept ${root}: ${archiveDir} is on another filesystem after a failed mount; unmount it, then remove the folder`);
        throw new Error("the probe mount succeeded but this one did not");
      }
      try {
        expect((await stat(archiveDir)).dev).not.toBe((await stat(project)).dev);
        await archiveJob(dir, 1, noop);
        expect(await exists(dir)).toBe(false);
        expect(await restoreJob(dir, noop)).toBe(dir);
        expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
        expect((await checkLiveJob(dir)).ok).toBe(true);
        expect(await readdir(archiveDir)).toEqual(["job-a.tar.gz"]);
        expect((await readdir(project)).sort()).toEqual(["_archive", "job-a"]);
      } finally {
        // Back on the cleanup list only once the mount is shown gone: the unmount succeeded and `_archive` is on the project's filesystem again.
        const unmounted = spawnSync("umount", [archiveDir]).status === 0 && (await stat(archiveDir)).dev === (await stat(project)).dev;
        if (unmounted) roots.push(root);
        else console.error(`kept ${root}: its tmpfs mount at ${archiveDir} could not be shown removed; unmount it, then remove the folder`);
        expect(unmounted).toBe(true);
      }
    },
  );

  test("a directory rename refuses a nonempty destination, which the loser of a concurrent restore relies on", async () => {
    const root = await newRoot();
    const { rename } = await import("node:fs/promises");
    await mkdir(join(root, "staged", "x"), { recursive: true });
    await mkdir(join(root, "dest"), { recursive: true });
    await writeFile(join(root, "dest", "events.jsonl"), "kept", "utf8");
    expect(await rename(join(root, "staged"), join(root, "dest")).then(() => "renamed", () => "refused")).toBe("refused");
    expect(await readFile(join(root, "dest", "events.jsonl"), "utf8")).toBe("kept");
  });
});

// ===========================================================================
// §10.2 — transition gates and conservative failure
// ===========================================================================

describe("archive proves its copy before removing the job", () => {
  const refusedLive = async (dir: string, pattern: RegExp) => {
    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(pattern);
    expect((await checkLiveJob(dir)).ok).toBe(true); // the job is kept live
    expect(await exists(archivePathOf(dir))).toBe(false); // and nothing was published
    expect((await readdir(join(dir, "..", "_archive")).catch(() => [])).filter((n) => n.includes(".isc-tmp-archive-"))).toEqual([]);
  };

  test("a user's .lock in a subfolder is archived and restored; one in a nested folder named like the job is refused and the job kept", async () => {
    const root = await newRoot();
    const kept = await makeJob(root, terminalLog(5), "job-a");
    await mkdir(join(kept, "notes"), { recursive: true });
    await writeFile(join(kept, "notes", ".lock"), "the user's file\n");
    expect(await archiveJob(kept, 1, noop)).toBe(archivePathOf(kept));
    expect(await listMembers(archivePathOf(kept))).toContain("job-a/notes/.lock");
    await restoreJob(kept, noop);
    expect(await readFile(join(kept, "notes", ".lock"), "utf8")).toBe("the user's file\n");

    const nested = await makeJob(root, terminalLog(5), "job-b");
    await mkdir(join(nested, "sub", "job-b"), { recursive: true });
    await writeFile(join(nested, "sub", "job-b", ".lock"), "the user's file\n");
    await refusedLive(nested, /leaves out job-b\/sub\/job-b\/\.lock/);
    expect(await readFile(join(nested, "sub", "job-b", ".lock"), "utf8")).toBe("the user's file\n");
  });

  test("a dangling link or junction at the final archive's name occupies it: the job is kept live and the link left as it is", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5), "job-a");
    const slot = archivePathOf(dir);
    await mkdir(join(root, "proj", "_archive"), { recursive: true });
    await symlink(join(root, "gone"), slot, process.platform === "win32" ? "junction" : "file");
    expect(await exists(slot)).toBe(false); // calibration: `stat`, as the old check did, sees nothing there
    expect((await withCollision(dir, evaluateEligibility(replay(terminalLog(5)), 1))).eligible).toBe(false);
    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain(`an archive already exists at ${slot}`);
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect((await lstat(slot)).isSymbolicLink()).toBe(true);
    await rm(slot, { recursive: true, force: true });
    expect(await archiveJob(dir, 1, noop)).toBe(slot); // the same name, once free, takes the archive
  });

  test("a plan of exactly 1 MiB is archived; one byte more is refused and the job kept, so every archive can be read back", async () => {
    const root = await newRoot();
    const fits = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(fits, "plan.md"), "x".repeat(1024 * 1024));
    expect(await archiveJob(fits, 1, noop)).toBe(archivePathOf(fits));
    const over = await makeJob(root, terminalLog(5), "job-b");
    await writeFile(join(over, "plan.md"), "x".repeat(1024 * 1024 + 1));
    await refusedLive(over, /plan\.md is 1048577 bytes, more than the 1048576/);
  });

  test.if(process.platform === "win32")("a folder junction to a folder outside the job is refused, not copied in; the outside folder is untouched", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5)), outside = join(root, "outside");
    await mkdir(outside); await writeFile(join(outside, "theirs.txt"), "outside\n");
    const { symlink } = await import("node:fs/promises");
    await symlink(outside, join(dir, "linked"), "junction");
    await refusedLive(dir, /job-a\/linked is a link or junction, which restore could not give back as it is/);
    expect(await readFile(join(outside, "theirs.txt"), "utf8")).toBe("outside\n");
  });

  test.if(process.platform !== "win32")("a symbolic link in the job, to a file inside it or to a path outside, is refused and the job kept; the link is left as it was", async () => {
    const { readlink, symlink } = await import("node:fs/promises");
    const root = await newRoot();
    const inTree = await makeJob(root, terminalLog(5), "job-a");
    await symlink("plan.md", join(inTree, "plan-link"));
    await refusedLive(inTree, /job-a\/plan-link is a link or junction/);
    expect(await readlink(join(inTree, "plan-link"))).toBe("plan.md");
    const absolute = await makeJob(root, terminalLog(5), "job-b");
    await symlink("/etc/hostname", join(absolute, "abs-link"));
    await refusedLive(absolute, /job-b\/abs-link is a link or junction/);
  });

  test("a file with a second name (a hard link) is refused and the job kept, since tar would store one name as a link; plain copies archive", async () => {
    const { link } = await import("node:fs/promises");
    const root = await newRoot();
    const copied = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(copied, "notes-copy.md"), "# plan\n");
    expect(await archiveJob(copied, 1, noop)).toBe(archivePathOf(copied));
    const linked = await makeJob(root, terminalLog(5), "job-b");
    await link(join(linked, "plan.md"), join(linked, "notes-copy.md"));
    await refusedLive(linked, /job-b\/notes-copy\.md is a file with 2 names \(hard links\)/);
  });

  /** A folder link: a junction on Windows, which needs no privilege; a symbolic link elsewhere. */
  const linkFolder = async (target: string, path: string) => {
    const { symlink } = await import("node:fs/promises");
    await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
  };

  test("a job folder that is itself a link is refused, its target untouched; a job reached through a linked project folder archives", async () => {
    const root = await newRoot();
    const elsewhere = await makeJob(root, terminalLog(5), "job-x", "elsewhere");
    await mkdir(join(root, "proj"), { recursive: true });
    await linkFolder(elsewhere, join(root, "proj", "job-x"));
    await refusedLive(join(root, "proj", "job-x"), /the job folder is a link to a folder elsewhere/);
    expect((await checkLiveJob(elsewhere)).ok).toBe(true);

    const real = await makeJob(root, terminalLog(5), "job-a", "real");
    await linkFolder(join(root, "real"), join(root, "alias"));
    const viaAlias = join(root, "alias", "job-a");
    // The archive is where the job physically is, and that is the path reported.
    expect(await archiveJob(viaAlias, 1, noop)).toBe(join(await realpath(join(root, "real")), "_archive", "job-a.tar.gz"));
    expect(await exists(real)).toBe(false);
    expect(await exists(join(root, "real", "_archive", "job-a.tar.gz"))).toBe(true);
  });

  const unlinkFolder = (path: string) => (process.platform === "win32" ? rmdir(path) : unlink(path));
  /** The staging folder of an archive of job-a that has started writing in `archiveDir`, once it has. */
  const compressing = async (archiveDir: string): Promise<string> => {
    for (let i = 0; i < 2000; i++) {
      for (const name of await readdir(archiveDir).catch(() => [] as string[])) {
        if (name.startsWith(".job-a.isc-tmp-archive-") && ((await stat(join(archiveDir, name, "job-a.tar.gz")).catch(() => null))?.size ?? 0) > 0) return name;
      }
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`no archive of job-a started in ${archiveDir}`);
  };

  test("a root re-pointed while an archive runs stops it before publishing: the job stays where it was, and the new target's job, lock and archive folder stay as they were", async () => {
    const root = await newRoot(), first = join(root, "volume-a"), second = join(root, "volume-b");
    const dir = await makeJob(first, terminalLog(5));
    // The copy a move to another volume leaves at the new target, its lock held by a live process.
    const copy = await makeJob(second, terminalLog(5));
    await writeFile(join(copy, ".lock"), `${process.pid}\n`);
    const copyLog = await readFile(join(copy, "events.jsonl"), "utf8"), copyLock = await stat(join(copy, ".lock"));
    const link = join(root, "root");
    await linkFolder(first, link);
    // The job's own lock, held so the archive waits at its recheck, after its first walk and compression.
    await writeFile(join(dir, ".lock"), `${process.pid}\n`);
    const running = archiveJob(join(link, "proj", "job-a"), 1, noop).catch((e) => e);
    await compressing(join(first, "proj", "_archive"));
    // The root re-pointed to the other volume, then the job's lock let go.
    await unlinkFolder(link);
    await linkFolder(second, link);
    await rm(join(dir, ".lock"));
    const err = await running;
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain("was not archived: the job's project folder");
    expect((err as IscError).message).toContain(`now leads to ${await realpath(join(second, "proj"))}`);
    expect((err as IscError).message).toContain("nothing was published; the job is kept live");
    expect((await checkLiveJob(dir)).ok).toBe(true); // the job is where it was
    expect(await readdir(join(first, "proj", "_archive"))).toEqual([]); // no archive, and no staging left
    expect(await readFile(join(copy, "events.jsonl"), "utf8")).toBe(copyLog);
    expect(await readFile(join(copy, "plan.md"), "utf8")).toBe("# plan\n");
    expect(await readFile(join(copy, ".lock"), "utf8")).toBe(`${process.pid}\n`);
    expect((await stat(join(copy, ".lock"))).mtimeMs).toBe(copyLock.mtimeMs);
    expect(await exists(join(second, "proj", "_archive"))).toBe(false);
    await unlinkFolder(link); // before cleanup, so it cannot follow the link
  });

  test("an _archive moved to another volume after its copy was checked publishes nothing there or here, the job kept; a linked _archive that stays put is used", async () => {
    const root = await newRoot(), store = join(root, "archive-a"), other = join(root, "archive-b");
    await mkdir(store); await mkdir(other);
    // Calibration: an _archive folder that leads to another volume, and stays there, is used where it leads.
    const kept = await makeJob(root, terminalLog(5), "job-b");
    await linkFolder(store, join(root, "proj", "_archive"));
    expect(await archiveJob(kept, 1, noop)).toBe(join(await realpath(store), "job-b.tar.gz"));
    expect(await exists(kept)).toBe(false);
    expect((await readArchive(kept)).state.closed).toBe(true);

    const log = terminalLog(5), dir = await makeJob(root, log);
    await writeFile(join(dir, ".lock"), `${process.pid}\n`); // the archive waits here, its copy already checked
    const running = archiveJob(dir, 1, noop).catch((e) => e);
    const name = await compressing(store);
    // The archive volume copied while that copy was written, so the new place holds only its first bytes; then _archive moved there.
    await mkdir(join(other, name));
    await writeFile(join(other, name, "job-a.tar.gz"), (await readFile(join(store, name, "job-a.tar.gz"))).subarray(0, 16));
    await unlinkFolder(join(root, "proj", "_archive"));
    await linkFolder(other, join(root, "proj", "_archive"));
    await rm(join(dir, ".lock"));
    const err = await running;
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain(`the archive folder ${join(await realpath(join(root, "proj")), "_archive")} now leads to ${await realpath(other)}`);
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
    expect(await exists(join(other, "job-a.tar.gz"))).toBe(false); // the partial copy was not published
    expect((await stat(join(other, name, "job-a.tar.gz"))).size).toBe(16); // and was left alone
    expect(await exists(join(store, "job-a.tar.gz"))).toBe(false);
    expect((await readdir(store)).filter((n) => n.startsWith(".job-a."))).toEqual([]); // the checked copy was discarded
    await unlinkFolder(join(root, "proj", "_archive"));
  });

  test("a restore whose project folder is re-pointed while it extracts puts nothing in place, the archive kept; restored where the folder stays, the job is back", async () => {
    const root = await newRoot(), first = join(root, "volume-a"), second = join(root, "volume-b");
    const dir = await makeJob(first, terminalLog(5));
    await writeFile(join(dir, "bulk.bin"), randomBytes(40 * 1024 * 1024)); // extraction takes long enough to move the root during it
    const link = join(root, "root");
    await linkFolder(first, link);
    const viaLink = join(link, "proj", "job-a");
    const archive = await archiveJob(viaLink, 1, noop);
    expect(archive).toBe(join(await realpath(join(first, "proj")), "_archive", "job-a.tar.gz"));
    await mkdir(join(second, "proj"), { recursive: true });
    const running = restoreJob(viaLink, noop).catch((e) => e);
    const project = join(first, "proj");
    for (let i = 0; i < 20000 && !(await readdir(project)).some((n) => n.startsWith(".job-a.isc-tmp-restore-")); i++) await new Promise((r) => setTimeout(r, 1));
    expect((await readdir(project)).some((n) => n.startsWith(".job-a.isc-tmp-restore-"))).toBe(true);
    await unlinkFolder(link);
    await linkFolder(second, link);
    const err = await running;
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain(`restore of ${viaLink} stopped: the job's project folder`);
    expect((err as IscError).message).toContain("The archive is retained and nothing was restored.");
    expect(await exists(archive)).toBe(true);
    expect(await readdir(project)).toEqual(["_archive"]); // no job, and no staging left
    expect(await readdir(join(second, "proj"))).toEqual([]);
    // The root put back and left there: the same restore puts the job in place, where it was archived from.
    await unlinkFolder(link);
    await linkFolder(first, link);
    expect(await restoreJob(viaLink, noop)).toBe(join(await realpath(project), "job-a"));
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await exists(archive)).toBe(true);
    await unlinkFolder(link);
  }, 60_000);

  test("an empty linked folder inside the job is refused too, not stored as an ordinary folder", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5)), outside = join(root, "outside");
    await mkdir(outside);
    await linkFolder(outside, join(dir, "empty-link"));
    await refusedLive(dir, /job-a\/empty-link is a link or junction/);
    expect(await exists(outside)).toBe(true);
  });

  test("names: ordinary punctuation archives and restores everywhere; outside ASCII, Windows refuses and Linux keeps them", async () => {
    const root = await newRoot();
    const ascii = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(ascii, "notes (draft) #2 & more's.md"), "kept\n");
    await archiveJob(ascii, 1, noop);
    await restoreJob(ascii, noop);
    expect(await readFile(join(ascii, "notes (draft) #2 & more's.md"), "utf8")).toBe("kept\n");
    const wide = await makeJob(root, terminalLog(5), "job-b");
    await writeFile(join(wide, "writer\u2019s \u65e5\u672c\u8a9e \u00e9.md"), "kept\n");
    if (process.platform === "win32") {
      await refusedLive(wide, /job-b\/writer\u2019s \u65e5\u672c\u8a9e \u00e9\.md has a name outside ASCII/);
    } else {
      await archiveJob(wide, 1, noop);
      await restoreJob(wide, noop);
      expect(await readFile(join(wide, "writer\u2019s \u65e5\u672c\u8a9e \u00e9.md"), "utf8")).toBe("kept\n");
    }
  });

  test.if(process.platform !== "win32")("a name with a control character and a special file are refused and kept; the job's other files stay", async () => {
    const root = await newRoot();
    const ctl = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(ctl, "two\nlines.md"), "kept\n");
    await refusedLive(ctl, /has a control character in its name/);
    const fifo = await makeJob(root, terminalLog(5), "job-b");
    await new Promise((res) => execFile("mkfifo", [join(fifo, "pipe")], res));
    await refusedLive(fifo, /job-b\/pipe is a special file/);
  });

  test("a file changed or added while the job waited for its lock is refused and kept; with nothing changed the same wait archives", async () => {
    const root = await newRoot();
    const waitForTemp = async (dir: string) => {
      const folder = join(dir, "..", "_archive");
      for (let i = 0; i < 400 && !(await readdir(folder).catch(() => [])).some((n) => n.includes(".isc-tmp-archive-")); i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 800));
    };
    const during = async (id: string, change: (dir: string) => Promise<void>) => {
      const dir = await makeJob(root, terminalLog(5), id);
      await mkdir(join(dir, "sub")); await writeFile(join(dir, "sub", "notes.txt"), "first\n");
      let archived!: Promise<string>;
      await withJobLock(dir, noop, async () => {
        archived = archiveJob(dir, 1, noop);
        await waitForTemp(dir);
        await change(dir);
      });
      return { dir, result: await archived.catch((e) => e) };
    };
    const quiet = await during("job-a", async () => {});
    expect(quiet.result).toBe(archivePathOf(quiet.dir));
    const changed = await during("job-b", (dir) => writeFile(join(dir, "sub", "notes.txt"), "second, longer\n"));
    expect((changed.result as IscError).message).toMatch(/job-b\/sub\/notes\.txt changed after the archive was written; the job is kept live/);
    expect(await readFile(join(changed.dir, "sub", "notes.txt"), "utf8")).toBe("second, longer\n");
    expect(await exists(archivePathOf(changed.dir))).toBe(false);
    const added = await during("job-c", (dir) => writeFile(join(dir, "sub", "late.txt"), "late\n"));
    expect((added.result as IscError).message).toMatch(/job-c\/sub\/late\.txt appeared after the archive was written/);
    expect(await readFile(join(added.dir, "sub", "late.txt"), "utf8")).toBe("late\n");
  });

  test("removal takes only what was verified: a late file keeps its folder, and a changed file is kept; with neither, the whole job goes", async () => {
    const root = await newRoot();
    const tree = async (id: string) => {
      const dir = await makeJob(root, terminalLog(5), id);
      await mkdir(join(dir, "sub")); await writeFile(join(dir, "sub", "a.txt"), "a\n");
      const t = await plainTree(dir, id);
      if ("refused" in t) throw new Error(t.refused);
      return { dir, t };
    };
    const whole = await tree("job-a");
    await removeVerifiedTree(whole.t, join(whole.dir, ".lock"));
    expect(await exists(whole.dir)).toBe(false);

    const late = await tree("job-b");
    await writeFile(join(late.dir, "sub", "late.txt"), "late\n");
    await expect(removeVerifiedTree(late.t, join(late.dir, ".lock"))).rejects.toThrow(/removal stopped at .*sub: it holds something the archive does not/);
    expect(await readFile(join(late.dir, "sub", "late.txt"), "utf8")).toBe("late\n");

    const edited = await tree("job-c");
    await writeFile(join(edited.dir, "sub", "a.txt"), "edited after\n");
    await expect(removeVerifiedTree(edited.t, join(edited.dir, ".lock"))).rejects.toThrow(/a\.txt: it changed after the archive was written/);
    expect(await readFile(join(edited.dir, "sub", "a.txt"), "utf8")).toBe("edited after\n");
  });

  /** A `tar` first on PATH that passes everything to the real one but fails the type listing, or lists nothing and succeeds. */
  async function withTypeListingFailing<T>(root: string, fn: () => Promise<T>, empty = false): Promise<T> {
    const real = (await new Promise<string>((res) => execFile("sh", ["-c", "command -v tar"], (_e, out) => res(String(out).trim()))));
    const bin = join(root, "fake-bin");
    await mkdir(bin, { recursive: true });
    const listing = empty ? "exit 0" : `echo "type listing refused" >&2; exit 2`;
    await writeFile(join(bin, "tar"), `#!/bin/sh\ncase "$1" in -tvzf) ${listing};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try { return await fn(); } finally { process.env.PATH = path; }
  }

  test.if(process.platform !== "win32")("an archive whose member types cannot be listed is refused, never taken as safe: the job stays live, and restore refuses it", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5), "job-a");
    await withTypeListingFailing(root, () => refusedLive(dir, /tar could not list the member types \(exit 2\)/));
    // Archived without the fault, then restored with it: restore refuses rather than extract unchecked links.
    expect(await archiveJob(dir, 1, noop)).toBe(archivePathOf(dir));
    const err = await withTypeListingFailing(root, () => restoreJob(dir, noop).catch((e) => e));
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/tar could not list the member types/);
    expect(await exists(dir)).toBe(false);
  });

  test.if(process.platform !== "win32")("a type listing that succeeds with no rows is no evidence either: the job stays live, and restore refuses it", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5), "job-a");
    await withTypeListingFailing(root, () => refusedLive(dir, /tar listed 0 member types for \d+ members/), true);
    expect(await archiveJob(dir, 1, noop)).toBe(archivePathOf(dir));
    const err = await withTypeListingFailing(root, () => restoreJob(dir, noop).catch((e) => e), true);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/tar listed 0 member types for \d+ members/);
    expect(await exists(dir)).toBe(false);
  });

  test.if(process.platform !== "win32")("tar options in the user's environment do not change what ISC archives; they do change an ordinary tar run", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(dir, "notes.txt"), "kept\n");
    const saved = process.env.TAR_OPTIONS;
    process.env.TAR_OPTIONS = "--exclude=notes.txt";
    try {
      // Calibration: the same environment leaves notes.txt out of an ordinary archive.
      const plain = join(root, "plain.tar.gz");
      await new Promise((res) => execFile("tar", ["-czf", plain, "-C", join(root, "proj"), "job-a"], { env: process.env }, res));
      expect(await archiveJob(dir, 1, noop)).toBe(archivePathOf(dir));
    } finally {
      if (saved === undefined) delete process.env.TAR_OPTIONS; else process.env.TAR_OPTIONS = saved;
    }
    expect(await listMembers(join(root, "plain.tar.gz"))).not.toContain("job-a/notes.txt");
    expect(await listMembers(archivePathOf(dir))).toContain("job-a/notes.txt");
    await restoreJob(dir, noop);
    expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("kept\n");
  });
});

describe("publication never replaces an archive already at the final name", () => {
  const fixture = async () => {
    const dir = await newRoot();
    const temp = join(dir, "staging.tar.gz"), final = join(dir, "job-a.tar.gz");
    await writeFile(temp, "the new archive");
    return { dir, temp, final };
  };
  const { rename, unlink } = require("node:fs/promises") as typeof import("node:fs/promises");
  const noLinks = { link: async () => { throw Object.assign(new Error("hard links are not supported here"), { code: "EPERM" }); }, unlink };

  test("a free name takes the archive by hard link and the temporary goes; where no hard link can be made, nothing is published", async () => {
    const { temp, final } = await fixture();
    await publishExclusive(temp, final);
    expect(await readFile(final, "utf8")).toBe("the new archive");
    expect(await exists(temp)).toBe(false);
    const other = await fixture();
    const err = await publishExclusive(other.temp, other.final, noLinks as never).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain("without one, this filesystem can't publish an archive without risk of replacing another");
    expect(await exists(other.final)).toBe(false);
    expect(await readFile(other.temp, "utf8")).toBe("the new archive");
  });

  test("an archive already at the name refuses publication and stays byte-identical, where a rename would have replaced it", async () => {
    const { dir, temp, final } = await fixture();
    await writeFile(final, "another job's archive");
    const err = await publishExclusive(temp, final).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toContain(`another archive is at ${final}; ISC never overwrites it`);
    expect(await readFile(final, "utf8")).toBe("another job's archive");
    expect(await readFile(temp, "utf8")).toBe("the new archive");
    // Calibration: a rename publication replaces it.
    const copy = join(dir, "copy.tar.gz");
    await writeFile(copy, "the new archive");
    await rename(copy, final);
    expect(await readFile(final, "utf8")).toBe("the new archive");
  });

  test("on a filesystem that makes no hard link, archiving refuses and keeps the job live with all its files", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5), "job-a");
    await writeFile(join(dir, "notes.md"), "kept\n");
    // A child process whose every hard link fails, as on a volume that has none.
    const child = await new Promise<string>((resolve) => {
      execFile(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "..", "helpers", "no-hardlink-archive.ts"), dir],
        { cwd: join(import.meta.dir, "../.."), windowsHide: true, timeout: 45_000 }, (_err, stdout) => resolve(String(stdout)));
    });
    const out = JSON.parse(child.trim().split("\n").pop() ?? "{}") as { ok?: boolean; code?: string; message?: string };
    expect(out.ok).toBe(false);
    expect(out.code).toBe("VALIDATION");
    expect(out.message).toContain("can't publish an archive without risk of replacing another");
    expect(out.message).toContain("the job is kept live");
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await readFile(join(dir, "notes.md"), "utf8")).toBe("kept\n");
    expect((await readdir(join(root, "proj", "_archive"))).filter((n) => !n.startsWith("."))).toEqual([]);
    // Calibration: with hard links the same job archives.
    expect(await archiveJob(dir, 1, noop)).toBe(join(await realpath(join(root, "proj", "_archive")), "job-a.tar.gz"));
  });

  test("a dangling link at the name refuses publication too, and is left as it is", async () => {
    const { dir, temp, final } = await fixture();
    await symlink(join(dir, "gone"), final, process.platform === "win32" ? "junction" : "file");
    const err = await publishExclusive(temp, final).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((await lstat(final)).isSymbolicLink()).toBe(true);
  });

  test("two jobs whose _archive folders lead to one folder: the second finds the name taken and is kept live", async () => {
    const root = await newRoot();
    const shared = join(root, "shared-archive");
    await mkdir(shared);
    const one = await makeJob(root, terminalLog(5), "job-a", "proj");
    const two = await makeJob(root, terminalLog(5), "job-a", "proj2");
    for (const ns of ["proj", "proj2"]) await symlink(shared, join(root, ns, "_archive"), process.platform === "win32" ? "junction" : "dir");
    const results = await Promise.allSettled([archiveJob(one, 1, noop), archiveJob(two, 1, noop)]);
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as IscError).code).toBe("VALIDATION");
    expect((await checkLiveJob(results[0]!.status === "rejected" ? one : two)).ok).toBe(true);
    expect((await readdir(shared)).filter((n) => !n.startsWith("."))).toEqual(["job-a.tar.gz"]);
  });
});

describe("archive temporaries are private from their first byte (POSIX)", () => {
  /** A job with an incompressible file large enough that compressing it takes a while. */
  async function slowJob(root: string, id: string): Promise<string> {
    const dir = await makeJob(root, terminalLog(5), id);
    const { randomBytes } = await import("node:crypto");
    await writeFile(join(dir, "payload.bin"), randomBytes(48 * 1024 * 1024));
    return dir;
  }
  /** Every entry of `_archive` another account could read: a folder open to others, or a file readable by them. */
  async function exposed(archiveDir: string): Promise<string[]> {
    const found: string[] = [];
    for (const name of await readdir(archiveDir).catch(() => [] as string[])) {
      const s = await stat(join(archiveDir, name)).catch(() => null);
      if (s && (s.mode & 0o077) !== 0) found.push(`${name} ${(s.mode & 0o777).toString(8)}`);
    }
    return found;
  }

  test.if(process.platform !== "win32")("while tar writes into an _archive folder others can open, nothing in it is readable by others; the folder keeps its mode", async () => {
    const previous = process.umask(0o022);
    try {
      const root = await newRoot(), dir = await slowJob(root, "job-a"), archiveDir = join(root, "proj", "_archive");
      await mkdir(archiveDir, { mode: 0o755 });
      let done = false;
      const archived = archiveJob(dir, 1, noop).finally(() => { done = true; });
      const seen = new Set<string>(), samples: string[] = [];
      while (!done) {
        for (const name of await readdir(archiveDir).catch(() => [] as string[])) seen.add(name);
        samples.push(...(await exposed(archiveDir)).filter((n) => !n.startsWith("job-a.tar.gz ")));
        await new Promise((r) => setTimeout(r, 2));
      }
      const archive = await archived;
      expect([...seen].some((n) => n.includes(".isc-tmp-archive-") || n.endsWith(".part"))).toBe(true); // calibration: the write was observed
      expect(samples).toEqual([]);
      expect((await stat(archiveDir)).mode & 0o777).toBe(0o755);
      expect((await stat(archive)).mode & 0o777).toBe(0o600);
    } finally { process.umask(previous); }
  }, 60_000);

  test.if(process.platform !== "win32")("an archive interrupted mid-write leaves only a private staging folder, and the job live", async () => {
    const root = await newRoot(), dir = await slowJob(root, "job-a"), archiveDir = join(root, "proj", "_archive");
    await mkdir(archiveDir, { mode: 0o755 });
    const src = join(import.meta.dir, "..", "..", "src", "core", "archive.ts");
    const child = spawn(process.execPath, ["-e", `process.umask(0o022); const { archiveJob } = await import(${JSON.stringify(src)}); await archiveJob(${JSON.stringify(dir)}, 1, () => {});`], { stdio: "ignore" });
    for (let i = 0; i < 2000 && !(await readdir(archiveDir)).some((n) => n.includes(".isc-tmp-archive-") || n.endsWith(".part")); i++) await new Promise((r) => setTimeout(r, 2));
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 3000)); // tar, orphaned, may still finish writing
    const left = await readdir(archiveDir);
    expect(left.some((n) => n.includes(".isc-tmp-archive-") || n.endsWith(".part"))).toBe(true); // the write was interrupted
    expect(await exposed(archiveDir)).toEqual([]);
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await exists(archivePathOf(dir))).toBe(false);
  }, 60_000);
});

test.if(process.platform !== "win32")("under a 022 umask, the _archive folder ISC creates is 0700 and the archive 0600, and it still restores", async () => {
  const previous = process.umask(0o022);
  try {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5));
    const archive = await archiveJob(dir, 1, noop);
    expect((await stat(join(root, "proj", "_archive"))).mode & 0o777).toBe(0o700);
    expect((await stat(archive)).mode & 0o777).toBe(0o600);
    expect(await restoreJob(dir, noop)).toBe(dir);
  } finally { process.umask(previous); }
});

describe("archive transition gates (§10.2, AC17)", () => {
  test("a mutating archive of an ineligible job is VALIDATION and touches nothing", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, userLog(500));
    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/not eligible/);
    expect(await exists(join(dir, "events.jsonl"))).toBe(true);
    expect(await exists(join(root, "proj", "_archive"))).toBe(false); // `_archive` is not created
  });

  test("an invalid job directory is VALIDATION and an absent one is NOT_FOUND", async () => {
    const root = await newRoot();
    const partial = await makeJob(root, L({ seq: 1, kind: "job_open", ts: tsDaysAgo(5), by: A, title: "t" }), "job-b");
    expect(((await archiveJob(partial, 1, noop).catch((e) => e)) as IscError).code).toBe("VALIDATION");
    expect(((await archiveJob(join(root, "proj", "job-z"), 1, noop).catch((e) => e)) as IscError).code).toBe("NOT_FOUND");
  });

  test("an existing final name is never overwritten", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    const archive = await archiveJob(dir, 1, noop);
    const before = await readFile(archive);
    await restoreJob(dir, noop);

    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/already exists/);
    expect(Buffer.compare(await readFile(archive), before)).toBe(0);
    expect(await exists(join(dir, "events.jsonl"))).toBe(true); // the live source is untouched
  });

  test("a failure before compression leaves the live source untouched and publishes nothing", async () => {
    const root = await newRoot();
    const log = terminalLog(5);
    const dir = await makeJob(root, log);
    // `_archive` occupied by a regular file: the destination directory cannot be created.
    await writeFile(join(root, "proj", "_archive"), "not a directory", "utf8");

    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect((err as IscError).code).toBe("INTERNAL");
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
    expect((await stat(join(root, "proj", "_archive"))).isFile()).toBe(true);
  });

  test("an event appended after compression fails the under-lock recheck and leaves the source untouched", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    const warns: string[] = [];
    let archived!: Promise<string>;

    // Holding the append lock lets the transition compress and verify, then blocks it at
    // the §10.2 step-4 boundary — a deterministic injection point for a late append.
    await withJobLock(dir, noop, async (job) => {
      archived = archiveJob(dir, 1, collect(warns));
      await new Promise((r) => setTimeout(r, 400));
      await job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: B }));
    });

    const err = await archived.catch((e) => e);
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("VALIDATION");
    expect((err as IscError).message).toMatch(/high-water mark moved from 6 to 7/);

    expect(await exists(dir)).toBe(true);
    expect(await exists(archivePathOf(dir))).toBe(false);
    // The unpublished temporary was discarded.
    expect(await readdir(join(root, "proj", "_archive"))).toEqual([]);
  });

  test("a completed concurrent transition leaves the loser with no live job, which the batch skips", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    expect(await archiveJob(dir, 1, noop)).toBe(archivePathOf(dir));

    const err = await archiveJob(dir, 1, noop).catch((e) => e);
    expect((err as IscError).code).toBe("NOT_FOUND");
    expect((err as IscError).message).toMatch(/no live job/);
  });

  test("the transition removes its own .lock along with the live source", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, terminalLog(5));
    await archiveJob(dir, 1, noop);
    expect(await exists(dir)).toBe(false);
    expect(await readdir(join(root, "proj"))).toEqual(["_archive"]);
    // The archive predates the lock, so the lock never reaches the archived tree.
    expect((await listMembers(archivePathOf(dir))).some((m) => m.endsWith("/.lock"))).toBe(false);
  });
});

describe("a job archive refuses to remove stays live and does not stop a batch", () => {
  test("the plugin's pass skips an older job it cannot preserve and archives the next; any other failure still stops it", async () => {
    const root = await newRoot();
    const big = await makeJob(root, terminalLog(20), "job-a");
    await writeFile(join(big, "plan.md"), "x".repeat(1024 * 1024 + 1));
    const later = await makeJob(root, terminalLog(10), "job-b");
    const logs: string[] = [];
    await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs));
    expect((await checkLiveJob(big)).ok).toBe(true);
    expect(await exists(archivePathOf(later))).toBe(true);
    expect(logs[0]).toMatch(/^isc: skipping proj\/job-a: .*job-a was not archived: its plan\.md is 1048577 bytes/);
    expect(logs[1]).toBe(`isc: archived ${archivePathOf(later)}`);
    // A failure that is not such a refusal still stops the pass. Here `_archive` is a file, so whether an archive is in it
    // cannot even be told: the pass stops while it selects, before any job is touched.
    const root2 = await newRoot(), first = await makeJob(root2, terminalLog(20), "job-a"), second = await makeJob(root2, terminalLog(10), "job-b");
    await writeFile(join(root2, "proj", "_archive"), "not a folder\n");
    const stopped: string[] = [];
    await initializationArchivePass({ ...DEFAULT_VALUES, root: root2, archive: { enabled: true, minDormantDays: 1 } }, collect(stopped));
    expect(stopped.some((l) => l.startsWith("isc: initialization archive pass failed: could not tell whether anything is at"))).toBe(true);
    expect(stopped.some((l) => l.includes("skipping proj/job-a"))).toBe(false);
    expect((await checkLiveJob(first)).ok && (await checkLiveJob(second)).ok).toBe(true);
  });
});

describe("initialization archive selection (§10.4)", () => {
  test("a job another pass archived first is skipped only on what this transition saw: the job gone and its archive in place where it was archiving", async () => {
    const original = archiveModule.archiveJob;
    const pass = async (fake: (...a: Parameters<typeof original>) => Promise<string>) => {
      const root = await newRoot(), dir = await makeJob(root, terminalLog(20), "job-a"), logs: string[] = [];
      const spy = spyOn(archiveModule, "archiveJob").mockImplementation(fake);
      try { await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs)); }
      finally { spy.mockRestore(); }
      return { dir, logs };
    };
    // A real competitor: another pass archives the job just before this one, which then finds it gone and archived.
    const real = await pass(async (...a) => { await original(...a); return original(...a); });
    expect(real.logs).toEqual(["isc: skipping proj/job-a: already archived by a concurrent pass"]);
    // A NOT_FOUND this transition did not classify, with an archive merely found by the job's name, is no such skip.
    const unseen = await pass(async (dir) => {
      await mkdir(join(dir, "..", "_archive"), { recursive: true });
      await writeFile(archivePathOf(dir), "not this job's archive");
      throw new IscError("NOT_FOUND", "simulated: the job could not be found");
    });
    expect(unseen.logs).toEqual([`isc: archive pass stopped at ${unseen.dir}: simulated: the job could not be found`]);
    expect((await checkLiveJob(unseen.dir)).ok).toBe(true);
  });

  test("a job gone with a link that leads nowhere at its archive's name is named and skipped, not counted as archived; the next job is archived", async () => {
    const original = archiveModule.archiveJob;
    const root = await newRoot(), first = await makeJob(root, terminalLog(20), "job-a"), second = await makeJob(root, terminalLog(10), "job-b");
    const final = archivePathOf(first), logs: string[] = [];
    const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir, ...rest) => {
      if (dir === first) {
        // The job vanishes, and a link that leads nowhere takes its archive's name, as a stale reservation would.
        await rm(dir, { recursive: true, force: true });
        await mkdir(join(root, "proj", "_archive"), { recursive: true });
        await symlink(join(root, "gone"), final, process.platform === "win32" ? "junction" : "file");
      }
      return original(dir, ...rest);
    });
    try { await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs)); }
    finally { spy.mockRestore(); }
    expect(logs).toHaveLength(2);
    expect(logs[0]).toStartWith("isc: skipping proj/job-a: ");
    expect(logs[0]).toContain("is a link or junction that leads nowhere, not an archive, so it is not counted as archived");
    expect(logs[0]).not.toContain("already archived");
    expect(logs[1]).toBe(`isc: archived ${join(await realpath(join(root, "proj", "_archive")), "job-b.tar.gz")}`);
    expect((await lstat(final)).isSymbolicLink()).toBe(true);
    expect(await exists(second)).toBe(false);
  });

  test("a job gone with a link at its archive's name whose target lies where nothing can be proven absent stops the batch, the next job untouched", async () => {
    const original = archiveModule.archiveJob;
    const LINK = process.platform === "win32" ? "junction" : "dir";
    // stat says ENOENT for these targets too, as for a target missing under a folder that can be seen.
    const unmapped = process.platform === "win32" ? "QRSTUVWXYZ".split("").find((d) => !existsSync(`${d}:\\`)) : undefined;
    const targets: [string, (root: string) => Promise<string>][] = [
      ["below a link that leads nowhere", async (root) => {
        await symlink(join(root, "nowhere"), join(root, "deadlink"), LINK);
        return join(root, "deadlink", "target");
      }],
      ...(unmapped ? [["on a drive that is not connected", async () => `${unmapped}:\\isc-archive\\target`] as [string, (root: string) => Promise<string>]] : []),
    ];
    for (const [, target] of targets) {
      const root = await newRoot(), first = await makeJob(root, terminalLog(20), "job-a"), second = await makeJob(root, terminalLog(10), "job-b");
      const final = archivePathOf(first), logs: string[] = [], to = await target(root);
      const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir, ...rest) => {
        if (dir === first) {
          await rm(dir, { recursive: true, force: true });
          await mkdir(join(root, "proj", "_archive"), { recursive: true });
          await symlink(to, final, process.platform === "win32" ? "junction" : "file");
        }
        return original(dir, ...rest);
      });
      try { await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs)); }
      finally { spy.mockRestore(); }
      expect(logs).toHaveLength(1);
      expect(logs[0]).toStartWith(`isc: archive pass stopped at ${first}: `);
      expect(logs[0]).toContain("which could not be shown to be gone");
      expect(logs[0]).toContain("so whether another pass archived it is unknown");
      expect((await checkLiveJob(second)).ok).toBe(true); // the next job is untouched
      expect(await exists(archivePathOf(second))).toBe(false);
      expect((await lstat(final)).isSymbolicLink()).toBe(true);
    }
  });

  // Windows stores a junction's target as a full, normalized path, so this target can be built only on POSIX.
  test.skipIf(process.platform === "win32")("a job gone with a link at its archive's name whose target has a .. part stops the batch: normalizing it would check another path", async () => {
    const original = archiveModule.archiveJob;
    const root = await newRoot(), first = await makeJob(root, terminalLog(20), "job-a"), second = await makeJob(root, terminalLog(10), "job-b");
    const final = archivePathOf(first), store = join(root, "proj", "_archive"), logs: string[] = [];
    const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir, ...rest) => {
      if (dir === first) {
        await rm(dir, { recursive: true, force: true });
        await mkdir(store, { recursive: true });
        // hop leads nowhere, so the link's real target cannot be reached; normalized, the target would be x beside it,
        // missing under a folder that can be seen.
        await symlink(join(root, "nowhere"), join(store, "hop"));
        await symlink("hop/../x", final);
      }
      return original(dir, ...rest);
    });
    try { await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs)); }
    finally { spy.mockRestore(); }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toStartWith(`isc: archive pass stopped at ${first}: `);
    expect(logs[0]).toContain("can't check this link's target faithfully");
    expect((await checkLiveJob(second)).ok).toBe(true);
    expect(await exists(archivePathOf(second))).toBe(false);
    expect((await lstat(final)).isSymbolicLink()).toBe(true);
  });

  test("a job gone with a file at its archive's name that cannot be inspected stops the batch, the next job untouched: an I/O failure and a missing tar alike", async () => {
    const originalArchive = archiveModule.archiveJob, originalRun = execModule.run;
    for (const failure of [
      { code: 2, stdout: "", stderr: "tar: Error reading archive: Input/output error", missing: false },
      { code: -1, stdout: "", stderr: "", missing: true },
    ]) {
      const root = await newRoot(), first = await makeJob(root, terminalLog(20), "job-a"), second = await makeJob(root, terminalLog(10), "job-b");
      const final = archivePathOf(first), logs: string[] = [];
      await mkdir(join(root, "proj", "_archive"), { recursive: true });
      const physical = join(await realpath(join(root, "proj", "_archive")), "job-a.tar.gz");
      const archiveSpy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir, ...rest) => {
        if (dir === first) {
          // The job vanishes, leaving a file at its archive's name that tar then cannot read.
          await rm(dir, { recursive: true, force: true });
          await writeFile(final, "an archive tar cannot read here");
        }
        return originalArchive(dir, ...rest);
      });
      // tar fails only for that file; every other job's tar runs as usual.
      const runSpy = spyOn(execModule, "run").mockImplementation(async (file, args, ...rest) =>
        args.some((x) => x === final || x === physical) ? failure : originalRun(file, args, ...rest));
      try { await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs)); }
      finally { archiveSpy.mockRestore(); runSpy.mockRestore(); }
      expect(logs).toHaveLength(1);
      expect(logs[0]).toStartWith(`isc: archive pass stopped at ${first}: `);
      expect(logs[0]).toContain("so whether another pass archived it is unknown");
      expect((await checkLiveJob(second)).ok).toBe(true); // the next job is untouched
      expect(await exists(archivePathOf(second))).toBe(false);
      expect(await readFile(final, "utf8")).toBe("an archive tar cannot read here");
    }
  });

  test("startup skips a retained final archive and archives a later eligible job", async () => {
    const root = await newRoot();
    const collision = await makeJob(root, terminalLog(20), "job-a");
    const archive = await archiveJob(collision, 1, noop);
    const archiveBefore = await readFile(archive);
    // Plain restore intentionally retains the final archive and a closed live copy.
    await restoreJob(collision, noop);
    const eventsBefore = await readFile(join(collision, "events.jsonl"));
    const planBefore = await readFile(join(collision, "plan.md"));
    const entriesBefore = await readdir(collision);
    const later = await makeJob(root, terminalLog(10), "job-b");
    const ineligible = await Promise.all([
      makeJob(root, openLog(30), "open"),
      makeJob(root, userLog(30), "owed"),
      makeJob(root, terminalLog(0), "recent"),
    ]);
    const logs: string[] = [];
    await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, collect(logs));

    expect(await exists(archivePathOf(later))).toBe(true);
    expect(await exists(later)).toBe(false);
    expect(logs).toEqual([
      `isc: skipping proj/job-a: a final archive already exists at ${archive}`,
      `isc: archived ${archivePathOf(later)}`,
    ]);
    expect((await checkLiveJob(collision)).ok).toBe(true);
    expect(await readdir(collision)).toEqual(entriesBefore);
    expect(await readFile(join(collision, "events.jsonl"))).toEqual(eventsBefore);
    expect(await readFile(join(collision, "plan.md"))).toEqual(planBefore);
    expect(await readFile(archive)).toEqual(archiveBefore);
    for (const dir of ineligible) {
      expect(await exists(dir)).toBe(true);
      expect(await exists(archivePathOf(dir))).toBe(false);
    }
  });

  test("startup archives a quiet closed job still owed to agents, keeping its unread, and leaves the user's owed job live (CP-int-021)", async () => {
    const root = await newRoot();
    const agents = await makeJob(root, owedLog(20), "agents-owed");
    const user = await makeJob(root, userLog(20), "user-owed");
    const recent = await makeJob(root, owedLog(5), "agents-recent");
    const logs: string[] = [];
    await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 10 } }, collect(logs));

    expect(logs).toEqual([`isc: archived ${archivePathOf(agents)}`]);
    expect(await exists(agents)).toBe(false);
    const archived = (await readArchive(agents)).state;
    expect(archived.closed).toBe(true);
    expect(unreadFor(archived, archived.bySession.get("ses_b")!).map((m) => m.seq)).toEqual([4]); // B's unread is kept
    for (const dir of [user, recent]) {
      expect((await checkLiveJob(dir)).ok).toBe(true);
      expect(await exists(archivePathOf(dir))).toBe(false);
    }
  });

  test("a restored closed job still owed to agents is not archived again while its archive remains", async () => {
    const root = await newRoot();
    const dir = await makeJob(root, owedLog(20), "agents-owed");
    const archive = await archiveJob(dir, 10, noop);
    const before = await readFile(archive);
    await restoreJob(dir, noop);
    const logs: string[] = [];
    await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 10 } }, collect(logs));
    expect(logs).toEqual([`isc: skipping proj/agents-owed: a final archive already exists at ${archive}`]);
    expect((await checkLiveJob(dir)).ok).toBe(true);
    expect(await readFile(archive)).toEqual(before);
  });

  test("an owed session's notice: present while the closed job is live, gone once it archives, back with its unread after restore", async () => {
    resetCache();
    const root = await newRoot();
    const dir = await makeJob(root, owedLog(20), "agents-owed");
    const unreadOf = async () => (await scanRoot(root, "ses_b", noop)).map((j) => [j.canonical, j.unread.map((m) => m.seq)]);
    expect(await unreadOf()).toEqual([["proj/agents-owed", [4]]]);
    await initializationArchivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 10 } }, noop);
    expect(await exists(dir)).toBe(false);
    expect(await unreadOf()).toEqual([]);
    await restoreJob(dir, noop);
    expect(await unreadOf()).toEqual([["proj/agents-owed", [4]]]);
  });
});

describe("one shared pass per root (§10.4)", () => {
  const cfgOf = (root: string, minDormantDays = 1) => ({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays } });
  const tick = () => new Promise<void>((r) => setTimeout(r, 25));
  // Holds each archiveJob call at its own gate, in call order, then runs the real transition.
  const gated = () => {
    const original = archiveModule.archiveJob;
    const calls: string[] = [], gates: (() => void)[] = [];
    const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (...a: Parameters<typeof original>) => {
      const held = new Promise<void>((r) => { gates.push(r); });
      calls.push(a[0]);
      await held;
      return original(...a);
    });
    return {
      calls,
      reached: async (n: number) => { for (let i = 0; i < 200 && calls.length < n; i++) await tick(); return calls.length; },
      release: (i: number) => gates[i]!(),
      releaseAll: () => { for (const g of gates) g(); },
      restore: () => spy.mockRestore(),
    };
  };
  const settledFlag = (p: Promise<unknown>) => { const s = { done: false }; void p.then(() => { s.done = true; }); return s; };

  test("a pass started while another of the same root runs is that pass: each job archived once, the second caller says it waits and returns when it ends", async () => {
    const root = await newRoot(), a = await makeJob(root, terminalLog(20), "job-a"), b = await makeJob(root, terminalLog(10), "job-b");
    const g = gated(), log1: string[] = [], log2: string[] = [];
    try {
      const p1 = initializationArchivePass(cfgOf(root), collect(log1));
      expect(await g.reached(1)).toBe(1);
      // The same root, spelled with a trailing separator.
      const p2 = initializationArchivePass(cfgOf(`${root}${process.platform === "win32" ? "\\" : "/"}`), collect(log2));
      const second = settledFlag(p2);
      await tick(); await tick();
      expect(second.done).toBe(false);
      expect(g.calls).toHaveLength(1);
      g.release(0);
      expect(await g.reached(2)).toBe(2);
      expect(second.done).toBe(false);
      g.releaseAll();
      await Promise.all([p1, p2]);
    } finally { g.releaseAll(); g.restore(); }
    expect(g.calls).toEqual([a, b]);
    expect(log1).toEqual([`isc: archived ${archivePathOf(a)}`, `isc: archived ${archivePathOf(b)}`]);
    expect(log2).toEqual([`isc: an archive pass of ${await realpath(root)} is already running in this service; waiting for it`]);
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(false);
  });

  test("passes of different roots, or of one root under a different dormancy, do not wait for each other", async () => {
    const r1 = await newRoot(), r2 = await newRoot();
    const j1 = await makeJob(r1, terminalLog(20), "job-a"), j2 = await makeJob(r2, terminalLog(20), "job-a");
    const g = gated(), log1: string[] = [], log2: string[] = [], log3: string[] = [];
    try {
      const p1 = initializationArchivePass(cfgOf(r1), collect(log1));
      expect(await g.reached(1)).toBe(1);
      const p2 = initializationArchivePass(cfgOf(r2), collect(log2));
      const p3 = initializationArchivePass(cfgOf(r1, 2), collect(log3));
      // Each reached its own transition while the first was still held.
      expect(await g.reached(3)).toBe(3);
      expect([...g.calls].sort()).toEqual([j1, j1, j2].sort());
      // The first root's two passes are kept apart by the transition alone: release the first, then the other.
      g.release(0);
      g.release(g.calls.indexOf(j2));
      await Promise.all([p1, p2]);
      g.releaseAll();
      await p3;
    } finally { g.releaseAll(); g.restore(); }
    expect(log1).toEqual([`isc: archived ${archivePathOf(j1)}`]);
    expect(log2).toEqual([`isc: archived ${archivePathOf(j2)}`]);
    expect(log3).toEqual(["isc: skipping proj/job-a: already archived by a concurrent pass"]);
  });

  test("a call after the pass ended starts a new one", async () => {
    const root = await newRoot(), first = await makeJob(root, terminalLog(20), "job-a");
    const logs1: string[] = [], logs2: string[] = [];
    await initializationArchivePass(cfgOf(root), collect(logs1));
    expect(logs1).toEqual([`isc: archived ${archivePathOf(first)}`]);
    const later = await makeJob(root, terminalLog(10), "job-b");
    await initializationArchivePass(cfgOf(root), collect(logs2));
    expect(logs2).toEqual([`isc: archived ${archivePathOf(later)}`]);
  });

  // The host evaluates a fresh copy of ISC's modules for each location; the passes are shared through the process.
  const passSlot = () => (globalThis as unknown as Record<symbol, Map<string, Promise<void>>>)[Symbol.for("intersession-coordination.archive-passes.v1")]!;

  test("a pass another copy of ISC's modules runs under the same key is joined; one under 1.2.2's rule is not", async () => {
    const root = await newRoot(), job = await makeJob(root, terminalLog(20), "job-a"), cfg = cfgOf(root);
    const key = await archivePassKey(cfg);
    expect(key).toBe(`${await realpath(root)}\n1\n${ARCHIVE_RULE}`);
    let finish!: () => void;
    const foreign = new Promise<void>((r) => { finish = r; });
    await initializationArchivePass(cfgOf(await newRoot()), () => {}); // the slot exists once any pass has started
    const slot = passSlot();
    const logs1: string[] = [], logs2: string[] = [];
    slot.set(key, foreign);
    try {
      const joined = initializationArchivePass(cfg, collect(logs1));
      const state = settledFlag(joined);
      await tick(); await tick();
      expect(state.done).toBe(false);
      expect(logs1).toEqual([`isc: an archive pass of ${await realpath(root)} is already running in this service; waiting for it`]);
      finish();
      await joined;
      // The other copy's pass did the work (here, none): this call ran no pass of its own.
      expect(await exists(job)).toBe(true);
      slot.delete(key);
      // ISC 1.2.2's rule tag: a 1.3.0 activation after a hot reload must not join a pass of the earlier rule.
      slot.set(key.replace(`\n${ARCHIVE_RULE}`, "\nterminal-dormant"), new Promise<void>(() => {}));
      await initializationArchivePass(cfg, collect(logs2));
      expect(logs2).toEqual([`isc: archived ${archivePathOf(job)}`]);
    } finally { finish(); slot.delete(key); slot.delete(key.replace(`\n${ARCHIVE_RULE}`, "\nterminal-dormant")); }
    expect(await exists(job)).toBe(false);
  });

  test("a root named through a link, or in other letter case where the filesystem ignores case, is the same root", async () => {
    const root = await newRoot(), job = await makeJob(root, terminalLog(20), "job-a");
    const link = `${root}-link`;
    await symlink(root, link, process.platform === "win32" ? "junction" : "dir");
    const g = gated(), log1: string[] = [], log2: string[] = [], log3: string[] = [];
    try {
      const p1 = initializationArchivePass(cfgOf(root), collect(log1));
      expect(await g.reached(1)).toBe(1);
      const p2 = initializationArchivePass(cfgOf(link), collect(log2));
      const p3 = process.platform === "win32" ? initializationArchivePass(cfgOf(root.toUpperCase()), collect(log3)) : Promise.resolve();
      await tick(); await tick();
      expect(g.calls).toHaveLength(1);
      g.releaseAll();
      await Promise.all([p1, p2, p3]);
    } finally { g.releaseAll(); g.restore(); await unlink(link).catch(() => rmdir(link)); }
    const waiting = `isc: an archive pass of ${await realpath(root)} is already running in this service; waiting for it`;
    expect(log1).toEqual([`isc: archived ${archivePathOf(job)}`]);
    expect(log2).toEqual([waiting]);
    expect(log3).toEqual(process.platform === "win32" ? [waiting] : []);
  });

  test("two copies of ISC's modules in one process, as two locations load them, run one pass: each job archived once, nothing skipped", async () => {
    const root = await newRoot();
    const jobs = await Promise.all(Array.from({ length: 12 }, (_, i) => makeJob(root, terminalLog(10 + i), `job-${String(i).padStart(2, "0")}`)));
    const out = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "../helpers/archive-instances-worker.ts"), root],
        { cwd: join(import.meta.dir, "../.."), windowsHide: true, timeout: 60_000, maxBuffer: 4 << 20 },
        (err, stdout, stderr) => resolve({ code: err ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }));
    });
    if (out.code !== 0) throw new Error(`archive-instances-worker failed: ${out.stderr}${out.stdout}`);
    const facts = JSON.parse(out.stdout.trim().split(/\r?\n/).at(-1)!) as { distinct: boolean; logs1: string[]; logs2: string[] };
    expect(facts.distinct).toBe(true);
    const lines = [...facts.logs1, ...facts.logs2];
    expect(lines.filter((l) => l.startsWith("isc: archived "))).toHaveLength(12);
    expect(lines.filter((l) => l.endsWith("is already running in this service; waiting for it"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("already archived by a concurrent pass") || l.includes("archive pass stopped"))).toEqual([]);
    for (const dir of jobs) {
      expect(await exists(dir)).toBe(false);
      expect(await exists(archivePathOf(dir))).toBe(true);
    }
  }, 90_000);
});

describe("U-9 positive acquisition absence", () => {
  test("U-9 confirmed-absent job is NOT_FOUND with exact details and no callback (R-4)", async () => {
    const root = await newRoot(), dir = await makeJob(root, terminalLog(5));
    await rm(dir, { recursive: true, force: true });
    let entered = false;
    const err = await withJobLock(dir, noop, async () => { entered = true; }).catch((e) => e);
    expect(err).toBeInstanceOf(IscError); expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toContain(dir); expect(err.details).toEqual({ job: dir });
    expect(entered).toBe(false); expect(await exists(dir)).toBe(false);
  });
  test("U-9 ENOTDIR in an ancestor also confirms the directory cannot resolve", async () => {
    const root = await newRoot(); await writeFile(join(root, "proj"), "not a directory");
    const dir = join(root, "proj", "job-a");
    const err = await withJobLock(dir, noop, async () => {}).catch((e) => e);
    expect(err.code).toBe("NOT_FOUND"); expect(err.details).toEqual({ job: dir });
  });
  test("U-9 a regular file at the job path stats PRESENT and therefore stays INTERNAL", async () => {
    const root = await newRoot(); await mkdir(join(root, "proj"));
    const dir = join(root, "proj", "job-a"); await writeFile(dir, "not a directory");
    const err = await withJobLock(dir, noop, async () => {}).catch((e) => e);
    expect(err.code).toBe("INTERNAL"); expect(err.message).toContain("append-lock acquisition failed");
  });
});

// Process-wide filesystem module mocks are confined to this child, never the suite's process.
const WORKER = join(import.meta.dir, "..", "helpers", "archive-race-worker.ts");
const OWNER_MARK = "isc archive-race-worker: parent-owned scratch\n";
type Facts = Record<string, any>;
async function seedWorker(order = false) {
  const scratch = await mkdtemp(join(tmpdir(), "isc-race-")); roots.push(scratch);
  await writeFile(join(scratch, "OWNER"), OWNER_MARK);
  const root = join(scratch, "root"), log = terminalLog(5);
  const dirA = await makeJob(root, log, "job-a");
  const dirB = order ? "" : await makeJob(root, log, "job-b");
  let late = "";
  if (order) {
    await mkdir(join(dirA, "sub")); await writeFile(join(dirA, "sub", "note.md"), "# note\n");
    await writeFile(join(dirA, CLAIM), "2147483647\n");
    // A really breaks an earlier dead instance; the late residue names that instance.
    const lock = join(dirA, ".lock"); await writeFile(lock, "2147483647\n");
    const old = new Date(Date.now() - 120_000); await utimes(lock, old, old);
    late = `.lock.isc-tmp-break-2147483647-${(await stat(lock, { bigint: true })).mtimeNs / 1_000_000_000n}`;
  }
  return { scratch, root, log, dirA, dirB, late };
}
async function runWorker(mode: string, scratch: string, ...extra: string[]): Promise<Facts> {
  const child = await new Promise<{ code: number; stdout: string; stderr: string; killed: boolean }>((resolve) => {
    execFile(process.execPath, ["--no-env-file", "run", WORKER, mode, scratch, ...extra],
      { cwd: join(import.meta.dir, "../.."), windowsHide: true, timeout: 45_000, maxBuffer: 4 << 20 },
      (err, stdout, stderr) => resolve({ code: err ? Number((err as unknown as { code?: number }).code ?? 1) : 0,
        stdout: String(stdout), stderr: String(stderr), killed: Boolean((err as { killed?: boolean } | null)?.killed) }));
  });
  let facts: Facts = {};
  try { facts = JSON.parse(await readFile(join(scratch, "result.json"), "utf8")); } catch { /* fail below */ }
  if (child.killed || child.code !== 0 || facts.ok !== true || facts.faults?.length) {
    throw new Error(`archive worker ${mode} failed: ${JSON.stringify(facts)}\n${child.stderr}${child.stdout}`);
  }
  return facts;
}
async function expectFaithful(dir: string, log: string, nested = false) {
  const out = await newRoot(), id = "job-a";
  expect((await tar(["-xzf", archivePathOf(dir), "-C", out])).code).toBe(0);
  const extracted = join(out, id);
  expect(await readFile(join(extracted, "events.jsonl"), "utf8")).toBe(log);
  expect(await readFile(join(extracted, "plan.md"), "utf8")).toBe("# plan\n");
  if (nested) expect(await readFile(join(extracted, "sub", "note.md"), "utf8")).toBe("# note\n");
  expect(await exists(join(extracted, CLAIM))).toBe(false);
  expect((await listMembers(archivePathOf(dir))).some((n) => n.endsWith("/.lock"))).toBe(false);
}
function expectLockLast(f: Facts) {
  const s = f.state;
  if (s.eventsAtLockRemoval || s.appendOpens || s.calledBack || s.legacyRecursiveRm) {
    console.error("U-10 observed countercase", JSON.stringify(f));
  }
  expect(s.eventsAtLockRemoval).toBe(false); // functional R-6 discriminator, not just call shape
  expect(s.appendOpens).toBe(0); expect(s.calledBack).toBe(false);
  expect(s.legacyRecursiveRm).toBe(false); expect(s.published).toBe(true); expect(s.holdTimedOut).toBe(false);
  expect(f.final.eventsExists).toBe(false);
}
describe("U-9/U-10 instrumented real-filesystem schedules", () => {
  test("U-9 two passes reach acquisition after precheck; loser skips both archived jobs (R-4)", async () => {
    const { scratch, root, log, dirA, dirB } = await seedWorker();
    const f = await runWorker("race", scratch);
    expect(f.gate.map((g: Facts) => g.outcome)).toEqual(["ok", "ENOENT"]);
    expect(f.gate[1].frames.some((s: string) => s.includes("store.ts"))).toBe(true);
    expect(f.atGate).toMatchObject({ jobA: true, finalA: false, lockA: false });
    expect(f.atGate.archive.filter((n: string) => n.includes(".isc-tmp-archive-"))).toHaveLength(2);
    expect(f.afterFirst).toMatchObject({ jobA: false, jobB: false, finalA: true, finalB: true, lockA: false });
    expect(f.logs.p1).toEqual([`isc: archived ${archivePathOf(dirA)}`, `isc: archived ${archivePathOf(dirB)}`]);
    expect(f.logs.p2).toEqual(["isc: skipping proj/job-a: already archived by a concurrent pass", "isc: skipping proj/job-b: already archived by a concurrent pass"]);
    expect([f.status1, f.status2]).toEqual(["fulfilled", "fulfilled"]); expect(f.faults).toEqual([]);
    expect(await readdir(join(root, "proj"))).toEqual(["_archive"]);
    // Directory enumeration order is not part of the archive contract.
    expect((await readdir(join(root, "proj", "_archive"))).sort()).toEqual(["job-a.tar.gz", "job-b.tar.gz"]);
    await expectFaithful(dirA, log);
    // The second archive has its own top-level member name.
    const out = await newRoot(); expect((await tar(["-xzf", archivePathOf(dirB), "-C", out])).code).toBe(0);
    expect(await readFile(join(out, "job-b", "events.jsonl"), "utf8")).toBe(log);
  }, 60_000);
  test("U-9 disappearance after precheck WITHOUT a final archive stops the batch", async () => {
    const { scratch, root, dirA, dirB } = await seedWorker(), f = await runWorker("vanish-no-archive", scratch);
    expect(f.gate.map((g: Facts) => g.outcome)).toEqual(["ENOENT"]);
    expect(f.afterVanish).toMatchObject({ jobA: false, finalA: false, jobB: true });
    expect(f.logs.p1).toHaveLength(1); expect(f.logs.p1[0]).toContain(`archive pass stopped at ${dirA}: no live job`);
    expect(await exists(dirB)).toBe(true); expect(await exists(archivePathOf(dirA))).toBe(false); expect(await exists(archivePathOf(dirB))).toBe(false);
    expect(await readdir(join(root, "proj", "_archive"))).toEqual([]);
  }, 60_000);
  for (const code of ["EACCES", "EPERM"]) test(`U-9 ${code} with present directory and final archive stays INTERNAL, never skipped`, async () => {
    const { scratch, root, dirA, dirB } = await seedWorker(), f = await runWorker("open-denied", scratch, code);
    expect(f.gate.map((g: Facts) => g.outcome)).toEqual([code]); expect(f.atGate).toMatchObject({ jobA: true, finalA: true });
    expect(f.logs.p1).toHaveLength(1); expect(f.logs.p1[0]).toContain(`archive pass stopped at ${dirA}: append-lock acquisition failed`);
    expect(f.logs.p1[0]).toContain(code); expect(await exists(dirA)).toBe(true); expect(await exists(dirB)).toBe(true);
    expect(await exists(archivePathOf(dirB))).toBe(false);
    expect(await readdir(join(root, "proj", "_archive"))).toEqual(["job-a.tar.gz"]);
  }, 60_000);
  for (const mode of ["ownership-lost", "repair-missing", "rmdir-success", "late-claim-residue"]) test(`U-10 ${mode}: successful earlier removals permit no append or recreated log (R-6)`, async () => {
    const { scratch, log, dirA, late } = await seedWorker(true), f = await runWorker(mode, scratch, late);
    expectLockLast(f);
    if (mode === "late-claim-residue") {
      expect(f.state.launched).toBe(false); expect(f.archiver.outcome).toBe("INTERNAL"); expect(f.final.entries).toEqual([late]);
    } else {
      expect(f.state.created).toBe(true); expect(f.state.eventsAtCreate).toBe(false);
      expect(f.contenderOutcome).toBe(mode === "ownership-lost" ? "LOCKED" : "INTERNAL");
      expect(f.archiver.outcome).toBe(mode === "rmdir-success" ? "SUCCESS" : "INTERNAL");
      if (mode === "rmdir-success") expect(f.final.entries).toBeNull();
      else {
        expect(f.state).toMatchObject({ parked: true, ownershipPassed: mode === "repair-missing", aRemovedBLock: true });
        expect(f.final.entries).toEqual([]); expect((await checkLiveJob(dirA)).ok).toBe(false);
      }
    }
    await expectFaithful(dirA, log, true);
  }, 60_000);
  test("U-10 earlier removal failure preserves both paths and permits a later append to the retained log", async () => {
    const { scratch, log, dirA } = await seedWorker(true), f = await runWorker("remove-entry-error", scratch);
    expect(f.state.legacyRecursiveRm).toBe(false); expect(f.archiver.outcome).toBe("INTERNAL");
    expect(f.archiver.message).toMatch(/published.*could not be removed/); expect(f.final.eventsExists).toBe(true);
    expect(f.final.entries).toContain("events.jsonl"); expect(f.final.entries).not.toContain(".lock");
    expect(f.contenderOutcome).toBe("SUCCESS"); expect(f.state.calledBack).toBe(true); expect(f.state.appendOpens).toBe(1);
    expect(f.finalEvents.startsWith(log)).toBe(true);
    const appended = f.finalEvents.slice(log.length).trim().split("\n"); expect(appended).toHaveLength(1);
    expect(JSON.parse(appended[0])).toMatchObject({ seq: 7, kind: "leave" }); await expectFaithful(dirA, log, true);
  }, 60_000);
});
