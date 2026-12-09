/** Plugin cases T-1–T-17 — specification §8.6–§8.7, §9, §10.4, §13.1. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as fs from "node:fs/promises";
import { PassThrough } from "node:stream";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { resolveParticipant } from "../../src/core/identity.js";
import { checkLiveJob } from "../../src/core/paths.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import * as startupModule from "../../src/plugin/startup.js";
import { archivePass } from "../../src/plugin/startup.js";
import { noticeKey, unreadSet } from "../../src/plugin/stored-notice.js";
import entry from "../../src/v2/plugin-entry.js";
import { type Context, setup, type SkillInfo, type SyntheticNotice } from "../../src/v2/plugin.js";
import { Monitor } from "../../src/monitor/holder.js";

const A = "a@demo:ses_a";
const B = "b@demo:ses_b";
const C = "c@demo:ses_c";
const line = (event: Record<string, unknown>) => JSON.stringify({ ts: "2026-07-28T09:00:00.000-06:00", ...event }) + "\n";
const OPENED = line({ seq: 1, kind: "job_open", by: A, title: "test" }) +
  line({ seq: 2, kind: "join", by: A, groups: ["main"], start_at: 1 }) +
  line({ seq: 3, kind: "join", by: B, groups: ["main"], start_at: 3 });
const message = (seq: number) => line({ seq, kind: "message", by: A, group: "main", tag: "STATUS", subject: `s${seq}`, body: "body" });
type BusEvent = { type: string; data?: { sessionID?: string } };

// The host's Promise plugin adapter encodes the real event envelope; the host
// client's generated types pin `data`.
function encodedEvent(type: "session.revert.staged" | "session.revert.cleared" | "session.revert.committed" | "session.inbox.cancelled" | "session.compaction.ended", sessionID: string) {
  const data = type === "session.revert.staged" ? { sessionID, revert: { messageID: "msg_target" } } :
    type === "session.revert.committed" ? { sessionID, to: "msg_target" } :
    type === "session.inbox.cancelled" ? { sessionID, inboxID: "msg_waiting" } :
    type === "session.compaction.ended" ? { sessionID, reason: "manual", text: "summary" } : { sessionID };
  return {
    id: "evt_fixture", created: 1, type, durable: { aggregateID: sessionID, seq: 1, version: 1 as const },
    location: { directory: root }, data,
  };
}

/** A waiting next() is ended by abort, as the pinned Promise adapter's makeStreams does. */
class EventQueue implements AsyncIterable<BusEvent> {
  closed = false;
  waiting?: (value: IteratorResult<BusEvent>) => void;
  rejecting?: (error: Error) => void;
  values: BusEvent[] = [];
  signal?: AbortSignal;
  subscribe = (options?: { signal?: AbortSignal }): AsyncIterable<BusEvent> => {
    this.signal = options?.signal;
    this.signal?.addEventListener("abort", this.close, { once: true });
    return this;
  };
  close = () => {
    this.closed = true;
    this.signal?.removeEventListener("abort", this.close);
    this.waiting?.({ done: true, value: undefined });
    this.waiting = undefined;
    this.rejecting = undefined;
  };
  [Symbol.asyncIterator](): AsyncIterator<BusEvent> {
    return {
      next: () => {
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        const value = this.values.shift();
        if (value) return Promise.resolve({ done: false, value });
        return new Promise((resolve, reject) => { this.waiting = resolve; this.rejecting = reject; });
      },
      return: async () => { this.close(); return { done: true, value: undefined }; },
    };
  }
  async emit(value: BusEvent) {
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ done: false, value });
    } else this.values.push(value);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  async fail(error: Error) {
    this.rejecting?.(error);
    this.waiting = undefined;
    this.rejecting = undefined;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

class FakeHost {
  sessionHooks = new Map<string, (event: unknown) => Promise<void>>();
  shellHook?: (event: { env: Record<string, string | undefined> }) => Promise<void>;
  skills: SkillInfo[] = [];
  calls: SyntheticNotice[] = [];
  records: SyntheticNotice[];
  contextRows: { id: string; type: string }[] = [];
  contextReads = 0;
  failContext = false;
  readContext?: () => Promise<{ id: string; type: string }[]>;
  writeStarted?: () => void;
  writeGate?: Promise<void>;
  settled = 0;
  failWrite = false;
  failSkill = false;
  bus = new EventQueue();
  order: string[] = [];
  readonly ctx: Context;
  constructor(directory: string, records: SyntheticNotice[] = []) {
    this.records = records;
    const registration = { dispose: async () => {} };
    this.ctx = {
      location: { directory },
      skill: { transform: async (apply) => {
        this.order.push("skill");
        apply({ add: (skill) => {
          if (this.failSkill) throw new Error("skill unavailable");
          this.skills.push(skill);
        } });
        return registration;
      } },
      session: {
        hook: async (name, callback) => {
          this.order.push(name);
          this.sessionHooks.set(name, callback as (event: unknown) => Promise<void>);
          return registration;
        },
        synthetic: async (input) => {
          this.calls.push(structuredClone(input));
          this.writeStarted?.();
          await (this.writeGate ?? new Promise<void>((resolve) => setImmediate(resolve)));
          if (this.failWrite) throw new Error("disk full");
          if (!this.records.some((record) => record.sessionID === input.sessionID &&
              record.metadata.stored_notice.producer === input.metadata.stored_notice.producer &&
              record.metadata.stored_notice.key === input.metadata.stored_notice.key)) this.records.push(structuredClone(input));
          this.settled++;
          return { id: "synthetic-receipt", sessionID: input.sessionID, type: "synthetic", payload: { text: input.text }, delivery: "steer" };
        },
        context: async () => {
          this.contextReads++;
          if (this.failContext) throw new Error("context unavailable");
          return this.readContext ? this.readContext() : this.contextRows;
        },
      },
      shell: { hook: async (_name, callback) => { this.order.push("shell"); this.shellHook = callback; return registration; } },
      event: { subscribe: this.bus.subscribe },
    };
  }
  async context(sessionID = "ses_b", fields: Record<string, unknown> = {}) {
    const hook = this.sessionHooks.get("context");
    if (!hook) throw new Error("context hook is missing");
    await hook({ sessionID, ...fields });
  }
  async prompt(sessionID = "ses_b") {
    const event = { sessionID, notices: [] as { text: string; stored_notice: { producer: string; key: string; kind: "event" } }[] };
    const hook = this.sessionHooks.get("prompt");
    if (!hook) throw new Error("prompt hook is missing");
    await hook(event);
    return event.notices;
  }
}

let scratch: string;
let root: string;
let xdg: string;
let previousXdg: string | undefined;
const cleanups: (() => Promise<void>)[] = [];
const dir = (id = "j1") => join(root, "demo", id);
async function makeJob(id = "j1", events = OPENED + message(4)) {
  await mkdir(dir(id), { recursive: true });
  await writeFile(join(dir(id), "plan.md"), "");
  await writeFile(join(dir(id), "events.jsonl"), events);
}
async function config(extra: Record<string, unknown> = {}) {
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false }, ...extra }));
}
async function activate(host = new FakeHost(root)) {
  const cleanup = await setup(host.ctx);
  if (cleanup) cleanups.push(cleanup);
  return host;
}
const expectedJobs = () => scanRoot(root, "ses_b", () => {});
beforeEach(async () => {
  resetCache();
  scratch = await mkdtemp(join(tmpdir(), "isc-v2-plugin-"));
  root = join(scratch, "root");
  xdg = join(scratch, "xdg");
  await mkdir(join(xdg, "opencode"), { recursive: true });
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  await config();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  resetCache();
  await rm(scratch, { recursive: true, force: true });
});

