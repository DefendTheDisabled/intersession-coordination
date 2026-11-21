import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { Coalesce, Flights, jobMarkOf, Latest, sinceRead, type FileMark, type JobMark } from "../../src/tui/core/flight.ts"
import type { Read } from "../../src/tui/core/model.ts"

const good = <T,>(value: T): Read<T> => ({ ok: true, value, warnings: [], at: 0, elapsedMs: 0 })

describe("one read in flight per source", () => {
  test("a second caller joins the running read", async () => {
    const flights = new Flights()
    let calls = 0, release!: (v: Read<string>) => void
    const read = () => { calls++; return new Promise<Read<string>>((r) => { release = r }) }
    const a = flights.run("isc:status", read), b = flights.run("isc:status", read)
    expect(flights.inFlight("isc:status")).toBe(true)
    release(good("done"))
    expect(await a).toEqual(good("done"))
    expect(await b).toEqual(good("done"))
    expect(calls).toBe(1)
    expect(flights.inFlight("isc:status")).toBe(false)
  })

  test("different sources run independently", async () => {
    const flights = new Flights()
    let calls = 0
    await Promise.all([flights.run("a", async () => good(++calls)), flights.run("b", async () => good(++calls))])
    expect(calls).toBe(2)
  })

  test("the read is aborted only when its last caller unmounts; cancellation alone is undefined", async () => {
    const flights = new Flights()
    let readSignal!: AbortSignal
    const read = (signal: AbortSignal) => { readSignal = signal; return new Promise<Read<string>>(() => {}) }
    const page = new AbortController(), sidebar = new AbortController()
    const p = flights.run("k", read, page.signal), s = flights.run("k", read, sidebar.signal)
    page.abort()
    expect(await p).toBeUndefined()
    expect(readSignal.aborted).toBe(false)
    sidebar.abort()
    expect(await s).toBeUndefined()
    expect(readSignal.aborted).toBe(true)
    expect(flights.inFlight("k")).toBe(false)
  })

  test("a read that throws is a visible failure, not 'still reading'", async () => {
    const r = await new Flights().run("k", async () => { throw new Error("parser blew up") })
    expect(r).toMatchObject({ ok: false, reason: "read failed: parser blew up" })
  })
})

describe("latest selection", () => {
  test("a slow earlier selection's reply is discarded and its work aborted, in either reply order", async () => {
    const latest = new Latest(), shown: string[] = []
    const reply = (ms: number, v: string) => Bun.sleep(ms).then(() => v)
    const select = async (v: string, ms: number) => { const sel = latest.begin(); const r = await reply(ms, v); if (sel.current()) shown.push(r); return sel }
    const first = select("instance 1", 30), second = select("instance 2", 5)
    const [a, b] = await Promise.all([first, second])
    expect(shown).toEqual(["instance 2"])
    expect(a.signal.aborted).toBe(true)
    expect(b.signal.aborted).toBe(false)
    // reverse order: the later one replies last
    shown.length = 0
    const c = select("instance 1", 5), d = select("instance 2", 30)
    await Promise.all([c, d])
    expect(shown).toEqual(["instance 2"])
  })

  test("clear() abandons the current selection (an instance change drops the session pick)", () => {
    const latest = new Latest(), sel = latest.begin()
    latest.clear()
    expect(sel.current()).toBe(false)
    expect(sel.signal.aborted).toBe(true)
  })
})


