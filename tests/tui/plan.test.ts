import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { editClaim, readView } from "../../src/tui/core/isc.ts"
import { shortIdentity, stamp } from "../../src/tui/core/model.ts"
import { claimLine, planLine } from "../../src/tui/core/present.ts"
import type { RunResult } from "../../src/tui/core/run.ts"
import { BUILDER, iscRoot, LEAD, message, opened, REVIEWER, T0, type Root } from "./helpers/isc-root.ts"

// The plan's "changed" line, from what this package's ISC prints as `planChanged` (src/cli/isc.ts): the last
// completed plan edit, with the file's time when that is later, or an archive's listing time.
const edited = (by: string) => message(by, "", { tag: "EDIT", subject: "Editing complete: plan.md" })
const reopened = [...opened(LEAD, [BUILDER, REVIEWER]), message(LEAD, "first"), { kind: "job_close", by: LEAD, note: "done" },
  { kind: "reopen", by: REVIEWER, reason: "Another case to check." }, { kind: "join", by: REVIEWER, groups: ["main"], start_at: 1 }, edited(REVIEWER)]
let r: Root
let live: any
beforeAll(async () => {
  r = await iscRoot()
  await r.job("demo/open", reopened, "# Plan\n", T0) // the file older than the edit
  await r.job("demo/later-file", reopened, "# Plan\n", T0 + 3_600_000) // the file changed after the edit
  await r.job("demo/no-edit", [...opened(), message(LEAD, "x")], "# Plan\n", T0 + 120_000)
  const warned = await r.job("demo/warned", reopened, "# Plan\n", T0)
  await appendFile(join(warned, "events.jsonl"), "not a record\n")
  await r.archive("demo/archived", [...reopened, { kind: "job_close", by: LEAD, note: "old" }], "# Old plan\n")
  live = JSON.parse((await r.runner()({ tool: "isc", op: "view", job: "demo/open" })).stdout)
})
afterAll(() => r.dispose())

const result = (stdout: string, err = ""): RunResult => ({ ok: true, code: 0, stdout, stderr: err, timedOut: false, aborted: false, error: null, elapsedMs: 1 })
const read = async (job: string, archive = false) => {
  const v = await readView(r.runner(), job, archive)
  if (!v.ok) throw new Error(v.reason)
  return v
}
/** One producer value placed in a real view document, as ISC would print it. */
const line = async (planChanged?: unknown) => {
  const doc = planChanged === undefined ? (({ planChanged: _, ...rest }) => rest)(live) : { ...live, planChanged }
  const v = await readView(async () => result(JSON.stringify(doc)), live.job.id, false)
  if (!v.ok) throw new Error(v.reason)
  return planLine(v.value.planChanged)
}

