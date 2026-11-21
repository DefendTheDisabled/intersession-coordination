import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { postAsUser } from "../../src/tui/core/isc.ts"
import type { ReadRequest, RunResult } from "../../src/tui/core/run.ts"

// The user's post through `isc write --as-user`. ISC's printed lines are cmdWrite's ("wrote seq N (file line L)
// to J", "unread for K other active participant(s)"); as-user.test.ts runs the real CLI.
const result = (over: Partial<RunResult>): RunResult => ({ ok: false, code: 1, stdout: "", stderr: "", timedOut: false, aborted: false, error: "exit code 1", elapsedMs: 5, ...over })
const recording = (r: RunResult) => { const calls: ReadRequest[] = []; return { calls, runner: async (q: ReadRequest, _s?: AbortSignal, onStdout?: (s: string) => void) => { calls.push(q); onStdout?.(r.stdout); return r } } }
const CODES: Record<string, number> = { INTERNAL: 1, USAGE: 2, NOT_FOUND: 3, LOCKED: 4, VALIDATION: 5 }
/** ISC's error line as write prints it (no --json): `isc: <SYMBOL>: <message>`, with its exit code. */
const iscFail = (code: string, message: string) => result({ code: CODES[code]!, stderr: `isc: ${code}: ${message}\n` })

describe("the request the message box sends", () => {
  test("one write: the job, the text as typed, the picked addressees; nothing else", async () => {
    const { calls, runner } = recording(result({ ok: true, code: 0, error: null, stdout: "wrote seq 41 (file line 43) to demo/coordination-job\nunread for 3 other active participant(s)\n" }))
    const r = await postAsUser(runner, "demo/coordination-job", "First line of a note\nand a second line under it.", ["builder-gpt@demo:ses_xq83mHuvN"])
    expect(calls).toEqual([{ tool: "isc", op: "write", job: "demo/coordination-job", body: "First line of a note\nand a second line under it.", to: ["builder-gpt@demo:ses_xq83mHuvN"] }])
    expect(r).toEqual({ kind: "sent", seq: 41, recipients: 3, wakes: [] })
    const none = recording(result({ ok: true, code: 0, error: null, stdout: "wrote seq 7 (file line 7) to p/j\n" }))
    await postAsUser(none.runner, "p/j", "b", [])
    expect(none.calls[0]).toEqual({ tool: "isc", op: "write", job: "p/j", body: "b" }) // no --to
  })
  test("exit 0 without `wrote seq`: unknown, never a sent post with an invented number", async () => {
    expect(await postAsUser(recording(result({ ok: true, code: 0, error: null, stdout: "" })).runner, "p/j", "b", [])).toEqual({ kind: "unknown", reason: "ISC finished without saying what it wrote" })
  })
})

describe("outcomes: not sent, or unknown and never retried", () => {
  test.each([
    ["VALIDATION", "job p/j is closed and rejects writes"], ["NOT_FOUND", "no live job at p/j"], ["LOCKED", "job lock held"], ["USAGE", "refused: an agent session is present; --as-user is for the console"],
  ])("ISC %s before writing → Not sent, with its message", async (code, message) => {
    expect(await postAsUser(recording(iscFail(code, message)).runner, "p/j", "b", [])).toEqual({ kind: "not-sent", reason: message })
  })
  test("the console's own refusal or a process that never started → Not sent", async () => {
    expect(await postAsUser(recording(result({ code: null, error: "refused: the message is empty" })).runner, "p/j", " ", [])).toEqual({ kind: "not-sent", reason: "the message is empty" })
    expect((await postAsUser(recording(result({ code: null, error: "spawn failed: ENOENT" })).runner, "p/j", "b", [])).kind).toBe("not-sent")
  })
  test.each([
    ["a timeout", result({ code: null, timedOut: true, error: "timed out after 15000 ms" })],
    ["a kill mid-run", result({ code: null, aborted: true, error: "aborted" })],
    ["ISC's INTERNAL (it may have appended)", iscFail("INTERNAL", "fsync failed after append")],
    ["a nonzero exit with no ISC error", result({ code: 1, stderr: "panic: something" })],
    ["a capped stdout", result({ code: null, error: "stdout exceeded 67108864 bytes" })],
  ])("%s → unknown, and the runner ran once (no retry could post twice)", async (_label, r) => {
    const { calls, runner } = recording(r)
    expect((await postAsUser(runner, "p/j", "b", [])).kind).toBe("unknown")
    expect(calls).toHaveLength(1)
  })
  test("the JSON error form (under --json) is read too; a symbol whose exit code disagrees is unknown", async () => {
    const json = result({ code: 5, stderr: `${JSON.stringify({ ok: false, error: { code: "VALIDATION", message: "x" } })}\n` })
    expect(await postAsUser(recording(json).runner, "p/j", "b", [])).toEqual({ kind: "not-sent", reason: "x" })
    expect((await postAsUser(recording({ ...iscFail("VALIDATION", "x"), code: 1 }).runner, "p/j", "b", [])).kind).toBe("unknown")
  })
  test("a refusal code under a timeout is still unknown: the process was killed before its outcome was known", async () => {
    const r = { ...iscFail("VALIDATION", "x"), timedOut: true }
    expect((await postAsUser(recording(r).runner, "p/j", "b", [])).kind).toBe("unknown")
  })
})
