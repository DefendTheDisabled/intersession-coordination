import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readView } from "../../src/tui/core/isc.ts"
import { channel, channelItems, firstWindow, LATEST_WINDOW, markerLine, newerWindow, olderWindow, stamp, windowBounds, windowed, type ChannelWindow } from "../../src/tui/core/model.ts"
import { BUILDER, iscRoot, LEAD, message, opened, REVIEWER, type Root } from "./helpers/isc-root.ts"

// Close and reopen markers in the channel, from what this package's ISC prints for a closed and reopened job.
let r: Root
beforeAll(async () => {
  r = await iscRoot()
  await r.job("demo/open", [...opened(LEAD, [BUILDER, REVIEWER]), message(LEAD, "first"), { kind: "job_close", by: LEAD, note: "done" },
    { kind: "reopen", by: REVIEWER, reason: "Another case to check." }, { kind: "join", by: REVIEWER, groups: ["main"], start_at: 1 }, message(REVIEWER, "again")])
})
afterAll(() => r.dispose())

describe("job history markers in the channel", () => {
  test("close and reopen show in sequence position, one line each; joins stay out", async () => {
    const v = await readView(r.runner(), "demo/open", false)
    if (!v.ok) throw new Error(v.reason)
    const ch = channel(v.value.events)
    expect(ch.shown.map((e) => `${e.seq}:${e.kind}`)).toEqual(v.value.events.filter((e) => ["message", "job_close", "reopen"].includes(e.kind)).map((e) => `${e.seq}:${e.kind}`))
    expect(ch.shown.some((e) => e.kind === "join")).toBe(false)
    const close = ch.shown.find((e) => e.kind === "job_close")!, reopen = ch.shown.find((e) => e.kind === "reopen")!
    expect(close.seq).toBeLessThan(reopen.seq)
    // ── Closed by <id…> · <time> ──, the session shortened (a passing mention)
    expect(markerLine(close)).toBe(`── Closed by Lead-Opus@demo:ses_…abcdefgh · ${stamp(close.ts)} · "done" ──`)
    expect(markerLine(reopen)).toBe(`── Reopened by Reviewer-GPT@demo:ses_…qrstuvwx · ${stamp(reopen.ts)} · "Another case to check." ──`)
    expect(markerLine({ seq: 1, kind: "job_close", ts: close.ts, by: "a@p:ses_x", note: "done" })).toEndWith(` · "done" ──`)
  })
  test("the window counts messages; markers among the shown messages come with them", () => {
    const ev = (seq: number, kind: string) => ({ seq, kind, ts: "2026-10-30T14:00:00.000-05:00", by: "a@p:ses_x" })
    const events = [ev(1, "message"), ev(2, "job_close"), ev(3, "reopen"), ev(4, "message"), ev(5, "message")]
    expect(channel(events, 2)).toMatchObject({ earlier: 1, shown: [{ seq: 4 }, { seq: 5 }] })
    expect(channel(events, 3).shown.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    expect(channel(events, Infinity)).toMatchObject({ earlier: 0 })
  })
})

describe("the job page's window (OpenCode's jumpToOldest / loadNewer / jumpToLatest)", () => {
  const ev = (seq: number, kind = "message") => ({ seq, kind, ts: "2026-10-30T14:00:00.000-05:00", by: "a@p:ses_x" })
  // 1,000 messages, seq 1..1000, with a close/reopen pair after message 200 and a close before message one.
  const events = [ev(0, "job_close"), ...Array.from({ length: 1000 }, (_, i) => ev(i + 1)), ev(200.5, "job_close"), ev(200.6, "reopen")]
  const c = channelItems(events)
  const seqs = (w: ChannelWindow) => { const s = windowed(c, w).shown.filter((e) => e.kind === "message"); return [s[0]?.seq, s.at(-1)?.seq, s.length] }

  test("First shows the earliest 200; scrolling down loads 200 more, never more than 600 at once; it rejoins the end as the newest window", () => {
    let w = firstWindow(LATEST_WINDOW, 1000)
    expect(w).toEqual({ kind: "range", start: 0, end: 200 })
    expect(seqs(w)).toEqual([1, 200, 200])
    expect(windowed(c, w)).toMatchObject({ earlier: 0, later: 800, atEnd: false })
    expect(windowed(c, w).shown[0]!.kind).toBe("job_close") // a marker before message one comes with the first page
    expect(windowed(c, w).shown.slice(-2).map((e) => e.kind)).toEqual(["job_close", "reopen"]) // markers after message 200, before 201
    w = newerWindow(w, 1000); expect(seqs(w)).toEqual([1, 400, 400])
    w = newerWindow(w, 1000); expect(seqs(w)).toEqual([1, 600, 600])
    w = newerWindow(w, 1000); expect(seqs(w)).toEqual([201, 800, 600]) // the earliest page drops
    expect(windowed(c, w).shown[0]!.seq).toBe(201) // the markers before 201 go with the dropped page
    w = newerWindow(w, 1000)
    expect(w).toEqual({ kind: "latest", count: 600 }) // reached the end: it follows new messages again
    expect(seqs(w)).toEqual([401, 1000, 600])
    expect(windowed(c, w).atEnd).toBe(true)
    expect(newerWindow(w, 1000)).toBe(w)
  })
  test("Latest is the newest 200; scrolling up loads 200 earlier, dropping the newest past 600", () => {
    expect(seqs(LATEST_WINDOW)).toEqual([801, 1000, 200])
    let w = olderWindow(LATEST_WINDOW, 1000); expect(w).toEqual({ kind: "latest", count: 400 })
    w = olderWindow(w, 1000); expect(w).toEqual({ kind: "latest", count: 600 })
    w = olderWindow(w, 1000); expect(w).toEqual({ kind: "range", start: 200, end: 800 })
    expect(windowed(c, w)).toMatchObject({ earlier: 200, later: 200, atEnd: false })
    w = olderWindow(olderWindow(w, 1000), 1000); expect(w).toEqual({ kind: "range", start: 0, end: 600 })
    expect(olderWindow(w, 1000)).toBe(w)
    expect(firstWindow(w, 1000)).toBe(w) // already at message one: First only scrolls
  })
  test("a reread or window move draws the same event objects, so only new rows are drawn (no day dividers)", () => {
    const a = windowed(c, LATEST_WINDOW).shown
    const grown = channelItems([...events, ev(1001)])
    const b = windowed(grown, LATEST_WINDOW).shown
    expect(b.length).toBe(a.length) // the window slid by one message
    expect(b.filter((e) => a.includes(e)).length).toBe(b.length - 1) // every row is the same object but the new message
    expect(b.at(-1)!.seq).toBe(1001)
    expect(b.every((e) => e.kind === "message" || e.kind === "job_close" || e.kind === "reopen")).toBe(true)
  })
  test("live posts: an earlier window stays put; the newest window slides; short jobs have one window", () => {
    const w = firstWindow(LATEST_WINDOW, 1000)
    const grown = channelItems([...events, ev(1001), ev(1002)])
    expect(windowed(grown, w)).toMatchObject({ earlier: 0, later: 802, atEnd: false })
    expect(windowed(grown, LATEST_WINDOW).shown.at(-1)!.seq).toBe(1002)
    const short = channelItems(events.slice(0, 120))
    expect(firstWindow(LATEST_WINDOW, short.at.length)).toBe(LATEST_WINDOW)
    expect(windowBounds(LATEST_WINDOW, short.at.length)).toEqual({ start: 0, end: 119, atEnd: true })
    expect(windowBounds({ kind: "range", start: 0, end: 200 }, 0)).toEqual({ start: 0, end: 0, atEnd: true })
  })
})
