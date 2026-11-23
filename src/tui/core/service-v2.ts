/** Selected-home Interlink contract only. No home inventory, creator tokens, cross-home route, or process control. */
import { isAbsolute, resolve } from "node:path"
import type { Runner } from "./isc.ts"
import type { RunResult } from "./run.ts"
export type Acceptance = { dependencies: string[]; active: string[]; incomplete: string[] }
/** `driver` and `checkoutRoot`: the creating driver and its checkout, when Interlink's receipt names them. */
export type OwnedService = { kind: "owned"; home: string; serviceFile: string; instance: string; generation: string; nativeID: string; pid: number; port: number; directory: string; driver?: string; checkoutRoot?: string }
/**
 * `reason` is a fixed text any screen may show. `detail`, where present, is Interlink's own refusal, bounded; it can
 * name a checkout, a scratch folder or another path, so only the technical Details line shows it.
 */
export type SelectedService = OwnedService | { kind: "shared" } | { kind: "unknown"; reason: string; detail?: string }
/** The registration this window is bound to: its file, the PID and native ID it records, and the endpoint origin it names. */
export type WindowBinding = { stateHome: string; file: string; pid: number; nativeID: string; url: string }
export const sameBinding = (a: WindowBinding, b: WindowBinding) => a.pid === b.pid && a.nativeID === b.nativeID && a.url === b.url && pathSame(a.file, b.file)
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v)
const handle = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
export const pathSame = (a: string, b: string) => { const norm = (s: string) => process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s); return norm(a) === norm(b) }
export const INTERLINK_REFUSED = "Interlink refused the check"
/**
 * Why a read failed. Only Interlink's own refusal, an ordinary exit code 1 (the runner reports nothing else wrong)
 * with its bare `{ error }` document and nothing more, gives INTERLINK_REFUSED, with its text, folded and bounded, as
 * `detail` for technical Details only. A timeout, an abort, an output cap, another exit code or any other output
 * keeps the run's error and has no detail. Either way the read failed and the service stays unknown.
 */
export function failedRead(r: RunResult): { reason: string; detail?: string } {
  let v: unknown; try { v = JSON.parse(r.stdout) } catch { v = undefined }
  if (r.code === 1 && r.error === "exit code 1" && !r.timedOut && !r.aborted && object(v) && Object.keys(v).length === 1 && typeof v.error === "string" && v.error.trim())
    return { reason: INTERLINK_REFUSED, detail: `Interlink refused: ${v.error.replace(/[\0-\x1f\x7f]+/g, " ").trim().slice(0, 240)}` }
  return { reason: r.error ?? "Interlink read failed" }
}
class ReadFailed extends Error { failure: { reason: string; detail?: string }; constructor(failure: { reason: string; detail?: string }) { super(failure.reason); this.failure = failure } }
const decode = (r: RunResult): any => { if (!r.ok) throw new ReadFailed(failedRead(r)); try { return JSON.parse(r.stdout) } catch { throw new Error("Interlink read is unreadable") } }
export const sameService = (a: OwnedService, b: OwnedService) => pathSame(a.home, b.home) && pathSame(a.serviceFile, b.serviceFile) && a.instance === b.instance && a.generation === b.generation && a.nativeID === b.nativeID && a.pid === b.pid
export const serviceKey = (s: OwnedService) => `${s.home}:${s.instance}:${s.generation}`
export const EMPTY_ACCEPTANCE = (): Acceptance => ({ dependencies: [], active: [], incomplete: [] })

/** The registration a classification must describe: the bound one, by file, native ID, endpoint origin and PID. */
export type ExpectedService = { file: string; nativeID: string; url: string; pid: number }
const origin = (v: unknown) => { if (typeof v !== "string") return null; try { const u = new URL(v); return u.protocol === "http:" && !u.username && !u.password && !u.search && !u.hash && u.pathname === "/" ? u.origin : null } catch { return null } }

/**
 * Interlink alone decides whether the bound registration's home is owned. Both of its answers must describe that
 * registration exactly: its file, native ID and endpoint; the owned answer also its server's PID. Any other answer,
 * including one whose class is not the one that command gives, is unknown, never owned.
 */
