import "./clock-24h.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { postAsUser, type Runner } from "../../src/tui/core/isc.ts"
import { postToasts } from "../../src/tui/core/present.ts"
import { run, type RunResult, type WakeService } from "../../src/tui/core/run.ts"
import { add, idleRow, json, register, serve, stopServices, tempHome, type Service } from "../helpers/fake-service.ts"
import { CLI, iscRoot, type Root } from "./helpers/isc-root.ts"

// The user's post with `--wake`, end to end: this package's own ISC runs against a loopback stand-in for the local
// service, and its printed report goes through the console's own runner, wake parser (`wakeOutcomes` within
// `postAsUser`) and toasts. Every identity, session and service is synthetic. Pass: every reached form counts as
// reached, every refusal as failed, an uncertain admission as not confirmed and never as reached, a cut-off last line
// as unknown, and an early refusal as not sent.

const PID = process.pid // a running process: the CLI refuses a registration whose process is gone
const JOB = "proj/console-wake"
const members = ["ses_idle1", "ses_run1", "ses_dep1", "ses_undo", "ses_unk", "ses_gone"]
const uuid = (session: string) => `agent-${session.slice(4)}@proj:${session}`
type Posted = { r: Awaited<ReturnType<typeof postAsUser>>; result: RunResult; sentBeforeExit: boolean }

let r: Root, s: Service, home: string, proven: string, wake: WakeService
let hold: Promise<void> | undefined, sawSentWhileHeld: boolean | undefined
const posts: string[] = []

/** ISC run directly with exactly this environment: for what a shell, not the console, passes it. */
async function direct(argv: string[], extra: Record<string, string> = {}, onStdout?: (soFar: string) => void): Promise<RunResult> {
  const started = Date.now()
  const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? "", TMP: process.env.TMP ?? "",
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: r.config().iscConfigHome!, XDG_STATE_HOME: join(home, "state"), ...extra }
  const p = Bun.spawn([process.execPath, "--no-env-file", CLI, "--root", r.root, ...argv], { env, stdout: "pipe", stderr: "pipe", windowsHide: true })
  const stderr = new Response(p.stderr).text(), decoder = new TextDecoder()
  let stdout = ""
  // A reader loop, not `for await`: the host's TypeScript library does not declare ReadableStream async-iterable.
  const reader = p.stdout.getReader()
  for (let next = await reader.read(); !next.done; next = await reader.read()) { stdout += decoder.decode(next.value, { stream: true }); onStdout?.(stdout) }
  const code = await p.exited
  return { ok: code === 0, code, stdout, stderr: await stderr, timedOut: false, aborted: false, error: code === 0 ? null : `exit code ${code}`, elapsedMs: Date.now() - started }
}
const must = async (argv: string[]) => { const x = await direct(argv); if (!x.ok) throw new Error(`setup failed: ${argv.join(" ")}\n${x.stderr}`) }

/** The console's own runner, as its window posts: a wake passes the window's proven registration and PID together. */
const consoleRunner = (pair: WakeService): Runner => (request, signal, onStdout) =>
  run(request, r.config(), { signal, onStdout, env: { ...process.env, HOME: home, USERPROFILE: home }, ...(request.op === "write" && request.wake?.length ? { wake: pair } : {}) })

/** One post, classified by the console's own code; the first wake is held until the console has seen `wrote seq`. */
async function post(runner: Runner, to: string[], woken: string[], cut = false): Promise<Posted> {
  let result: RunResult | undefined, exited = false, sentBeforeExit = false, release!: () => void
  hold = new Promise<void>((done) => { release = done }); sawSentWhileHeld = undefined
  const captured: Runner = async (request, signal, onStdout, expect) => {
    const x = await runner(request, signal, onStdout, expect)
    exited = true; result = x
    // A child stopped mid-line: drop the final newline and the end of the last line.
    return cut ? { ...x, stdout: x.stdout.replace(/\r?\n$/, "").replace(/[^\n]{0,12}$/, "") } : x
  }
  const p = await postAsUser(captured, JOB, "console wake check", to, { wake: woken, onSent: () => { if (!exited) sentBeforeExit = true; release() } })
  release(); hold = undefined
  return { r: p, result: result!, sentBeforeExit }
}
const byOf = (p: Posted, session: string) => p.r.kind === "sent" ? p.r.wakes.find((w) => w.by.endsWith(`:${session}`)) : undefined
const writeArgs = (to: string[], woken: string[]) => ["write", "--job", JOB, "--as-user", "--to", to.join(","), "--wake", woken.join(","), "--", "console wake check"]

