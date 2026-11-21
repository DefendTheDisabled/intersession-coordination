import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { FSWatcher } from "node:fs"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classify, RootWatch, type RootEvent, type WatchOpen } from "../../src/tui/core/watch.ts"

// One recursive watch on the ISC root, shared, closed with its last subscriber.
describe("which changes matter", () => {
  test("a job's log, plan and folder are named by job; lock, temp, archive and dot files are dropped", () => {
    expect(classify("demo\\coordination-job\\events.jsonl")).toEqual({ job: "demo/coordination-job", file: "events" })
    expect(classify("p/j/plan.md")).toEqual({ job: "p/j", file: "plan" })
    expect(classify("p\\j")).toEqual({ job: "p/j", file: "folder" })
    expect(classify("p")).toEqual({ job: null, file: "folder" })
    expect(classify(null)).toEqual({ job: null, file: "unknown" }) // the platform did not say: everyone rereads
    for (const f of ["p\\j\\events.jsonl.lock", "p\\j\\.plan.md.tmp", "p\\_archive\\j.tar.gz", ".git\\x", "p\\j\\sub\\events.jsonl"]) expect(classify(f)).toBeNull()
  })
})

class FakeWatcher extends EventEmitter { closed = false; close() { this.closed = true } }
const fake = () => {
  const s = { opened: 0, watcher: undefined as FakeWatcher | undefined, listener: undefined as ((e: string, f: string | null) => void) | undefined, throws: false }
  const open: WatchOpen = (_root, listener) => {
    if (s.throws) throw new Error("ENOENT")
    s.opened++; s.listener = listener as never; s.watcher = new FakeWatcher()
    return s.watcher as unknown as FSWatcher
  }
  return { s, open }
}

describe("one shared watch", () => {
  test("opened by the first subscriber, shared, closed with the last; events reach every subscriber", () => {
    const { s, open } = fake(), w = new RootWatch("C:\\root", open)
    const a: RootEvent[] = [], b: RootEvent[] = []
    const offA = w.subscribe((e) => a.push(e), () => {}), offB = w.subscribe((e) => b.push(e), () => {})
    expect(s.opened).toBe(1)
    s.listener!("change", "p\\j\\events.jsonl")
    s.listener!("change", "p\\j\\events.jsonl.lock")
    expect(a).toEqual([{ job: "p/j", file: "events" }])
    expect(b).toEqual(a)
    offA()
    expect(s.watcher!.closed).toBe(false)
    offB()
    expect(s.watcher!.closed).toBe(true)
  })
  test("a watch that cannot start, or fails later, tells each subscriber once; the next subscriber after all leave retries", async () => {
    const { s, open } = fake(), w = new RootWatch("C:\\root", open)
    s.throws = true
    let failed = 0
    const off = w.subscribe(() => {}, () => { failed++ })
    await Bun.sleep(1)
    expect(failed).toBe(1)
    expect(w.broken).toBe(true)
    let late = 0
    const off2 = w.subscribe(() => {}, () => { late++ }) // joins a broken watch: told at once
    await Bun.sleep(1)
    expect(late).toBe(1)
    off(); off2()
    s.throws = false
    let again = 0
    const off3 = w.subscribe(() => {}, () => { again++ })
    expect(s.opened).toBe(1)
    s.watcher!.emit("error", new Error("EPERM"))
    await Bun.sleep(1)
    expect(again).toBe(1)
    expect(s.watcher!.closed).toBe(true)
    off3()
  })
})

// Calibrated by a 120-run probe (idle and under load): appends to an existing log and later
// appends inside a folder created after the watch started were always reported; the FIRST file written
// within milliseconds of its new folder was reported only about half the time, its folder always. So a
// job's folder event counts as a change to that job, and this test asserts exactly what holds.
describe("the real instrument (Bun's recursive fs.watch on this machine)", () => {
  const until = async (cond: () => boolean) => { const t0 = performance.now(); while (!cond() && performance.now() - t0 < 1000) await Bun.sleep(5); return cond() }
  test("an append to a job's log is seen, named by job; a new job's folder, then its later traffic, too", async () => {
    const root = mkdtempSync(join(tmpdir(), "cp6w-"))
    try {
      mkdirSync(join(root, "p", "j"), { recursive: true })
      writeFileSync(join(root, "p", "j", "events.jsonl"), "{}\n")
      const w = new RootWatch(root), seen: RootEvent[] = []
      const off = w.subscribe((e) => seen.push(e), () => { throw new Error("watch failed") })
      // Let the watch arm first: the probe saw 30/30 at 0 ms. A later review, with TEMP
      // nested several folders deeper, saw this append to an existing log missed, at 0 ms and again after this 100 ms arm:
      // an unexplained delivery miss, recorded as a residual. The pages' stat checks (2 s on a job page) are the
      // fallback that still finds such a change; the watch opens with its first subscriber (core/watch.ts).
      await Bun.sleep(100)
      appendFileSync(join(root, "p", "j", "events.jsonl"), "{}\n")
      expect(await until(() => seen.some((e) => e.job === "p/j" && e.file === "events"))).toBe(true)
      mkdirSync(join(root, "p", "k"))
      writeFileSync(join(root, "p", "k", "events.jsonl"), "{}\n")
      expect(await until(() => seen.some((e) => e.job === "p/k"))).toBe(true) // the folder at least
      seen.length = 0
      await Bun.sleep(50)
      appendFileSync(join(root, "p", "k", "events.jsonl"), "{}\n")
      expect(await until(() => seen.some((e) => e.job === "p/k" && e.file === "events"))).toBe(true)
      // negative control: a lock file beside the log is never reported as the log. Settle first: a run of the full
      // file once saw one late "p/k events" delivery from the append above arrive ~200 ms after it.
      await Bun.sleep(400)
      seen.length = 0
      writeFileSync(join(root, "p", "k", "events.jsonl.lock"), "x")
      await Bun.sleep(150)
      expect(seen.filter((e) => e.file !== "folder")).toEqual([])
      off()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