test("the actual plugin does not try to start its monitor at the default off setting", async () => {
  const key = Symbol.for("intersession-coordination.memory-monitor.v1");
  const globals = globalThis as typeof globalThis & { [key]?: Monitor };
  const prior = globals[key], priorState = process.env.XDG_STATE_HOME;
  const lines: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    if (String(chunk).startsWith("isc memory monitor: ")) lines.push(String(chunk));
    return true;
  });
  async function checkFresh() {
    delete globals[key];
    const cleanup = await setup(new FakeHost(root).ctx);
    try { expect(globals[key]).toBeInstanceOf(Monitor); }
    finally { await cleanup?.(); }
    return lines.splice(0);
  }
  try {
    // Explicit ISC root remains valid. A monitor incorrectly turned on reaches a known
    // refusal before it can build or spawn anything, even under the forced-on mutant.
    process.env.XDG_STATE_HOME = "relative-monitor-state";
    expect(await checkFresh()).toEqual([]);
    await config({ queue: { memoryMonitor: true } });
    const supported = process.platform === "linux" || (process.platform === "win32" && process.arch === "x64");
    expect(await checkFresh()).toEqual([`isc memory monitor: ${supported ? "no default home location" : "unsupported platform"}\n`]);
  } finally {
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    if (prior === undefined) delete globals[key]; else globals[key] = prior;
    stderr.mockRestore();
  }
});

