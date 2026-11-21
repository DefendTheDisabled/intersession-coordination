import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { postAsUser, readView, type Runner } from "../../src/tui/core/isc.ts"
import { channel, iscIdentity, messageHeader, USER } from "../../src/tui/core/model.ts"
import { postToasts } from "../../src/tui/core/present.ts"
import type { RunResult } from "../../src/tui/core/run.ts"
import { BUILDER, CLI, iscRoot, LEAD, message, opened, REVIEWER, type Root } from "./helpers/isc-root.ts"

// The user's post, `write --as-user`, through the console's own runner and this package's own ISC.
let r: Root
beforeAll(async () => {
  r = await iscRoot()
  await r.job("demo/post", opened(LEAD, [BUILDER]))
  await r.job("demo/closed", [...opened(), message(LEAD, "done"), { kind: "job_close", by: LEAD, note: "done" }])
  await r.job("global/host-queue-1", opened(LEAD, [REVIEWER]))
})
afterAll(() => r.dispose())

describe("posts", () => {
  test("sent, with ISC's printed seq and recipient count, shows nothing (no confirmation line or toast)", async () => {
    const out: string[] = []
    const runner: Runner = (q, s, o) => r.runner()(q, s, (x) => { out.push(x); o?.(x) })
    const p = await postAsUser(runner, "demo/post", "A note for the job, posted by the user.", [])
    expect(out.at(-1)).toMatch(/^wrote seq \d+ \(file line \d+\) to demo\/post\nunread for 2 other active participant\(s\)/)
    expect(p).toEqual({ kind: "sent", seq: expect.any(Number), recipients: 2, wakes: [] })
    expect(postToasts(p)).toEqual([])
  })
  test("each post is join, message, leave by user@human:user; text starting with -- stays the body; no user participant remains", async () => {
    for (const [body, to] of [["Line one\n  line two, indented", [BUILDER]], ["--help is not a flag here", []], ["--wake --uuid user@human:user (text, not options)", []]] as const)
      expect((await postAsUser(r.runner(), "demo/post", body, [...to])).kind).toBe("sent")
    const v = await readView(r.runner(), "demo/post", false)
    if (!v.ok) throw new Error(v.reason)
    const mine = v.value.events.filter((e) => e.by === USER)
    expect(mine.map((e) => e.kind)).toEqual(["join", "message", "leave", "join", "message", "leave", "join", "message", "leave", "join", "message", "leave"])
    expect(channel(v.value.events).shown.map((e) => e.body)).toEqual([
      "A note for the job, posted by the user.", "Line one\n  line two, indented",
      "--help is not a flag here", "--wake --uuid user@human:user (text, not options)"])
    expect(v.value.participants.map((p) => p.by)).not.toContain(USER)
    const addressed = v.value.events.find((e) => e.by === USER && e.kind === "message" && e.to?.length)!
    expect(messageHeader(addressed)).toMatchObject({ author: "user", tag: "NOTE", to: [`→ ${BUILDER}`] })
    expect(iscIdentity(USER)).toBe("user")
  })
})

/** ISC run directly, with an agent's session in its environment: the console's own runner never passes one. */
const asAgent: Runner = async () => {
  const c = spawnSync(process.execPath, ["--no-env-file", CLI, "--root", r.root, "write", "--job", "demo/post", "--as-user", "--", "b"],
    { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, ISC_SESSION: "ses_xgent0001" } })
  return { ok: c.status === 0, code: c.status, stdout: c.stdout, stderr: c.stderr, timedOut: false, aborted: false, error: c.status === 0 ? null : `exit code ${c.status}`, elapsedMs: 1 }
}
const olderCli: Runner = async (): Promise<RunResult> => ({ ok: false, code: 2, stdout: "", stderr: "isc: USAGE: unknown flag '--as-user' for command 'write'\n", timedOut: false, aborted: false, error: "exit code 2", elapsedMs: 1 })

describe("refusals are 'Not sent', ISC's own reason kept in the result; nothing is retried", () => {
  test.each([
    ["a closed job", "demo/closed", null, /^job demo\/closed is closed/, "Not sent: job is closed"],
    ["the machine queue", "global/host-queue-1", null, /queue/, "Not sent"],
    ["an older ISC without --as-user", "demo/post", olderCli, /^unknown flag '--as-user'/, "Not sent"],
    ["an agent's session present", "demo/post", asAgent, /agent session/, "Not sent"],
  ] as const)("%s", async (_, job, runner, reason, toast) => {
    let calls = 0
    const counted: Runner = async (q, s, o) => { calls++; return (runner ?? r.runner())(q, s, o) }
    const p = await postAsUser(counted, job, "b", [])
    expect(p.kind).toBe("not-sent")
    if (p.kind === "not-sent") expect(p.reason).toMatch(reason)
    expect(postToasts(p)).toEqual([{ variant: "error", message: toast }])
    expect(calls).toBe(1)
  })
  test("ISC's refusals are its text form with matching exit codes (2 USAGE, 5 VALIDATION)", async () => {
    const closed = await r.runner()({ tool: "isc", op: "write", job: "demo/closed", body: "b" })
    const agent = await asAgent({ tool: "isc", op: "write", job: "demo/post", body: "b" })
    expect([closed.code, agent.code]).toEqual([5, 5])
    for (const x of [closed, agent]) expect(x.stderr).toMatch(/^isc: (USAGE|VALIDATION): /m)
  })
})
