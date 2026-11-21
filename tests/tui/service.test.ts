import { describe, expect, test } from "bun:test"
import { STOP_NOT_STOPPED, STOP_UNCONFIRMED, STOP_WARNING, stopConfirmOne, stopMessage, stopUnconfirmedLine } from "../../src/tui/core/present.ts"
import type { RunResult } from "../../src/tui/core/run.ts"
import { INTERLINK_REFUSED, interruption, retirement, selectedService, type OwnedService } from "../../src/tui/core/service-v2.ts"

// What a Stop server outcome says: "Not stopped" only where nothing happened; an unconfirmed outcome keeps exactly what
// Interlink's receipt says, and a field the receipt lacks, or holds in any other form than true or false, is unknown.
// The shapes are Interlink's tested receipts: success and the in-use refusal carry no `stoppingKept` at all and a
// true-or-false `ptyShutdownUnconfirmed`; every structured refusal after effects carries `stoppingKept`.

const target: OwnedService = { kind: "owned", home: "/h", serviceFile: "/h/state/opencode/service-local.json", instance: "inst_a", generation: "gen_a", nativeID: "native_a", pid: 7, port: 5200, directory: "/p" }
const base = { home: "/h", instanceId: "inst_a", generation: "gen_a", nativeID: "native_a", ptyShutdownUnconfirmed: false }
const result = (v: unknown, ok = true): RunResult => ({ ok, code: ok ? 0 : 1, stdout: JSON.stringify(v), stderr: "", timedOut: false, aborted: false, error: ok ? null : "exit code 1", elapsedMs: 1 })
const report = { dependencies: [], active: ["one%00ses_a%00running"], incomplete: [] }
const REFUSAL = "exact current acceptance required; stale/missing items refuse"
const inUse = { ...base, retired: false, state: "listening", refusal: REFUSAL, report }, stopped = { ...base, retired: true, state: "released" }

describe("the decoder's classes", () => {
  test("pre-effect, and only these: the exact in-use refusal and Interlink's named before-retire refusals", () => {
    expect(retirement(result(inUse), target)).toEqual({ kind: "in-use", accepted: report })
    expect(retirement(result({ ...inUse, ptyShutdownUnconfirmed: true }), target).kind).toBe("in-use") // an earlier shutdown's flag, from the lease
    expect(retirement(result({ error: "generation/version/retirement state changed" }, false), target)).toEqual({ kind: "not-started", reason: "generation/version/retirement state changed" })
    expect(retirement({ ...result({}), ok: false, code: null, error: "spawn failed: ENOENT" }, target).kind).toBe("not-started")
    expect(retirement({ ...result({}), ok: false, code: null, error: "refused: this window's binding changed, so nothing was sent" }, target).kind).toBe("not-started")
  })
  test("a named refusal is pre-intent only as the bare { error } document: the same text and exit code with any receipt field is unknown", () => {
    const named = "generation/version/retirement state changed", bare = result({ error: named }, false)
    expect(retirement(bare, target)).toEqual({ kind: "not-started", reason: named })
    for (const extra of [{ stoppingKept: true }, { stoppingKept: false }, { stoppingKept: "false" }, { stoppingKept: null }, { ptyShutdownUnconfirmed: true }, { ...base }]) {
      const r = retirement(result({ error: named, ...extra }, false), target)
      expect(r.kind, JSON.stringify(extra)).toBe("unknown") // the opposite outcome, for the same text and exit code
    }
  })
  test("a verified success only when retired, released, with no stoppingKept and a true-or-false terminal flag", () => {
    expect(retirement(result(stopped), target)).toEqual({ kind: "retired" })
    expect(retirement(result({ ...stopped, ptyShutdownUnconfirmed: true }), target)).toEqual({ kind: "retired" })
    expect(retirement(result({ ...base, generation: "gen_other", retired: true, state: "released" }), target).kind).toBe("unknown")
  })
  test("any stoppingKept, even false, comes after effects: unknown, with the receipt's fields as they are", () => {
    const r = retirement(result({ ...base, retired: false, state: "stopping", stoppingKept: true, ptyShutdownUnconfirmed: true, refusal: "graceful stop did not finish; stopping kept" }), target)
    expect(r).toEqual({ kind: "unknown", reason: "graceful stop did not finish; stopping kept", stoppingKept: true, ptyShutdownUnconfirmed: true })
    expect(retirement(result({ ...base, retired: false, state: "released", stoppingKept: false, refusal: "x" }), target)).toMatchObject({ kind: "unknown", stoppingKept: false }) // already released, still not this stop's success
    for (const kept of [true, false]) {
      expect(retirement(result({ ...inUse, stoppingKept: kept }), target).kind).toBe("unknown") // not the in-use refusal
      expect(retirement(result({ ...stopped, stoppingKept: kept }), target).kind).toBe("unknown") // not a success
    }
  })
  test("a flag present in any other form than true or false is not proof: unknown, and read as unknown", () => {
    for (const bad of [0, 1, "false", null, {}]) {
      expect(retirement(result({ ...inUse, stoppingKept: bad }), target)).toMatchObject({ kind: "unknown", stoppingKept: null })
      expect(retirement(result({ ...stopped, stoppingKept: bad }), target).kind).toBe("unknown")
      expect(retirement(result({ ...inUse, ptyShutdownUnconfirmed: bad }), target)).toMatchObject({ kind: "unknown", ptyShutdownUnconfirmed: null })
      expect(retirement(result({ ...stopped, ptyShutdownUnconfirmed: bad }), target).kind).toBe("unknown")
    }
    const { ptyShutdownUnconfirmed: _drop, ...noFlag } = inUse
    expect(retirement(result(noFlag), target).kind).toBe("unknown") // the receipt always carries it; without it the shape is not the tested one
  })
  test("a refusal from a stopping or starting service, unreadable output, an interrupted run, a generic error: unknown", () => {
    for (const state of ["stopping", "starting"]) expect(retirement(result({ ...inUse, state }), target).kind).toBe("unknown")
    expect(retirement(result({ ...base, retired: false, state: "stopping" }), target)).toEqual({ kind: "unknown", reason: "retirement outcome is unconfirmed", stoppingKept: null, ptyShutdownUnconfirmed: false })
    expect(retirement(result({ error: "lock changed after release election; repair artifact retained" }, false), target)).toMatchObject({ kind: "unknown", stoppingKept: null, ptyShutdownUnconfirmed: null })
    expect(retirement({ ...result({}), stdout: "not json" }, target)).toMatchObject({ kind: "unknown", stoppingKept: null, ptyShutdownUnconfirmed: null })
    expect(retirement({ ...result(inUse), ok: false, code: null, aborted: true, error: "aborted" }, target).kind).toBe("unknown")
    expect(retirement(result({ ...inUse, report: { ...report, active: [1] } }), target).kind).toBe("unknown")
  })
})

