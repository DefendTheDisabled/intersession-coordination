/** U-9/U-10. Child-only pass-through mocks over parent-marked real filesystem fixtures. */
import { mock } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { IscConfig } from "../../src/core/config.js";
import { nowTs } from "../../src/core/model.js";

const OWNER_MARK = "isc archive-race-worker: parent-owned scratch\n";
const GATE_MS = 15_000, PASS_MS = 20_000, HOLD_MS = 10_000;
const BY = "Writer-Second@proj:ses_b";
const BATCH = ["race", "vanish-no-archive", "open-denied"];
const ORDER = ["ownership-lost", "repair-missing", "rmdir-success", "late-claim-residue", "remove-entry-error"];
const [mode = "", scratchArg = "", modeArg = ""] = process.argv.slice(2);
const ERRNO = modeArg || "EPERM";
const LATE_CLAIM = modeArg || ".lock.isc-tmp-break-2147483647-1700000001";
const isOrder = ORDER.includes(mode);
const refuse = (why: string): never => { process.stderr.write(`archive-race-worker: refusing: ${why}\n`); process.exit(2); };
const scratch = resolve(scratchArg);
if (![...BATCH, ...ORDER].includes(mode)) refuse(`unknown mode '${mode}'`);
if (!scratchArg || !basename(scratch).startsWith("isc-race-")) refuse("not an isc-race-* scratch directory");
try {
  if (readFileSync(join(scratch, "OWNER"), "utf8") !== OWNER_MARK) throw new Error("mark differs");
} catch { refuse("scratch is not marked as parent-owned"); }

Error.stackTraceLimit = 30;
const real = { ...fsp }; // snapshot before mock.module updates live module bindings
const originalKill = process.kill;
process.kill = ((pid: number, signal: number | NodeJS.Signals | undefined) => {
  if (pid === 2147483647) throw Object.assign(new Error("ESRCH fixture"), { code: "ESRCH" });
  return originalKill(pid, signal);
}) as typeof process.kill;
const root = join(scratch, "root"), PROJECT = join(root, "proj");
const DIR_A = join(PROJECT, "job-a"), DIR_B = join(PROJECT, "job-b");
const ARCHIVE_DIR = join(PROJECT, "_archive"), FINAL_A = join(ARCHIVE_DIR, "job-a.tar.gz"), FINAL_B = join(ARCHIVE_DIR, "job-b.tar.gz");
const LOCK_A = join(DIR_A, ".lock"), EVENTS_A = join(DIR_A, "events.jsonl");
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
async function within<T>(wait: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wait, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms); })]);
  } finally { clearTimeout(timer); }
}
const exists = (p: string): Promise<boolean> => real.stat(p).then(() => true, () => false);
const entries = (p: string): Promise<string[] | null> => real.readdir(p).then((names) => names.sort(), () => null);
const codeOf = (e: unknown): string => (e as { code?: string } | null)?.code ?? String(e);
const callerFrames = (): string[] => (new Error().stack ?? "").split("\n").slice(1, 12).map((l) => l.trim());
const actors = new AsyncLocalStorage<string>();
const slots = Array.from({ length: mode === "race" ? 2 : isOrder ? 0 : 1 }, (_, i) => ({
  n: i + 1, arrived: deferred(), release: deferred(), fail: null as Error | null,
  outcome: null as string | null, frames: [] as string[],
}));
let gatedSeen = 0;
const st = {
  published: false, phase: "init" as "init" | "step5" | "after-lock" | "failed", legacyRecursiveRm: false, held: false,
  created: false, parked: false, ownershipPassed: false, calledBack: false, aRemovedBLock: false, holdTimedOut: false,
  appendOpens: 0, eventsAtLockRemoval: null as boolean | null, eventsAtCreate: null as boolean | null,
  contender: null as Promise<string> | null,
};
const bParked = deferred(), bResume = deferred(), bDone = deferred();
let withJobLock!: typeof import("../../src/core/store.js").withJobLock;
const launchContender = (): void => {
  if (st.contender) return;
  st.contender = actors.run("B", () => withJobLock(DIR_A, () => {}, async (job) => {
    st.calledBack = true;
    await job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: BY }));
  })).then(() => "SUCCESS", codeOf).finally(() => bDone.resolve());
};
const holdA = async (): Promise<void> => {
  if (!isOrder || actors.getStore() !== "A" || st.phase !== "after-lock" || st.held || !st.contender) return;
  st.held = true;
  try { await within(mode === "rmdir-success" ? bDone.promise : bParked.promise, HOLD_MS, "newcomer checkpoint"); }
  catch { st.holdTimedOut = true; }
};

