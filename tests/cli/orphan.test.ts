/**
 * `watch` and `wait` stop when the process that started them exits, and only then.
 * Each command runs detached under a parent process, so killing the parent orphans it the way an
 * ended shell does; the control keeps the parent alive. Every process is stopped by its own PID.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";

const PKG = join(import.meta.dir, "../..");
const CLI = join(PKG, "src/cli/isc.ts"), PARENT = join(PKG, "tests/helpers/orphan-parent.ts");
const A = "A@demo:ses_a", B = "B@demo:ses_b";
const QUEUE = "global/host-queue-1";
let root: string, xdg: string;
const parents = new Set<ChildProcess>(), orphans = new Set<number>();
const env = () => ({ PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(), XDG_CONFIG_HOME: xdg });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };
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
/** Start `args` detached under a fresh parent; returns the parent and the command's PID. */
async function underParent(args: string[]) {
  const parent = spawn(process.execPath, ["--no-env-file", PARENT, CLI, "--root", root, ...args], { env: env(), windowsHide: true });
  parents.add(parent);
  const pid = await new Promise<number>((resolve, reject) => {
    let text = "";
    parent.stdout!.on("data", (s) => { text += String(s); if (text.includes("\n")) resolve(Number(text.trim())); });
    parent.on("error", reject);
  });
  orphans.add(pid);
  expect(await within(5000, () => alive(pid))).toBe(true);
  return { parent, pid };
}
async function killParent(parent: ChildProcess) {
  const exited = new Promise<void>((r) => parent.once("exit", () => r()));
  parent.kill(); await exited; parents.delete(parent);
}
const events = async () => (await readFile(join(root, QUEUE, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as IscEvent);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-orphan-")); xdg = join(root, "config");
  await mkdir(xdg);
  for (const [dir, by] of [[join(root, "demo", "job"), A], [join(root, QUEUE), A]] as const) {
    await mkdir(dir, { recursive: true });
    const log: IscEvent[] = [{ seq: 1, kind: "job_open", ts: nowTs(), by },
      ...[A, B].map((who, i) => ({ seq: i + 2, kind: "join" as const, ts: nowTs(), by: who, groups: ["main"], start_at: 1 }))];
    await writeFile(join(dir, "events.jsonl"), log.map((e) => serializeEvent(e) + "\n").join(""));
    await writeFile(join(dir, "plan.md"), "# Orphan fixture\n");
  }
});
afterEach(async () => {
  for (const parent of [...parents]) await killParent(parent);
  for (const pid of orphans) if (alive(pid)) { try { process.kill(pid); } catch {} }
  orphans.clear();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

test("watch stops when the process that started it exits", async () => {
  const { parent, pid } = await underParent(["watch", "--job", "demo/job", "--new"]);
  await killParent(parent);
  expect(await within(5000, () => !alive(pid))).toBe(true);
}, 20_000);

test("control: watch keeps following while the process that started it lives", async () => {
  const { pid } = await underParent(["watch", "--job", "demo/job", "--new"]);
  await Bun.sleep(2500);
  expect(alive(pid)).toBe(true);
}, 20_000);

async function queued() {
  expect((await run(["hold", "--job", QUEUE, "--uuid", A, "--class", "load", "--eta", "5", "--json", "holder"])).code).toBe(0);
  const held = await run(["hold", "--job", QUEUE, "--uuid", B, "--class", "load", "--eta", "5", "--json", "waiting claimant"]);
  expect(held.code).toBe(0);
  return JSON.parse(held.stdout).claim as number;
}
const started = async (claim: number) => (await events()).some((e) => e.kind === "start" && e.claim === claim);
const waiting = async (claim: number) => (await events()).some((e) => e.kind === "wait" && e.claim === claim);

test("an orphaned wait ends without taking the turn; the claim stays queued", async () => {
  const claim = await queued();
  const { parent, pid } = await underParent(["wait", "--job", QUEUE, "--uuid", B, "--timeout", "1"]);
  expect(await within(5000, () => waiting(claim))).toBe(true);
  await killParent(parent);
  expect((await run(["release", "--job", QUEUE, "--uuid", A])).code).toBe(0);
  expect(await within(6000, () => !alive(pid))).toBe(true);
  expect(await started(claim)).toBe(false);
  const open = (await events()).filter((e) => e.kind === "release" && e.claim === claim);
  expect(open).toEqual([]);
}, 30_000);

test("control: a wait whose starter lives takes its turn", async () => {
  const claim = await queued();
  const { pid } = await underParent(["wait", "--job", QUEUE, "--uuid", B, "--timeout", "1"]);
  expect(await within(5000, () => waiting(claim))).toBe(true);
  expect((await run(["release", "--job", QUEUE, "--uuid", A])).code).toBe(0);
  expect(await within(8000, () => started(claim))).toBe(true);
  expect(await within(5000, () => !alive(pid))).toBe(true);
}, 30_000);
