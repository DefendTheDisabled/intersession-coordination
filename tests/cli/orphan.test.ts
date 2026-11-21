/**
 * `watch` and `wait` stop when the process that started them exits, and only then.
 * Each command runs detached under a parent process (orphan-parent.ts), so killing the parent orphans it
 * the way an ended shell does; the controls keep the parent alive. The command's output and exit code
 * reach files that outlive the parent. Teardown ends a command through its own exit paths and awaits
 * its recorded exit; it signals a number only while that number still runs this test's command line.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";

const PKG = join(import.meta.dir, "../..");
const CLI = join(PKG, "src/cli/isc.ts"), PARENT = join(PKG, "tests/helpers/orphan-parent.ts");
const A = "A@demo:ses_a", B = "B@demo:ses_b";
const QUEUE = "global/host-queue-1";
let root: string, xdg: string;
type Child = { parent: ChildProcess; parentExit: Promise<void>; pid: number; sink: string };
let children: Child[] = [];

const env = () => ({ PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(), XDG_CONFIG_HOME: xdg });
const read = (file: string) => readFile(file, "utf8").catch(() => "");
const exitCode = async (c: Child) => /^exit (-?\d+)$/m.exec(await read(join(c.sink, "exit")))?.[1];
const ended = (c: Child, ms: number) => within(ms, async () => (await exitCode(c)) !== undefined);
async function within(ms: number, check: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await check()) return true;
  return check();
}
function run(args: string[]) {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-env-file", CLI, "--root", root, ...args], { env: env(), windowsHide: true });
    let stdout = "";
    child.stdout.on("data", (s) => { stdout += String(s); });
    child.on("error", reject); child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
  });
}
/** Start `args` detached under a fresh parent; resolves once the command itself has loaded. */
async function underParent(args: string[]): Promise<Child> {
  const sink = await mkdtemp(join(root, "sink-"));
  const parent = spawn(process.execPath, ["--no-env-file", PARENT, sink, CLI, "--root", root, ...args], { env: env(), windowsHide: true });
  const parentExit = new Promise<void>((r) => parent.once("exit", () => r()));
  const pid = await new Promise<number>((resolve, reject) => {
    let text = "";
    parent.stdout!.on("data", (s) => { text += String(s); if (text.includes("\n")) resolve(Number(text.trim())); });
    parent.once("error", reject);
    void parentExit.then(() => reject(new Error("the parent exited before reporting its child")));
  });
  const child = { parent, parentExit, pid, sink };
  children.push(child);
  // The command's own record: it loaded, as this PID, under this parent.
  expect(await within(5000, async () => (await read(join(sink, "exit"))).startsWith(`start ${pid} ${parent.pid}\n`))).toBe(true);
  return child;
}
async function killParent(c: Child) {
  if (c.parent.exitCode === null && c.parent.signalCode === null) c.parent.kill();
  await c.parentExit;
}
/** For a command that would not exit on its own: signal its number only while it runs this test's command line. */
async function stopIfOurs(c: Child) {
  const line = process.platform === "win32"
    ? spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${c.pid}").CommandLine`], { encoding: "utf8", windowsHide: true }).stdout ?? ""
    : await read(`/proc/${c.pid}/cmdline`);
  if (!line.includes(root) || !line.includes(CLI)) return;
  try { process.kill(c.pid); } catch {}
  await within(5000, () => { try { process.kill(c.pid, 0); return false; } catch { return true; } });
}
/** Writes until a `watch --new` shows a new event: proof that it is following. */
async function following(c: Child) {
  for (let i = 0; i < 10; i++) {
    expect((await run(["write", "--job", "demo/job", "--uuid", A, "--tag", "NOTE", "--", `marker ${i}`])).code).toBe(0);
    if (await within(1500, async () => (await read(join(c.sink, "stdout"))).includes(" message "))) return;
  }
  throw new Error("watch never showed a new event");
}
const events = async () => (await readFile(join(root, QUEUE, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as IscEvent);
const started = async (claim: number) => (await events()).some((e) => e.kind === "start" && e.claim === claim);
const released = async (claim: number) => (await events()).some((e) => e.kind === "release" && e.claim === claim);
const waiting = async (claim: number) => (await events()).some((e) => e.kind === "wait" && e.claim === claim);
async function queued() {
  expect((await run(["hold", "--job", QUEUE, "--uuid", A, "--class", "load", "--eta", "5", "--json", "holder"])).code).toBe(0);
  const held = await run(["hold", "--job", QUEUE, "--uuid", B, "--class", "load", "--eta", "5", "--json", "waiting claimant"]);
  expect(held.code).toBe(0);
  return JSON.parse(held.stdout).claim as number;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-orphan-")); xdg = join(root, "config");
  await mkdir(xdg);
  for (const dir of [join(root, "demo", "job"), join(root, QUEUE)]) {
    await mkdir(dir, { recursive: true });
    const log: IscEvent[] = [{ seq: 1, kind: "job_open", ts: nowTs(), by: A },
      ...[A, B].map((who, i) => ({ seq: i + 2, kind: "join" as const, ts: nowTs(), by: who, groups: ["main"], start_at: 1 }))];
    await writeFile(join(dir, "events.jsonl"), log.map((e) => serializeEvent(e) + "\n").join(""));
    await writeFile(join(dir, "plan.md"), "# Orphan fixture\n");
  }
});
afterEach(async () => {
  for (const c of children) await killParent(c);
  // Own exit paths: a released claim ends a wait; a job that leaves the live set ends a watch.
  await run(["release", "--job", QUEUE, "--uuid", B]);
  await rename(join(root, "demo", "job"), join(root, "demo", "moved")).catch(() => {});
  const stuck: Child[] = [];
  for (const c of children) if (!(await ended(c, 10_000))) stuck.push(c);
  for (const c of stuck) await stopIfOurs(c);
  children = [];
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  if (stuck.length) throw new Error(`commands did not exit on their own: ${stuck.map((c) => c.pid).join(", ")}`);
});

test("watch stops when the process that started it exits", async () => {
  const c = await underParent(["watch", "--job", "demo/job", "--new"]);
  await following(c);
  await killParent(c);
  expect(await ended(c, 5000)).toBe(true);
  expect(await exitCode(c)).toBe("0");
  expect(await read(join(c.sink, "stderr"))).toBe(`isc: watch stopped: the process that started it (PID ${c.parent.pid}) exited\n`);
}, 30_000);

test("control: watch keeps following while the process that started it lives", async () => {
  const c = await underParent(["watch", "--job", "demo/job", "--new"]);
  await following(c);
  await Bun.sleep(2500);
  expect(await exitCode(c)).toBeUndefined();
  await rename(join(root, "demo", "job"), join(root, "demo", "moved"));
  expect(await ended(c, 5000)).toBe(true);
  expect(await exitCode(c)).toBe("3"); // its ordinary end: the job is no longer live
}, 30_000);

test("an orphaned wait ends LOCKED without taking the turn", async () => {
  const claim = await queued();
  const c = await underParent(["wait", "--job", QUEUE, "--uuid", B, "--timeout", "1"]);
  expect(await within(5000, () => waiting(claim))).toBe(true);
  await killParent(c);
  expect((await run(["release", "--job", QUEUE, "--uuid", A])).code).toBe(0);
  expect(await ended(c, 8000)).toBe(true);
  expect(await exitCode(c)).toBe("4");
  expect(await read(join(c.sink, "stdout"))).toBe("");
  expect(await read(join(c.sink, "stderr"))).toStartWith(
    `isc: LOCKED: wait ended without a grant: the process that started it (PID ${c.parent.pid}) exited; claim host-queue-1#${claim} was `);
  expect(await started(claim)).toBe(false);
  expect(await released(claim)).toBe(false);
}, 30_000);

test("control: a wait whose starter lives takes its turn", async () => {
  const claim = await queued();
  const c = await underParent(["wait", "--job", QUEUE, "--uuid", B, "--timeout", "1"]);
  expect(await within(5000, () => waiting(claim))).toBe(true);
  expect((await run(["release", "--job", QUEUE, "--uuid", A])).code).toBe(0);
  expect(await ended(c, 8000)).toBe(true);
  expect(await exitCode(c)).toBe("0");
  expect(await read(join(c.sink, "stdout"))).toContain('"result":"granted"');
  expect(await started(claim)).toBe(true);
}, 30_000);
