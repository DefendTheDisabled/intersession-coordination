import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readArchived, readJobs, readQueue, type QueueClaim } from "../../src/tui/core/isc.ts"
import { isQueueJob } from "../../src/tui/core/model.ts"
import { archiveJob, counterLine, fitJobRow, JOBS_ROW, jobOptions, jobsNotices, LOADING, newBelowLine, notSentText, notUpdatedLine, oneToast, participantsText, participantTable, postToasts, QUEUE_PAGE_LINE, queueLines, readOnlyLine, sidebarJobs, sidebarNote, sidebarTime, stopConfirmOne, stopConfirmTwo, stopMessage, stopUnconfirmedLine, STOP_WARNING, technicalLine, type Line } from "../../src/tui/core/present.ts"
import type { ReadRequest, RunResult } from "../../src/tui/core/run.ts"
import { BUILDER, iscRoot, LEAD, message, opened, REVIEWER, type Root } from "./helpers/isc-root.ts"

// What each screen says, fed through the real readers and this package's ISC where ISC prints the input. Failures
// still show; lower-layer text never does.
const ok = (stdout: string, stderr = ""): RunResult => ({ ok: true, code: 0, stdout, stderr, timedOut: false, aborted: false, error: null, elapsedMs: 5 })
let r: Root
const out: Record<string, string> = {}
beforeAll(async () => {
  r = await iscRoot()
  await r.job("demo/open", [...opened(), message(LEAD, "a"), message(BUILDER, "b")])
  await r.job("demo/closed", [...opened(), message(LEAD, "done"), { kind: "job_close", by: LEAD, note: "done" }])
  await r.archive("demo/archived", [...opened(), message(LEAD, "old"), { kind: "job_close", by: LEAD, note: "old" }])
  await r.job("global/host-queue-1", opened(LEAD, [REVIEWER]))
  for (const op of ["status", "status-archived", "queue"] as const) out[op] = (await r.runner()({ tool: "isc", op })).stdout
})
afterAll(() => r.dispose())
const builder = (name: "status-live" | "status-archived" | "queue") => out[name === "status-live" ? "status" : name]!
const texts = (lines: Line[], tone?: Line["tone"]) => lines.filter((l) => !tone || l.tone === tone).map((l) => l.text)
const runner = (by: Record<string, RunResult>) => async (r: ReadRequest) => by[r.op]!
const STAMP = /^\d\d-\d\d \d\d:\d\d$/
/** Internal words, which no row, toast or dialog shows. */
const T2 = /\b(helper|instance|generation|record|receipt|health check|census|claim|audit|R1|headless)\b|warning:|Interlink could/i

