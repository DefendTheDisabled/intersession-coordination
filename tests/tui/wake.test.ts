import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { postAsUser, wakeOutcomes } from "../../src/tui/core/isc.ts"
import { addressing, matchMentions, mentionTrigger, offsetWidth } from "../../src/tui/core/mention.ts"
import { postToasts } from "../../src/tui/core/present.ts"
import { template, type ReadRequest, type RunResult } from "../../src/tui/core/run.ts"

// `--wake` after a mention, and the parser of ISC's wake reports. Every case is synthetic, in the forms ISC prints
// (src/core/reach.ts, src/cli/isc.ts cmdWrite); none is a captured output.
const A = "Builder-GPT@demo:ses_xabcdefgh", B = "Reviewer-GPT@demo:ses_xijklmnop"
const C = "Lead-Opus@demo:ses_xqrstuvwx"
const R = process.platform === "win32" ? "C:\\root" : "/root"
const CONFIG = { bun: process.execPath, iscCli: process.platform === "win32" ? "C:\\isc\\src\\cli\\isc.ts" : "/isc/src/cli/isc.ts", iscRoot: R }
const out = (...lines: string[]) => `${lines.join("\n")}\n`
const WROTE = ["wrote seq 41 (file line 41) to demo/j", "unread for 3 other active participant(s)"]
const run = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ ok: true, code: 0, stdout, stderr: "", timedOut: false, aborted: false, error: null, elapsedMs: 9, ...over })

describe("what a message addresses and wakes", () => {
  const text = (s: string) => s
  test("each mention addresses; `--wake` after one (spaces only) wakes that one; no mention is everyone", () => {
    const t = text(`@${A} --wake @${B} please hold`), a = { start: 0, end: offsetWidth(`@${A}`), identity: A }
    const b = { start: offsetWidth(`@${A} --wake `), end: offsetWidth(`@${A} --wake @${B}`), identity: B }
    const r = addressing(t, [a, b])
    expect(r.to).toEqual([A, B])
    expect(r.wake).toEqual([A])
    expect(r.wakes).toEqual([{ start: a.end, end: a.end + " --wake".length }]) // joins the mention's highlight
    expect(addressing("hello all", [])).toEqual({ to: [], wake: [], wakes: [] })
  })
  test("a message of only mentions and --wake wakes them all; its text is the mention line", () => {
    const t = `@${A} --wake @${B} --wake`
    const a = { start: 0, end: offsetWidth(`@${A}`), identity: A }, b = { start: offsetWidth(`@${A} --wake `), end: offsetWidth(`@${A} --wake @${B}`), identity: B }
    expect(addressing(t, [a, b]).wake).toEqual([A, B])
  })
  test("a newline, other text, or --wakeful between does not wake; a mention twice addresses once", () => {
    const m = (t: string) => addressing(t, [{ start: 0, end: offsetWidth(`@${A}`), identity: A }]).wake
    expect(m(`@${A}\n--wake`)).toEqual([])
    expect(m(`@${A} now --wake`)).toEqual([])
    expect(m(`@${A} --wakeful`)).toEqual([])
    expect(m(`@${A}   --wake.`)).toEqual([])
    expect(m(`@${A}   --wake`)).toEqual([A])
    const twice = addressing(`@${A} and @${A}`, [{ start: 0, end: offsetWidth(`@${A}`), identity: A }, { start: offsetWidth(`@${A} and `), end: offsetWidth(`@${A} and @${A}`), identity: A }])
    expect(twice.to).toEqual([A])
  })
})

describe("the @ trigger and the list (OpenCode's autocomplete rules)", () => {
  test("@ at the start or after a space opens; a space after it, or an @ inside a word, does not", () => {
    expect(mentionTrigger("@", 1)).toBe(0)
    expect(mentionTrigger("hi @Par", 7)).toBe(3)
    expect(mentionTrigger("hi @Par tner", 12)).toBeUndefined()
    expect(mentionTrigger("mail a@b", 8)).toBeUndefined()
    expect(mentionTrigger(`@${A} `, offsetWidth(`@${A} `))).toBeUndefined() // a picked mention and its space
  })
  test("wide characters count two cells, as textarea offsets do", () => {
    expect(mentionTrigger("日本 @x", offsetWidth("日本 @x"))).toBe(5)
  })
  test("@Builder lists every Builder in the job; prefix first; at most 10", () => {
    const ps = [C, A, "Builder-Opus@other:ses_xaaaabbbb", B].map((identity) => ({ identity }))
    expect(matchMentions("Builder", ps).map((p) => p.identity)).toEqual([A, "Builder-Opus@other:ses_xaaaabbbb"])
    expect(matchMentions("gpt", ps).map((p) => p.identity)).toEqual([A, B]) // word start, in the given order
    expect(matchMentions("", ps)).toHaveLength(4)
    expect(matchMentions("", Array.from({ length: 30 }, (_, i) => ({ identity: `a${i}@p:s` })))).toHaveLength(10)
    expect(matchMentions("zzz", ps)).toEqual([])
  })
})

