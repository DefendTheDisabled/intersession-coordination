import { describe, expect, test } from "bun:test"
import { STOP_NOT_STOPPED, STOP_UNCONFIRMED, STOP_WARNING, stopConfirmOne, stopMessage, stopUnconfirmedLine } from "../../src/tui/core/present.ts"
import type { RunResult } from "../../src/tui/core/run.ts"
import { retirement, type OwnedService } from "../../src/tui/core/service-v2.ts"

// What a Stop server outcome says: "Not stopped" only where nothing happened; an unconfirmed outcome keeps exactly what
// Interlink's receipt says, and a field the receipt lacks is unknown, never inferred.

const target: OwnedService = { kind: "owned", home: "/h", serviceFile: "/h/state/opencode/service-local.json", instance: "inst_a", generation: "gen_a", nativeID: "native_a", pid: 7, port: 5200, directory: "/p" }
const base = { home: "/h", instanceId: "inst_a", generation: "gen_a", nativeID: "native_a" }
const result = (v: unknown, ok = true): RunResult => ({ ok, code: ok ? 0 : 1, stdout: JSON.stringify(v), stderr: "", timedOut: false, aborted: false, error: ok ? null : "exit code 1", elapsedMs: 1 })
const report = { dependencies: [], active: ["one%00ses_a%00running"], incomplete: [] }

describe("the decoder's classes", () => {
  test("pre-effect, and only these: the exact in-use refusal and Interlink's named before-retire refusals", () => {
    expect(retirement(result({ ...base, retired: false, state: "listening", refusal: "exact current acceptance required; stale/missing items refuse", report }), target)).toEqual({ kind: "in-use", accepted: report })
    expect(retirement(result({ error: "generation/version/retirement state changed" }, false), target)).toEqual({ kind: "not-started", reason: "generation/version/retirement state changed" })
    expect(retirement({ ...result({}), ok: false, code: null, error: "spawn failed: ENOENT" }, target).kind).toBe("not-started")
  })
  test("stopping kept after the terminals' shutdown is unconfirmed, with the receipt's fields as they are", () => {
    const r = retirement(result({ ...base, retired: false, state: "stopping", stoppingKept: true, ptyShutdownUnconfirmed: true, refusal: "graceful stop did not finish; stopping kept" }), target)
    expect(r).toEqual({ kind: "unknown", reason: "graceful stop did not finish; stopping kept", stoppingKept: true, ptyShutdownUnconfirmed: true })
    expect(retirement(result({ ...base, retired: false, state: "listening", stoppingKept: true, refusal: "exact current acceptance required; stale/missing items refuse", report }), target).kind).toBe("unknown") // kept: not the in-use refusal
  })
  test("a receipt without stoppingKept or ptyShutdownUnconfirmed: both unknown, never read as confirmed", () => {
    expect(retirement(result({ ...base, retired: false, state: "stopping" }), target)).toEqual({ kind: "unknown", reason: "retirement outcome is unconfirmed", stoppingKept: null, ptyShutdownUnconfirmed: null })
    expect(retirement(result({ error: "lock changed after release election; repair artifact retained" }, false), target)).toMatchObject({ kind: "unknown", stoppingKept: null, ptyShutdownUnconfirmed: null })
    expect(retirement({ ...result({}), stdout: "not json" }, target)).toMatchObject({ kind: "unknown", stoppingKept: null, ptyShutdownUnconfirmed: null })
  })
  test("a verified success only when retired, released and not kept stopping", () => {
    expect(retirement(result({ ...base, retired: true, state: "released" }), target)).toEqual({ kind: "retired" })
    expect(retirement(result({ ...base, retired: true, state: "released", stoppingKept: true }), target).kind).toBe("unknown")
    expect(retirement(result({ ...base, generation: "gen_other", retired: true, state: "released" }), target).kind).toBe("unknown")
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
