import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeConfig } from "../../src/core/config.js";
import {
  crossing, crossingKey, dispatchRecord, displayCommand, homeDigest, imageName, LABELS, labels, lineBytes,
  type Crossing, type Owner,
} from "../../src/monitor/core/facts.js";
import { crossings, group, type ProcessSample } from "../../src/monitor/core/group.js";
import { registeredInstance } from "../../src/monitor/holder.js";
import { frames, MAX_STREAM_FRAMES } from "../../src/monitor/frames.js";
import { COMMAND_BYTES, FRAME_BYTES, KEYS, RECORD_BYTES } from "../../src/monitor/core/limits.js";
import { envLabels, procScanner, statIdentity } from "../../src/monitor/linux/scan.js";
import { tempHome, stopServices } from "../helpers/fake-service.js";
import corpus from "./fixtures/windows.json";

afterEach(stopServices);
const sess = corpus.session, path = corpus.path;
const instance = "21f91e4b-a6bf-4c9b-8dc5-2bdd2816f4c3";
const owner = (command: string, home = path) => labels({
  OPENCODE_SESSION_ID: sess, OPENCODE_TOOL_CALL_ID: command, OPENCODE_SERVICE_FILE: home,
}, "win32");
const toCross = (command = "call_p", source: Crossing["source"] = "windows"): Crossing & { owner: Owner } => {
  const l = owner(command);
  if (typeof l === "string") throw new Error("invalid fixture owner");
  const { rawCommand: _, ...o } = l;
  return { ...(source === "wsl" ? { source, sampledAt: 1800000000000 } : { source }), owner: o,
    bytes: 1800, available: 850, line: 1000,
    processes: [{ pid: 42, start: "134000000000000000", name: source === "wsl" ? "vmmem" : "fixture.exe" }] };
};

function oracle() {
  return corpus.snapshots.map((row) => {
    const procs = row.processes.map((p): ProcessSample => {
      const reason = "reason" in p ? p.reason : undefined;
      const label = reason === "unreadable" ? "unreadable" : reason === "unattributed" ? "unattributed"
        : p.command === undefined ? "unlabelled" : owner(p.command, "home" in p ? p.home : undefined);
      return { pid: p.pid, parent: p.parent, start: p.start, bytes: p.bytes, name: imageName(p.name), labels: label };
    });
    const runs = group(procs).sort((a, b) => a.members[0]!.pid - b.members[0]!.pid);
    return { members: runs.map((run) => run.members.map((p) => p.pid)),
      reports: crossings(runs, "windows", lineBytes(corpus.total, corpus.override), corpus.available) };
  });
}

test("one reading: detached arms, live and reused parents, same IDs in different homes, no guessing", () => {
  const rows = oracle();
  for (const [index, { members, reports }] of rows.entries()) {
    const row = corpus.snapshots[index]!;
    expect(members).toEqual(row.groups);
    expect(reports.map((r) => r.processes.map((p) => p.pid))).toEqual(row.top);
    expect(reports.every((r) => crossing(r) !== undefined)).toBe(true);
  }
  expect(rows[1]!.reports.map((c) => c.reason)).toEqual(["unlabelled", "unreadable", "unlabelled", "unattributed"]);
  expect(rows[1]!.reports.at(-1)!.processes[0]!.name).toBe("(name withheld)");
  expect(lineBytes(corpus.total, 0)).toBe(corpus.line);
  expect(lineBytes(corpus.total, 1)).toBe(1048576);
});

