import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { Monitor, type MonitorSettings } from "../../src/monitor/holder.js";
import { homeDigest, type Crossing, type Dispatch } from "../../src/monitor/core/facts.js";
import { KEYS } from "../../src/monitor/core/limits.js";

const clock = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let end!: (v: T) => void;
  const promise = new Promise<T>((resolve) => { end = resolve; });
  return { promise, end };
}
const session = "ses_000000001234Aa123456789012", instance = "30a9c3f1-ddeb-4174-bbc5-56527defc7a0";
const homeRoot = () => process.platform === "win32" ? "C:\\fixtures\\state" : "/fixtures/state";
const home = homeDigest(join(homeRoot(), "opencode", "service-local.json"), process.platform === "win32" ? "win32" : "linux")!;
const c = (command: string, source: "windows" | "linux" = "linux"): Crossing => ({
  source, owner: { home, session, command }, bytes: 1900, line: 1000, available: 4000,
  processes: [{ pid: 10, start: "500", name: "fixture" }],
});

function fixture(overrides: Partial<MonitorSettings> = {}) {
  const set: MonitorSettings = { root: homeRoot(), line: 1, enabled: true, ...overrides };
  const logs: string[] = [], samplers: ReturnType<typeof addChild>[] = [], alerts: ReturnType<typeof addChild>[] = [];
  const records: Dispatch[] = [], paths: string[] = [], build = deferred<string>();
  const state = { builds: 0, registrations: 0, removed: 0, samplerHome: undefined as string | undefined, failStart: false };
  function addChild() {
    const termination = deferred<number>(), output = new PassThrough();
    const obj = { pid: 51, output, exited: termination.promise, closed: 0,
      emit: (value: unknown) => output.emit("data", Buffer.from(JSON.stringify(value) + "\n")),
      close: () => { obj.closed++; }, end: termination.end };
    return obj;
  }
  const m = new Monitor(set, (line) => logs.push(line), {
    child(bin, _args, options) {
      if (state.failStart) throw new Error("fixture-opaque-private-error");
      const result = addChild();
      if (options?.input === "sample") { paths.push(bin); samplers.push(result); state.samplerHome = options.env?.ISC_MONITOR_HOME; }
      else { records.push(JSON.parse(options!.input!)); alerts.push(result); }
      return result;
    },
    windowsHelper: () => { state.builds++; return build.promise; },
    discardOldHelpers: async () => { state.removed++; },
    registeredInstance: async () => { state.registrations++; return instance; },
  }, { XDG_STATE_HOME: homeRoot() });
  // On Windows native mode still uses the Windows build; tests not concerning it use a POSIX path on Linux environments.
  const nativeSource = process.platform === "win32" ? "windows" : "linux";
  async function start() {
    const dispose = m.acquire(set);
    build.end(join(homeRoot(), "helper-final.exe"));
    await clock();
    samplers.at(-1)?.emit({ status: "ready", line: 1000 });
    return dispose;
  }
  function read(command: string, who = samplers.at(-1)) { who?.emit(c(command, nativeSource)); }
  return { set, m, samplers, alerts, records, paths, state, logs, build, start, read };
}

test("two activations, EOF at last dispose, retired occupant releases its slot, and old output stays inert", async () => {
  const f = fixture();
  const a = await f.start(), b = f.m.acquire(f.set);
  expect(f.samplers).toHaveLength(1);
  a(); expect(f.samplers[0]!.closed).toBe(0);
  f.read("once");
  await clock();
  expect(f.alerts).toHaveLength(1);
  f.alerts[0]!.end(0);
  await clock();
  b(); expect(f.samplers[0]!.closed).toBe(1);
  const reloaded = f.m.acquire(f.set);
  f.read("retired", f.samplers[0]);
  await clock(); expect(f.records.map((r) => r.crossing?.owner?.command)).toEqual(["once"]);
  expect(f.samplers).toHaveLength(1);
  f.samplers[0]!.end(0);
  await clock(); expect(f.samplers).toHaveLength(2);
  f.samplers[1]!.emit({ status: "ready", line: 1000 });
  f.read("once");
  f.read("new");
  f.read("once", f.samplers[0]);
  await clock();
  expect(f.records.map((r) => r.crossing?.owner?.command)).toEqual(["once", "new"]);
  reloaded(); f.samplers[1]!.end(0); f.alerts[1]!.end(0);
});

test.skipIf(process.platform !== "win32")("generation fences a pending Windows build; only the final current-key path can start", async () => {
  const f = fixture(), a = f.m.acquire(f.set);
  await clock(); expect(f.state.builds).toBe(1); expect(f.paths).toEqual([]);
  a(); const b = f.m.acquire(f.set); await clock(); expect(f.state.builds).toBe(1);
  const final = join(homeRoot(), "helper-current.exe");
  f.build.end(final);
  await clock();
  expect(f.state.builds).toBe(2); expect(f.paths).toEqual([final]);
  expect(f.state.removed).toBe(0);
  f.samplers[0]!.emit({ status: "ready", line: 1200 });
  expect(f.state.removed).toBe(1);
  b(); f.samplers[0]!.end(0);
});

test("dispatch frees on actual exit; eight wait, the ninth is suppressed; retire drops pending", async () => {
  const f = fixture(), release = await f.start();
  for (let i = 0; i < 10; i++) f.read(`c${i}`);
  await clock(); expect(f.alerts).toHaveLength(1);
  expect(f.logs.filter((l) => l.includes("backlog full"))).toHaveLength(1);
  f.alerts[0]!.end(0); await clock();
  expect(f.alerts).toHaveLength(2);
  expect(f.records[1]?.crossing?.owner?.command).toBe("c1");
  release(); expect(f.logs.at(-1)).toContain("dropped 7 pending");
  expect(f.alerts[1]!.closed).toBe(0);
  f.alerts[1]!.end(0); await clock();
  expect(f.alerts).toHaveLength(2);
  f.samplers[0]!.end(0);
});

