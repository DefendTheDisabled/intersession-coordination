import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { BEFORE_RETIRE, retirement, type OwnedService } from "../../src/tui/core/service-v2.ts"
import { hostPath, hostTest } from "./host/host.ts"
import { posixQuote, routeInputs, sampleStreams, stopRoute, streamGate, unknownStopRoute, type StreamSample } from "../../src/tui/core/stop-gate.ts"

// Linux Stop server's gate: count 1 AND live IDs exactly [own ID], from one sample whose two own-ID reads agree, taken
// from the server that was classified (its PID), in an attach-only window; otherwise the route the user can run
// himself, or after an unconfirmed stop only what is unknown.

const A = `evs_${"a".repeat(32)}`, A2 = `evs_${"b".repeat(32)}`, B = `evs_${"c".repeat(32)}`
const PID = 7
const info = (ids: string[], count = ids.length, pid = PID) => async () => ({ pid, experimental: { eventStreamClients: count, eventStreamIDs: ids } })
/** The window's own-ID read: each call returns the next value, the last one repeating. */
const reads = (...values: (string | undefined)[]) => { let i = 0; return () => values[Math.min(i++, values.length - 1)] }
const ATTACHED = true

describe("one sample", () => {
  test("own ID, server info, own ID again: used when both reads agree; the count and list come from the same reply", async () => {
    expect(await sampleStreams(reads(A), info([A]))).toEqual({ ok: true, own: A, pid: PID, count: 1, ids: [A] })
    expect(await sampleStreams(reads(A), info([B, A]))).toEqual({ ok: true, own: A, pid: PID, count: 2, ids: [B, A] })
  })
  test("a host without the read, a window not connected, and a server without the count and list each give their own reason", async () => {
    expect(await sampleStreams(undefined, info([A]))).toEqual({ ok: false, reason: "this OpenCode does not report this window's own event stream" })
    expect(await sampleStreams(reads(undefined), info([A]))).toEqual({ ok: false, reason: "this window's event stream is not connected" })
    for (const reply of [{}, { experimental: {} }, { experimental: { eventStreamClients: 1 } }, { experimental: { eventStreamIDs: [A] } }])
      expect(await sampleStreams(reads(A), async () => reply)).toEqual({ ok: false, reason: "this OpenCode does not report its event-stream clients" })
    expect((await sampleStreams(reads(A), async () => { throw new Error("timed out") })).ok).toBe(false)
    for (const pid of [undefined, 0, -1, 1.5, "7"]) expect(await sampleStreams(reads(A), async () => ({ pid, experimental: { eventStreamClients: 1, eventStreamIDs: [A] } }))).toEqual({ ok: false, reason: "server info did not report the server's PID" })
  })
  test("a count that disagrees with its list, a malformed or repeated ID: not a usable sample", async () => {
    for (const bad of [info([A], 2), info([A, A]), info(["evs_short"]), info([A.toUpperCase()]), info([A], -1), info([A], 1.5)])
      expect((await sampleStreams(reads(A), bad)).ok).toBe(false)
  })
  test("the Core review's case: a reply listing [A] while in flight, with A replaced before the second read, gives no Stop", async () => {
    const sample = await sampleStreams(reads(A, A2), info([A]))
    expect(sample).toEqual({ ok: false, reason: "the connection changed while checking" })
    expect(streamGate(sample, ATTACHED, PID)).toEqual({ open: false, reason: "the connection changed while checking" })
    // and the confusable positive: the same reply with no change of connection opens it
    expect(streamGate(await sampleStreams(reads(A, A), info([A])), ATTACHED, PID)).toEqual({ open: true })
  })
})

