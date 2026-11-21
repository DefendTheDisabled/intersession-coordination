import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readArchived, readJobs, readQueue, readView, warnings } from "../../src/tui/core/isc.ts"
import { channel, groupJobs, messageHeader } from "../../src/tui/core/model.ts"
import type { ReadRequest, RunResult } from "../../src/tui/core/run.ts"
import { BUILDER, iscRoot, LEAD, message, opened, REVIEWER, type Root } from "./helpers/isc-root.ts"

// The readers against what this package's ISC prints, from a generated root.
let r: Root
beforeAll(async () => {
  r = await iscRoot()
  await r.job("demo/open", [...opened(), message(LEAD, "Start with the reader."), message(BUILDER, "Asked:", { tag: "NEED", to: [LEAD] }), message(LEAD, "One 🧭 more.")], "## Plan\nOne step.\n")
  await r.job("demo/closed", [...opened(), message(LEAD, "done"), { kind: "job_close", by: LEAD, note: "done" }])
  await r.archive("demo/archived", [...opened(), message(LEAD, "old"), { kind: "job_close", by: LEAD, note: "old" }], "## Old plan\n")
  await r.job("global/host-queue-1", opened(LEAD, [REVIEWER]))
})
afterAll(() => r.dispose())
const once = (result: RunResult, seen: ReadRequest[] = []) => async (request: ReadRequest) => { seen.push(request); return result }

describe("ISC reads from this package's ISC", () => {
  test("root status, archived status and grouping: Active open, Archived closed + archives", async () => {
    const live = await readJobs(r.runner()), arch = await readArchived(r.runner())
    if (!live.ok || !arch.ok) throw new Error(live.ok ? (arch as { reason: string }).reason : live.reason)
    const { active, archived } = groupJobs(live.value.jobs, arch.value.jobs)
    expect(active.map((j) => j.id).sort()).toEqual(["demo/open", "global/host-queue-1"])
    expect(archived.map((j) => [j.id, j.badge]).sort()).toEqual([["demo/archived", "archived"], ["demo/closed", "closed"]])
    expect(archived.find((j) => j.badge === "archived")!.location).toEndWith("archived.tar.gz")
    expect(arch.value.unreadable).toEqual([])
    expect(live.warnings).toEqual([])
  })

  test("view of a live job: plan, roster with last ISC record, events with full identities and addressees", async () => {
    const seen: ReadRequest[] = []
    const v = await readView(async (q, s, o) => { seen.push(q); return r.runner()(q, s, o) }, "demo/open", false)
    if (!v.ok) throw new Error(v.reason)
    expect(seen).toEqual([{ tool: "isc", op: "view", job: "demo/open" }])
    expect(v.value.source).toBe("live")
    expect(v.value.plan).toContain("One step.")
    expect(v.value.participants.every((p) => p.by.includes("@") && p.lastRecordTs)).toBe(true)
    const shown = channel(v.value.events).shown
    expect(shown.length).toBe(3)
    expect(messageHeader(shown.find((e) => e.to?.length)!).to).toEqual([`→ ${LEAD}`])
    expect(shown.some((e) => e.body?.includes("🧭"))).toBe(true)
  })

  test("view of an archive is requested with --archive and says so; a live/archive mismatch is refused, not drawn", async () => {
    const v = await readView(r.runner(), "demo/archived", true)
    if (!v.ok) throw new Error(v.reason)
    expect(v.value.source).toBe("archive")
    expect(v.value.archive).toEndWith("archived.tar.gz")
    const archived = await r.runner()({ tool: "isc", op: "view", job: "demo/archived", archive: true })
    expect((await readView(once(archived), "demo/archived", false)).ok).toBe(false)
  })

  test("a missing job is unavailable with ISC's own error", async () => {
    const v = await readView(r.runner(), "demo/nothing-here", false)
    expect(v).toMatchObject({ ok: false })
    if (!v.ok) expect(v.reason).toStartWith("NOT_FOUND: ")
  })

  test("an open empty machine queue, and one not open yet: both recorded facts, not failures", async () => {
    expect(await readQueue(r.runner())).toMatchObject({ ok: true, value: { open: true, claims: [] } })
    const empty = await iscRoot()
    try { expect(await readQueue(empty.runner())).toMatchObject({ ok: true, value: { open: false } }) } finally { await empty.dispose() }
  })

  test("a read that printed a warning succeeds and carries it", async () => {
    const live = await r.runner()({ tool: "isc", op: "status" })
    const v = await readJobs(once({ ...live, stderr: "isc: excluding /root/p/bad: invalid log\n" }))
    expect(v.ok && v.warnings).toEqual(["isc: excluding /root/p/bad: invalid log"])
  })
})

describe("warnings and malformed output", () => {
  const ok = (stdout: string): RunResult => ({ ok: true, code: 0, stdout, stderr: "", timedOut: false, aborted: false, error: null, elapsedMs: 1 })
  test("a success with stderr warnings carries them; ISC's error object is never a warning", () => {
    expect(warnings("isc: excluding C:\\r\\p\\x: invalid\n{\"ok\":false,\"error\":{\"code\":\"X\",\"message\":\"m\"}}\n")).toEqual(["isc: excluding C:\\r\\p\\x: invalid"])
  })
  test.each([["not json", "{"], ["wrong document", '{"command":"list"}'], ["bad job", '{"command":"status","scope":"root","root":"C:\\\\r","jobs":[{"id":1}]}']])("%s is unavailable", async (_, stdout) => {
    const v = await readJobs(once(ok(stdout)))
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toStartWith("malformed output")
  })
  test("a timeout is unavailable with its cause", async () => {
    const v = await readJobs(once({ ...ok(""), ok: false, code: null, timedOut: true, error: "timed out after 15000 ms" }))
    expect(v).toMatchObject({ ok: false })
    if (!v.ok) expect(v.reason).toContain("timed out after 15000 ms")
  })
})
