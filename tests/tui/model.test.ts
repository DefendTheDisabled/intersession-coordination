import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { agentUuid, byActivity, channel, effectiveClock, FOLD_CHARS, foldBody, groupJobs, instant, iscIdentity, messageHeader, projectName, setClockSource, shortIdentity, shortSession, stamp, stampYear, unknownPresence, USER, type ArchivedJob, type JobSummary } from "../../src/tui/core/model.ts"

const job = (id: string, status: "open" | "closed", lastActivity: string): JobSummary =>
  ({ id, path: `C:\\root\\${id.replace("/", "\\")}`, status, participantCount: 2, eventCount: 9, messageCount: 4, lastActivity })
const archive = (id: string, lastActivity: string): ArchivedJob =>
  ({ ...job(id, "closed", lastActivity), source: "archive", archive: `C:\\root\\${id.split("/")[0]}\\_archive\\${id.split("/")[1]}.tar.gz` })

describe("grouping, dedup and order by instant", () => {
  test("offsets: 09:30-05:00 is later than 10:00-04:00", () => {
    expect(instant("2026-10-30T09:30:00.000-05:00")).toBeGreaterThan(instant("2026-10-30T10:00:00.000-04:00"))
    const sorted = [job("a/x", "open", "2026-10-30T10:00:00.000-04:00"), job("a/y", "open", "2026-10-30T09:30:00.000-05:00")].sort(byActivity)
    expect(sorted.map((j) => j.id)).toEqual(["a/y", "a/x"]) // lexically "10:00" > "09:30"; the instant decides.
  })

  test("Active = open; Archived = closed live (badge closed) + archives; a live copy is listed once, live", () => {
    const live = [job("p/open1", "open", "2026-10-30T01:00:00.000-05:00"), job("p/done", "closed", "2026-10-29T01:00:00.000-05:00"), job("p/restored", "closed", "2026-10-28T01:00:00.000-05:00")]
    const archives = [archive("p/old", "2026-10-29T05:00:00.000-05:00"), archive("p/restored", "2026-10-28T01:00:00.000-05:00")]
    const { active, archived } = groupJobs(live, archives)
    expect(active.map((r) => [r.id, r.badge])).toEqual([["p/open1", "open"]])
    expect(archived.map((r) => [r.id, r.badge, r.source])).toEqual([["p/old", "archived", "archive"], ["p/done", "closed", "live"], ["p/restored", "closed", "live"]])
  })

  test("ties break by id; unreadable times sort last", () => {
    const t = "2026-10-30T01:00:00.000-05:00"
    const { active } = groupJobs([job("p/b", "open", t), job("p/a", "open", t), job("p/z", "open", "yesterday")], [])
    expect(active.map((r) => r.id)).toEqual(["p/a", "p/b", "p/z"])
  })
})

describe("identities", () => {
  test("agent UUID: model left out when unresolved, 'agent unknown' never guessed; tree rows shorten the session", () => {
    const m = { providerID: "provider-a", id: "model-a", variant: "high" }
    expect(agentUuid({ agent: "builder", model: m, project: "demo", session: "ses_xabcdefgh" })).toBe("builder:model-a@demo:ses_xabcdefgh")
    expect(agentUuid({ agent: "builder", model: m, project: "demo", session: "ses_xabcdefgh", short: true })).toBe("builder:model-a@demo:ses_…abcdefgh")
    expect(agentUuid({ agent: "builder", project: "demo", session: "ses_a" })).toBe("builder@demo:ses_a")
    expect(agentUuid({ project: "demo", session: "ses_a" })).toBe("agent unknown@demo:ses_a")
    expect(projectName("C:\\work\\demo\\")).toBe("demo"); expect(projectName("/home/u/demo")).toBe("demo")
  })

  test("ISC authors are shown exactly as stored, except the reserved user identity, shown as user", () => {
    const e = { seq: 7, kind: "message", ts: "2026-10-30T03:07:00.000-05:00", by: "lead@demo:ses_xabcdefgh", tag: "NOTE", group: "main", subject: "s", to: ["builder@demo:ses_b"] }
    expect(messageHeader(e)).toMatchObject({ seq: "#7", author: e.by, tag: "NOTE", group: null, to: ["→ builder@demo:ses_b"] })
    expect(messageHeader(e).time).toMatch(/^\d\d-\d\d \d\d:\d\d$/)
    expect(messageHeader({ ...e, by: USER, group: "build", to: [USER] })).toMatchObject({ author: "user", group: "· build group", to: ["→ user"] })
    expect(messageHeader({ ...e, tag: undefined }).tag).toBeNull() // no tag shows no tag, never `?`
    expect(iscIdentity("user@x:y")).toBe("user@x:y") // only the exact reserved identity
  })

  test("addressees are one unit each, so a line breaks between them, never inside one", () => {
    const e = { seq: 7, kind: "message", ts: "2026-10-30T03:07:00.000-05:00", by: "a@p:ses_x", tag: "NOTE", to: ["A@p:ses_1", "B@p:ses_2", "C@p:ses_3"] }
    expect(messageHeader(e).to).toEqual(["→ A@p:ses_1,", "B@p:ses_2,", "C@p:ses_3"])
    expect(messageHeader({ ...e, to: [] }).to).toEqual([])
  })
  test("OpenCode's session-ID form, copied (formatSessionIdShort): a short tail stays whole; no prefix keeps none", () => {
    expect(shortSession("ses_xabcdefgh")).toBe("ses_…abcdefgh")
    expect(shortSession("ses_12345678")).toBe("ses_12345678")
    expect(shortSession("abcdefghijk")).toBe("…defghijk")
    expect(shortSession("")).toBe("")
  })
  test("a passing mention shortens the session as OpenCode does: ses_… and its last 8 (util/session-id.ts)", () => {
    expect(shortIdentity("reviewer@other:ses_xijklmnop")).toBe("reviewer@other:ses_…ijklmnop")
    expect(shortIdentity("a@p:ses_short")).toBe("a@p:ses_short")
    expect(shortIdentity(USER)).toBe("user")
  })
})