test("monitor default is inert on the actual shell hook; a stalled monitor does not delay any hook", async () => {
  // Core's platform-neutral hook callback is the same one used on Windows. The child is a
  // held pipe + exit promise, so no compiler, service or process is launched by this check.
  const key = Symbol.for("intersession-coordination.memory-monitor.v1");
  const globals = globalThis as typeof globalThis & { [key]?: Monitor };
  const prior = globals[key], report = new PassThrough();
  let finish!: (code: number) => void, startCount = 0, closeCount = 0, buildCount = 0;
  let built!: (path: string) => void;
  const shouldClose = () => {};
  const delayed = new Promise<string>((done) => { built = done; });
  const stopped = new Promise<number>((done) => { finish = done; });
  const offEvent = { env: { WSLENV: "OLD/p:" } };
  let offCleanup: (() => Promise<void>) | void = undefined, onCleanup: (() => Promise<void>) | void = undefined;
  let secondCleanup: (() => Promise<void>) | void = undefined;
  try {
    delete globals[key];
    const off = new FakeHost(root);
    offCleanup = await setup(off.ctx);
    const holder = globals[key];
    expect(holder).toBeInstanceOf(Monitor); // AC 45: precisely this singleton is allowed, even when off.
    const second = new FakeHost(root);
    secondCleanup = await setup(second.ctx);
    expect(globals[key]).toBe(holder);
    await off.shellHook!(offEvent);
    expect(offEvent.env.WSLENV).toBe("OLD/p:");
    await secondCleanup?.(); secondCleanup = undefined;
    await offCleanup?.(); offCleanup = undefined;

    if (process.platform !== "win32") return;
    await config({ queue: { memoryMonitor: true, memoryLineMiB: 1024 } });
    await makeJob();
    const settings = { enabled: true, line: 1024, root };
    globals[key] = new Monitor(settings, shouldClose, {
      child: () => { startCount++; return { pid: 123, output: report, close: () => { closeCount++; }, exited: stopped }; },
      windowsHelper: () => { buildCount++; return delayed; },
      discardOldHelpers: async () => {}, registeredInstance: async () => undefined,
    }, { XDG_STATE_HOME: xdg });
    const on = new FakeHost(root);
    onCleanup = await setup(on.ctx);
    expect(buildCount).toBe(1); expect(startCount).toBe(0);
    expect((await on.prompt()).length).toBe(1);
    built(join(scratch, "helper-final.exe"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(startCount).toBe(1);
    report.write('{"status":"ready","line":1073741824}\n');
    for (const names of [{}, { WSLENV: "OLD/p:" }, { wslenv: "OPENCODE_SESSION_ID/w:OTHER/u" }]) {
      const env: Record<string, string | undefined> = { ...names };
      await on.shellHook!({ env });
      expect(Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() === "WSLENV"))).toEqual(names);
    }
    await on.context(); await on.sessionHooks.get("compaction")!({ sessionID: "ses_b" });
    expect(on.calls).toHaveLength(1);
    await onCleanup?.(); onCleanup = undefined;
    expect(closeCount).toBe(1); // The exit promise has not resolved. Disposal still returned.
  } finally {
    await secondCleanup?.(); await offCleanup?.(); await onCleanup?.();
    built(join(scratch, "unused.exe")); finish(0);
    if (prior === undefined) delete globals[key]; else globals[key] = prior;
    report.destroy();
  }
});

describe("T-1 stored notice", () => {
  test("one awaited write, exact marker/text, no description, no cursor or event change", async () => {
    await makeJob();
    const host = await activate();
    const before = await readFile(join(dir(), "events.jsonl"), "utf8");
    await host.context();
    expect(host.calls).toHaveLength(1);
    expect(host.settled).toBe(1);
    expect(host.calls[0]).toEqual({
      sessionID: "ses_b", text: renderNotice(await expectedJobs(), DEFAULT_VALUES.notice),
      metadata: { stored_notice: { producer: "isc", key: noticeKey(new Set(["demo/j1#4"])), kind: "event" } },
    });
    expect("description" in host.calls[0]!).toBe(false);
    expect(await readFile(join(dir(), "events.jsonl"), "utf8")).toBe(before);
    await host.context();
    expect(host.calls).toHaveLength(1);
  });
  test("no unread: nonparticipant, author and departed session get no write", async () => {
    await makeJob("j1", OPENED + message(4) + line({ seq: 5, kind: "leave", by: B }));
    const host = await activate();
    for (const sid of ["ses_a", "ses_b", "ses_never"]) await host.context(sid);
    expect(host.calls).toHaveLength(0);
  });
});

test("T-2 unchanged and shrinking sets do not write; growth lists all unread", async () => {
  await makeJob();
  await makeJob("j2");
  const host = await activate();
  await host.context();
  await host.context();
  expect(host.calls).toHaveLength(1);
  await appendFile(join(dir(), "events.jsonl"), line({ seq: 5, kind: "read", by: B, through: 4 }));
  await host.context();
  expect(host.calls).toHaveLength(1);
  await appendFile(join(dir(), "events.jsonl"), message(6));
  await host.context();
  expect(host.calls).toHaveLength(2);
  expect(host.calls[1]!.metadata.stored_notice.key).toBe(noticeKey(new Set(["demo/j1#6", "demo/j2#4"])));
  expect(host.calls[1]!.text).toBe(renderNotice(await expectedJobs(), DEFAULT_VALUES.notice));
});

test("T-3 failed write is logged, remains due, and retries only on the next request", async () => {
  await makeJob();
  const host = await activate();
  host.failWrite = true;
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await expect(host.context()).resolves.toBeUndefined();
    expect(host.calls).toHaveLength(1);
    expect(stderr.mock.calls.some((call) => String(call[0]).includes("context failed: disk full"))).toBe(true);
  } finally { stderr.mockRestore(); }
  host.failWrite = false;
  await host.context();
  expect(host.calls).toHaveLength(2);
  await host.context();
  expect(host.calls).toHaveLength(2);
});