describe("rereads coalesced under a burst of watch events", () => {
  test("one in flight, at most one queued: a burst of ten triggers costs two reads", async () => {
    let reads = 0, release!: () => void
    const c = new Coalesce(() => { reads++; return new Promise<void>((r) => { release = r }) })
    for (let i = 0; i < 10; i++) c.trigger()
    expect(reads).toBe(1)
    release(); await Bun.sleep(1)
    expect(reads).toBe(2) // the queued one, since the first may predate the appends
    release(); await Bun.sleep(1)
    expect(reads).toBe(2)
    expect(c.busy).toBe(false)
  })
  test("a trigger after the read finished starts a new one; close stops queued work", async () => {
    let reads = 0, release!: () => void
    const c = new Coalesce(() => { reads++; return new Promise<void>((r) => { release = r }) })
    c.trigger(); release(); await Bun.sleep(1)
    c.trigger(); expect(reads).toBe(2)
    c.trigger(); c.close(); release(); await Bun.sleep(1)
    expect(reads).toBe(2)
    c.trigger(); expect(reads).toBe(2)
  })
  test("a failing read does not stop later ones", async () => {
    let reads = 0
    const c = new Coalesce(async () => { reads++; throw new Error("boom") })
    c.trigger(); await Bun.sleep(1); c.trigger(); await Bun.sleep(1)
    expect(reads).toBe(2)
  })
})

describe("one ISC append, three root events: the settle delay (measured: lock created, log appended, lock removed, ~100 ms apart)", () => {
  test("events within the settle window cost one read; one arriving during the read queues one more", async () => {
    let reads = 0
    const c = new Coalesce(async () => { reads++; await Bun.sleep(30) }, 40)
    c.trigger(); await Bun.sleep(10); c.trigger(); await Bun.sleep(10); c.trigger()
    expect(reads).toBe(0)
    expect(c.busy).toBe(true) // settling counts as busy: the 2 s check stays quiet
    await Bun.sleep(40)
    expect(reads).toBe(1)
    c.trigger() // during the read
    await Bun.sleep(80)
    expect(reads).toBe(2)
    expect(c.busy).toBe(false)
  })
  test("close cancels a settling read", async () => {
    let reads = 0
    const c = new Coalesce(async () => { reads++ }, 20)
    c.trigger(); c.close(); await Bun.sleep(40)
    expect(reads).toBe(0)
  })
})

describe("sinceRead: a folder event or the 2 s tick rereads only what no read has seen", () => {
  const f = (size: number): FileMark => ({ size, mtimeMs: size })
  const m = (log: number | null, plan: number | null = 1): JobMark => ({ log: log === null ? null : f(log), plan: plan === null ? null : f(plan) })
  test("nothing before the first read or while one is due; a change in the log or the plan rereads; the same files do not", async () => {
    let seen: JobMark | undefined, now = m(10), busy = false, calls = 0
    const check = sinceRead(async () => now, () => seen, () => busy, () => { calls++ })
    await check(); expect(calls).toBe(0) // no read yet
    seen = m(10); await check(); expect(calls).toBe(0) // the lock's folder events: the log is as read
    now = m(20); busy = true; await check(); expect(calls).toBe(0) // a read is due anyway
    busy = false; await check(); expect(calls).toBe(1) // a merged or missed append
    seen = m(20); calls = 0; now = m(20, 2); await check(); expect(calls).toBe(1) // a plan-only write
    seen = m(20, 2); calls = 0; now = m(null, 2); await check(); expect(calls).toBe(1) // archived away
    seen = m(null, 2); calls = 0; await check(); expect(calls).toBe(0) // the read saw it missing too
  })
  test("a read that starts while the check is stat'ing wins: no second trigger", async () => {
    let seen: JobMark | undefined = m(10), calls = 0, release!: () => void
    const check = sinceRead(() => new Promise<JobMark>((r) => { release = () => r(m(20)) }), () => seen, () => false, () => { calls++ })
    const pending = check()
    seen = m(20) // a read began (triggered by the log's own event) and marked the new log
    release(); await pending
    expect(calls).toBe(0)
  })
  test("jobMarkOf: both files, null when missing", async () => {
    const stat = async (p: string) => { if (p.endsWith("plan.md")) throw new Error("ENOENT"); return f(7) }
    expect(await jobMarkOf("C:\\r\\p\\j\\events.jsonl", "C:\\r\\p\\j\\plan.md", stat)).toEqual({ log: f(7), plan: null })
  })
})