describe("time and channel", () => {
  test("MM-DD HH:MM everywhere, 24-hour local; the job's first message with its year; no day divider", () => {
    expect(stamp(new Date(2026, 9, 30, 15, 4).getTime())).toBe("10-30 15:04")
    expect(stamp(new Date(2026, 0, 2, 1, 0).getTime())).toBe("01-02 01:00")
    expect(stampYear(new Date(2026, 9, 27, 15, 38).getTime())).toBe("2026-10-27 15:38")
    expect(stamp("garbage")).toContain("unreadable")
    const e = { seq: 1, kind: "message", ts: new Date(2026, 9, 27, 15, 38).toISOString(), by: "a@p:s", tag: "NOTE" }
    expect(messageHeader(e, true).time).toBe("2026-10-27 15:38")
    expect(messageHeader(e).time).toBe("10-27 15:38")
  })
  test("the clock follows the user's OpenCode setting: 12-hour is OpenCode's own form with MM-DD; unset follows the locale (app.tsx:368)", () => {
    const at = new Date(2026, 9, 30, 15, 4).getTime()
    try {
      setClockSource(() => "12h")
      expect(stamp(at)).toBe(`10-30 ${new Date(at).toLocaleTimeString(undefined, { timeStyle: "short", hourCycle: "h12" })}`)
      expect(stamp(at)).toMatch(/^10-30 3:04\s?PM$/)
      setClockSource(() => undefined)
      expect(effectiveClock()).toBe(new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).resolvedOptions().hourCycle?.startsWith("h2") ? "24h" : "12h")
      setClockSource(() => "nonsense")
      expect(["12h", "24h"]).toContain(effectiveClock())
    } finally { setClockSource(() => "24h") }
    expect(stamp(at)).toBe("10-30 15:04")
  })
  test("messages in sequence order, most recent page first loaded, other records counted", () => {
    const events = Array.from({ length: 450 }, (_, i) => ({ seq: 450 - i, kind: i % 3 === 0 ? "read" : "message", ts: "2026-10-30T01:00:00.000-05:00", by: "a@b:c" }))
    const c = channel(events)
    expect(c.shown.length).toBe(200)
    expect(c.shown.map((e) => e.seq)).toEqual([...c.shown.map((e) => e.seq)].sort((a, b) => a - b))
    expect(c.shown.at(-1)!.seq).toBe(Math.max(...events.filter((e) => e.kind === "message").map((e) => e.seq)))
    expect(c.earlier).toBe(300 - 200)
    expect(c.otherRecords).toBe(150)
  })

  test("a body over 20 lines folds behind '… N more lines'; 20 lines do not", () => {
    const body = Array.from({ length: 36 }, (_, i) => `line ${i}`).join("\n")
    expect(foldBody(body, false)).toMatchObject({ more: "Show 16 more lines" })
    expect(foldBody(Array.from({ length: 21 }, () => "x").join("\n"), false).more).toBe("Show 1 more line")
    expect(foldBody(body, false).text.split("\n").length).toBe(20)
    expect(foldBody(body, true)).toEqual({ text: body, more: null })
    expect(foldBody(Array.from({ length: 20 }, () => "x").join("\n"), false).more).toBeNull()
  })

  test("one long paragraph folds by characters; a short one does not", () => {
    const long = "word ".repeat(1_600).trim() // 7,999 characters, one line
    const folded = foldBody(long, false)
    expect(folded.text.length).toBeLessThanOrEqual(FOLD_CHARS)
    expect(folded.more).toMatch(/^Show [\d,]+ more characters$/)
    expect(foldBody(long, true).text).toBe(long)
    expect(foldBody("word ".repeat(100), false).more).toBeNull()
  })
})

describe("presence", () => {
  test("Unknown carries its cause and is never idle", () => {
    expect(unknownPresence("timed out after 15000 ms")).toMatchObject({ label: "Unknown", text: "Unknown", cause: "timed out after 15000 ms", finishedAt: null, subtreeBusy: null })
  })
})