describe("sidebar and /jobs", () => {
  test("the sidebar: Loading..., No open jobs, and a failed update that keeps the rows and says how old they are", () => {
    const at = new Date(2026, 9, 30, 19, 20).getTime()
    expect(sidebarNote(undefined, undefined, 0)!.text).toBe("Loading...")
    expect(sidebarNote({ ok: true, value: { jobs: [] }, warnings: [], at: 0, elapsedMs: 0 }, undefined, 0)!.text).toBe("No open jobs")
    expect(sidebarNote({ ok: true, value: { jobs: [] }, warnings: [], at: 0, elapsedMs: 0 }, undefined, 3)).toBeNull()
    const failed = { ok: false as const, reason: "timed out after 15000 ms", at: at + 60_000 }
    expect(sidebarNote(failed, { at }, 3)).toEqual({ tone: "muted", text: "Not updated since 10-30 19:20" }) // the last good read's time
    expect(sidebarNote(failed, undefined, 0)!.text).toBe("Failed to load jobs") // never loaded: nothing to date
  })
  test("/jobs: Active then Archived, footers 'N participants · M messages · MM-DD HH:MM'; a closed live job says `closed`, an archived one nothing", async () => {
    const live = await readJobs(runner({ status: ok(builder("status-live")) }))
    const arch = await readArchived(runner({ "status-archived": ok(builder("status-archived")) }))
    if (!live.ok || !arch.ok) throw new Error("read failed")
    const opts = jobOptions(live.value.jobs, arch.value.jobs)
    expect(opts.map((o) => o.category)).toEqual([...opts.filter((o) => o.category === "Active"), ...opts.filter((o) => o.category === "Archived")].map((o) => o.category))
    const open = opts.find((o) => o.title === "demo/open")!
    expect(open.footer).toMatch(/^\d+ participants? · [\d,]+ messages? · \d\d-\d\d \d\d:\d\d$/)
    const demo = live.value.jobs.find((j) => j.id === "demo/open")!
    expect(jobOptions([{ ...demo, messageCount: 1 }], [])[0]!.footer).toContain(" · 1 message · ")
    expect(opts.find((o) => o.title === "demo/closed")!.footer).toMatch(/^closed · \d+ participants? · /)
    expect(opts.find((o) => o.title === "demo/archived")!.footer).toMatch(/^\d+ participants? · /) // the Archived heading says it
    expect(sidebarTime(jobOptions([demo], [])[0]!.value)).toMatch(STAMP)
  })
  test("/jobs rows fit OpenCode's budget beside the name: the label gives way first, phrase by phrase, keeping its badge", () => {
    const rest = ["1 participant", "1 message", "10-31 07:12"], cells = (s: string) => Bun.stringWidth(s)
    expect(JOBS_ROW).toBe(88 - 12) // the large dialog (ui/dialog.tsx:30) less a DialogSelect row's chrome (util/dialog-width.ts)
    expect(fitJobRow("demo/landing-review", null, rest)).toEqual({ footer: "1 participant · 1 message · 10-31 07:12", titleWidth: 76 - 39 })
    const name = "coordination/console-build-review", f = fitJobRow(name, "closed", rest)
    expect(f.footer).toBe("closed · 1 participant · 1 message") // the time gave way; the badge stayed
    expect(cells(name) + cells(f.footer)).toBeLessThanOrEqual(76)
    expect(f.titleWidth).toBeGreaterThanOrEqual(cells(name)) // the name is not cut while the label can give way
    // a name too long for any whole phrase: the label is cut, to 8 cells, and then the dialog cuts the name at titleWidth
    expect(fitJobRow(`${"p".repeat(70)}/x`, "closed, and more words", rest)).toEqual({ footer: "closed,…", titleWidth: 68 })
    expect(fitJobRow(name, "machine queue", rest).footer).toStartWith("machine queue · ")
  })
  test("the machine queue: in /jobs under Active, labelled; never in the sidebar (the builder's real global/host-queue-1)", async () => {
    const live = await readJobs(runner({ status: ok(builder("status-live")) }))
    if (!live.ok) throw new Error("read failed")
    const q = live.value.jobs.find((j) => j.id === "global/host-queue-1")!
    expect(q.status).toBe("open")
    const row = jobOptions(live.value.jobs, []).find((o) => o.title === q.id)!
    expect(row.category).toBe("Active")
    expect(row.footer).toMatch(/^machine queue · \d+ participants? · [\d,]+ messages? · /) // the same slots, the badge first
    // Latest activity would put it in the sidebar's five: it is left out, and the others keep their order.
    const newest = { ...q, lastActivity: "2099-01-01T00:00:00.000Z" }
    const others = live.value.jobs.filter((j) => j !== q)
    expect(sidebarJobs([newest, ...others]).map((r) => r.id)).toEqual(sidebarJobs(others).map((r) => r.id))
    expect(sidebarJobs([newest, ...others]).some((r) => isQueueJob(r.id))).toBe(false)
    expect(sidebarJobs(others).length).toBeGreaterThan(0)
    // The family pattern: global/host-queue-<n> only.
    expect(["global/host-queue-1", "global/host-queue-12"].every(isQueueJob)).toBe(true)
    expect(["global/host-queue-0", "global/host-queue-x", "demo/host-queue-1", "global/host-queue-1/x"].some(isQueueJob)).toBe(false)
    expect(QUEUE_PAGE_LINE).toBe("Machine queue · read only")
  })
  test("/jobs Problems: failed reads and unreadable archives are shown, never an empty list; ISC's warnings are not", async () => {
    const live = await readJobs(runner({ status: ok(builder("status-live")) }))
    const arch = await readArchived(runner({ "status-archived": ok(builder("status-archived"), "isc: archive index slow") }))
    expect(texts(jobsNotices(live, arch))).toEqual([]) // a warning is for agents
    const failed = jobsNotices({ ok: false, reason: "NOT_FOUND: no root", at: new Date(2026, 9, 30, 9, 5).getTime() }, undefined)
    expect(texts(failed)).toEqual(["Failed to load jobs"])
    expect(texts(jobsNotices(undefined, { ok: false, reason: "x", at: 0 }))).toEqual(["Failed to load archived jobs"])
    expect(texts(jobsNotices(live, { ok: true, value: { jobs: [], unreadable: [{ archive: "C:\\r\\demo\\_archive\\old-run.tar.gz", reason: "duplicate member" }] }, warnings: [], at: 0, elapsedMs: 1 })))
      .toEqual(["Failed to load archived job demo/old-run"])
    expect(archiveJob("/r/p/_archive/x.tar.gz")).toBe("p/x")
    expect(archiveJob("C:\\r\\odd.zip")).toBe("odd.zip") // not ISC's layout: its file name, never a guessed job
  })
})

