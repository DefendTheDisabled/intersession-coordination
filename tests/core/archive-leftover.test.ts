/**
 * An archived job's leftover folder (§10.2 step 5). A transition that published a job's archive but could not finish
 * removing its folder, because another actor reached into it, leaves the folder without its log. A later pass or batch
 * finishes the removal when the folder holds nothing but ISC's own lock files of processes that are gone, and otherwise
 * keeps it and says why; a job that turns into such a folder after a batch selected it is skipped, never a stop.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as archiveModule from "../../src/core/archive.js";
import { archiveJob, clearLeftover, restoreJob } from "../../src/core/archive.js";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { archivePathOf, checkLiveJob } from "../../src/core/paths.js";
import { isPositivelyDead } from "../../src/core/store.js";
import { archivePass } from "../../src/plugin/startup.js";

const CLI = join(import.meta.dir, "../../src/cli/isc.ts");
const LEFTOVER_CLI = join(import.meta.dir, "../helpers/archive-leftover-cli.ts");
const A = "Writer-Primary@proj:ses_a", B = "Worker-Next@proj:ses_b", T = "2026-10-01T00:00:00.000-05:00";
const LOG = [
  { seq: 1, kind: "job_open", by: A, title: "leftover" },
  { seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 },
  { seq: 3, kind: "join", by: B, groups: ["main"], start_at: 1 },
  { seq: 4, kind: "message", by: A, group: "main", tag: "NOTE", body: "done" },
  { seq: 5, kind: "read", by: B, through: 4 },
  { seq: 6, kind: "job_close", by: A, note: "done" },
].map((e) => JSON.stringify({ ...e, ts: T }) + "\n").join("");

const roots: string[] = [];
afterAll(async () => { for (const r of roots) await rm(r, { recursive: true, force: true }); });
const quiet = () => {};
async function job(root: string, id: string): Promise<string> {
  const dir = join(root, "proj", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), LOG);
  await writeFile(join(dir, "plan.md"), "## plan\n");
  return dir;
}
/** A root with j01 archived but its folder left behind, holding `entries`, and j02 still to archive. */
async function withLeftover(entries: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "isc-leftover-"));
  roots.push(root);
  const j01 = await job(root, "j01");
  await archiveJob(j01, 1, quiet);
  await mkdir(j01);
  // Written a minute ago: §7.1 never breaks a lock younger than 30 seconds.
  const before = new Date(Date.now() - 60_000);
  for (const [name, text] of Object.entries(entries)) { await writeFile(join(j01, name), text); await utimes(join(j01, name), before, before); }
  const j02 = await job(root, "j02");
  return { root, j01, j02 };
}
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  await new Promise((resolve) => c.on("close", resolve));
  if (!c.pid || !isPositivelyDead(c.pid)) throw new Error("no exited process to name");
  return c.pid;
}
const pass = async (root: string) => {
  const lines: string[] = [];
  await archivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, (m) => void lines.push(m));
  return lines;
};
async function cli(program: string, root: string, args: string[], env: Record<string, string> = {}) {
  const c = spawn(process.execPath, ["--no-env-file", "run", program, "--root", root, ...args], {
    cwd: root, windowsHide: true,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? tmpdir(), XDG_CONFIG_HOME: join(root, "xdg"), ...env },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (b) => { stdout += b; }); c.stderr.on("data", (b) => { stderr += b; });
  const code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
  return { code, stdout, stderr };
}
const removedLine = (j01: string) => `isc: removed the leftover folder ${j01} of archived job proj/j01; its archive is ${archivePathOf(j01)}`;
const exists = async (p: string) => existsSync(p);
const rmdirSafe = (p: string) => rm(p, { recursive: false, force: true }).catch(() => import("node:fs/promises").then((f) => f.rmdir(p)));