test("decoding old generation is inert before awaited registration", async () => {
  const f = fixture(), release = await f.start();
  // Dispatch begins while registeredInstance is resolving. Retire in that exact gap.
  f.read("crossing");
  release();
  await clock();
  expect(f.alerts).toHaveLength(0);
  expect(f.state.registrations).toBe(1);
  expect(f.samplers[0]!.closed).toBe(1);
  f.samplers[0]!.end(0);
});

test.skipIf(process.platform !== "win32")("one WSL session and one ownerless VM key survive actual sampler-slot replacement", async () => {
  const f = fixture(), release = await f.start();
  const vm = { source: "wsl" as const, sampledAt: 1800000000000, bytes: 1900, line: 1000, available: 4000,
    processes: [{ pid: 100, start: "134000000000000000", name: "vmmem" }] };
  const chosen = (command: string, target = session) => ({ ...vm, owner: { home, session: target, command } });
  const unbound = { ...vm, reason: "unattributed" as const };
  expect(f.state.samplerHome).toBe(home);
  // An aged choice still gets its own dispatch for the queue. It cannot consume the ownerless key.
  const aged = { ...chosen("first"), sampledAt: Date.now() - 61_000 };
  f.samplers[0]!.emit(aged);
  await clock(); expect(f.records).toHaveLength(1);
  expect(f.records[0]!.crossing).toEqual(aged);
  f.alerts[0]!.end(0); await clock();
  // Ambiguous vmmem is the same ownerless process as an identified VM without a unique command.
  const { sampledAt: _, ...ordinary } = unbound;
  f.samplers[0]!.emit({ ...ordinary, source: "windows" });
  await clock(); expect(f.records).toHaveLength(2);
  f.alerts[1]!.end(0); await clock();
  release(); f.samplers[0]!.end(0); await clock();
  const reloaded = await f.start();
  expect(f.samplers).toHaveLength(2);
  f.samplers[1]!.emit(chosen("different-call-same-session"));
  f.samplers[1]!.emit(unbound);
  await clock(); expect(f.records).toHaveLength(2);
  // A previously unseen session can be advised on the new sampler's first above-line reading.
  f.samplers[1]!.emit(chosen("new-session", "ses_000000001234Bb123456789012"));
  await clock(); expect(f.records).toHaveLength(3);
  expect(f.records[2]!.crossing?.owner?.command).toBe("new-session");
  reloaded(); f.alerts[2]!.end(0); f.samplers[1]!.end(0);
});

test("off starts nothing; a failed sampler never restarts and does not echo untrusted stderr", async () => {
  const off = fixture({ enabled: false }), no = await off.start();
  expect(off.samplers).toHaveLength(0); expect(off.state.builds).toBe(0);
  off.m.acquire({ ...off.set, root: join(homeRoot(), "other"), line: 2 })();
  expect(off.logs).toEqual([]);
  off.m.acquire({ ...off.set, enabled: true })();
  expect(off.logs).toEqual([expect.stringContaining("keeps its start settings")]);
  no();
  const after = off.m.acquire({ ...off.set, enabled: true });
  await clock();
  expect(off.state.builds).toBe(0); expect(off.samplers).toHaveLength(0);
  after();
  const bad = fixture(); bad.state.failStart = true;
  const a = await bad.start();
  expect(bad.logs.join(" ")).not.toContain("fixture-opaque-private-error");
  expect(bad.logs.filter((l) => l.includes("start failed"))).toHaveLength(1);
  a(); bad.state.failStart = false;
  const b = bad.m.acquire(bad.set);
  await clock(); expect(bad.samplers).toHaveLength(0); b();
});

test("unterminated oversized sample retires once, leaving the next ordinary service step free", async () => {
  const f = fixture(), release = await f.start();
  let nextStep = false;
  await clock();
  f.samplers[0]!.output.emit("data", Buffer.from("secret-fixture>".repeat(200)));
  queueMicrotask(() => { nextStep = true; }); await clock();
  expect(nextStep).toBe(true);
  expect(f.logs.filter((l) => l.includes("oversize frame"))).toHaveLength(1);
  expect(f.logs.join(" ")).not.toContain("secret-fixture");
  expect(f.samplers[0]!.closed).toBe(1);
  f.samplers[0]!.end(0); await clock(); expect(f.samplers).toHaveLength(1);
  release();
});

test("the global once set reports its own capacity once without repeats", async () => {
  // Fixture clock advances only at the input frame seam, so rate-limit protections remain enabled.
  const now = Date.now;
  let sampleTime = now();
  Date.now = () => sampleTime;
  try {
    const f = fixture(), end = await f.start();
    for (let i = 0; i <= KEYS + 2; i++) {
      sampleTime += 1000;
      f.read(`size${i}`); await clock();
      if (i <= KEYS) {
        expect(f.records).toHaveLength(i + 1);
        f.alerts[i]!.end(0); await clock();
      }
    }
    expect(f.records.filter((r) => r.crossing === undefined)).toHaveLength(1);
    f.read("size1"); await clock(); expect(f.records).toHaveLength(KEYS + 1);
    end(); f.samplers[0]!.end(0);
  } finally { Date.now = now; }
});