describe("job page", () => {
  test("read-only lines replace the box; an open live job has none", () => {
    expect(readOnlyLine("live", "closed")).toBe("Closed · read only")
    expect(readOnlyLine("archive", "closed")).toBe("Archived · read only")
    expect(readOnlyLine("live", "open")).toBeNull()
  })
  test("a failed archive reread keeps the last list and says how old it is", () => {
    const at = new Date(2026, 9, 30, 22, 10).getTime()
    expect(texts(jobsNotices(undefined, { ok: true, value: { jobs: [], unreadable: [] }, warnings: [], at, elapsedMs: 1 }, { ok: false, reason: "timed out after 15000 ms", at: at + 9e5 })))
      .toEqual(["Archived jobs not updated since 10-30 22:10"])
    expect(notUpdatedLine(at)).toEqual({ tone: "muted", text: "Not updated since 10-30 22:10" })
    expect(LOADING).toBe("Loading...")
  })
  test("the message box: a counter only past 7,500; sending shows nothing; a refusal or an unconfirmed post is a toast", () => {
    expect(counterLine(7_500)).toBeNull()
    expect(counterLine(7_812)).toEqual({ tone: "muted", text: "7,812 / 8,000" })
    expect(counterLine(8_001)).toEqual({ tone: "warning", text: "8,001 / 8,000 · too long" })
    expect(postToasts({ kind: "sent", seq: 41, recipients: 3, wakes: [] })).toEqual([])
    expect(postToasts({ kind: "not-sent", reason: "job demo/x is closed and rejects writes" })).toEqual([{ variant: "error", message: "Not sent: job is closed" }])
    expect(postToasts({ kind: "unknown", reason: "timed out after 15000 ms" })).toEqual([{ variant: "warning", message: "Not confirmed: check the job before resending" }])
    expect(newBelowLine(3)).toBe("↓ 3 new messages")
    expect(newBelowLine(1)).toBe("↓ 1 new message")
  })
  test("Not sent: the three reasons the user can act on, else plain `Not sent`", () => {
    expect(notSentText("the message is too long or holds a NUL character")).toBe("Not sent: message too long")
    expect(notSentText("addressees must be up to 16 ISC identities or sessions")).toBe("Not sent: more than 16 mentions")
    expect(notSentText("job demo/x is closed and rejects writes")).toBe("Not sent: job is closed")
    for (const r of ["spawn failed: ENOENT", "aborted before start", "job must be a canonical <project>/<id>", "VALIDATION: bad"]) expect(notSentText(r)).toBe("Not sent")
  })
  test("a wake that failed or is not confirmed: by agent name, failures then unknowns, never ISC's reasons", () => {
    const by = "Builder-Opus@other:ses_xaaaabbbb", other = "Builder-GPT@demo:ses_xijklmnop"
    const sent = (wakes: { by: string; reached: boolean; text: string }[]) => ({ kind: "sent" as const, seq: 11, recipients: 3, wakes })
    expect(postToasts(sent([{ by, reached: false, text: "not delivered: failed fake reach: the target refused" }])).map((t) => t.message)).toEqual(["Failed to wake Builder-Opus"])
    // after a running prefix; a wake that failed in cmdWrite; an unknown admission; unreported
    expect(postToasts(sent([
      { by, reached: false, text: "running, no tool call in progress; not delivered: busy elsewhere" },
      { by: other, reached: false, text: "wake failed: import timed out" },
      { by, reached: false, text: "admission unknown (message m1): do not resend; no answer" },
      { by: other, reached: false, text: "wake result unknown" },
    ])).map((t) => t.message)).toEqual(["Failed to wake Builder-Opus, Builder-GPT", "Wake not confirmed: Builder-Opus, Builder-GPT"])
    expect(postToasts(sent([{ by, reached: true, text: "idle since 02:10; pointer admitted to root ses_aaaa, asking it to start a turn" }]))).toEqual([]) // reached: nothing
  })
  test("one word for participants everywhere", () => {
    expect([participantsText(1), participantsText(4), participantsText(1200)]).toEqual(["1 participant", "4 participants", "1,200 participants"])
  })
  test("participants: a table headed participant · last wrote, latest first, no groups column", () => {
    const at = (h: number, m: number) => new Date(2026, 2, 14, h, m).toISOString()
    const t = participantTable([
      { by: "maker-gpt@other:ses_xre0002ij", sessionId: "s1", groups: ["main", "build"], lastRecordTs: at(8, 41) },
      { by: "lead-opus@demo:ses_xre0001ab", sessionId: "s2", groups: ["main"], lastRecordTs: at(8, 55) },
    ])
    expect(t.header.split(/\s{3,}/)).toEqual(["participant", "last wrote"])
    expect(t.rows[0]).toStartWith("lead-opus@demo:ses_xre0001ab")
    expect(t.rows[0]).toEndWith("03-14 08:55")
    expect(t.rows.join("\n")).not.toContain("build")
    expect(t.rows[1]!.indexOf("03-14")).toBe(t.header.indexOf("last wrote")) // aligned under the heading
    expect([t.header, ...t.rows].join("\n")).not.toMatch(/activ|record|groups/i)
  })
  test("participants wrap rather than clip when a row does not fit: identity, then the time under it", () => {
    const at = (h: number, m: number) => new Date(2026, 2, 14, h, m).toISOString()
    const ps = [{ by: "Organizer-Opus@group-coordination:ses_xhijklmno", sessionId: "s1", groups: ["main", "build"], lastRecordTs: at(8, 41) }]
    expect(participantTable(ps, 200).rows[0]).not.toContain("\n")
    const t = participantTable(ps, 55)
    expect(t.header).toBe("participant\n  last wrote")
    expect(t.rows[0]).toBe("Organizer-Opus@group-coordination:ses_xhijklmno\n  03-14 08:41")
    const narrow = participantTable(ps, 40).rows[0]!.split("\n")
    expect(narrow).toEqual(["Organizer-Opus@group-coordination", ":ses_xhijklmno", "  03-14 08:41"]) // broken before its `:`
    // every line within the width down to 13 cells (the time, 11, under its two-cell indent); below that the time cannot fit
    for (const w of [13, 20, 33, 40, 55, 70, 90]) for (const l of [participantTable(ps, w).header, ...participantTable(ps, w).rows].join("\n").split("\n")) expect(Bun.stringWidth(l), `w=${w} ${l}`).toBeLessThanOrEqual(w)
    expect(participantTable(ps, 20).rows[0]!.replace(/\s+/g, "")).toBe(`${ps[0]!.by}03-1408:41`) // nothing lost
  })
})