describe("an archived job's leftover folder", () => {
  test("a later pass removes an empty leftover folder and archives the rest; the job can then be restored", async () => {
    const { root, j01, j02 } = await withLeftover();
    const lines = await pass(root);
    expect(lines).toEqual([removedLine(j01), `isc: archived ${archivePathOf(j02)}`]);
    expect(await exists(j01)).toBe(false);
    await restoreJob(j01, quiet);
    expect((await checkLiveJob(j01)).ok).toBe(true);
  });

  test("a lock whose process is gone is removed with the folder", async () => {
    const dead = await deadPid();
    const { root, j01 } = await withLeftover({ ".lock": `${dead}\n` });
    const lines = await pass(root);
    expect(lines[0]).toBe(removedLine(j01));
    expect(await exists(j01)).toBe(false);
  });

  test("a lock whose process is gone but which was written in the last 30 seconds keeps the folder for a later pass", async () => {
    const dead = await deadPid();
    const { root, j01 } = await withLeftover();
    await writeFile(join(j01, ".lock"), `${dead}\n`);
    const lines = await pass(root);
    expect(lines[0]).toBe(`isc: skipping proj/j01: kept the leftover folder ${j01} of its archive ${archivePathOf(j01)}: its .lock was written less than 30 seconds ago`);
    expect(await readdir(j01)).toEqual([".lock"]);
  });

  test("the lock is removed only while it is the file examined, naming a process still gone, in the folder examined", async () => {
    // Its owner seen gone at examination, then answering again under the claim (a reused process number).
    const dead = await deadPid();
    const a = await withLeftover({ ".lock": `${dead}\n` });
    const realKill = process.kill;
    let asked = 0;
    const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === dead) { asked++; if (asked === 1) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); return true; }
      return realKill(pid, signal);
    }) as typeof process.kill);
    let lines: string[];
    try { lines = await pass(a.root); } finally { kill.mockRestore(); }
    expect(lines[0]).toBe(`isc: skipping proj/j01: kept the leftover folder ${a.j01} of its archive ${archivePathOf(a.j01)}: its .lock names pid ${dead}, which is not shown to be gone`);
    expect(await readdir(a.j01)).toEqual([".lock"]);

    // The lock replaced by another file between examination and the claim.
    const b = await withLeftover({ ".lock": `${dead}\n` });
    const realOpen = fsp.open;
    const swap = spyOn(fsp, "open").mockImplementation((async (path: Parameters<typeof fsp.open>[0], ...rest: unknown[]) => {
      if (String(path).startsWith(join(b.j01, ".lock.isc-tmp-break-"))) {
        await rm(join(b.j01, ".lock"));
        await writeFile(join(b.j01, ".lock"), `${dead}\n`);
        const old = new Date(Date.now() - 60_000);
        await utimes(join(b.j01, ".lock"), old, old);
      }
      return (realOpen as (...x: unknown[]) => ReturnType<typeof fsp.open>)(path, ...rest);
    }) as typeof fsp.open);
    try { lines = await pass(b.root); } finally { swap.mockRestore(); }
    expect(lines[0]).toBe(`isc: skipping proj/j01: kept the leftover folder ${b.j01} of its archive ${archivePathOf(b.j01)}: its lock changed while ISC removed it`);
    expect(await readdir(b.j01)).toEqual([".lock"]);

    // The folder replaced at the job's name, as a restore can, between examination and the removal.
    const c = await withLeftover({ ".lock": `${dead}\n` });
    const realRead = fsp.readFile;
    let moved = false;
    const replace = spyOn(fsp, "readFile").mockImplementation((async (path: Parameters<typeof fsp.readFile>[0], ...rest: unknown[]) => {
      const out = await (realRead as (...x: unknown[]) => Promise<unknown>)(path, ...rest);
      if (!moved && String(path) === join(c.j01, ".lock")) {
        moved = true;
        await fsp.rename(c.j01, `${c.j01}-moved`);
        await mkdir(c.j01);
        await writeFile(join(c.j01, "events.jsonl"), "restored\n");
      }
      return out;
    }) as typeof fsp.readFile);
    try { lines = await pass(c.root); } finally { replace.mockRestore(); }
    expect(moved).toBe(true);
    expect(lines[0]).toBe(`isc: skipping proj/j01: kept the leftover folder ${c.j01} of its archive ${archivePathOf(c.j01)}: the folder changed while ISC examined it`);
    expect(await readdir(c.j01)).toEqual(["events.jsonl"]);
    expect(await readdir(`${c.j01}-moved`)).toEqual([".lock"]);
  });

  test("isc archive --check previews the 30-second floor as a run applies it", async () => {
    const dead = await deadPid();
    const young = await withLeftover();
    await writeFile(join(young.j01, ".lock"), `${dead}\n`);
    const y = await cli(CLI, young.root, ["archive", "--check"]);
    expect(y.stdout).toContain(`proj/j01: ineligible - ${young.j01} is the leftover folder of its archive ${archivePathOf(young.j01)}, and a run keeps it: its .lock was written less than 30 seconds ago`);
    const yRun = await cli(CLI, young.root, ["archive"]);
    expect(yRun.stderr).toContain("its .lock was written less than 30 seconds ago");
    expect(await exists(young.j01)).toBe(true);
    const old = await withLeftover({ ".lock": `${dead}\n` });
    const o = await cli(CLI, old.root, ["archive", "--check"]);
    expect(o.stdout).toContain(`proj/j01: ineligible - ${old.j01} is the leftover folder of its archive ${archivePathOf(old.j01)}; a run removes it`);
    expect((await cli(CLI, old.root, ["archive"])).stderr).toContain(removedLine(old.j01));
    expect(await exists(old.j01)).toBe(false);
  });

  test("a break claim keeps the folder, even one whose claimant is gone: it is the breaking actor's to remove", async () => {
    const dead = await deadPid(), claim = `.lock.isc-tmp-break-${dead}-1700000000`;
    const { root, j01, j02 } = await withLeftover({ ".lock": `${dead}\n`, [claim]: `${dead}\n` });
    const lines = await pass(root);
    expect(lines).toEqual([
      `isc: skipping proj/j01: kept the leftover folder ${j01} of its archive ${archivePathOf(j01)}: it holds the break claim ${claim}, which only the actor breaking its lock, or one person recovering it, may remove`,
      `isc: archived ${archivePathOf(j02)}`,
    ]);
    expect((await readdir(j01)).sort()).toEqual([".lock", claim].sort());
  });

  test("a link or junction at the job's name is never a leftover: the folder it leads to is left as it is", async () => {
    const dead = await deadPid();
    const { root, j01 } = await withLeftover();
    await rmdirSafe(j01);
    const target = await mkdtemp(join(tmpdir(), "isc-leftover-target-"));
    roots.push(target);
    await writeFile(join(target, ".lock"), `${dead}\n`);
    await symlink(target, j01, process.platform === "win32" ? "junction" : "dir");
    try {
      expect(await clearLeftover(j01)).toBeNull();
      const named = await cli(CLI, root, ["archive", "--job", "proj/j01"]);
      expect(named.code).not.toBe(0);
      const lines = await pass(root);
      expect(lines.filter((l) => l.includes("leftover folder"))).toEqual([]);
      expect(await readdir(target)).toEqual([".lock"]);
    } finally { await unlink(j01).catch(() => rmdirSafe(j01)); }
  });

  test("a removal that fails stays with that job: the pass reports it and archives the rest", async () => {
    const dead = await deadPid();
    const { root, j01, j02 } = await withLeftover({ ".lock": `${dead}\n` });
    // The OS refuses to delete the lock, as another account's or an antivirus hold can.
    const realRm = fsp.rm;
    const refuse = spyOn(fsp, "rm").mockImplementation(async (path: Parameters<typeof fsp.rm>[0], options?: Parameters<typeof fsp.rm>[1]) => {
      if (String(path) === join(j01, ".lock")) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return realRm(path, options);
    });
    let lines: string[];
    try { lines = await pass(root); } finally { refuse.mockRestore(); }
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith(`isc: skipping proj/j01: kept the leftover folder ${j01} of its archive ${archivePathOf(j01)}: `);
    expect(lines[1]).toBe(`isc: archived ${archivePathOf(j02)}`);
    expect(await exists(j01)).toBe(true);
  });

  test("a lock naming a running process keeps the folder, named with why, and the pass goes on", async () => {
    const { root, j01, j02 } = await withLeftover({ ".lock": `${process.pid}\n` });
    const lines = await pass(root);
    expect(lines).toEqual([
      `isc: skipping proj/j01: kept the leftover folder ${j01} of its archive ${archivePathOf(j01)}: its .lock names pid ${process.pid}, which is not shown to be gone`,
      `isc: archived ${archivePathOf(j02)}`,
    ]);
    expect(await readdir(j01)).toEqual([".lock"]);
  });

  test("anything but ISC's lock files keeps the folder", async () => {
    const { root, j01 } = await withLeftover({ "notes.txt": "mine" });
    const lines = await pass(root);
    expect(lines[0]).toContain(`kept the leftover folder ${j01} of its archive ${archivePathOf(j01)}: it holds notes.txt, which is not one of ISC's lock files`);
    expect(await readdir(j01)).toEqual(["notes.txt"]);
  });

  test("a folder without its log and without a readable archive of the job is an ordinary invalid folder: skipped, nothing removed", async () => {
    const { root, j01 } = await withLeftover();
    await writeFile(archivePathOf(j01), "not an archive");
    const other = join(root, "proj", "j03");
    await mkdir(other);
    // A folder whose log is there, however damaged, is never a leftover, even beside a readable archive of it.
    const logged = await job(root, "j04");
    await archiveJob(logged, 1, quiet);
    await mkdir(logged);
    await writeFile(join(logged, "events.jsonl"), "not a log\n");
    expect(await clearLeftover(j01)).toBeNull();
    expect(await clearLeftover(other)).toBeNull();
    expect(await clearLeftover(logged)).toBeNull();
    const lines = await pass(root);
    expect(lines.filter((l) => l.startsWith("isc: skipping invalid job directory"))).toHaveLength(3);
    expect(lines.filter((l) => l.includes("leftover folder"))).toEqual([]);
    expect(await exists(j01)).toBe(true);
    expect(await exists(other)).toBe(true);
    expect(await readdir(logged)).toEqual(["events.jsonl"]);
  });

  test("a job that turns into a leftover between the pass's selection and its transition is finished and skipped, and the pass goes on", async () => {
    const root = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(root);
    const j01 = await job(root, "j01"), j02 = await job(root, "j02");
    const original = archiveModule.archiveJob;
    const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir: string, days: number, warn: (s: string) => void) => {
      if (dir !== j01) return original(dir, days, warn);
      await original(dir, days, warn); // another archiver publishes it and removes it, but leaves the folder
      await mkdir(dir);
      return original(dir, days, warn);
    });
    let lines: string[];
    try { lines = await pass(root); } finally { spy.mockRestore(); }
    expect(lines).toEqual([removedLine(j01), `isc: archived ${archivePathOf(j02)}`]);
    expect(lines.filter((l) => l.includes("archive pass stopped"))).toEqual([]);
  });

  test("an archive another process published after selection: the pass and the batch skip the job, keep it live and go on", async () => {
    const root = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(root);
    const j01 = await job(root, "j01"), j02 = await job(root, "j02");
    const original = archiveModule.archiveJob;
    const spy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir: string, days: number, warn: (s: string) => void) => {
      if (dir === j01) { await mkdir(join(root, "proj", "_archive"), { recursive: true }); await writeFile(archivePathOf(j01), "another process's archive"); }
      return original(dir, days, warn);
    });
    let lines: string[];
    try { lines = await pass(root); } finally { spy.mockRestore(); }
    expect(lines).toEqual([
      `isc: skipping proj/j01: an archive already exists at ${archivePathOf(j01)}; ISC never overwrites it`,
      `isc: archived ${archivePathOf(j02)}`,
    ]);
    expect((await checkLiveJob(j01)).ok).toBe(true);
    // An occupied name proves nothing about whose archive is there: even if the job's log is gone by the time the batch
    // handles it, and a readable archive of a job of that name is there, the folder is not cleaned up.
    const third = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(third);
    const m01 = await job(third, "j01");
    const donor = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(donor);
    const d01 = await job(donor, "j01");
    await archiveJob(d01, 1, quiet);
    const occupy = spyOn(archiveModule, "archiveJob").mockImplementation(async (dir: string, days: number, warn: (s: string) => void) => {
      if (dir !== m01) return original(dir, days, warn);
      await mkdir(join(third, "proj", "_archive"), { recursive: true });
      await Bun.write(archivePathOf(m01), Bun.file(archivePathOf(d01)));
      try { return await original(dir, days, warn); } finally {
        await rm(join(m01, "events.jsonl"), { force: true }); await rm(join(m01, "plan.md"), { force: true });
      }
    });
    let third_lines: string[];
    try { third_lines = await pass(third); } finally { occupy.mockRestore(); }
    expect(third_lines).toEqual([`isc: skipping proj/j01: an archive already exists at ${archivePathOf(m01)}; ISC never overwrites it`]);
    expect(await exists(m01)).toBe(true);
    const other = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(other);
    const k01 = await job(other, "j01"), k02 = await job(other, "j02");
    const r = await cli(LEFTOVER_CLI, other, ["archive"], { ISC_TEST_LEFTOVER: "j01", ISC_TEST_LEFTOVER_MODE: "published" });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`isc: skipping proj/j01: an archive already exists at ${archivePathOf(k01)}; ISC never overwrites it`);
    expect(r.stdout).toContain(`archived ${archivePathOf(k02)}`);
    expect((await checkLiveJob(k01)).ok).toBe(true);
  });

  test("an archive that appears at the name after the transition's first check is skipped the same way, the job kept live", async () => {
    const root = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(root);
    const j01 = await job(root, "j01"), j02 = await job(root, "j02");
    const realMkdir = fsp.mkdir;
    let occupied = false;
    // Just after the transition creates or finds `_archive` (step 2), another process publishes an archive of that name.
    const late = spyOn(fsp, "mkdir").mockImplementation((async (path: Parameters<typeof fsp.mkdir>[0], options?: Parameters<typeof fsp.mkdir>[1]) => {
      const made = await realMkdir(path, options as never);
      if (!occupied && String(path) === join(root, "proj", "_archive")) { occupied = true; await writeFile(archivePathOf(j01), "another process's archive"); }
      return made;
    }) as typeof fsp.mkdir);
    let lines: string[];
    try { lines = await pass(root); } finally { late.mockRestore(); }
    expect(occupied).toBe(true);
    expect(lines).toEqual([
      `isc: skipping proj/j01: an archive already exists at ${archivePathOf(j01)}; ISC never overwrites it`,
      `isc: archived ${archivePathOf(j02)}`,
    ]);
    expect((await checkLiveJob(j01)).ok).toBe(true);
  });

  test("isc archive: a batch finishes a leftover met after its selection and goes on; the job is archived once", async () => {
    const root = await mkdtemp(join(tmpdir(), "isc-leftover-"));
    roots.push(root);
    const j01 = await job(root, "j01"), j02 = await job(root, "j02");
    const r = await cli(LEFTOVER_CLI, root, ["archive"], { ISC_TEST_LEFTOVER: "j01" });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(removedLine(j01));
    expect(r.stdout).toContain(`archived ${archivePathOf(j02)}`);
    expect(await exists(j01)).toBe(false);
  });

  test("isc archive: a batch and a named run finish a leftover, and --check only says it would", async () => {
    const { root, j01 } = await withLeftover();
    const checked = await cli(CLI, root, ["archive", "--check"]);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain(`proj/j01: ineligible - ${j01} is the leftover folder of its archive ${archivePathOf(j01)}; a run removes it`);
    const named = await cli(CLI, root, ["archive", "--job", "proj/j01", "--check"]);
    expect(named.stdout).toContain(`a run removes it`);
    expect(await exists(j01)).toBe(true);
    const run = await cli(CLI, root, ["archive", "--job", "proj/j01"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`removed the leftover folder ${j01} of archived job proj/j01; its archive is ${archivePathOf(j01)}`);
    expect(await exists(j01)).toBe(false);
    const again = await withLeftover();
    const batch = await cli(CLI, again.root, ["archive"]);
    expect(batch.code).toBe(0);
    expect(batch.stderr).toContain(removedLine(again.j01));
    expect(await exists(again.j01)).toBe(false);
  });
});