test("T-4 admission shares the key and never announces until context confirms it", async () => {
  await makeJob();
  const host = await activate();
  const notice = await host.prompt();
  expect(notice).toHaveLength(1);
  expect(notice[0]).toEqual({ text: renderNotice(await expectedJobs(), DEFAULT_VALUES.notice), stored_notice: {
    producer: "isc", key: noticeKey(unreadSet(await expectedJobs())), kind: "event",
  } });
  // Cancelled prompt: a later prompt still carries it, and context still writes.
  expect(await host.prompt()).toEqual(notice);
  expect(await host.prompt("ses_never")).toHaveLength(0);
  await host.context();
  expect(host.calls).toHaveLength(1);
  expect(host.calls[0]!.metadata.stored_notice).toEqual(notice[0]!.stored_notice);
  expect(await host.prompt()).toEqual(notice); // delivery-time key lookup suppresses an existing stored copy
});

test("M4 announced unread still attaches at prompt preparation before a staged revert can commit", async () => {
  await makeJob();
  const host = await activate();
  await host.context();
  const key = host.calls[0]!.metadata.stored_notice.key;
  // Deliberately do NOT clear the populated announced map: the committed event can
  // arrive only after this prompt is prepared. Admission must not wait for it.
  const admissions = await host.prompt();
  expect(admissions).toHaveLength(1);
  expect(admissions[0]!.stored_notice.key).toBe(key);
  expect(host.calls).toHaveLength(1);
});

test("T-5 only committed reverts clear the target session; cleanup ends a waiting subscription", async () => {
  await makeJob("j1", OPENED + line({ seq: 4, kind: "join", by: C, groups: ["main"], start_at: 4 }) + message(5));
  const host = await activate();
  await host.context("ses_b");
  await host.context("ses_c");
  for (const type of ["session.revert.staged", "session.revert.cleared"] as const) {
    await host.bus.emit(encodedEvent(type, "ses_b"));
    await host.context("ses_b");
  }
  await host.bus.emit({ type: "message.removed", data: { sessionID: "ses_b" } });
  await host.context("ses_b");
  expect(host.calls).toHaveLength(2);
  host.records.splice(host.records.findIndex((record) => record.sessionID === "ses_b"), 1);
  await host.bus.emit(encodedEvent("session.revert.committed", "ses_b"));
  await host.context("ses_c");
  expect(host.calls).toHaveLength(2);
  await host.context("ses_b");
  expect(host.calls).toHaveLength(3);
  expect(host.records).toHaveLength(2);
  expect(host.calls[2]!.metadata.stored_notice.key).toBe(host.calls[0]!.metadata.stored_notice.key);
  expect(host.bus.waiting).toBeDefined();
  await cleanups.pop()!();
  expect(host.bus.signal?.aborted).toBe(true);
  expect(host.bus.closed).toBe(true);
  expect(host.bus.waiting).toBeUndefined();
});

test("M5 cancelled waiting notice reannounces only its session, under the same key", async () => {
  await makeJob("j1", OPENED + line({ seq: 4, kind: "join", by: C, groups: ["main"], start_at: 4 }) + message(5));
  const host = await activate();
  await host.context("ses_b");
  await host.context("ses_c");
  expect(host.calls).toHaveLength(2);
  host.records.splice(host.records.findIndex((record) => record.sessionID === "ses_b"), 1);
  await host.bus.emit(encodedEvent("session.inbox.cancelled", "ses_b"));
  await host.context("ses_c");
  expect(host.calls).toHaveLength(2);
  await host.context("ses_b");
  expect(host.calls).toHaveLength(3);
  expect(host.records).toHaveLength(2);
  expect(host.calls[2]!.metadata.stored_notice.key).toBe(host.calls[0]!.metadata.stored_notice.key);
});

test("T-12 same-module activations share one root's scan cache, not per-session coverage", async () => {
  await makeJob("j1", OPENED + line({ seq: 4, kind: "join", by: C, groups: ["main"], start_at: 4 }) + message(5));
  const [b, c] = await Promise.all([activate(), activate()]);
  await b.context("ses_b");
  await c.context("ses_c");
  expect(b.calls).toHaveLength(1);
  expect(c.calls).toHaveLength(1);
  await appendFile(join(dir(), "events.jsonl"), line({ seq: 6, kind: "read", by: B, through: 5 }) + message(7));
  await b.context("ses_b");
  await c.context("ses_c");
  expect(b.calls).toHaveLength(2);
  expect(c.calls).toHaveLength(2);
  expect(b.calls[1]!.metadata.stored_notice.key).toBe(noticeKey(new Set(["demo/j1#7"])));
  expect(c.calls[1]!.metadata.stored_notice.key).toBe(noticeKey(new Set(["demo/j1#5", "demo/j1#7"])));
});

async function within<T>(wait: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wait, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms); })]);
  } finally { clearTimeout(timer); }
}