beforeAll(async () => {
  r = await iscRoot()
  home = await tempHome()
  s = serve({ pid: PID })
  const created = Date.now() - 600_000
  for (const id of ["ses_idle1", "ses_undo", "ses_unk"]) s.rows.set(id, [idleRow(`msg_idle_${id.slice(4)}`, created)])
  add(s, "ses_idle1")                                      // idle root: a turn, admitted
  add(s, "ses_run1"); s.active.add("ses_run1")             // running active member: relies on its notice
  add(s, "ses_dep1"); s.active.add("ses_dep1")             // running, has left the job: a stored pointer, admitted
  add(s, "ses_undo", { revert: { messageID: "msg_staged" } }) // staged undo: refused before sending
  add(s, "ses_unk")                                        // posted, never shown as admitted: unknown
  // ses_gone has joined the job, but the service does not know it.
  s.on = async (seen) => {
    if (seen.method !== "POST" || !seen.path.endsWith("/synthetic")) return
    posts.push(seen.path.split("/")[3]!)
    if (hold) { const waiting = hold; hold = undefined; sawSentWhileHeld = await Promise.race([waiting.then(() => true), Bun.sleep(5000).then(() => false)]) }
    if (seen.path.includes("/ses_unk/")) return json({ data: { id: seen.body.id, sessionID: "ses_unk", type: "synthetic", payload: { text: seen.body.text }, delivery: "steer", time: { created: 1 } } })
  }
  proven = await register(s, join(home, "proven", "opencode", "service-local.json"))
  wake = { serviceFile: proven, hostPid: PID }
  // Where a post without the window's pair would look: another service's registration, under both ways ISC finds the home.
  for (const base of [join(home, "state"), join(home, ".local", "state")]) {
    await mkdir(join(base, "opencode"), { recursive: true })
    await writeFile(join(base, "opencode", "service-local.json"), JSON.stringify({ id: "srv_other", pid: 9, url: "http://127.0.0.1:9/", version: "local" }))
  }
  await must(["init", "--job", JOB, "--uuid", uuid("ses_open"), "--title", "console wake check"])
  for (const m of members) await must(["join", "--job", JOB, "--uuid", uuid(m), "--start", "1"])
  await must(["leave", "--job", JOB, "--uuid", uuid("ses_dep1")])
}, 60_000)
afterAll(async () => { await stopServices(); await r.dispose() })

describe("a post that wakes six addressees, each answered a different way", () => {
  let all: Posted
  beforeAll(async () => { all = await post(consoleRunner(wake), members.map(uuid), members.map(uuid)) }, 60_000)

  test("(1) the post is sent", () => { expect(all.r.kind, all.result.stderr).toBe("sent") })
  test("(2) the console sees `wrote seq` while the first wake is still held, before ISC exits", () => {
    expect({ sentBeforeExit: all.sentBeforeExit, sawSentWhileHeld }).toEqual({ sentBeforeExit: true, sawSentWhileHeld: true })
  })
  for (const [n, session] of [[3, "ses_idle1"], [5, "ses_dep1"]] as const)
    test(`(${n}) ${session} counts as reached`, () => { expect(byOf(all, session)?.reached).toBe(true) })
  test("(4) ses_run1, running, gets no pointer: not reached, left to its notice", () => {
    expect(byOf(all, "ses_run1")).toMatchObject({ reached: false, notice: "on" })
  })
  for (const [n, session] of [[6, "ses_undo"], [7, "ses_gone"]] as const)
    test(`(${n}) ${session} counts as failed`, () => {
      const w = byOf(all, session)
      expect(w?.reached).toBe(false)
      expect(w?.text).toMatch(/(^|; )not delivered\b/)
    })
  test("(8) ses_unk is uncertain: not reached, not failed, and names its message", () => {
    const w = byOf(all, "ses_unk")
    expect(w?.reached).toBe(false)
    expect(w?.text).toMatch(/admission unknown \(message msg_[^)]+\): do not resend/)
  })
  test("(9) toasts: failed names undo and gone; not confirmed names unk only", () => {
    const names = postToasts(all.r).map((t) => t.message).join(" | ")
    expect(names).toMatch(/Failed to wake [^|]*undo/)
    expect(names).toMatch(/Failed to wake [^|]*gone/)
    expect(names).toMatch(/Wake not confirmed: agent-unk/)
    expect(names).not.toMatch(/Wake not confirmed:[^|]*(idle1|run1|dep1)/)
    expect(names).toMatch(/Not woken: agent-run1 \(running; left to its ISC notice\)/)
  })
})