describe("Open sessions: machine queue", () => {
  test("the queue: one line when empty, from the builder's real empty queue", async () => {
    expect(texts(queueLines(await readQueue(runner({ queue: ok(builder("queue")) }))))).toEqual(["Machine queue · empty"])
    expect(texts(queueLines(undefined))).toEqual(["Machine queue · loading..."])
  })
  test("claims in plain words: In use, Its turn, 2nd in line, needs ~E min; a release shows; ISC's warnings do not", async () => {
    const claim = (seq: number, by: string, cls: string, eta: number, startedAt: string | null): QueueClaim =>
      ({ claim: seq, by, director: null, class: cls, eta, note: "n", state: "", waiting: "waiting", process: "alive", pending: "p", startedAt })
    const doc = { ...JSON.parse(builder("queue")), claims: [claim(41, "builder-gpt@other:ses_x2ijklmno", "timing", 25, new Date(2026, 9, 30, 19, 7).toISOString()), claim(44, "reviewer-gpt@demo:ses_x3qrstuvw", "gpu", 10, null)],
      warning: { claim: { seq: 39, by: "a@p:ses_x" }, release: { reason: "host process 4242 exited", ts: new Date(2026, 9, 30, 18, 0).toISOString() } } }
    const lines = queueLines(await readQueue(runner({ queue: ok(JSON.stringify(doc), "isc: rollover due soon") })))
    // each claim also carries its phrases, so a narrow page wraps between them under the line's text
    expect(lines.filter((l) => l.parts).map((l) => [l.parts!.join(" · "), l.indent])).toEqual(lines.filter((l) => l.parts).map((l) => [l.text.trimStart(), 2]))
    expect(lines[1]!.parts).toEqual(["In use", "builder-gpt@other:ses_…2ijklmno", "timing", "since 10-30 19:07", "needs ~25 min"])
    expect(texts(lines)).toEqual([
      "Machine queue",
      "  In use · builder-gpt@other:ses_…2ijklmno · timing · since 10-30 19:07 · needs ~25 min",
      "  2nd in line · reviewer-gpt@demo:ses_…3qrstuvw · gpu · needs ~10 min",
      "a@p:ses_x left the queue 10-30 18:00 · its work may still be running",
    ])
    const turn = queueLines(await readQueue(runner({ queue: ok(JSON.stringify({ ...doc, claims: [claim(44, "reviewer-gpt@demo:ses_x3qrstuvw", "gpu", 0, null)], warning: null })) })))
    expect(texts(turn)).toEqual(["Machine queue", "  Its turn · reviewer-gpt@demo:ses_…3qrstuvw · gpu"])
  })
  test("a failed queue read says how old the shown queue is, never 'empty'", async () => {
    const failed = { ok: false as const, reason: "timed out after 10000 ms", at: new Date(2026, 9, 30, 19, 20).getTime() }
    const good = await readQueue(runner({ queue: ok(builder("queue")) }))
    if (!good.ok) throw new Error("read failed")
    expect(texts(queueLines(failed, { ...good, at: new Date(2026, 9, 30, 19, 18).getTime() }))).toEqual(["Machine queue · not updated since 10-30 19:18"])
    expect(texts(queueLines(failed))).toEqual(["Machine queue · failed to load"])
  })
  test("Details: Technical is one muted line, empty parts dropped", () => {
    expect(technicalLine([null, "", "  "])).toBeNull()
    expect(technicalLine(["a", undefined, "b", "a"])).toEqual({ tone: "muted", text: "Technical: a · b" })
  })
})