describe("T-6 co-tenant archive startup", () => {
  const terminal = OPENED + line({ seq: 4, kind: "job_close", by: A }) +
    line({ seq: 5, kind: "leave", by: A }) + line({ seq: 6, kind: "leave", by: B });
  test("an activation and a pass of its own, as another process or module instance runs one, race one eligible job: the acquisition loser skips, not stops", async () => {
    await config({ archive: { enabled: true, minDormantDays: 1 } });
    await makeJob("j1", terminal);
    // Both compressions finish before either lock open. Release the loser only after
    // the winner logged its archive, isolating C-2's absent-directory skip. U-10
    // separately covers the accepted last-instant removal residual, deterministically.
    const realOpen = fs.open;
    let arrivals = 0;
    const seen: { loserOpen?: string } = {};
    let unblock!: () => void;
    let winnerLogged!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const winner = new Promise<void>((resolve) => { winnerLogged = resolve; });
    const opens = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]) === join(dir(), ".lock") && args[1] === "wx" && arrivals < 2) {
        const arrival = ++arrivals;
        if (arrival === 2) unblock();
        await gate;
        if (arrival === 2) {
          await within(winner, 15_000, "winning archive log");
          try { return await realOpen(...args); }
          catch (err) { seen.loserOpen = (err as NodeJS.ErrnoException).code; throw err; }
        }
      }
      return realOpen(...args);
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      if (String(chunk).startsWith("isc: archived ")) winnerLogged();
      return true;
    });
    try {
      const own = archivePass({ ...DEFAULT_VALUES, root, archive: { enabled: true, minDormantDays: 1 } }, (m) => void process.stderr.write(`${m}\n`));
      await Promise.all([activate(), own]);
      const lines = stderr.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((text) => text.startsWith("isc: archived "))).toHaveLength(1);
      expect(lines.filter((text) => text.includes("already archived by a concurrent pass"))).toHaveLength(1);
      expect(lines.filter((text) => text.includes("archive pass stopped"))).toEqual([]);
      expect(seen.loserOpen).toBe("ENOENT");
    } finally { unblock(); winnerLogged(); opens.mockRestore(); stderr.mockRestore(); }
    expect(await Bun.file(join(root, "demo", "_archive", "j1.tar.gz")).exists()).toBe(true);
    expect((await checkLiveJob(dir())).ok).toBe(false);
    expect(await readdir(join(root, "demo"))).toEqual(["_archive"]);
    expect(await readdir(join(root, "demo", "_archive"))).toEqual(["j1.tar.gz"]);
    await expect(stat(dir())).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(dir(), ".lock"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  test("two setup activations of one module share one pass: one lock taken, one archive, nothing skipped", async () => {
    await config({ archive: { enabled: true, minDormantDays: 1 } });
    await makeJob("j1", terminal);
    const realOpen = fs.open;
    let opens = 0;
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const lockOpens = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]) === join(dir(), ".lock") && args[1] === "wx" && ++opens === 1) await gate;
      return realOpen(...args);
    });
    const original = startupModule.initializationArchivePass;
    const passes = spyOn(startupModule, "initializationArchivePass").mockImplementation((...a: Parameters<typeof original>) => original(...a));
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const first = activate();
      for (let i = 0; i < 400 && opens === 0; i++) await Bun.sleep(25);
      expect(opens).toBe(1);
      const second = activate();
      for (let i = 0; i < 400 && passes.mock.calls.length < 2; i++) await Bun.sleep(25);
      expect(passes.mock.calls).toHaveLength(2);
      // The second activation waits for the first's pass, still held at its lock, and says so.
      const waits = () => stderr.mock.calls.filter((call) => String(call[0]).includes("is already running in this service; waiting for it"));
      for (let i = 0; i < 400 && waits().length === 0; i++) await Bun.sleep(25);
      expect(waits()).toHaveLength(1);
      expect(opens).toBe(1);
      unblock();
      await Promise.all([first, second]);
      const lines = stderr.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((text) => text.startsWith("isc: archived "))).toHaveLength(1);
      expect(lines.filter((text) => text.includes("skipping") || text.includes("archive pass stopped"))).toEqual([]);
      expect(opens).toBe(1);
    } finally { unblock(); lockOpens.mockRestore(); passes.mockRestore(); stderr.mockRestore(); }
    expect(await readdir(join(root, "demo"))).toEqual(["_archive"]);
    expect(await readdir(join(root, "demo", "_archive"))).toEqual(["j1.tar.gz"]);
  });
  test("even an old lock naming this live PID is never broken", async () => {
    await config({ archive: { enabled: true, minDormantDays: 1 } });
    await makeJob("j1", terminal);
    const lock = join(dir(), ".lock");
    await writeFile(lock, `${process.pid}\n`);
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await activate();
      expect(stderr.mock.calls.some((call) => String(call[0]).includes("append lock is held"))).toBe(true);
    } finally { stderr.mockRestore(); }
    expect(await readFile(lock, "utf8")).toBe(`${process.pid}\n`);
    expect((await stat(lock)).mtimeMs).toBeCloseTo(old.getTime(), -1);
    expect((await checkLiveJob(dir())).ok).toBe(true);
    expect(await Bun.file(join(root, "demo", "_archive", "j1.tar.gz")).exists()).toBe(false);
  });
});