export async function selectedService(runner: Runner, expected: ExpectedService, directory: string, signal?: AbortSignal): Promise<SelectedService> {
  try {
    const file = expected.file, pid = expected.pid
    const first = decode(await runner({ tool: "interlink-v2", op: "address", serviceFile: file, directory }, signal))
    // --service-file always answers as an HTTP client of the service ("external-service"), even for an owned home; --home qualifies it below.
    if (!object(first) || first.class !== "external-service" || first.owner !== null || !handle(first.nativeID) || !handle(first.instanceId) || !handle(first.generation) ||
      typeof first.registrationFile !== "string" || !pathSame(first.registrationFile, file)) throw new Error("Interlink selected-service response is unreadable")
    if (first.nativeID !== expected.nativeID || origin(first.url) !== expected.url) throw new Error("Interlink's answer names another service than the one this window is bound to")
    if (first.home === undefined) return { kind: "shared" }
    if (typeof first.home !== "string" || !isAbsolute(first.home)) throw new Error("Interlink home is unknown")
    const owned = decode(await runner({ tool: "interlink-v2", op: "home-address", home: first.home, directory }, signal))
    if (!object(owned) || owned.class !== "agent-task" || owned.owner !== null || typeof owned.home !== "string" || !pathSame(owned.home, first.home) ||
      typeof owned.registrationFile !== "string" || !pathSame(owned.registrationFile, file) || owned.nativeID !== first.nativeID || owned.instanceId !== first.instanceId ||
      owned.generation !== first.generation || !Number.isSafeInteger(pid) || pid <= 0 || owned.process?.pid !== pid || origin(owned.url) !== expected.url) throw new Error("owned service does not match this client's selected service")
    const url = new URL(owned.url), port = Number(url.port)
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("owned service endpoint is unreadable")
    const named = (v: unknown) => typeof v === "string" && isAbsolute(v) ? v : undefined
    return { kind: "owned", home: owned.home, serviceFile: file, instance: owned.instanceId, generation: owned.generation, nativeID: owned.nativeID, pid, port, directory,
      ...(named(owned.driver) ? { driver: owned.driver } : {}), ...(named(owned.checkoutRoot) ? { checkoutRoot: owned.checkoutRoot } : {}) }
  } catch (e) {
    if (signal?.aborted) throw e
    if (e instanceof ReadFailed) return { kind: "unknown", reason: e.failure.reason, ...(e.failure.detail ? { detail: e.failure.detail } : {}) }
    return { kind: "unknown", reason: e instanceof Error ? e.message : "selected service is unreadable" }
  }
}
/**
 * An unconfirmed retirement keeps what its receipt says, and only that: whether Interlink kept the service
 * "stopping" and whether the terminals' shutdown was confirmed. A field the receipt lacks, or holds in any form but
 * true or false, is `null`, unknown: confirmation is never inferred from absence.
 */
export type Unconfirmed = { kind: "unknown"; reason: string; stoppingKept: boolean | null; ptyShutdownUnconfirmed: boolean | null }
export type Retirement = { kind: "retired" } | { kind: "in-use"; accepted: Acceptance } | { kind: "not-started"; reason: string } | Unconfirmed
// Only exact pre-intent refusals. A generic {error} is NOT proof: withLock's release can throw after retirement.
// The terminal stop recipe lists these same refusals as stops that did nothing (stop-gate.ts).
export const BEFORE_RETIRE: ReadonlySet<string> = new Set(["generation/version/retirement state changed", "external-service lifecycle always refused", "creator ineligible or nonreleased client exists; reason alone required", "owner and reason are mutually exclusive", "eligible creator or user-approved/user-unavailable reason alone required"])
/**
 * The receipt's meaning, decoded from Interlink's tested shapes (its receipts carry no version field). Only two shapes
 * mean what they say, and both carry no `stoppingKept` at all, with `ptyShutdownUnconfirmed` true or false:
 * - stopped: `retired: true`, state "released";
 * - nothing happened: `retired: false`, state "listening", the exact in-use refusal and its report.
 * Any `stoppingKept`, even false, comes from a refusal after retirement had effects, and anything else (another
 * state, a malformed or missing field, unreadable output, an interrupted run) is unknown, except Interlink's named
 * refusals before it records any intent.
 */