describe("stopping a server", () => {
  test("Confirm 1 counts the running sessions Open sessions shows on it", () => {
    expect([stopConfirmOne(0), stopConfirmOne(1), stopConfirmOne(3)]).toEqual(["Nothing is running on it.", "1 running session will be interrupted.", "3 running sessions will be interrupted."])
  })
  test("Confirm 2 counts what is in use in his words; a session's work turn and its activity count once", () => {
    const dep = (kind: string, sessionId: string | null = null) => ({ kind, sessionId })
    expect(stopConfirmTwo({ dependencies: [dep("managed-watch", "s1")], active: [], incomplete: [] })).toBe("A watch window is open on it.")
    expect(stopConfirmTwo({ dependencies: [dep("managed-watch"), dep("managed-watch")], active: [], incomplete: [] })).toBe("2 watch windows are open on it.")
    expect(stopConfirmTwo({ dependencies: [dep("visible-client")], active: [], incomplete: [] })).toBe("A window is open on it.")
    expect(stopConfirmTwo({ dependencies: [dep("work-turn", "s1")], active: [{ sessionId: "s1" }, { sessionId: "s2" }], incomplete: [] })).toBe("2 sessions are running on it.")
    expect(stopConfirmTwo({ dependencies: [dep("managed-watch"), dep("visible-client"), dep("visible-client")], active: [{ sessionId: "s1" }], incomplete: [] }))
      .toBe("A watch window is open on it. 2 windows are open on it. 1 session is running on it.")
    expect(stopConfirmTwo({ dependencies: [dep("lifecycle-hold")], active: [], incomplete: [{}] })).toBe("Another action is in progress on it. Some sessions on it could not be checked.")
  })
  test("every confirmation carries the two warning lines, after its own text", () => {
    expect(STOP_WARNING).toEqual(["Its terminals are shut down first. They may close even if the stop then does not finish, and their shutdown may not be confirmed.", "Work that starts on it from now on may be interrupted or left pending."])
    for (const text of [stopConfirmOne(0), stopConfirmOne(2), stopConfirmTwo({ dependencies: [], active: [{ sessionId: "s" }], incomplete: [] })])
      expect(stopMessage(text).split("\n")).toEqual([text, ...STOP_WARNING])
    expect(stopMessage("Nothing is running on it.")).not.toMatch(/will also be ended|nothing happened/i)
  })
  test("an unconfirmed stop says what its receipt said, field by field; an absent field is unknown, never confirmed", () => {
    expect(stopUnconfirmedLine({ reason: "identity/use/death/audit proof incomplete; inspect exact generation; never force by port", stoppingKept: true, ptyShutdownUnconfirmed: false }))
      .toBe("Stop not confirmed: identity/use/death/audit proof incomplete; inspect exact generation; never force by port · kept stopping: yes · terminal shutdown: confirmed")
    expect(stopUnconfirmedLine({ reason: "r", stoppingKept: null, ptyShutdownUnconfirmed: null })).toBe("Stop not confirmed: r · kept stopping: unknown · terminal shutdown: unknown")
    expect(stopUnconfirmedLine({ reason: "r", stoppingKept: false, ptyShutdownUnconfirmed: true })).toBe("Stop not confirmed: r · kept stopping: no · terminal shutdown: not confirmed")
  })
  test("none of these words names Interlink's internals", () => {
    const all = [stopConfirmOne(2), stopConfirmTwo({ dependencies: [{ kind: "managed-watch", sessionId: null }], active: [{ sessionId: "s" }], incomplete: [{}] }), QUEUE_PAGE_LINE,
      ...["x", "too long", "is closed"].map(notSentText), readOnlyLine("live", "closed")!, readOnlyLine("archive", "closed")!]
    for (const s of all) expect(s).not.toMatch(T2)
  })
})

test("a send's toasts become one (OpenCode shows one toast at a time): a line each, error if any is, longer the more there are", () => {
  expect(oneToast([])).toBeNull()
  expect(oneToast([{ variant: "warning", message: "a" }])).toEqual({ variant: "warning", message: "a", duration: 6000 })
  expect(oneToast([{ variant: "warning", message: "a" }, { variant: "error", message: "b" }, { variant: "warning", message: "c" }])).toEqual({ variant: "error", message: "a\nb\nc", duration: 12000 })
  expect(oneToast(Array.from({ length: 9 }, (_, i) => ({ variant: "warning" as const, message: `w${i}` })))!.duration).toBe(15000)
})