test("T-7 invalid configuration registers the skill first, but no hooks, environment or subscription", async () => {
  await config({ root: "relative/not/absolute" });
  const host = await activate();
  expect(host.order).toEqual(["skill"]);
  expect(host.skills).toHaveLength(1);
  expect(host.sessionHooks.size).toBe(0);
  expect(host.shellHook).toBeUndefined();
  expect(host.bus.signal).toBeUndefined();
});

test("T-8 every shell gets ISC_ROOT and an absolute existing ISC_CLI, never fabricated identity", async () => {
  const host = await activate();
  for (const env of [{ KEEP: "kept" }, { OPENCODE_SESSION_ID: "ses_b" }]) {
    const event = { env: env as Record<string, string | undefined> };
    await host.shellHook!(event);
    expect(event.env.ISC_ROOT).toBe(root);
    expect(isAbsolute(event.env.ISC_CLI!)).toBe(true);
    expect(await Bun.file(event.env.ISC_CLI!).exists()).toBe(true);
    expect(event.env.ISC_SESSION).toBeUndefined();
    expect(event.env.ISC_HOST_PID).toBe(String(process.pid));
  }
});

test("with no root configured, the plugin uses isc in the service's state folder and writes no settings, wherever its session works; a relative XDG_STATE_HOME disables it instead", async () => {
  const previousState = process.env.XDG_STATE_HOME;
  try {
    const state = join(scratch, "state"), settings = join(xdg, "opencode", "isc.jsonc");
    process.env.XDG_STATE_HOME = state;
    for (const withFile of [false, true]) {
      await rm(settings, { force: true });
      if (withFile) await writeFile(settings, JSON.stringify({ archive: { enabled: false } }));
      // A session folder outside any Git repository chooses nothing.
      const host = await activate(new FakeHost(join(scratch, "not-a-repository")));
      const event = { env: {} as Record<string, string | undefined> };
      await host.shellHook!(event);
      expect(event.env.ISC_ROOT).toBe(join(state, "opencode", "isc"));
      expect(await Bun.file(settings).exists()).toBe(withFile);
      if (withFile) {
        const gate = (...rootFlag: string[]) => spawnSync(process.execPath, ["--no-env-file", event.env.ISC_CLI!, ...rootFlag, "queue", "--gate", "--json"], {
          cwd: scratch, windowsHide: true, encoding: "utf8",
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmpdir(),
            XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: state, OPENCODE_SESSION_ID: "ses_b", ...event.env },
        });
        const implicit = gate(), explicit = gate("--root", event.env.ISC_ROOT!);
        expect(implicit.status).toBe(0); expect(implicit.stderr).toBe("");
        expect(JSON.parse(implicit.stdout)).toEqual({ command: "queue", gate: "clear", job: null, holder: null });
        expect(explicit.status).toBe(3); expect(explicit.stdout).toBe("");
        expect(JSON.parse(explicit.stderr)).toEqual({ ok: false, error: { code: "NOT_FOUND",
          message: `ISC root does not exist: ${event.env.ISC_ROOT}`, details: { root: event.env.ISC_ROOT } } });
        expect(await stat(event.env.ISC_ROOT!).catch((e: NodeJS.ErrnoException) => e.code)).toBe("ENOENT");
      }
    }
    // Relative: refused, so no notices, archive pass or shell exports, never a root that follows the service's folder.
    await rm(settings, { force: true });
    for (const bad of ["relative-state", ...(process.platform === "win32" ? ["\\fixture-state"] : [])]) {
      process.env.XDG_STATE_HOME = bad;
      const off = await activate();
      expect(off.shellHook).toBeUndefined();
      expect(await Bun.file(settings).exists()).toBe(false);
    }
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousState;
  }
});

test("T-8 inherited v1 identity is removed without changing the v2 session or unrelated variables", async () => {
  await makeJob();
  const host = await activate();
  const check = await checkLiveJob(dir());
  if (!check.ok) throw new Error(check.reason);
  const env = { ISC_SESSION: "ses_a", OPENCODE_SESSION_ID: "ses_b", ISC_HOST_PID: "424242", KEEP: "kept" } as Record<string, string | undefined>;
  expect(resolveParticipant(check.state, null, env.ISC_SESSION, true, env.OPENCODE_SESSION_ID).by).toBe(A);
  await host.shellHook!({ env });
  expect("ISC_SESSION" in env).toBe(false);
  expect(env.OPENCODE_SESSION_ID).toBe("ses_b");
  expect(resolveParticipant(check.state, null, env.ISC_SESSION, true, env.OPENCODE_SESSION_ID).by).toBe(B);
  expect(env.KEEP).toBe("kept");
  expect(env.ISC_HOST_PID).toBe(String(process.pid));
  expect(env.ISC_ROOT).toBe(root);
  expect(isAbsolute(env.ISC_CLI!)).toBe(true);
});