describe("classification describes the bound registration", () => {
  const expected = { file: target.serviceFile, nativeID: "native_a", url: "http://127.0.0.1:5200", pid: 7 }
  const address = { class: "external-service", owner: null, targetKey: "k", registrationFile: target.serviceFile, nativeID: "native_a", instanceId: "inst_a", generation: "gen_a", url: "http://127.0.0.1:5200", home: "/h" }
  const owned = { ...address, class: "agent-task", process: { pid: 7 } }
  const runner = (first: object, second: object = owned) => async (r: any) => result(r.op === "address" ? first : second)
  test("owned only when both answers name its file, native ID and endpoint, the owned one its PID and the expected classes", async () => {
    expect(await selectedService(runner(address), expected, "/p")).toMatchObject({ kind: "owned", instance: "inst_a", generation: "gen_a", port: 5200 })
    const { home: _h, ...noHome } = address
    expect(await selectedService(runner(noHome), expected, "/p")).toEqual({ kind: "shared" })
  })
  test("another native ID or endpoint, an unexpected class, or a PID at the same endpoint that is not the bound one: unknown", async () => {
    for (const first of [{ ...address, nativeID: "native_b" }, { ...address, url: "http://127.0.0.1:5201" }, { ...address, class: "agent-task" }, { ...address, class: undefined }])
      expect((await selectedService(runner(first), expected, "/p")).kind).toBe("unknown")
    for (const second of [{ ...owned, url: "http://127.0.0.1:5201" }, { ...owned, process: { pid: 8 } }, { ...owned, class: "external-service" }])
      expect((await selectedService(runner(address, second), expected, "/p")).kind).toBe("unknown")
  })
  test("Interlink's own refusal, exit code 1 with only { error }, is unknown with a fixed reason and its text as Details-only detail; anything else keeps the run's error and has no detail", async () => {
    const refusal = "recorded control root differs; no port/lock namespace fallback"
    const failing = (stdout: string, over: Partial<RunResult> = {}) => async () => ({ ...result({}, false), stdout, ...over })
    expect(await selectedService(failing(JSON.stringify({ error: refusal }) + "\n"), expected, "/p")).toEqual({ kind: "unknown", reason: INTERLINK_REFUSED, detail: `Interlink refused: ${refusal}` })
    expect(await selectedService(failing(JSON.stringify({ error: "a\u0007line\nbreak" })), expected, "/p")).toEqual({ kind: "unknown", reason: INTERLINK_REFUSED, detail: "Interlink refused: a line break" })
    expect((await selectedService(failing(JSON.stringify({ error: "x".repeat(400) })), expected, "/p") as any).detail).toBe(`Interlink refused: ${"x".repeat(240)}`)
    // Not the bare refusal: no "refused", no detail, the run's own error.
    for (const stdout of ["", "not json", JSON.stringify({ error: "" }), JSON.stringify({ error: 3 }), JSON.stringify([refusal]), JSON.stringify({ error: refusal, held: ["x"] })])
      expect(await selectedService(failing(stdout), expected, "/p"), stdout).toEqual({ kind: "unknown", reason: "exit code 1" })
    const doc = JSON.stringify({ error: refusal })
    for (const [over, reason] of [[{ code: 2, error: "exit code 2" }, "exit code 2"], [{ code: 1, timedOut: true, error: "timed out after 60000 ms" }, "timed out after 60000 ms"],
      [{ code: null, timedOut: true, error: "timed out after 60000 ms" }, "timed out after 60000 ms"], [{ code: 1, aborted: true, error: "aborted" }, "aborted"],
      // an output cap: the runner stopped reading, kept a bare-JSON prefix and the child closed with code 1
      [{ code: 1, error: "stdout exceeded 1048576 bytes" }, "stdout exceeded 1048576 bytes"], [{ code: 1, error: "stderr exceeded 65536 bytes" }, "stderr exceeded 65536 bytes"]] as const)
      expect(await selectedService(failing(doc, over as Partial<RunResult>), expected, "/p"), reason).toEqual({ kind: "unknown", reason })
    // the owned answer's refusal too, after a good first answer
    const second = async (r: any) => r.op === "address" ? result(address) : { ...result({}, false), stdout: JSON.stringify({ error: refusal }) }
    expect(await selectedService(second, expected, "/p")).toEqual({ kind: "unknown", reason: INTERLINK_REFUSED, detail: `Interlink refused: ${refusal}` })
  })
  test("an interrupt receipt naming another endpoint is unknown", () => {
    const binding = { stateHome: "/h/state", file: target.serviceFile, pid: 7, nativeID: "native_a", url: "http://127.0.0.1:5200" }
    const sample = (active: boolean) => ({ status: active ? "busy" : "idle", subtreeBusy: Number(active), active })
    const receipt = { session: "ses_a", route: null, address: { serviceFile: target.serviceFile, nativeID: "native_a", url: "http://127.0.0.1:5200" }, before: sample(true), after: sample(false), native: { interrupted: true }, outcome: "stopped", reason: null }
    expect(interruption(result(receipt), "ses_a", binding).outcome).toBe("stopped")
    expect(interruption(result({ ...receipt, address: { ...receipt.address, url: "http://127.0.0.1:5201" } }), "ses_a", binding).outcome).toBe("unknown")
  })
})

describe("the words", () => {
  test("every confirmation ends with the two warning lines", () => {
    expect(STOP_WARNING).toEqual(["Its terminals are shut down first. They may close even if the stop then does not finish, and their shutdown may not be confirmed.",
      "Work that starts on it from now on may be interrupted or left pending."])
    expect(stopMessage(stopConfirmOne(1)).split("\n").slice(-2)).toEqual([...STOP_WARNING])
  })
  test("an unconfirmed outcome says what is kept and whether shutdown was confirmed, unknown where the receipt is silent", () => {
    expect(stopUnconfirmedLine({ reason: "r", stoppingKept: true, ptyShutdownUnconfirmed: true })).toBe("Stop not confirmed: r · kept stopping: yes · terminal shutdown: not confirmed")
    expect(stopUnconfirmedLine({ reason: "r", stoppingKept: null, ptyShutdownUnconfirmed: null })).toBe("Stop not confirmed: r · kept stopping: unknown · terminal shutdown: unknown")
    expect([STOP_NOT_STOPPED, STOP_UNCONFIRMED]).toEqual(["Not stopped", "Stop not confirmed"])
  })
})
