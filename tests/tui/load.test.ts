import "./clock-24h.ts"
/** OpenCode's own load for Open sessions (src/tui/core/load.ts, src/tui/v2/load.ts). Pure parts run on fixtures with
 * assertion-only mutants; the hook runs under stand-in services; one short real-process check runs the platform's sampler on
 * this test's own process tree. */
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import ts from "typescript"
import * as load from "../../src/tui/core/load.ts"
const source = (name: string) => readFileSync(join(import.meta.dir, "../../src/tui", name), "utf8")
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code.replace(/^import .*$/gm, "").replace(/^export /gm, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
function killed(check: (code: string) => unknown, code: string, from: string, to: string) {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  let failure: unknown
  try { check(code.replace(from, to)) } catch (e) { failure = e }
  if (failure === undefined) throw new Error(`mutation survived: ${from}`)
  if (!(failure instanceof Error) || failure instanceof SyntaxError || failure instanceof ReferenceError || !/expect\(/.test(`${failure.message}`)) throw new Error(`mutation failed by ${failure}, not an assertion: ${from}`)
}
const coreText = source("core/load.ts")
const core = (text = coreText) => compile(text, ["tree", "between", "loadLine", "parseStat", "parseIo"], { readdirSync() {}, readFileSync() {} })
const u = (start: number, cpuMs: number, read: number | null = 0, write: number | null = 0): load.Usage => ({ start, cpuMs, read, write })

test("Linux /proc parsers: fields count from the name's last parenthesis; unreadable text gives null; two mutations killed", () => {
  const stat = "4242 (node (worker) x) S 4100 4242 4100 0 -1 4194560 100 0 0 0 250 70 0 0 20 0 11 0 98765 1000 200 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0"
  const io = "rchar: 9000\nwchar: 8000\nsyscr: 10\nsyscw: 11\nread_bytes: 4096\nwrite_bytes: 12288\ncancelled_write_bytes: 0\n"
  const check = (text: string) => {
    const m = core(text)
    expect(m.parseStat(stat)).toEqual({ ppid: 4100, ticks: 320, start: 98765 })
    expect(m.parseStat("1 (init) S 0 1 1 0 -1 0 0 0 0 0 5 6 0 0 20 0 1 0 2 0 0")).toEqual({ ppid: 0, ticks: 11, start: 2 })
    expect(m.parseStat("garbage")).toBeNull(); expect(m.parseStat("7 (x) S")).toBeNull()
    expect(m.parseIo(io)).toEqual({ read: 4096, write: 12288 }) // the storage layer's bytes, not rchar/wchar
    expect(m.parseIo("rchar: 1\n")).toBeNull()
  }
  check(coreText)
  killed(check, coreText, 'text.lastIndexOf(")")', 'text.indexOf(")")')
  killed(check, coreText, 'field("read_bytes")', 'field("rchar")')
})

test("tree: the root and its descendants, a child only when it started no earlier than its parent; two mutations killed", () => {
  // 10 root (start 100) > 11 (start 200) > 12 (300). 13's parent ID is 10 but it started at 50, before this 10: a reused ID's stranger.
  // 20 is unrelated. 14 has parent 99, which no longer exists: out of reach.
  const links: [number, number][] = [[10, 1], [11, 10], [12, 11], [13, 10], [20, 1], [14, 99], [10, 10]]
  const usage: Record<number, load.Usage> = { 10: u(100, 1), 11: u(200, 2), 12: u(300, 3), 13: u(50, 4), 20: u(10, 5), 14: u(400, 6) }
  const check = (text: string) => {
    const m = core(text), t = m.tree(links, 10, (pid: number) => usage[pid] ?? null)
    expect([...t.keys()]).toEqual(["10@100", "11@200", "12@300"])
    expect(m.tree(links, 77, () => null).size).toBe(0) // no root: nothing, never a guess
    let reads = 0; m.tree([[11, 10], [11, 10]], 10, (pid: number) => { reads++; return usage[pid] ?? null }); expect(reads).toBe(2) // each process read once
    // A cycle of equal start times (a guard: real reuse cannot give one) ends. Checked after the read count, which a missing guard fails first.
    expect([...m.tree([[11, 10], [10, 11]], 10, () => u(100, 1)).keys()]).toEqual(["10@100", "11@100"])
  }
  check(coreText)
  killed(check, coreText, "if (c && c.start >= u.start)", "if (c)")
  killed(check, coreText, "if (seen.has(child)) continue", "if (false) continue")
})

test("between: differences for processes in both, a new one from its start, an older one newly reached ignored, unreadable I/O propagates; three mutations killed", () => {
  const a: load.Snapshot = { at: 10_000, procs: new Map([["1@0", u(0, 1_000, 5_000, 1_000)], ["2@5", u(5, 400, 0, 0)], ["3@6", u(6, 900, 0, 0)]]) }
  const b: load.Snapshot = { at: 12_000, procs: new Map([["1@0", u(0, 2_000, 9_000, 3_000)], ["2@5", u(5, 1_400, 0, 4_000)], // 3 ended: its last interval is lost
    ["4@11000", u(11_000, 500, 1_000, 0)], ["5@7000", u(7_000, 9_999, 9_999, 9_999)]]) }   // 4 started in the interval; 5 was running at `a` but not reached then
  const check = (text: string) => {
    const m = core(text), l = m.between(a, b, 4)
    expect(l.cpu).toBeCloseTo((1_000 + 1_000 + 500) / (2_000 * 4)) // 2.5 s of CPU over 2 s on 4 cores
    expect(l.read).toBeCloseTo((4_000 + 0 + 1_000) * 1000 / 2_000); expect(l.write).toBeCloseTo((2_000 + 4_000 + 0) * 1000 / 2_000)
    const partial = { at: 12_000, procs: new Map([...b.procs, ["2@5", u(5, 1_400, null, null)]]) }
    const p = m.between(a, partial, 4); expect(p.read).toBeNull(); expect(p.write).toBeNull(); expect(p.cpu).toBeCloseTo(l.cpu) // never a partial sum
    expect(m.between(b, a, 4)).toBeNull(); expect(m.between(a, b, 0)).toBeNull(); expect(m.between(a, { at: Number.NaN, procs: b.procs }, 4)).toBeNull() // an unreadable clock
  }
  check(coreText)
  killed(check, coreText, "(now.start >= a.at ? { start: now.start, cpuMs: 0, read: 0, write: 0 } : null)", "({ start: now.start, cpuMs: 0, read: 0, write: 0 })")
  killed(check, coreText, "now.start >= a.at ?", "true ?")
  killed(check, coreText, "cpu / (dt * cores)", "cpu / dt")
  killed(check, coreText, "if (!(dt > 0) || !Number.isFinite(dt) || !(cores > 0))", "if (dt <= 0 || !(cores > 0))")
})

test("loadLine: CPU as a share of the machine, rates in readable units, the I/O part left out when unreadable; two mutations killed", () => {
  const check = (text: string) => {
    const m = core(text)
    expect(m.loadLine({ cpu: 0.234, read: 3.2 * 1024 ** 2, write: 120 * 1024 }, "I/O")).toBe("OpenCode: CPU 23% of machine · I/O read 3.2 MB/s · write 120 KB/s")
    expect(m.loadLine({ cpu: 0.0042, read: 0, write: 512 }, "disk")).toBe("OpenCode: CPU 0.4% of machine · disk read 0 B/s · write 512 B/s")
    expect(m.loadLine({ cpu: 1, read: 2.5 * 1024 ** 3, write: 15 * 1024 ** 2 }, "I/O")).toBe("OpenCode: CPU 100% of machine · I/O read 2.5 GB/s · write 15 MB/s")
    expect(m.loadLine({ cpu: 0.05, read: null, write: null }, "I/O")).toBe("OpenCode: CPU 5.0% of machine")
  }
  check(coreText)
  killed(check, coreText, "if (l.read !== null && l.write !== null)", "if (true)")
  killed(check, coreText, "bytes >= 1024 ** 2 ? [bytes / 1024 ** 2, \"MB\"]", "bytes >= 1024 ** 2 ? [bytes / 1000 ** 2, \"MB\"]")
})

/** The hook under stand-ins: `server.info` replies are held until the test answers them, and the reconnect callback is reachable. */
function hookOf(code: string) {
  let mounted!: () => void, ticker!: () => void, connected!: () => void, cleared = false, closed = 0, value: string | null = null
  const cleanups: (() => void)[] = [], fired: Promise<unknown>[] = [], replies: ((v: any) => void)[] = [], samples: load.Snapshot[] = [], sampled: number[] = []
  const sampler = { io: "I/O", sample: (pid: number) => { sampled.push(pid); return samples.shift() ?? { at: 99_000, procs: new Map() } }, close: () => { closed++ } }
  const m = compile(code, ["useLoad"], {
    availableParallelism: () => 4, hostname: () => "here", between: load.between, loadLine: load.loadLine, openSampler: async () => sampler,
    fire: (w: () => Promise<unknown>) => { fired.push(w()) }, createSignal: () => [() => value, (v: string | null) => { value = v }],
    onMount: (f: () => void) => { mounted = f }, onCleanup: (f: () => void) => { cleanups.push(f) },
    setInterval: (f: () => void, ms: number) => { expect(ms).toBe(5_000); ticker = f; return 1 }, clearInterval: () => { cleared = true } }) // the sampling interval, pinned
  const api = { client: { server: { info: () => new Promise((resolve, reject) => replies.push((v) => v instanceof Error ? reject(v) : resolve(v))) } },
    data: { on: (_event: string, f: () => void) => { connected = f; return () => {} } } }
  const line = m.useLoad({ api })
  const turn = () => new Promise((r) => setTimeout(r, 0))
  return { line, samples, sampled, replies, get closed() { return closed }, get cleared() { return cleared },
    mount: async () => { mounted(); await turn() }, tick: () => ticker(), connect: async () => { connected(); await turn() },
    answer: async (i: number, v: any) => { replies[i]!(v); await turn(); await turn() }, unmount: () => cleanups.forEach((f) => f()) }
}
const snap = (at: number, cpuMs: number, write: number, start = 1_000, pid = 7): load.Snapshot => ({ at, procs: new Map([[`${pid}@${start}`, u(start, cpuMs, 0, write)]]) })
test("useLoad: this machine's server only, sampled every 5 s, a line after two samples, none when unreadable, a stale lookup or a reused ID never counted; five mutations killed", async () => {
  const text = source("v2/load.ts")
  const check = async (code: string) => {
    let h = hookOf(code); h.samples.push(snap(3_000, 0, 0), snap(6_000, 3_000, 3 * 1024 ** 2))
    await h.mount(); await h.answer(0, { hostname: "here", pid: 7 }); h.tick()
    expect(h.line()).toBe("OpenCode: CPU 25% of machine · I/O read 0 B/s · write 1.0 MB/s")
    h.unmount(); expect(h.cleared).toBe(true); expect(h.closed).toBe(1)
    h = hookOf(code); h.samples.push(snap(3_000, 0, 0), snap(6_000, 3_000, 0)); await h.mount(); await h.answer(0, { hostname: "elsewhere", pid: 7 }); h.tick()
    expect(h.line()).toBeNull(); expect(h.sampled).toEqual([]) // another machine's process ID is never sampled
    h = hookOf(code); await h.mount(); await h.answer(0, new Error("down")); h.tick(); expect(h.line()).toBeNull()
    // A reconnect races the first lookup and answers first; the older answer, arriving last, must not win.
    h = hookOf(code); await h.mount(); await h.connect(); await h.answer(1, { hostname: "here", pid: 22 }); await h.answer(0, { hostname: "here", pid: 11 })
    h.tick(); h.tick(); expect(h.sampled.length).toBeGreaterThan(0); expect(new Set(h.sampled)).toEqual(new Set([22]))
    // The server's ID later held by another process (a newer birth): no line, and the server is asked again.
    h = hookOf(code); h.samples.push(snap(3_000, 0, 0, 1_000), snap(6_000, 3_000, 0, 4_000)); await h.mount(); await h.answer(0, { hostname: "here", pid: 7 })
    h.tick(); expect(h.line()).toBeNull(); expect(h.replies.length).toBe(2)
    // An unreadable sample clock: no line, never NaN.
    h = hookOf(code); h.samples.push(snap(3_000, 0, 0), snap(Number.NaN, 3_000, 0)); await h.mount(); await h.answer(0, { hostname: "here", pid: 7 }); h.tick(); expect(h.line()).toBeNull()
  }
  await check(text)
  for (const [from, to] of [["if (s.hostname === hostname() && ", "if ("], ["onCleanup(() => { closed = true; epoch++; clearInterval(timer);", "onCleanup(() => { closed = true; epoch++;"],
    ["if (mine === epoch && !closed && pid !== null)", "if (pid !== null)"], ["else if (top.start !== root.start) {", "else if (false) {"],
    ["export const LOAD_EVERY_MS = 5_000", "export const LOAD_EVERY_MS = 3_000"]] as const) {
    if (text.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
    let failure: unknown; try { await check(text.replace(from, to)) } catch (e) { failure = e }
    if (!(failure instanceof Error) || !/expect\(/.test(failure.message)) throw new Error(`mutation survived or failed outside an assertion: ${from}`)
  }
})

test("Windows startup: the native bindings are closed on every way out except success, a thrown query included; one mutation killed", async () => {
  const run = async (text: string, fail: "throw" | "status") => {
    const closes: string[] = []
    const ffi = { FFIType: {}, ptr: () => 0, dlopen: (name: string) => ({ close: () => { closes.push(name) }, symbols: {
      NtQuerySystemInformation: () => { if (fail === "throw") throw new Error("boom"); return 0xc0000001 | 0 }, GetCurrentProcess: () => 0n, GetProcessTimes: () => 1 } }) }
    const m = compile(text.replace('await import("bun:ffi")', "ffi"), ["windows"], { readdirSync() {}, readFileSync() {}, ffi })
    let out: unknown; try { out = await m.windows() } catch (e) { out = e }
    return { out, closes: closes.sort() }
  }
  const check = async (text: string) => {
    if (process.arch !== "x64" && process.arch !== "arm64") return
    const thrown = await run(text, "throw"); expect(thrown.out).toBeInstanceOf(Error); expect(thrown.closes).toEqual(["kernel32.dll", "ntdll.dll"])
    const refused = await run(text, "status"); expect(refused.out).toBeNull(); expect(refused.closes).toEqual(["kernel32.dll", "ntdll.dll"])
  }
  await check(coreText)
  const from = "} finally { if (!owned) nt.close() }"
  if (coreText.split(from).length !== 2) throw new Error("mutation not applied exactly once")
  let failure: unknown; try { await check(coreText.replace(from, "} finally { }")) } catch (e) { failure = e }
  if (!(failure instanceof Error) || !/expect\(/.test(failure.message)) throw new Error("mutation survived or failed outside an assertion")
})
test("Windows layout guard: the real layout gives a sampler; a copy with the parent or creation-time offset shifted gives none", async () => {
  if (process.platform !== "win32") return
  expect(await load.openSampler()).not.toBeNull() // the positive: this Windows matches the documented values
  const dir = mkdtempSync(join(tmpdir(), "console-load-guard-"))
  try {
    for (const [from, to] of [["ppid: 0x58", "ppid: 0x60"], ["create: 0x20", "create: 0x28"]] as const) {
      if (coreText.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
      const file = join(dir, `load-${from.split(":")[0]}.ts`); writeFileSync(file, coreText.replace(from, to))
      const mutant = await import(file), s = await mutant.openSampler()
      expect(s).toBeNull() // a wrong layout shows no line, never wrong numbers
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("real sampler on this test's own process tree: a busy child is counted, its CPU as a share of the machine", async () => {
  const sampler = await load.openSampler()
  if (process.platform !== "win32" && process.platform !== "linux") { expect(sampler).toBeNull(); return }
  expect(sampler).not.toBeNull()
  try {
    const a = sampler!.sample(process.pid)
    expect(a.procs.size).toBeGreaterThan(0)
    const busy = Bun.spawn([process.execPath, "-e", "const t = Date.now() + 1200; while (Date.now() < t) {}"], { stdout: "ignore", stderr: "ignore" })
    await Bun.sleep(900)
    const b = sampler!.sample(process.pid)
    // A child started after `a` counts from its start only when its start and `a.at` share one clock (the WSL lesson: 0 counted otherwise).
    expect(b.procs.get([...b.procs.keys()].find((k) => k.startsWith(`${busy.pid}@`))!)!.start).toBeGreaterThanOrEqual(a.at)
    expect([...b.procs.keys()].some((k) => k.startsWith(`${busy.pid}@`))).toBe(true)
    const l = load.between(a, b, availableParallelism())!
    // The child spun one core for most of the interval; a loaded machine slows it, so the floor is generous.
    expect(l.cpu * availableParallelism()).toBeGreaterThan(0.3); expect(l.cpu).toBeLessThan(1)
    expect(sampler!.io).toBe(process.platform === "win32" ? "I/O" : "disk")
    await busy.exited
  } finally { sampler!.close() }
})