function compileCorpus(root: string) {
  const exe = join(root, "corpus.exe");
  const csc = join(process.env.WINDIR!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const base = new URL("./fixtures/", import.meta.url);
  const compile = Bun.spawnSync([csc, "/noconfig", "/nologo", "/platform:x64", "/optimize+", "/main:Corpus",
    "/reference:System.dll", "/reference:System.Core.dll", "/reference:System.Web.Extensions.dll", `/out:${exe}`,
    fileURLToPath(new URL("../../src/monitor/windows/helper.cs", import.meta.url)), fileURLToPath(new URL("Corpus.cs", base))],
  { windowsHide: true });
  expect([compile.exitCode, compile.stdout.toString(), compile.stderr.toString()]).toEqual([0, "", ""]);
  return exe;
}

test.skipIf(process.platform !== "win32" || process.arch !== "x64")("C# runs the same corpus and rejects invalid buffer lengths", async () => {
  const exe = compileCorpus(await tempHome());
  const run = Bun.spawnSync([exe, fileURLToPath(new URL("./fixtures/windows.json", import.meta.url))], { windowsHide: true, env: {
    SystemRoot: process.env.SystemRoot!, WINDIR: process.env.WINDIR!, OPENCODE_SESSION_ID: sess,
    OPENCODE_TOOL_CALL_ID: "provider:actual_fixture", OPENCODE_SERVICE_FILE: path, OTHER: "fixture_env_sentinel",
  } });
  expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
  expect(run.stdout.toString().trim().split(/^END\s*$/m).filter((s) => s.trim()).map((s) => {
    const [members, ...reports] = s.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    return { members, reports };
  })).toEqual(oracle());
});

test.skipIf(process.platform !== "win32" || process.arch !== "x64")("Windows WSL snapshot pairs use the actual sampler policy and bounded wire", async () => {
  type Row = { pid: number; name: string; parent: number; start: string; bytes: number; command?: string; home?: string; session?: string };
  const row = (pid: number, name: string, data: Partial<Row> = {}): Row =>
    ({ pid, name, parent: 0, start: String(100 + pid), bytes: 100, ...data });
  const vm = (bytes = corpus.line + 1, data: Partial<Row> = {}) => row(20, "vmmem", { bytes, ...data });
  const local = row(30, "WSL.EXE", { command: "local" });
  const sameRun = row(31, "wsl.exe", { parent: 30, command: "local" });
  const noLabels = row(32, "wsl.exe");
  const foreign = row(33, "wsl.exe", { command: "foreign", home: "C:\\Other\\service-local.json" });
  const sameSession = row(34, "wsl.exe", { command: "different-call" });
  const late = row(35, "wsl.exe", { command: "late", session: "ses_000000001234Bb123456789012" });
  const notWsl = row(39, "fixture.exe", { command: "not-a-launcher" });
  const service = row(10, "wslservice.exe");
  const relay = row(11, "wslrelay.exe", { parent: 10 });
  const host = row(12, "wslhost.exe", { parent: 10 });
  const legacy = [service, relay], normal = [vm(), ...legacy, local];
  const docker = row(37, "Docker Desktop.exe", { command: "local" });
  const backend = row(38, "com.docker.backend.exe", { command: "local" });
  const otherVm = vm(undefined, { pid: 21 });
  const many = Array.from({ length: KEYS + 2 }, (_, i) => row(100 + i, "fixture.exe", { bytes: corpus.line + 1 }));
  const cases: Array<[description: string, frames: Row[][], reports: string[][]]> = [
    // The selector has no user or VM identity beyond these image/parent facts.
    ["one named image, including the other-user look-alike, needs no helper", [[vm(undefined, { name: "VmmemWSL" }), local]], [["wsl:20:local"]]],
    ["a sole unrelated generic image beside genuine helpers is indistinguishable", [normal], [["wsl:20:local"]]],
    ["named over a separate generic", [[vm(undefined, { name: "VmmemWSL" }), otherVm, local]], [["wsl:20:local", "windows:21:-"]]],
    ["two named cannot fall back", [[vm(undefined, { name: "VmmemWSL" }), vm(undefined, { pid: 22, name: "VmmemWSL" }), otherVm, ...legacy, local]],
      [["windows:20:-", "windows:22:-", "windows:21:-"]]],
    ["look-alike generic with no helper, even if labelled", [[vm(undefined, { command: "local" }), service, local]], [["windows:20:-"]]],
    ["two generic candidates with real relay", [[...normal, otherVm]], [["windows:20:-", "windows:21:-"]]],
    ["look-alike helper, wrong parent", [[vm(), row(10, "unrelated.exe"), relay, local]], [["windows:20:-"]]],
    ["look-alike helper, reused parent born later", [[vm(), { ...service, start: "800" }, host, local]], [["windows:20:-"]]],
    ["legacy relay and two Windows PIDs of one command alongside unlabelled work", [[...normal, sameRun, noLabels]], [["wsl:20:local"]]],
    ["legacy host and one local command", [[vm(), service, host, local]], [["wsl:20:local"]]],
    ["two commands from the same session", [[...normal, sameSession]], [["wsl:20:-"]]],
    ["two sessions", [[...normal, late]], [["wsl:20:-"]]],
    ["two homes, one local", [[...normal, foreign]], [["wsl:20:-"]]],
    ["only foreign or only unlabelled", [[vm(), ...legacy, foreign], [vm(corpus.line), ...legacy], [vm(), ...legacy, noLabels]], [["wsl:20:-"], [], []]],
    ["only unlabelled on first high", [[vm(), ...legacy, noLabels]], [["wsl:20:-"]]],
    ["a labelled non-launcher with unlabelled WSL is not an observer", [[vm(), ...legacy, noLabels, notWsl]], [["wsl:20:-"]]],
    ["Docker Desktop or backend in the launching run", [[...normal, docker]], [["wsl:20:-"]]],
    ["Docker backend marker", [[...normal, backend]], [["wsl:20:-"]]],
    ["an independent run is still eligible beside a Docker launcher", [[...normal, docker, late]], [["wsl:20:late"]]],
    ["first high, late arrival, missing and ambiguous are not a dip",
      [normal, [vm(), ...legacy, late], [late], [vm(), vm(100, { pid: 21 }), ...legacy, late], [vm(), ...legacy, late]],
      [["wsl:20:local"], [], [], ["windows:20:-"], []]],
    ["equal or below re-arms; same session and VM never repeat, new session on later rise does",
      [[vm(corpus.line), ...legacy, local], normal, [vm(200), ...legacy], [vm(), ...legacy, sameSession],
        [vm(corpus.line), ...legacy], [vm(), ...legacy, late], [vm(200), ...legacy], [vm(), ...legacy, late]],
      [[], ["wsl:20:local"], [], [], [], ["wsl:20:late"], [], []]],
    ["reused VM PID with new birth while high", [normal, [vm(undefined, { start: "555" }), ...legacy, local]],
      [["wsl:20:local"], ["wsl:20:local"]]],
    ["generic ownerless and then identified ownerless share a key",
      [[vm(), service, noLabels], [vm(), ...legacy, noLabels]], [["windows:20:-"], []]],
    ["A, then unselected, then re-armed B: three attempts, no second ownerless attempt on later rises",
      [normal, [vm(), vm(100, { pid: 21 }), ...legacy], [vm(200), ...legacy, late], [vm(), ...legacy, late],
        [vm(200), ...legacy], [vm(), ...legacy], [vm(200), ...legacy], [vm(), ...legacy]],
      [["wsl:20:local"], ["windows:20:-"], [], ["wsl:20:late"], [], [], [], []]],
    ["WSL and ordinary Windows reports share the producer capacity in one reading",
      [[...normal, ...many]], [["wsl:20:local", ...many.slice(0, KEYS).map((p) => `windows:${p.pid}:-`)]]],
  ];
  const root = await tempHome(), exe = compileCorpus(root), file = join(root, "wsl-cases.json");
  await writeFile(file, JSON.stringify({ ...corpus, keys: KEYS, cases: cases.map(([, samples]) => samples) }));
  const result = Bun.spawnSync([exe, file], { windowsHide: true });
  expect([result.exitCode, result.stderr.toString()]).toEqual([0, ""]);
  const output = result.stdout.toString().trim().split(/\r?\n/).map((line) => JSON.parse(line) as unknown[][]);
  expect(output).toHaveLength(cases.length);
  for (const [index, [name, , expected]] of cases.entries()) {
    expect(output[index]!.map((reports, step) => reports.map((record) => {
      const c = crossing(record, "windows");
      if (!c) throw new Error("the Windows sampler emitted an invalid record");
      if (c.source === "wsl") {
        expect(c.sampledAt).toBe(1800000000000 + step);
        expect(c.bytes).toBe(corpus.line + 1); // the VM alone, not any of its possible owners' bytes
        if (c.owner) expect(c.owner.home).toBe(homeDigest(path, "win32")!);
      }
      expect(c.processes).toHaveLength(1);
      return `${c.source}:${c.processes[0]!.pid}:${c.owner?.command ?? "-"}`;
    })), name).toEqual(expected);
  }
});

test("command identity is exact within the UTF-8 bound; aliasing display is never a grouping rule", () => {
  const names = ["call:" + "é".repeat(100) + "A", "call:" + "é".repeat(100) + "B", "a".repeat(129),
    "a".repeat(128) + "b", "provider:abc", "provider.abc", "provider\u0001abc", "provider\u0002abc", "accepted-1"];
  const rows = names.map((s, i): ProcessSample => ({
    pid: i + 1, parent: 0, start: "123", bytes: 100, name: "x", labels: owner(s),
  }));
  const output = crossings(group(rows), "windows", 90, 100);
  expect(output).toHaveLength(names.length);
  expect(new Set(output.map(crossingKey)).size).toBe(names.length);
  expect(displayCommand(output[0]!.owner!.command)).toMatch(/^#[a-f0-9]{12}$/);
  expect(output.at(-1)!.owner!.command).toBe("accepted-1");
  for (const s of names.slice(0, -1)) expect(JSON.stringify(output)).not.toContain(s);
  expect(owner("é".repeat(COMMAND_BYTES / 2))).not.toBe("unattributed");
  expect(owner("é".repeat(COMMAND_BYTES / 2) + "a")).toBe("unattributed");
  expect(owner("")).toMatchObject({ command: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
  const tagged = toCross("provider:abc"), literal = toCross(`sha256_${tagged.owner!.command.slice(7)}`);
  expect(literal.owner!.command).toMatch(/^sha256_[a-f0-9]{64}$/);
  expect(tagged.owner!.command).toBe(literal.owner!.command.replace("_", ":"));
  expect(crossingKey(tagged)).not.toBe(crossingKey(literal));
  expect(crossing(tagged)).toEqual(tagged); expect(crossing(literal)).toEqual(literal);
});

test("Windows locator spelling and native Linux path semantics are kept separate", () => {
  const posix = "/foo\\bar/state/service-local.json";
  expect(homeDigest(path, "win32")).toBe(homeDigest(path.replaceAll("\\", "/"), "win32"));
  expect(homeDigest(path, "win32")).not.toBe(homeDigest(path.toLowerCase(), "win32"));
  expect(homeDigest(posix, "linux")).not.toBe(homeDigest(posix.replaceAll("\\", "/"), "linux"));
  const env = (p: string, s = sess) => Buffer.from(
    `${LABELS[0]}=${s}\0${LABELS[1]}=call_a\0${LABELS[2]}=${p}\0OTHER=fixture_env_sentinel\0`);
  expect(owner("call_a", path)).toMatchObject({ home: homeDigest(path, "win32") });
  expect(envLabels(env(posix))).toMatchObject({ home: homeDigest(posix, "linux") });
  expect(envLabels(env(path))).toBe("unattributed");
  expect(owner("call_a", posix)).toBe("unattributed");
  for (const bad of ["c:bad", "\\bad", "c:\\a\\.\\b", "c:\\a\\..\\b", "\\\\?\\c:\\a", "\\\\share-only"])
    expect(owner("call_a", bad)).toBe("unattributed");
  expect(envLabels(env(posix, "ses_invalid:sentinel"))).toBe("unattributed");
  expect(envLabels(env(posix).subarray(0, -1))).toBe("unreadable");
  expect(JSON.stringify(envLabels(env(posix)))).not.toContain("fixture_env_sentinel");
  expect(JSON.stringify(owner("call_a"))).not.toContain("Fixtures");
});

test("typed record refuses confusable malformed and private fields; time and display bounds survive", () => {
  const ok = toCross("abc");
  for (const bad of [
    { ...ok, bytes: NaN }, { ...ok, bytes: Number.MAX_SAFE_INTEGER + 1 }, { ...ok, bytes: ok.line },
    { ...ok, label: "fixture_private_sentinel" }, { ...ok, owner: { ...ok.owner, command: "private:sentinel" } },
    { ...ok, owner: { ...ok.owner, session: `${sess}\n` } }, { ...ok, owner: { ...ok.owner, home: path } },
    { ...ok, processes: [{ ...ok.processes[0], name: "safe.exe\n" }] },
    { ...ok, processes: [{ ...ok.processes[0], pid: 0 }] }, { ...ok, processes: [{ ...ok.processes[0], start: "1e20" }] },
    { ...ok, processes: [{ ...ok.processes[0], name: "directory/private.exe" }] },
  ]) expect(crossing(bad)).toBeUndefined();
  expect(crossing(ok)).toEqual(ok);
  const dispatch = { home: ok.owner!.home, crossing: ok };
  expect(dispatchRecord(dispatch)).toEqual(dispatch);
  expect(dispatchRecord({ ...dispatch, maxBody: 64 })).toBeUndefined();
  expect(dispatchRecord({ ...dispatch, expiry: 42 })).toBeUndefined();
  const vm = toCross("provider:abc", "wsl");
  expect(dispatchRecord({ ...dispatch, crossing: vm })).toEqual({ ...dispatch, crossing: vm });
  expect(crossing(vm, "windows")).toEqual(vm);
  expect(crossing(vm, "linux")).toBeUndefined();
  expect(crossing({ ...vm, sampledAt: undefined })).toBeUndefined();
  expect(crossing({ ...vm, processes: ok.processes })).toBeUndefined();
  expect(crossing({ ...vm, processes: [...vm.processes, ...vm.processes] })).toBeUndefined();
  expect(crossing({ ...vm, sampledAt: Number.MAX_SAFE_INTEGER })).toBeUndefined();
});

test("memory monitor defaults off and accepts only MiB lines with an exact safe byte count", () => {
  expect(mergeConfig({}, () => {}).values.queue).toMatchObject({ memoryMonitor: false, memoryLineMiB: 0 });
  expect(mergeConfig({ queue: { memoryMonitor: true, memoryLineMiB: 7 } }, () => {}).values.queue.memoryLineMiB).toBe(7);
  expect(() => mergeConfig({ queue: { memoryLineMiB: -1 } }, () => {})).toThrow("at least 0");
  const max = 8_589_934_591;
  expect(mergeConfig({ queue: { memoryLineMiB: max } }, () => {}).values.queue.memoryLineMiB).toBe(max);
  expect(Number.isSafeInteger(lineBytes(1, max))).toBe(true);
  expect(() => mergeConfig({ queue: { memoryLineMiB: max + 1 } }, () => {})).toThrow("at most 8589934591");
});

test("pipe byte frames are bounded before decode and terminate on invalid lines or an EOF fragment", () => {
  const decoded: unknown[] = [], errors: string[] = [];
  const read = () => frames((v) => { if (v === undefined) return false; decoded.push(v); return true; }, (log) => errors.push(log));
  const f = read();
  f.read(Buffer.from('{"x":'));
  f.read(Buffer.from('1}\r\n{"y":2}\n'));
  expect(decoded).toEqual([{ x: 1 }, { y: 2 }]);
  f.read(Buffer.alloc(FRAME_BYTES - 1, 0x61)); expect(errors).toHaveLength(0);
  f.read(Buffer.from('PRIVATE_FIXTURE\n{"not":"read"}\n'));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("oversize frame");
  expect(errors[0]).not.toContain("PRIVATE_FIXTURE");
  f.read(Buffer.from('{"not":"read"}\n')); expect(decoded).toHaveLength(2);
  const invalid = read();
  invalid.read(Buffer.from("!\n".repeat(16))); expect(errors).toHaveLength(1);
  invalid.read(Buffer.from("!\n")); expect(errors.at(-1)).toContain("invalid frames");
  const truncated = read(); truncated.read(Buffer.from("{")); truncated.end();
  expect(errors.at(-1)).toContain("unterminated frame");
});

test("a valid low-line producer burst passes; a stream beyond the producer's lifetime bound retires", () => {
  const line = lineBytes(corpus.total, 1);
  const rows = Array.from({ length: 151 }, (_, i): ProcessSample => ({
    pid: i + 1, parent: 0, start: "123", bytes: line + 1, name: "fixture", labels: "unlabelled",
  }));
  const produced = crossings(group(rows), "linux", line, corpus.available);
  expect(produced).toHaveLength(151);
  const errors: string[] = [], pids: number[] = [];
  const input = frames((value) => {
    const frame = crossing(value, "linux");
    if (!frame) return false;
    pids.push(frame.processes[0]!.pid);
    return true;
  }, (reason) => errors.push(reason));
  const pack = (frame: Crossing) => JSON.stringify(frame) + "\n";
  input.read(Buffer.from(produced.slice(0, 150).map(pack).join("")));
  expect(pids).toEqual(rows.slice(0, 150).map((p) => p.pid));
  expect(errors).toEqual([]);
  input.read(Buffer.from(pack(produced[150]!)));
  expect(pids.at(-1)).toBe(151);
  // A sampler cannot legitimately repeat a report this many times. Even correctly
  // framed, valid-looking messages cannot keep the service parsing forever.
  input.read(Buffer.from(pack(produced[0]!).repeat(MAX_STREAM_FRAMES - produced.length + 1)));
  expect(pids).toHaveLength(MAX_STREAM_FRAMES);
  expect(errors).toEqual([expect.stringContaining("frame flood")]);
  input.read(Buffer.from(pack(produced[0]!)));
  expect(pids).toHaveLength(MAX_STREAM_FRAMES);
});

test("malformed UTF-8, invalid JSON and arbitrary fragmented records cannot become crossing facts", () => {
  const row = toCross("valid", "wsl"), fixture = Buffer.from(JSON.stringify(row) + "\n");
  const out: Crossing[] = [], stops: string[] = [];
  const intake = () => frames((data) => {
    const parsed = crossing(data, "windows");
    if (!parsed) return false;
    out.push(parsed);
    return true;
  }, (s) => stops.push(s));
  let seed = 2010;
  const rng = () => (seed = (seed * 48271) % 2147483647);
  for (let i = 0; i < 120; i++) {
    const stream = intake();
    const bad = Buffer.from(fixture);
    // Corrupt a JSON key/value before arbitrarily fragmenting both rows; the original must still pass.
    bad[rng() % (bad.length - 1)] = 0xff;
    const input = Buffer.concat([bad, fixture]);
    for (let start = 0, end; start < input.length; start = end) {
      end = start + 1 + (rng() % 41);
      stream.read(input.subarray(start, end));
    }
    stream.end();
  }
  expect(stops).toEqual([]);
  expect(out).toEqual(Array.from({ length: 120 }, () => row));
});

test("registration only accepts a bounded record for this holder PID", async () => {
  const root = await tempHome(), file = join(root, "service-local.json");
  await writeFile(file, "{");
  expect(await registeredInstance(file, 104)).toBeUndefined();
  const reg = JSON.stringify({ pid: 105, id: instance, password: "fixture_private_sentinel" });
  await writeFile(file, reg.padEnd(RECORD_BYTES + 1, " "));
  expect(await registeredInstance(file, 105)).toBeUndefined();
  await writeFile(file, reg.padEnd(RECORD_BYTES, " "));
  expect(await registeredInstance(file, 104)).toBeUndefined();
  expect(await registeredInstance(file, 105)).toBe(instance);
  expect(RECORD_BYTES).toBe(4096);
});

const procStat = (comm: string, start = "100") => `10 (${comm}) S 8 ${"0 ".repeat(17)}${start} 1 0\n`;

test("proc stat keeps the complete name and positions later fields after its closing parenthesis", () => {
  for (const comm of ["bun", "worker pool", "a) b c", "weird )\n (process)", "agent-worker-12"]) {
    expect(statIdentity(procStat(comm), 10)).toEqual({ parent: 8, start: "100", comm });
  }
  expect(statIdentity(procStat("bun"), 11)).toBeUndefined();
  expect(statIdentity(procStat("bun", "not-a-tick"), 10)).toBeUndefined();
});

test("native sampler uses stat names, withholds invalid names without losing memory, and caches labels only for the birth", async () => {
  const root = await tempHome(), source = join(root, "10");
  await mkdir(source);
  const limitName = "agent-worker-12";
  expect(Buffer.byteLength(limitName)).toBe(15);
  await writeFile(join(source, "stat"), procStat(limitName));
  await writeFile(join(source, "status"), "Name:\ttest\nRssAnon:\t10 kB\nVmSwap:\t1 kB\n");
  await writeFile(join(root, "meminfo"), "MemTotal: 1400 kB\nMemAvailable: 520 kB\n");
  await writeFile(join(source, "environ"), `${LABELS[0]}=${sess}\0${LABELS[1]}=producer:abc\0${LABELS[2]}=/some/state/service-local.json\0`);
  const scan = procScanner(root);
  const good = await scan();
  expect(good).toMatchObject({ available: 532480, total: 1433600,
    rows: [{ pid: 10, parent: 8, start: "100", bytes: 11264, name: limitName, labels: { session: sess } }] });
  const old = await readFile(join(source, "environ"));
  await writeFile(join(source, "environ"), Buffer.concat([old, Buffer.alloc(256 * 1024, 1)]));
  await writeFile(join(source, "stat"), procStat("a) b c"));
  // A current name is sampled even when labels are cached. Invalid display characters cannot erase the measured bytes.
  expect((await scan()).rows[0]).toEqual({ ...good.rows[0]!, name: "(name withheld)" });
  await writeFile(join(source, "stat"), procStat("new worker", "101"));
  expect((await scan()).rows[0]).toMatchObject({ pid: 10, parent: 8, start: "101", bytes: 11264, name: "new worker", labels: "unreadable" });
});