test("(4b) with ISC notices off in this home's settings, ses_run1 gets no pointer and the console says so", async () => {
  const settings = join(r.config().iscConfigHome!, "opencode", "isc.jsonc")
  await mkdir(join(r.config().iscConfigHome!, "opencode"), { recursive: true })
  await writeFile(settings, JSON.stringify({ notice: { enabled: false } }))
  try {
    posts.length = 0
    const p = await post(consoleRunner(wake), [uuid("ses_run1")], [uuid("ses_run1")])
    expect(p.r.kind, p.result.stderr).toBe("sent")
    expect(byOf(p, "ses_run1")).toMatchObject({ reached: false, notice: "off" })
    expect(byOf(p, "ses_run1")?.text).not.toMatch(/reads it|sees it|left to its ISC notice/)
    expect(postToasts(p.r).map((t) => t.message)).toEqual(["Not woken: agent-run1 (running; ISC notices are off in this home's settings)"])
    expect(posts).toEqual([])
  } finally { await rm(settings, { force: true }) }
}, 30_000)

test("(10) a cut-off last line is a wake result unknown, never reached", async () => {
  const p = await post(consoleRunner(wake), [uuid("ses_idle1")], [uuid("ses_idle1")], true)
  expect(p.r.kind).toBe("sent")
  expect(byOf(p, "ses_idle1")).toMatchObject({ reached: false, text: expect.stringMatching(/wake result unknown/) })
}, 30_000)

test("(11) an early refusal (a wake outside --to) is not sent, by symbol and exit code", async () => {
  // ISC's own refusal; the console's runner would refuse this request itself before starting ISC.
  const shell: Runner = (_request, _signal, onStdout) => direct(writeArgs([uuid("ses_idle1")], [uuid("ses_run1")]), {}, onStdout)
  const p = await post(shell, [uuid("ses_idle1")], [uuid("ses_run1")])
  expect(p.r.kind).toBe("not-sent")
  expect(p.result.code).toBe(2)
  expect(p.result.stderr).toMatch(/^isc: USAGE: /m)
}, 30_000)

describe("which service a wake reaches", () => {
  test("(12) the window's proven registration and PID reach that service, not the declared home's", async () => {
    posts.length = 0
    const p = await post(consoleRunner(wake), [uuid("ses_idle1")], [uuid("ses_idle1")])
    expect(p.r.kind).toBe("sent")
    expect(byOf(p, "ses_idle1")?.reached).toBe(true)
    expect(posts).toEqual(["ses_idle1"])
  }, 30_000)
  test("(13) the registration file alone is ignored: the declared home's other service is refused, the proven one gets nothing", async () => {
    posts.length = 0
    const shell: Runner = (_request, _signal, onStdout) =>
      direct(writeArgs([uuid("ses_idle1")], [uuid("ses_idle1")]), { OPENCODE_SERVICE_FILE: proven }, onStdout)
    const p = await post(shell, [uuid("ses_idle1")], [uuid("ses_idle1")])
    expect(p.r.kind).toBe("sent")
    expect(byOf(p, "ses_idle1")?.reached).toBe(false)
    expect(posts).toEqual([])
  }, 30_000)
  test("(14) --as-user under an agent's identity is refused before writing", async () => {
    const shell: Runner = (_request, _signal, onStdout) =>
      direct(writeArgs([uuid("ses_idle1")], [uuid("ses_idle1")]), { OPENCODE_SESSION_ID: "ses_agent" }, onStdout)
    const p = await post(shell, [uuid("ses_idle1")], [uuid("ses_idle1")])
    expect(p.r.kind, `${p.result.code} ${p.result.stderr}`).toBe("not-sent")
  }, 30_000)
  test("(15) with the registration gone the post is sent and the wake failed, never retried", async () => {
    await rm(proven, { force: true })
    posts.length = 0
    const p = await post(consoleRunner(wake), [uuid("ses_idle1")], [uuid("ses_idle1")])
    expect(p.r.kind).toBe("sent")
    expect(byOf(p, "ses_idle1")).toMatchObject({ reached: false, text: expect.stringMatching(/not delivered: .*no service registration/) })
    expect(posts).toEqual([])
  }, 30_000)
})