test("T-9 native skill metadata and body equal the template; entry exports only the definition", async () => {
  const host = await activate();
  expect(host.order[0]).toBe("skill");
  expect(host.skills).toHaveLength(1);
  const skill = host.skills[0]!;
  const template = await readFile(skill.path, "utf8");
  const [, frontmatter, body] = template.split(/^---\r?\n/m);
  expect(skill.id).toBe("sub-intersession-coordination");
  expect(skill.name).toBe(/^name: (.*)$/m.exec(frontmatter!)![1]!);
  expect(skill.description).toBe(/^description: (.*)$/m.exec(frontmatter!)![1]!);
  expect(skill.content).toBe(body!);
  expect(await Bun.file(join(xdg, "opencode", "skills", skill.id, "SKILL.md")).exists()).toBe(false);
  expect(Object.keys(await import("../../src/v2/plugin-entry.js"))).toEqual(["default"]);
  expect(entry).toEqual({ id: "isc", setup });
});

test("T-10 frozen request fields remain untouched and only the three intended hooks exist", async () => {
  await makeJob();
  const host = await activate();
  const event = Object.freeze({
    sessionID: "ses_b", messages: Object.freeze([]), tail: Object.freeze([]),
    system: Object.freeze([]), tools: Object.freeze({}),
  });
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await host.sessionHooks.get("context")!(event);
    expect(host.calls).toHaveLength(1);
    expect(stderr).not.toHaveBeenCalled();
  } finally { stderr.mockRestore(); }
  expect(event).toEqual({ sessionID: "ses_b", messages: [], tail: [], system: [], tools: {} });
  expect([...host.sessionHooks.keys()].sort()).toEqual(["compaction", "context", "prompt"]);
  expect(host.order).toEqual(["skill", "prompt", "context", "compaction", "shell"]);
});

test("skill and shell callback failures are logged without escaping into the host", async () => {
  const host = new FakeHost(root);
  host.failSkill = true;
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await activate(host);
    await expect(host.shellHook!({ env: Object.freeze({}) })).resolves.toBeUndefined();
    expect(stderr.mock.calls.some((call) => String(call[0]).includes("skill registration failed: skill unavailable"))).toBe(true);
    expect(stderr.mock.calls.some((call) => String(call[0]).includes("shell failed:"))).toBe(true);
    expect(host.sessionHooks.size).toBe(3);
  } finally { stderr.mockRestore(); }
});

test("disabled notices leave shells active and both delivery hooks inert", async () => {
  await makeJob();
  await config({ notice: { enabled: false } });
  const host = await activate();
  expect(await host.prompt()).toHaveLength(0);
  await host.context();
  expect(host.calls).toHaveLength(0);
  const env: Record<string, string | undefined> = {};
  await host.shellHook!({ env });
  expect(env.ISC_ROOT).toBe(root);
});

test("event-stream rejection is logged once; notice hooks keep working and cleanup resolves", async () => {
  await makeJob();
  const host = await activate();
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await host.bus.fail(new Error("event stream ended"));
    expect(stderr.mock.calls).toHaveLength(1);
    expect(String(stderr.mock.calls[0]![0])).toContain("session event subscription failed: event stream ended");
    await host.context();
    expect(host.calls).toHaveLength(1);
    await expect(cleanups.pop()!()).resolves.toBeUndefined();
  } finally { stderr.mockRestore(); }
});

for (const failure of ["read", "frontmatter"] as const) {
  test(`skill ${failure} failure is contained without disabling configured hooks`, async () => {
    const reader = spyOn(fs, "readFile");
    if (failure === "read") reader.mockRejectedValueOnce(new Error("template unavailable"));
    else reader.mockResolvedValueOnce("not frontmatter" as never);
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const host = await activate();
      expect(host.skills).toHaveLength(0);
      expect(host.sessionHooks.size).toBe(3);
      expect(host.shellHook).toBeDefined();
      expect(stderr.mock.calls).toHaveLength(1);
      expect(String(stderr.mock.calls[0]![0])).toContain("skill registration failed:");
    } finally { reader.mockRestore(); stderr.mockRestore(); }
  });
}

const OLD_KEY = "unread:74b2e4996149f2581115f549a7568280ff8a604c80808462f63ce9e9087821d2";
const POST_COMPACTION_KEY = "unread:f0d8e4474fdfb9908e75f3f96090c4c3afd4b29a34083abb1f514f7af4dc6faa";
const checkpoint = () => [{ id: "msg_compaction", type: "compaction" }];