describe("the gate: count 1 AND [own ID], from the classified server, attach-only", () => {
  const ok = (own: string, ids: string[], pid = PID): StreamSample => ({ ok: true, own, pid, count: ids.length, ids })
  test("open only when this window's stream is the only one counted", () => {
    expect(streamGate(ok(A, [A]), ATTACHED, PID)).toEqual({ open: true })
    expect(streamGate(ok(A, [A, B]), ATTACHED, PID)).toEqual({ open: false, reason: "1 other event-stream client attached; close them first" })
    expect(streamGate(ok(A, [A, B, `evs_${"d".repeat(32)}`]), ATTACHED, PID)).toEqual({ open: false, reason: "2 other event-stream clients attached; close them first" })
  })
  test("count 1 alone is not enough: A gone, B alone, while this window reads A or nothing", async () => {
    expect(streamGate(ok(A, [B]), ATTACHED, PID)).toEqual({ open: false, reason: "this window's own event stream is not among those counted" })
    expect(streamGate(await sampleStreams(reads(undefined), info([B])), ATTACHED, PID).open).toBe(false)
  })
  test("a first visit with no reconnect: the read holds the ID from setup, and no event is needed", async () => {
    // No `server.connected` event follows: the read already returns the ID the frame carried before the console loaded.
    expect(streamGate(await sampleStreams(() => A, info([A])), ATTACHED, PID)).toEqual({ open: true })
  })
  test("A reconnecting as A2: a spanning sample is discarded, [A] with own A2 refuses, [A2] opens", async () => {
    expect((await sampleStreams(reads(A, undefined), info([A]))).ok).toBe(false)
    expect((await sampleStreams(reads(undefined, A2), info([A2]))).ok).toBe(false)
    expect(streamGate(await sampleStreams(reads(A2), info([A])), ATTACHED, PID).open).toBe(false)
    expect(streamGate(await sampleStreams(reads(A2), info([A2])), ATTACHED, PID)).toEqual({ open: true })
  })
  test("a default-mode window never gets the button, whatever the count", () => {
    expect(streamGate(ok(A, [A]), false, PID)).toEqual({ open: false, reason: "this window was not started attach-only (--server), so it could start a new service after the stop" })
  })
  test("a sample from another server than the one classified (a replacement with the same stream picture) does not open it", () => {
    expect(streamGate(ok(A, [A], 8), ATTACHED, PID)).toEqual({ open: false, reason: "the server this window reads is no longer the one that was checked" })
  })
})

