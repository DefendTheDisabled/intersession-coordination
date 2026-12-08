/**
 * A closed, quiet job is archived whatever agent sessions never read (CP-int-021, §10): through the CLI, with the
 * user's unread keeping a job live, the receipts that restart the quiet period, and the archive keeping every record.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivePathOf } from "../../src/core/paths.js";
import { replay, unreadFor } from "../../src/core/replay.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts");
const A = "Writer-Primary@demo:ses_a", B = "Worker-Next@demo:ses_b", C = "Reader-Primary@demo:ses_c", USER = "user@human:user";
const T = "2026-10-01T00:00:00.000-05:00";
const D = "\u2014"; // archive --check separates the job from its verdict with an em dash
type Rec = Record<string, unknown>;
/** A closed job, quiet since T: A posted two notes that B and C never read. */
const owed: Rec[] = [
  { seq: 1, kind: "job_open", by: A, title: "owed" },
  { seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 },
  { seq: 3, kind: "join", by: B, groups: ["main"], start_at: 1 },
  { seq: 4, kind: "join", by: C, groups: ["main"], start_at: 1 },
  { seq: 5, kind: "message", by: A, group: "main", tag: "NOTE", body: "please read" },
  { seq: 6, kind: "message", by: A, group: "main", tag: "NOTE", body: "and this" },
  { seq: 7, kind: "job_close", by: A },
];
const encode = (events: Rec[]) => events.map((e) => JSON.stringify({ ...e, ts: e.ts ?? T }) + "\n").join("");
/** The same job with the user's console membership left active by an interrupted post, joined before the notes. */
const withUser = (user: "owed" | "read" | "left"): Rec[] => [
  ...owed.slice(0, 4),
  { seq: 5, kind: "join", by: USER, groups: ["main"], start_at: 1 },
  { seq: 6, kind: "message", by: A, group: "main", tag: "NOTE", body: "please read" },
  ...(user === "read" ? [{ seq: 7, kind: "read", by: USER, through: 6 }] : []),
  ...(user === "left" ? [{ seq: 7, kind: "leave", by: USER }] : []),
  { seq: user === "owed" ? 7 : 8, kind: "job_close", by: A },
];

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ao-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function job(id: string, events: Rec[]): Promise<string> {
  const dir = join(root, "demo", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), encode(events));
  await writeFile(join(dir, "plan.md"), "## plan\n");
  return dir;
}
async function isc(args: string[]) {
  const c = childProcess.spawn(process.execPath, ["--no-env-file", "run", CLI, "--root", root, ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TZ: process.env.TZ, XDG_CONFIG_HOME: join(root, "xdg") },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (b) => { stdout += b; }); c.stderr.on("data", (b) => { stderr += b; });
  const code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
  return { code, stdout, stderr };
}
const check = async (id: string) => {
  const r = await isc(["archive", "--job", `demo/${id}`, "--check"]);
  expect(r.code).toBe(0);
  return r.stdout;
};
const gone = async (p: string) => (await stat(p).catch(() => null)) === null;