describe("the post with wakes", () => {
  test("the template passes --wake with only addressed identities, and allows each wake its deadlines", () => {
    const t = template({ tool: "isc", op: "write", job: "demo/j", body: "b", to: [A, B], wake: [A] }, CONFIG)
    if (!t.ok) throw new Error(t.reason)
    expect(t.template.args).toEqual(["--root", R, "write", "--job", "demo/j", "--as-user", "--to", `${A},${B}`, "--wake", A, "--", "b"])
    expect(t.template.timeoutMs).toBe(15_000 + 5_000 + 55_000) // post, module load, one chain plus one delivery
    const two = template({ tool: "isc", op: "write", job: "demo/j", body: "b", to: [A, B], wake: [A, B] }, CONFIG)
    expect(two.ok && two.template.timeoutMs).toBe(15_000 + 5_000 + 2 * 55_000)
    const none = template({ tool: "isc", op: "write", job: "demo/j", body: "b", to: [A] }, CONFIG)
    expect(none.ok && none.template.timeoutMs).toBe(15_000)
    expect(template({ tool: "isc", op: "write", job: "demo/j", body: "b", to: [A], wake: [B] }, CONFIG)).toEqual({ ok: false, reason: "every woken addressee must also be addressed" })
  })
  test("confirmed by `wrote seq` as it arrives, before the wakes finish; reached wakes show nothing", async () => {
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${B}: in job; last ISC record 18:50; host state not checked (wake not requested)`,
      `${A}: idle since 19:05; pointer stored with ${C}: running`)
    const order: string[] = []
    const runner = async (q: ReadRequest, _s?: AbortSignal, onStdout?: (s: string) => void) => { onStdout?.(out(...WROTE)); order.push("wrote"); onStdout?.(stdout); return run(stdout) }
    const r = await postAsUser(runner, "demo/j", "b", [A, B], { wake: [A], onSent: (seq) => order.push(`sent ${seq}`) })
    expect(order).toEqual(["sent 41", "wrote"])
    expect(r).toEqual({ kind: "sent", seq: 41, recipients: 3, wakes: [{ by: A, reached: true, text: `idle since 19:05; pointer stored with ${C}: running` }] })
    expect(postToasts(r)).toEqual([])
  })
  test("a wake not delivered, unknown or failed is a toast with ISC's words, without its advice to an agent", () => {
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${B}: left at 2026-10-30T18:00:00.000-05:00; last ISC record 18:00; wake requested`,
      `${A}: not delivered: sender callers unknown; if this blocks you, prompt it another way, or tell the user (--tag USER)`, `${B}: admission unknown (message msg_1): do not resend; timeout`)
    const w = wakeOutcomes(stdout, [A, B])
    expect(w).toEqual([{ by: A, reached: false, text: "not delivered: sender callers unknown" }, { by: B, reached: false, text: "admission unknown (message msg_1): do not resend; timeout" }])
    expect(postToasts({ kind: "sent", seq: 41, recipients: 3, wakes: w }).map((t) => t.message)).toEqual([
      "Failed to wake Builder-GPT",
      "Wake not confirmed: Reviewer-GPT",
    ])
  })
  test("a running addressee's report puts its activity first (src/core/reach.ts): a failed store after it is still not reached", () => {
    const doing = "running, no tool call in progress; reads it at its next step"
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${B}: in job; last ISC record 19:03; wake requested`,
      `${A}: ${doing}; not delivered: failed the target refused`, `${B}: ${doing}; pointer stored with it`)
    expect(wakeOutcomes(stdout, [A, B])).toEqual([{ by: A, reached: false, text: `${doing}; not delivered: failed the target refused` }, { by: B, reached: true, text: `${doing}; pointer stored with it` }])
  })
  test("only a complete line in a form ISC prints is a report; a cut-off or unrecognised one is unknown, never reached", () => {
    const cut = `${out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`)}${A}: running, no tool call in progress; not deliv`
    expect(wakeOutcomes(cut, [A])).toEqual([{ by: A, reached: false, text: "wake result unknown" }])
    expect(wakeOutcomes(out(...WROTE, `${A}: something ISC never prints`), [A])).toEqual([{ by: A, reached: false, text: "wake result unknown: something ISC never prints" }])
    for (const ok of ["pointer admitted with running root ses_x", "idle since 02:10; pointer admitted to root ses_x, asking it to start a turn", "pointer stored with it", "idle since 02:10; pointer stored with ses_x: idle"])
      expect(wakeOutcomes(out(...WROTE, `${A}: ${ok}`), [A])[0]!.reached).toBe(true)
  })
  test("a running member sent no pointer is not reached: left to its notice, or with notices off not told; an older 'sees it' line is unknown", () => {
    const doing = "running, no tool call in progress; reads it at its next step"
    expect(wakeOutcomes(out(...WROTE, `${A}: ${doing}; no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)`), [A])[0]).toEqual(
      { by: A, reached: false, text: `${doing}; no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)`, notice: "on" })
    expect(wakeOutcomes(out(...WROTE, `${A}: ${doing}; no pointer sent: notices are off in the ISC settings this command read, so it learns of the post only when it reads the job`), [A])[0]).toMatchObject({ reached: false, notice: "off" })
    expect(wakeOutcomes(out(...WROTE, `${A}: sees it in its ISC notice at its next step`), [A])[0]).toEqual({ by: A, reached: false, text: "wake result unknown: sees it in its ISC notice at its next step" })
    const r = { kind: "sent" as const, seq: 41, recipients: 3, wakes: wakeOutcomes(out(...WROTE, `${A}: idle since 19:05; pointer admitted to root ses_x, asking it to start a turn`,
      `${B}: ${doing}; no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)`, `${C}: ${doing}; no pointer sent: notices are off in the ISC settings this command read, so it learns of the post only when it reads the job`), [A, B, C]) }
    expect(postToasts(r).map((t) => t.message)).toEqual(["Not woken: Lead-Opus (running; ISC notices are off in this home's settings)", "Not woken: Reviewer-GPT (running; left to its ISC notice)"])
  })
  test("ISC killed or failing after `wrote seq`: the post is sent; a wake with no report is `wake result unknown`", async () => {
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`)
    const r = await postAsUser(async () => run(stdout, { ok: false, code: null, timedOut: true, error: "timed out after 75000 ms" }), "demo/j", "b", [A], { wake: [A] })
    expect(r).toEqual({ kind: "sent", seq: 41, recipients: 3, wakes: [{ by: A, reached: false, text: "wake result unknown" }] })
    expect(postToasts(r)[0]!.variant).toBe("warning")
  })
})

describe("the post confirmation deadline (`wrote seq` within 15 s)", () => {
  test("no `wrote seq` in time: the child is stopped and the post is unknown (the box keeps the text)", async () => {
    let stopped = false
    const runner = async (_q: ReadRequest, s?: AbortSignal) => new Promise<RunResult>((resolve) => {
      s?.addEventListener("abort", () => { stopped = true; resolve(run("", { ok: false, code: null, aborted: true, error: "aborted" })) })
    })
    const r = await postAsUser(runner, "demo/j", "b", [A], { wake: [A], confirmMs: 30 })
    expect(stopped).toBe(true)
    expect(r).toEqual({ kind: "unknown", reason: "ISC did not confirm the post within 0 s" })
  })
  test("once `wrote seq` arrives the deadline no longer applies: the wake reports may take longer", async () => {
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${A}: idle since 19:05; pointer admitted to root ses_x, asking it to start a turn`)
    const runner = async (_q: ReadRequest, s?: AbortSignal, onStdout?: (x: string) => void) => {
      onStdout?.(out(...WROTE)); await Bun.sleep(80)
      return s?.aborted ? run("", { ok: false, aborted: true, error: "aborted" }) : run(stdout)
    }
    const r = await postAsUser(runner, "demo/j", "b", [A], { wake: [A], confirmMs: 30 })
    expect(r.kind === "sent" && r.wakes).toEqual([{ by: A, reached: true, text: "idle since 19:05; pointer admitted to root ses_x, asking it to start a turn" }])
  })
})