describe("the route the user can run himself", () => {
  const service: OwnedService = { kind: "owned", home: "/home/fixture/test home", serviceFile: "/home/fixture/test home/state/opencode/service-local.json", instance: "inst_a", generation: "gen_a",
    nativeID: "native_a", pid: 7, port: 5200, directory: "/work/project", driver: "/opt/acf/skills/sub-instance-interlink/oc-interlink-v2.ts" }
  const inputs = { bun: "/opt/bun/bun", controlRoot: "/home/fixture/.interlink state", scratchRoot: "/tmp/scratch" }
  test("the exact handles, the creating driver and both roots; no reason, acceptance or token", () => {
    const lines = stopRoute("1 other event-stream client attached; close them first", service, inputs) as string[]
    expect(lines[0]).toBe("Stop server is not offered in this window: 1 other event-stream client attached; close them first.")
    expect(lines[2]).toBe("1. Close every client attached to it, this window included: other windows, web pages,")
    const cli = `OPENCODE_INTERLINK_V2_STATE_ROOT='/home/fixture/.interlink state' OPENCODE_INTERLINK_V2_SCRATCH_ROOT='/tmp/scratch' '/opt/bun/bun' '--config=/opt/acf/skills/sub-instance-interlink/bunfig.toml' --no-env-file --no-install '/opt/acf/skills/sub-instance-interlink/oc-interlink-v2.ts'`
    expect(lines).toContain(`   ${cli} retire-instance --home '/home/fixture/test home' --instance 'inst_a' --generation 'gen_a' --reason '<REASON>'`)
    expect(lines).toContain(`   ${cli} instance-address --home '/home/fixture/test home' --json`)
    expect(lines).toContain(`   Compare its "instanceId" and "generation" with 'inst_a' and 'gen_a' above.`)
    const text = lines.join("\n")
    expect(text).not.toMatch(/user-approved: the user confirmed|--accept '[^<]|--accept-active '[^<]|token|password/)
    expect(/^user-approved:\s*\S/.test("<REASON>")).toBe(false) // typed as shown, Interlink's own check refuses it
  })
  test("the same command is repeated only after the reply the console itself counts as nothing happened: listening, this run, the exact refusal and report, no stoppingKept, and no earlier stop otherwise answered", () => {
    const text = (stopRoute("r", service, inputs) as string[]).join("\n").replace(/\n\s*/g, " ")
    expect(text).toContain(`retired: false, state "listening", instanceId 'inst_a' and generation 'gen_a', the refusal "exact current acceptance required; stale/missing items refuse", the items under report, and no stoppingKept field. Only after exactly that reply, and only when no earlier stop of this service, from this window or a terminal, is unresolved, run the same command again`)
    // An earlier in-use refusal with another list stopped nothing, so it does not block a repeat; only an unresolved stop does.
    expect(text).toContain("An earlier stop is resolved when it stopped nothing: it got the in-use reply above, whatever items it listed, or one of these refusals. One with any other reply, or none, is unresolved.")
    // The refusals Interlink gives before it acts are listed from the decoder's own set: each one decodes as nothing started, and
    // the confusable replies (another error text, an error beside receipt fields, an exit code 0, nothing at all) stay unknown.
    const refused = (stdout: string, code = 1) => retirement({ ok: false, code, stdout, stderr: "", timedOut: false, aborted: false, error: `exit code ${code}`, elapsedMs: 1 }, service).kind
    for (const reason of BEFORE_RETIRE) { expect(text).toContain(` ${reason} `); expect(refused(JSON.stringify({ error: reason }))).toBe("not-started") }
    expect(BEFORE_RETIRE.size).toBe(5)
    for (const stdout of [JSON.stringify({ error: "retire failed" }), JSON.stringify({ error: [...BEFORE_RETIRE][0], stoppingKept: true }), ""]) expect(refused(stdout)).toBe("unknown")
    expect(refused(JSON.stringify({ error: [...BEFORE_RETIRE][0] }), 0)).toBe("unknown")
    expect(text).toContain('Any other reply (state "stopping" or another, a stoppingKept field, other handles, any other refusal or error, or none) means a stop may already have acted: do not run the command again; go to step 4.')
    expect(text).toContain('A stop that does not finish may leave the service "stopping"')
    // The recipe's rule is the console's own decoder's: the same report is "nothing happened" only on a listening receipt of
    // this run with no stoppingKept; stopping, a post-intent flag or another run's handles are unknown, never a repeat.
    const receipt = (over: Record<string, unknown> = {}) => ({ ok: true, code: 0, stderr: "", timedOut: false, aborted: false, error: null, elapsedMs: 1,
      stdout: JSON.stringify({ home: service.home, instanceId: "inst_a", generation: "gen_a", nativeID: "native_a", retired: false, state: "listening", ptyShutdownUnconfirmed: false,
        refusal: "exact current acceptance required; stale/missing items refuse", report: { dependencies: ["watch_a"], active: [], incomplete: [] }, ...over }) })
    expect(retirement(receipt(), service).kind).toBe("in-use")
    for (const over of [{ state: "stopping" }, { stoppingKept: false }, { stoppingKept: true }, { instanceId: "inst_b" }, { generation: "gen_b" }, { refusal: "exact current acceptance required" }])
      expect(retirement(receipt(over), service).kind).toBe("unknown")
  })
  hostTest("Interlink's receipts are told apart as the recipe says: a later retire can find the run already stopping and refuse the same way without stoppingKept, so the state decides; every reply after a stop began carries stoppingKept", () => {
    const lifecycle = readFileSync(hostPath("acf/skills/sub-instance-interlink/v2/lifecycle.ts"), "utf8")
    const before = lifecycle.indexOf('refusal: "exact current acceptance required; stale/missing items refuse"'), intent = lifecycle.indexOf('lifecycleAudit(homeLock, current, operation, "intent", "retire"')
    expect(before).toBeGreaterThan(0); expect(intent).toBeGreaterThan(before)
    expect(lifecycle.slice(lifecycle.lastIndexOf("\n", before), before)).not.toContain("stoppingKept")
    expect(lifecycle.slice(0, before)).toContain('["starting", "listening", "stopping"].includes(current.state)') // a run already stopping reaches the same refusal
    expect(lifecycle.slice(intent)).toContain('stoppingKept: latest?.state !== "released"')
  })
  test("no route without the creating driver; without a known control root, a command that names none and says where to run it", () => {
    expect(stopRoute("r", { ...service, driver: undefined }, inputs)).toBe("Interlink's receipt does not name the driver that created this test service")
    const lines = stopRoute("r", service, { ...inputs, controlRoot: null }) as string[], text = lines.join("\n")
    expect(text).toContain(`   OPENCODE_INTERLINK_V2_SCRATCH_ROOT='/tmp/scratch' '/opt/bun/bun' '--config=/opt/acf/skills/sub-instance-interlink/bunfig.toml' --no-env-file --no-install '/opt/acf/skills/sub-instance-interlink/oc-interlink-v2.ts' retire-instance`)
    expect(text).not.toContain("OPENCODE_INTERLINK_V2_STATE_ROOT")
    expect(text).toContain("This window does not know this service's Interlink control root, so these commands name none:\n   run them, the read-only check below included, in the terminal that created the service")
    expect(unknownStopRoute(service, { ...inputs, controlRoot: null })).toContain("Run it in the terminal that created the service: this window does not know its Interlink control root.")
    expect(unknownStopRoute(service, inputs).join("\n")).not.toContain("does not know its Interlink control root")
    expect((stopRoute("r", service, inputs) as string[]).join("\n")).not.toContain("does not know this service's Interlink control root")
  })
  test("the roots come from evidence about this service: its home's folder, and the control root only from Interlink's viewer hint for this window's own state home", () => {
    const base = "/home/fixture/test home/state"
    const viewer = { OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: base, OPENCODE_INTERLINK_V2_STATE_ROOT: "/ctl", OPENCODE_INTERLINK_V2_SCRATCH_ROOT: "/home/fixture" }
    // Interlink keeps each owned home directly in its scratch root, so the home's folder is that root, whatever this window's environment says.
    expect(routeInputs(service, base, viewer, "/b")).toEqual({ bun: "/b", scratchRoot: "/home/fixture", controlRoot: "/ctl" })
    expect(routeInputs(service, base, { ...viewer, OPENCODE_INTERLINK_V2_SCRATCH_ROOT: undefined }, "/b").controlRoot).toBe("/ctl")
    // Roots this window merely holds, a hint for another home, or a hint whose scratch root is not this home's: no control root is named.
    for (const env of [{ OPENCODE_INTERLINK_V2_STATE_ROOT: "/ctl", OPENCODE_INTERLINK_V2_SCRATCH_ROOT: "/home/fixture" }, { ...viewer, OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: "/other/state" },
      { ...viewer, OPENCODE_INTERLINK_V2_SCRATCH_ROOT: "/tmp/scratch" }, { ...viewer, OPENCODE_INTERLINK_V2_STATE_ROOT: "relative" }, {}])
      expect(routeInputs(service, base, env, "/b")).toEqual({ bun: "/b", scratchRoot: "/home/fixture", controlRoot: null })
    expect(routeInputs(service, null, viewer, "/b").controlRoot).toBeNull() // an unbound window proves no state home
    // On POSIX a backslash is part of a folder's name, so it never ends the home's own name early.
    if (process.platform !== "win32") expect(routeInputs({ ...service, home: "/home/fixture/test\\home" }, null, {}, "/b").scratchRoot).toBe("/home/fixture")
  })
  test("after an unconfirmed stop: only what is unknown, the read-only check and the owner; never a retire command", () => {
    const lines = unknownStopRoute(service, inputs)
    expect(lines[0]).toBe("The last Stop server's outcome is unknown, so it is not offered again for this service.")
    expect(lines.join("\n")).not.toContain("retire-instance")
    expect(lines.join("\n")).toContain("instance-address --home '/home/fixture/test home' --json")
    expect(lines.at(-1)).toBe("Ask the agent that owns the test service to reconcile it. Do not run a stop again on that basis.")
    expect(unknownStopRoute({ ...service, driver: undefined }, inputs)).toEqual([lines[0]!, lines.at(-1)!])
  })
  test("POSIX quoting survives a quote in a path", () => {
    expect(posixQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`)
  })
})