/** R-6 control only: if production requests recursive directory removal, impose the old unsafe child order. */
async function legacyRemoval(): Promise<void> {
  st.legacyRecursiveRm = true; st.eventsAtLockRemoval = await exists(EVENTS_A);
  await real.rm(LOCK_A, { force: true });
  st.phase = "after-lock"; bResume.resolve(); launchContender();
  await within(bDone.promise, HOLD_MS, "newcomer while log exists").catch(() => { st.holdTimedOut = true; });
  for (const name of await real.readdir(DIR_A)) await real.rm(join(DIR_A, name), { recursive: true, force: true });
  await real.rmdir(DIR_A);
}
async function open(...args: Parameters<typeof real.open>) {
  const [path, flags] = args;
  if (flags === "r+") await parkB(String(path)); // tail repair opens the log to read and cut it through one handle
  if (String(path) === EVENTS_A && flags === "a" && st.published) st.appendOpens++;
  if (String(path) !== LOCK_A || flags !== "wx") return real.open(...args);
  if (mode === "open-denied" && gatedSeen > 0) throw slots[0]!.fail; // persistent, not a one-shot transient create
  const slot = slots[gatedSeen++];
  if (slot) {
    slot.frames = callerFrames(); slot.arrived.resolve(); await slot.release.promise;
    if (slot.fail) { slot.outcome = codeOf(slot.fail); throw slot.fail; }
    try { const fh = await real.open(...args); slot.outcome = "ok"; return fh; }
    catch (err) { slot.outcome = codeOf(err); throw err; }
  }
  const fh = await real.open(...args);
  if (actors.getStore() === "B" && !st.created) { st.created = true; st.eventsAtCreate = await exists(EVENTS_A); }
  return fh;
}
/** B parks at its ownership read of the lock, or at tail repair's first touch of the log, until A finishes. */
async function parkB(p: string): Promise<void> {
  if (actors.getStore() !== "B" || st.parked) return;
  if ((mode === "ownership-lost" && p === LOCK_A) || (mode === "repair-missing" && p === EVENTS_A)) {
    st.parked = true; st.ownershipPassed = mode === "repair-missing"; bParked.resolve();
    try { await within(bResume.promise, HOLD_MS, "archiver completion"); } catch { st.holdTimedOut = true; }
  }
}
async function readFile(...args: any[]) {
  await parkB(String(args[0]));
  return (real.readFile as (...a: any[]) => Promise<unknown>)(...args);
}
async function rename(...args: Parameters<typeof real.rename>) {
  await real.rename(...args);
  if (String(args[1]) === FINAL_A) { st.published = true; st.phase = "step5"; }
}
// Publication is a hard link to the final name (archive.ts publishExclusive).
async function link(...args: Parameters<typeof real.link>) {
  await real.link(...args);
  if (String(args[1]) === FINAL_A) { st.published = true; st.phase = "step5"; }
}
async function rm(...args: Parameters<typeof real.rm>) {
  const [path, options] = args, p = String(path);
  if (isOrder && actors.getStore() === "A") {
    if (p === DIR_A && options?.recursive) return legacyRemoval();
    if (st.phase === "step5") {
      if (p === LOCK_A) {
        st.eventsAtLockRemoval = await exists(EVENTS_A);
        if (mode === "late-claim-residue") {
          const fh = await real.open(join(DIR_A, LATE_CLAIM), "wx");
          await fh.writeFile(`${process.pid}\n`); await fh.close();
        }
        await real.rm(...args); st.phase = "after-lock";
        if (mode !== "late-claim-residue") launchContender();
        return;
      }
      if (mode === "remove-entry-error" && dirname(p) === DIR_A) {
        st.phase = "failed"; launchContender();
        throw Object.assign(new Error(`EPERM: operation not permitted, rm '${p}'`), { code: "EPERM", syscall: "rm", path: p });
      }
    } else if (st.phase === "after-lock" && p === LOCK_A) st.aRemovedBLock = true;
    await holdA();
  }
  return real.rm(...args);
}
async function rmdir(...args: Parameters<typeof real.rmdir>) {
  if (isOrder && actors.getStore() === "A") await holdA();
  return real.rmdir(...args);
}
await mock.module("node:fs/promises", () => ({ ...real, link, open, readFile, rename, rm, rmdir }));
({ withJobLock } = await import("../../src/core/store.js"));
const { archiveJob } = await import("../../src/core/archive.js");
const { archivePass, initializationArchivePass } = await import("../../src/plugin/startup.js");
const { DEFAULT_VALUES } = await import("../../src/core/config.js");
const cfg: IscConfig = { root, ...DEFAULT_VALUES, archive: { enabled: true, minDormantDays: 1 } };
const log1: string[] = [], log2: string[] = [], running: Promise<unknown>[] = [], faults: string[] = [];
const facts: Record<string, unknown> = {};
const warnTo = (sink: string[]) => (m: string): void => void sink.push(m);
process.on("unhandledRejection", (r) => { faults.push(`unhandledRejection: ${String(r)}`); });
process.on("uncaughtException", (e) => { faults.push(`uncaughtException: ${String(e)}`); });
const settle = (p: Promise<unknown>): Promise<string> => p.then(() => "fulfilled", (e: unknown) => `rejected: ${String(e)}`);
const snapshot = async () => ({
  jobA: await exists(DIR_A), jobB: await exists(DIR_B), finalA: await exists(FINAL_A), finalB: await exists(FINAL_B),
  lockA: await exists(LOCK_A), archive: await entries(ARCHIVE_DIR), project: await entries(PROJECT),
});
async function parked(i: number, pass: Promise<unknown>, label: string): Promise<void> {
  const first = await within(Promise.race([slots[i]!.arrived.promise.then(() => "arrived"), pass.then(() => "finished")]), GATE_MS, label);
  if (first !== "arrived") throw new Error(`${label} finished before lock open: ${JSON.stringify({ log1, log2 })}`);
}
// Two passes of their own, as two processes or module instances run them: one module instance's activations share one pass.
async function race(): Promise<void> {
  const p1 = archivePass(cfg, warnTo(log1)); running.push(p1); await parked(0, p1, "pass 1");
  const p2 = archivePass(cfg, warnTo(log2)); running.push(p2); await parked(1, p2, "pass 2");
  facts.atGate = await snapshot(); slots[0]!.release.resolve();
  facts.status1 = await within(settle(p1), PASS_MS, "first batch"); facts.afterFirst = await snapshot();
  slots[1]!.release.resolve(); facts.status2 = await within(settle(p2), PASS_MS, "second batch"); facts.final = await snapshot();
}
async function vanish(): Promise<void> {
  const p = initializationArchivePass(cfg, warnTo(log1)); running.push(p); await parked(0, p, "pass");
  facts.atGate = await snapshot(); await real.rm(DIR_A, { recursive: true, force: true });
  facts.afterVanish = await snapshot(); slots[0]!.release.resolve();
  facts.status1 = await within(settle(p), PASS_MS, "vanished-source batch"); facts.final = await snapshot();
}
async function denied(): Promise<void> {
  const p = initializationArchivePass(cfg, warnTo(log1)); running.push(p); await parked(0, p, "pass");
  const staging = ((await entries(ARCHIVE_DIR)) ?? []).find((name) => name.startsWith(".job-a.isc-tmp-archive-"));
  if (!staging) throw new Error("parked pass has no verified temporary");
  await real.copyFile(join(ARCHIVE_DIR, staging, "job-a.tar.gz"), FINAL_A); facts.atGate = await snapshot();
  slots[0]!.fail = Object.assign(new Error(`${ERRNO}: permission denied, open '${LOCK_A}'`), { code: ERRNO, syscall: "open", path: LOCK_A });
  slots[0]!.release.resolve(); facts.status1 = await within(settle(p), PASS_MS, "denied-create batch"); facts.final = await snapshot();
}
async function order(): Promise<void> {
  const a = actors.run("A", () => archiveJob(DIR_A, 1, warnTo(log1))).then(
    (final) => ({ outcome: "SUCCESS", message: final }), (e: unknown) => ({ outcome: codeOf(e), message: String((e as Error).message) }),
  );
  running.push(a); facts.archiver = await within(a, PASS_MS, "archiveJob"); bResume.resolve();
  if (st.contender) facts.contenderOutcome = await within(st.contender, PASS_MS, "newcomer settlement");
  facts.final = { ...(await snapshot()), entries: await entries(DIR_A), eventsExists: await exists(EVENTS_A) };
  if (await exists(EVENTS_A)) facts.finalEvents = await real.readFile(EVENTS_A, "utf8");
}
let failure: unknown;
try {
  if (mode === "race") await race();
  else if (mode === "vanish-no-archive") await vanish();
  else if (mode === "open-denied") await denied();
  else await order();
} catch (err) { failure = err; }
finally {
  for (const s of slots) s.release.resolve();
  bParked.resolve(); bResume.resolve(); bDone.resolve();
  await within(Promise.allSettled([...running, ...(st.contender ? [st.contender] : [])]), PASS_MS, "started work settlement").catch(() => undefined);
}
const { contender, ...state } = st;
const result = { ok: failure === undefined && faults.length === 0, error: failure === undefined ? null : String((failure as Error).stack ?? failure),
  mode, gate: slots.map(({ n, outcome, frames }) => ({ n, outcome, frames })), logs: { p1: log1, p2: log2 }, faults,
  state: { ...state, launched: contender !== null }, ...facts };
writeFileSync(join(scratch, "result.json"), JSON.stringify(result, null, 1));
process.kill = originalKill;
process.exit(result.ok ? 0 : 1);