export function retirement(r: RunResult, target: OwnedService): Retirement {
  if (r.error?.startsWith("refused:") || r.error?.startsWith("spawn failed") || r.error === "aborted before start") return { kind: "not-started", reason: r.error }
  const unknown = (reason: string, v?: Record<string, unknown>): Unconfirmed => ({ kind: "unknown", reason,
    stoppingKept: typeof v?.stoppingKept === "boolean" ? v.stoppingKept : null, ptyShutdownUnconfirmed: typeof v?.ptyShutdownUnconfirmed === "boolean" ? v.ptyShutdownUnconfirmed : null })
  let v: any; try { v = JSON.parse(r.stdout) } catch { return unknown(r.error ?? "Interlink retirement is unreadable") }
  // A named refusal before any intent is Interlink's bare `{ error }` document and nothing else: one that also carries
  // a receipt's fields (`stoppingKept` among them, in any form) contradicts itself, so it stays unknown.
  if (r.code === 1 && r.error === "exit code 1" && object(v) && Object.keys(v).length === 1 && typeof v.error === "string" && BEFORE_RETIRE.has(v.error)) return { kind: "not-started", reason: v.error }
  if (!object(v) || v.home !== target.home || v.instanceId !== target.instance || v.generation !== target.generation || v.nativeID !== target.nativeID) return unknown("retirement did not identify the selected generation")
  const plain = !Object.hasOwn(v, "stoppingKept") && typeof v.ptyShutdownUnconfirmed === "boolean"
  if (r.ok && plain && v.retired === true && v.state === "released") return { kind: "retired" }
  if (r.ok && plain && v.retired === false && v.state === "listening" && v.refusal === "exact current acceptance required; stale/missing items refuse" && object(v.report)) {
    const report = v.report
    if (["dependencies", "active", "incomplete"].every((k) => Array.isArray(report[k]) && report[k].every((s: unknown) => typeof s === "string" && s && !/[\0\r\n]/.test(s)) && new Set(report[k]).size === report[k].length))
      return { kind: "in-use", accepted: { dependencies: [...report.dependencies], active: [...report.active], incomplete: [...report.incomplete] } }
  }
  return unknown(typeof v.refusal === "string" ? v.refusal : r.error ?? "retirement outcome is unconfirmed", v)
}

export type InterruptResult = { outcome: "stopped" | "active" | "not-running" | "refused" | "unknown"; route: string | null; raw: string; needsNewer?: true }
export function interruption(r: RunResult, session: string, binding: WindowBinding): InterruptResult {
  const unknown = (): InterruptResult => ({ outcome: "unknown", route: null, raw: r.error ?? "interrupt receipt is unreadable" })
  let v: any; try { v = JSON.parse(r.stdout) } catch { return unknown() }
  if (r.code === 1 && object(v) && v.error === "unknown v2 command; no legacy fallback") return { outcome: "refused", route: null, raw: v.error, needsNewer: true }
  if (!object(v) || v.session !== session || v.route !== null || !["stopped", "active", "not-running", "refused", "unknown"].includes(v.outcome) ||
    !["address", "before", "after", "native", "reason"].every((k) => Object.hasOwn(v, k))) return unknown()
  if (v.address !== null && (!object(v.address) || typeof v.address.serviceFile !== "string" || !pathSame(v.address.serviceFile, binding.file) || v.address.nativeID !== binding.nativeID || origin(v.address.url) !== binding.url)) return unknown()
  const sample = (s: unknown) => object(s) && ["busy", "idle"].includes(s.status) && Number.isSafeInteger(s.subtreeBusy) && s.subtreeBusy >= 0 && typeof s.active === "boolean"
  if (["stopped", "active", "not-running"].includes(v.outcome) && (!r.ok || v.address === null || !sample(v.before) || !sample(v.after) || !object(v.native) || typeof v.native.interrupted !== "boolean")) return unknown()
  if ((v.outcome === "stopped" && (!v.before.active || v.after.active)) || (v.outcome === "active" && !v.after.active) || (v.outcome === "not-running" && (v.before.active || v.after.active))) return unknown()
  return { outcome: v.outcome, route: v.route, raw: JSON.stringify(v) }
}