describe("a closed, quiet job owed only to agent sessions (CP-int-021)", () => {
  test("is archived; the archive keeps the unread, read commands point to it, and reopen brings it back unread", async () => {
    const dir = await job("j", owed);
    expect(await check("j")).toContain(`demo/j: eligible ${D} closed with 2 active participant(s) still owed and dormant for `);
    const r = await isc(["archive"]);
    expect(r.code).toBe(0); expect(r.stderr).toBe("");
    expect(r.stdout).toBe(`archived ${archivePathOf(dir)}\n`);
    expect(await gone(dir)).toBe(true);

    const read = await isc(["read", "--job", "demo/j", "--uuid", B]);
    expect(read.code).not.toBe(0);
    expect(read.stderr).toContain("isc view --job demo/j --archive");
    expect(read.stderr).toContain("isc reopen --job demo/j");
    const view = await isc(["view", "--job", "demo/j", "--archive"]);
    expect(view.code).toBe(0);
    expect(view.stdout).toContain("please read");
    expect(view.stdout).toContain("and this");
    expect((await isc(["status", "--archived"])).stdout).toContain("demo/j");

    const reopen = await isc(["reopen", "--job", "demo/j", "--uuid", A, "--reason", "B still needs it"]);
    expect(reopen.code).toBe(0);
    const state = replay(await readFile(join(dir, "events.jsonl"), "utf8"));
    expect(state.closed).toBe(false);
    for (const s of ["ses_b", "ses_c"]) expect(unreadFor(state, state.bySession.get(s)!).map((m) => m.seq)).toEqual([5, 6]);
  });

  test("the user's unread keeps it live; the user's empty unread or departure does not", async () => {
    await job("u-owed", withUser("owed"));
    const read = await job("u-read", withUser("read"));
    const left = await job("u-left", withUser("left"));
    expect(await check("u-owed")).toContain(`demo/u-owed: ineligible ${D} closed, but the user is still owed 1 message(s)`);
    expect(await check("u-read")).toContain(`demo/u-read: eligible ${D} closed with 2 active participant(s) still owed and dormant`);
    expect(await check("u-left")).toContain(`demo/u-left: eligible ${D} closed with 2 active participant(s) still owed and dormant`);

    const r = await isc(["archive"]);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean).sort()).toEqual([`archived ${archivePathOf(left)}`, `archived ${archivePathOf(read)}`].sort());
    expect(await gone(join(root, "demo", "u-owed"))).toBe(false);

    // The user can release it: clearing the interrupted membership is a record, so the quiet period starts again.
    expect((await isc(["leave", "--job", "demo/u-owed", "--as-user"])).code).toBe(0);
    expect(await check("u-owed")).toContain(`demo/u-owed: ineligible ${D} closed with 2 active participant(s) still owed, but dormant for only 0.00 `);
  });
});

describe("only an appended record restarts the quiet period (§5.4 Last activity)", () => {
  const cases: [string, string[], "eligible" | "ineligible"][] = [
    ["consuming read", ["read", "--uuid", C], "ineligible"],
    ["selective read", ["read", "--uuid", C, "--seq", "5-6"], "eligible"],
    ["read --no-advance", ["read", "--uuid", C, "--no-advance"], "eligible"],
    ["list", ["list", "--uuid", C, "--unread"], "eligible"],
    ["view", ["view"], "eligible"],
    ["advancing dismiss", ["dismiss", "--uuid", C, "--through", "6"], "ineligible"],
    ["leave", ["leave", "--uuid", C], "ineligible"],
  ];
  for (const [name, args, verdict] of cases) {
    test(`${name}: ${verdict}`, async () => {
      await job("r", owed);
      const [cmd, ...rest] = args as [string, ...string[]];
      const r = await isc([cmd, "--job", "demo/r", ...rest]);
      expect(r.code).toBe(0);
      const out = await check("r");
      if (verdict === "eligible") expect(out).toContain(`demo/r: eligible ${D} closed with 2 active participant(s) still owed and dormant`);
      else expect(out).toMatch(/demo\/r: ineligible \u2014 closed with [12] active participant\(s\) still owed, but dormant for only 0\.00 /);
    });
  }

  test("a no-op dismiss appends nothing", async () => {
    // C dismissed through 5 before the close, so its cursor is 5; dismissing through 5 again changes nothing.
    await job("r", [...owed.slice(0, 6), { seq: 7, kind: "dismiss", by: C, through: 5 }, { seq: 8, kind: "job_close", by: A }]);
    const r = await isc(["dismiss", "--job", "demo/r", "--uuid", C, "--through", "5"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("nothing appended");
    expect(await check("r")).toContain(`demo/r: eligible ${D} closed with 2 active participant(s) still owed and dormant`);
  });

  test("an already-departed leave appends nothing", async () => {
    await job("r", [...owed.slice(0, 6), { seq: 7, kind: "leave", by: C }, { seq: 8, kind: "job_close", by: A }]);
    const r = await isc(["leave", "--job", "demo/r", "--uuid", C]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("already departed; nothing appended");
    expect(await check("r")).toContain(`demo/r: eligible ${D} closed with 1 active participant(s) still owed and dormant`);
  });
});