describe("parser cases in ISC's own forms", () => {
  const D = "Lead-Opus@other:ses_xccccdddd"
  test("reports print as each settles, not in addressee order: each is matched by its identity", () => {
    const stdout = out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${B}: in job; last ISC record 19:03; wake requested`, `${D}: in job; last ISC record 19:04; wake requested`,
      `${D}: not delivered: state unknown or incomplete chain`, `${B}: idle since 19:05; pointer admitted to root ses_xijklmnop, asking it to start a turn`, `${A}: running, no tool call in progress; reads it at its next step; pointer stored with it`)
    expect(wakeOutcomes(stdout, [A, B, D]).map((w) => [w.by, w.reached])).toEqual([[A, true], [B, true], [D, false]])
  })
  test("not-reached wins wherever it follows the activity; reached only in a form ISC prints", () => {
    const doing = "running, no tool call in progress"
    for (const [text, reached] of [[`${doing}; not delivered: busy elsewhere`, false], [`${doing}; admission unknown (message m1): do not resend; no answer`, false],
      ["wake failed: import timed out; it may have arrived, so do not resend", false], ["no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)", false],
      // Advice to an agent sender is not a wake (the console posts as the user, who has no caller chain, so never gets it).
      ["it is waiting on its subagents, including you: it sees this when you return; return or checkpoint", false], ["woke a session somewhere", false],
      ["idle since 19:05; pointer admitted to root ses_x, asking it to start a turn", true], ["pointer admitted with running root ses_x", true]] as const)
      expect(wakeOutcomes(out(...WROTE, `${A}: ${text}`), [A])[0]!.reached).toBe(reached)
  })
  test("mixed recipients: one toast line for failures and one for unknowns, by agent name, nothing for the reached", () => {
    const stdout = out(...WROTE, `${A}: idle since 19:05; pointer admitted to root ses_xabcdefgh, asking it to start a turn`, `${B}: not delivered: failed the target refused`, `${C}: admission unknown: do not resend; no answer`)
    const r = { kind: "sent" as const, seq: 41, recipients: 3, wakes: wakeOutcomes(stdout, [A, B, C]) }
    expect(postToasts(r).map((t) => t.message)).toEqual(["Failed to wake Reviewer-GPT", "Wake not confirmed: Lead-Opus"])
  })
  test("partial output after `wrote seq`: the post is sent; an addressee with no complete report is unknown", async () => {
    const stdout = `${out(...WROTE, `${A}: in job; last ISC record 19:02; wake requested`, `${B}: in job; last ISC record 19:03; wake requested`, `${A}: idle since 19:05; pointer admitted to root ses_x, asking it to start a turn`)}${B}: idle since 19:06; wo`
    const r = await postAsUser(async () => run(stdout, { ok: false, code: null, aborted: true, error: "aborted" }), "demo/j", "b", [A, B], { wake: [A, B] })
    expect(r).toEqual({ kind: "sent", seq: 41, recipients: 3, wakes: [{ by: A, reached: true, text: "idle since 19:05; pointer admitted to root ses_x, asking it to start a turn" }, { by: B, reached: false, text: "wake result unknown" }] })
  })
  test("refused only when ISC's symbol and exit code agree; otherwise unknown, and never resent", async () => {
    let calls = 0
    const once = (r: RunResult) => async () => { calls++; return r }
    expect(await postAsUser(once(run("", { ok: false, code: 5, stderr: "isc: VALIDATION: job demo/j is closed and rejects writes\n", error: "exit code 5" })), "demo/j", "b", [A], { wake: [A] }))
      .toEqual({ kind: "not-sent", reason: "job demo/j is closed and rejects writes" })
    expect(await postAsUser(once(run("", { ok: false, code: 1, stderr: "isc: VALIDATION: job demo/j is closed and rejects writes\n", error: "exit code 1" })), "demo/j", "b", [A], { wake: [A] }))
      .toMatchObject({ kind: "unknown" })
    expect(await postAsUser(once(run("", { ok: false, code: 1, stderr: "isc: INTERNAL: disk full\n", error: "exit code 1" })), "demo/j", "b", [A], { wake: [A] }))
      .toEqual({ kind: "unknown", reason: "INTERNAL: disk full" })
    expect(calls).toBe(3)
  })
})