describe("plan line from this package's ISC", () => {
  test("a reopened job with a completed edit: `changed <time>`, no author", async () => {
    const v = await read("demo/open")
    expect(v.value.events.some((e) => e.kind === "reopen")).toBe(true)
    const p = live.planChanged
    expect(p.source).toBe("edit")
    expect(planLine(v.value.planChanged)).toBe(`changed ${stamp(p.ts)}`)
    expect(shortIdentity(p.by)).toBe("Reviewer-GPT@demo:ses_…qrstuvwx")
  })
  test("a later file time: the latest time alone, never 'again', 'file' or a cause", async () => {
    const v = await read("demo/later-file"), p = v.value.planChanged as { edit: { ts: string }; file: { format: string; ts: string } }
    expect(p.file.format).toBe("iso")
    const got = planLine(v.value.planChanged)
    expect(got).toBe(`changed ${stamp(Math.max(new Date(p.edit.ts).getTime(), new Date(p.file.ts).getTime()))}`)
    expect(got).toBe(`changed ${stamp(T0 + 3_600_000)}`)
    expect(got).not.toMatch(/outside|protocol|unrecorded/i)
  })
  test("a file time not later than the edit shows nothing more", async () => {
    const same = { ...live.planChanged, fileTime: { source: "file", ts: live.planChanged.ts, format: "iso" } }
    expect(await line(same)).toBe(`changed ${stamp(same.ts)}`)
  })
  test("an archive's listing time is never shown or parsed into a time", async () => {
    const v = await read("demo/archived", true)
    const raw = JSON.parse((await r.runner()({ tool: "isc", op: "view", job: "demo/archived", archive: true })).stdout)
    expect(raw.planChanged.fileTime ?? raw.planChanged).toMatchObject({ source: "file", format: "tar-listing" })
    const archivedEdit = planLine(v.value.planChanged)
    expect(archivedEdit === null || archivedEdit === `changed ${stamp(raw.planChanged.ts)}`).toBe(true)
    expect(await line({ source: "file", ts: "Oct 30 14:55", format: "tar-listing" })).toBeNull()
  })
  test("a malformed record's warning reaches the view's warnings; the plan line still reads", async () => {
    const v = await read("demo/warned")
    expect(v.warnings.join("\n")).toContain("skipped: not a parseable JSON object")
    expect(planLine(v.value.planChanged)).toMatch(/^changed \d\d-\d\d \d\d:\d\d$/)
  })
  test("no recorded edit: the live file time", async () => {
    expect(planLine((await read("demo/no-edit")).value.planChanged)).toBe(`changed ${stamp(T0 + 120_000)}`)
  })
})
describe("plan line: tolerant of absent, null and malformed values", () => {
  test("absent or null: no plan line, so the header says just `Plan`", async () => {
    expect(await line()).toBeNull()
    expect(await line(null)).toBeNull()
  })
  test("a malformed file time beside a valid edit: the edit's time", async () => {
    for (const fileTime of [{ source: "file", ts: "not a time", format: "iso" }, { source: "file", ts: "Oct 30 14:55", format: "unix" }, "09:14"])
      { const edit = live.planChanged; expect(await line({ ...edit, fileTime })).toBe(`changed ${stamp(edit.ts)}`) }
  })
  test("a malformed edit or an unknown shape: no time, never a guessed one", async () => {
    const edit = live.planChanged
    for (const bad of [{ ...edit, seq: 1.5 }, { ...edit, by: "" }, { ...edit, ts: "Oct 30 14:55" }, [edit], { source: "file", ts: edit.ts }, "edit"])
      expect(await line(bad)).toBeNull()
  })
})

describe("the plan's edit claim (ISC's exact front matter, src/core/plan.ts renderEditing)", () => {
  const block = (editor: string, reason: string, since: string) =>
    `---\nisc-status: editing\nisc-editor: ${JSON.stringify(editor)}\nisc-reason: ${JSON.stringify(reason)}\nisc-since: ${JSON.stringify(since)}\nisc-updated: ${JSON.stringify(since)}\n---\n# Plan\n`
  test("an open claim: Being edited by <id…> since <time>, no reason", () => {
    const since = "2026-10-30T19:20:00.000-05:00"
    const plan = block("lead-opus@demo:ses_xabcdefgh", "add a step", since)
    expect(editClaim(plan)).toEqual({ editor: "lead-opus@demo:ses_xabcdefgh", reason: "add a step", since })
    expect(claimLine(plan)).toBe(`Being edited by lead-opus@demo:ses_…abcdefgh since ${stamp(since)}`)
  })
  test("the available form, foreign front matter, or a malformed claim: no line", () => {
    for (const plan of ["---\nisc-status: available\nisc-updated: \"2026-10-30T19:20:00.000-05:00\"\n---\n# Plan\n", "---\ntitle: x\n---\n", "# Plan\n",
      block("p@q:r", "x", "not a time"), "---\nisc-status: editing\nisc-editor: p@q:r\n---\n"])
      expect(claimLine(plan)).toBeNull()
  })
  test("the same claim saved with CRLF, after a BOM, shows its line too", () => {
    const since = "2026-10-30T19:20:00.000-05:00"
    const plan = block("lead-opus@demo:ses_xabcdefgh", "add a step", since)
    for (const saved of [plan.replaceAll("\n", "\r\n"), "\ufeff" + plan, "\ufeff" + plan.replaceAll("\n", "\r\n")])
      expect(editClaim(saved)).toEqual({ editor: "lead-opus@demo:ses_xabcdefgh", reason: "add a step", since })
  })
  test("a plan with no front matter shows no claim line", async () => {
    expect(claimLine((await read("demo/open")).value.plan)).toBeNull()
  })
})