test("T-14 compaction completion reannounces unchanged unread once under a new deduplicated key", async () => {
  await makeJob();
  const host = await activate();
  await host.context();
  expect(host.records).toHaveLength(1);
  expect(host.records[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
  host.contextRows = checkpoint();
  await host.bus.emit(encodedEvent("session.compaction.ended", "ses_b"));
  await host.context();
  expect(host.records).toHaveLength(2); // the host fake dedupes the full retained history
  expect(host.records[1]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  await host.context();
  expect(host.calls).toHaveLength(2);
  expect(host.contextReads).toBe(2);
  expect((await host.prompt())[0]!.stored_notice.key).toBe(POST_COMPACTION_KEY);
});

test("T-14 compaction-hook entry writes nothing and safely retries after failed compaction", async () => {
  await makeJob();
  const host = await activate();
  await host.context();
  await host.sessionHooks.get("compaction")!({ sessionID: "ses_b" });
  expect(host.calls).toHaveLength(1);
  // Failed compaction leaves the previous history/boundary intact and emits no ended.
  await host.context();
  expect(host.calls).toHaveLength(2);
  expect(host.records).toHaveLength(1);
  expect(host.contextReads).toBe(2);
});

test("T-15 no compaction preserves the literal v1 key and caches even an empty boundary lazily", async () => {
  await makeJob();
  const host = await activate();
  host.contextRows = [{ id: "msg_user", type: "user" }, ...checkpoint()];
  await host.context("ses_never");
  expect(host.contextReads).toBe(0);
  await host.context();
  expect(host.records[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
  await host.context();
  expect(host.contextReads).toBe(1);
});

test("T-16 a fresh activation derives the same post-compaction key without a duplicate record", async () => {
  await makeJob();
  const host = new FakeHost(root);
  host.contextRows = checkpoint();
  await activate(host);
  await host.context();
  expect(host.records[0]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  const fresh = new FakeHost(root, host.records);
  fresh.contextRows = checkpoint();
  await activate(fresh);
  await fresh.context();
  expect(fresh.calls[0]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  expect(fresh.records).toHaveLength(1);
  await fresh.context();
  expect(fresh.calls).toHaveLength(1);
});

test("T-17 failed context read falls back for this request only and does not poison boundary caching", async () => {
  await makeJob();
  const host = new FakeHost(root);
  host.contextRows = checkpoint();
  host.failContext = true;
  await activate(host);
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await expect(host.context()).resolves.toBeUndefined();
    expect(host.records[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
    expect(stderr.mock.calls).toHaveLength(1);
    expect(String(stderr.mock.calls[0]![0])).toContain("session context read failed");
  } finally { stderr.mockRestore(); }
  host.failContext = false;
  expect((await host.prompt())[0]!.stored_notice.key).toBe(POST_COMPACTION_KEY);
  expect(host.contextReads).toBe(2);
  await host.prompt();
  expect(host.contextReads).toBe(2);
});

test("T-14 an invalidated in-flight boundary read cannot poison the new compaction cache", async () => {
  await makeJob();
  const host = await activate();
  let finish!: (rows: { id: string; type: string }[]) => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  const oldRows = new Promise<{ id: string; type: string }[]>((resolve) => { finish = resolve; });
  host.readContext = () => { started(); return oldRows; };
  const inFlight = host.context();
  await began;
  try {
    host.readContext = undefined;
    host.contextRows = checkpoint();
    await host.bus.emit(encodedEvent("session.compaction.ended", "ses_b"));
  } finally { finish([]); }
  await inFlight;
  expect(host.calls).toHaveLength(0);
  await host.context();
  expect(host.records).toHaveLength(1);
  expect(host.records[0]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  expect(host.contextReads).toBe(2);
  await host.context();
  expect(host.calls).toHaveLength(1);
});

test("T-14 a notice write resolving after compaction invalidation cannot restore stale coverage", async () => {
  await makeJob();
  const host = await activate();
  let finish!: () => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  host.writeStarted = started;
  host.writeGate = new Promise<void>((resolve) => { finish = resolve; });
  const inFlight = host.context();
  await began;
  try {
    host.contextRows = checkpoint();
    await host.bus.emit(encodedEvent("session.compaction.ended", "ses_b"));
  } finally { finish(); }
  await inFlight;
  expect(host.records[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
  host.writeGate = undefined;
  host.writeStarted = undefined;
  await host.context();
  expect(host.records).toHaveLength(2);
  expect(host.records[1]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  await host.context();
  expect(host.calls).toHaveLength(2);
});

test("T-5 revert past a compaction checkpoint retires its cached boundary and matches a fresh activation", async () => {
  await makeJob();
  const host = new FakeHost(root);
  host.contextRows = checkpoint();
  await activate(host);
  await host.context();
  expect(host.records[0]!.metadata.stored_notice.key).toBe(POST_COMPACTION_KEY);
  host.contextRows = [];
  host.records.length = 0; // the committed revert removed both checkpoint and notice
  await host.bus.emit(encodedEvent("session.revert.committed", "ses_b"));
  await host.context();
  expect(host.records).toHaveLength(1);
  expect(host.records[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
  expect(host.contextReads).toBe(2);
  const fresh = await activate(new FakeHost(root, host.records));
  await fresh.context();
  expect(fresh.calls[0]!.metadata.stored_notice.key).toBe(OLD_KEY);
  expect(fresh.records).toHaveLength(1);
});
