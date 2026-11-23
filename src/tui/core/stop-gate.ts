/**
 * Stop server on Linux: shown only while this window is the one client attached to the owned service it stops,
 * and otherwise a route the user can run himself. On Windows the managed watch windows are listed and accepted
 * instead, and none of this applies.
 *
 * The evidence is advisory and instantaneous. Interlink's owned classification and the user's confirmation
 * authorize the retirement; this only decides whether to offer it. OpenCode's server info counts every
 * event-stream subscription it still holds (windows, web pages, SDK clients, Interlink's collectors and viewers)
 * and lists their IDs. A client that has gone away stays counted until the server notices; its 15-second heartbeat
 * is how often it writes, not a deadline by which a gone client is dropped. This window reads its own
 * subscription's ID from its connection state, never from a listener, which would miss the `server.connected`
 * frame of a window that connected before the console loaded.
 */
import { dirname, isAbsolute } from "node:path"
import { BEFORE_RETIRE, pathSame, type OwnedService } from "./service-v2.ts"

export type StreamSample = { ok: true; own: string; pid: number; count: number; ids: string[] } | { ok: false; reason: string }
const RE_STREAM = /^evs_[0-9a-f]{32}$/
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

/**
 * One sample: this window's own ID, then server info, then its own ID again. Used only when both reads give the
 * same defined ID; otherwise a change of connection spanned it, and it is discarded. `ownID` is undefined on a host
 * without the connection-state read; server info without the experimental count and list is the same.
 */
export async function sampleStreams(ownID: (() => string | undefined) | undefined, info: () => Promise<unknown>): Promise<StreamSample> {
  if (typeof ownID !== "function") return { ok: false, reason: "this OpenCode does not report this window's own event stream" }
  const before = ownID()
  if (!before) return { ok: false, reason: "this window's event stream is not connected" }
  let server: unknown
  try { server = await info() } catch (e) { return { ok: false, reason: `server info could not be read (${e instanceof Error ? e.message : String(e)})` } }
  const after = ownID()
  if (after !== before) return { ok: false, reason: "the connection changed while checking" }
  const x = object(server) ? server.experimental : undefined, pid = object(server) ? server.pid : undefined
  const count = object(x) ? x.eventStreamClients : undefined, ids = object(x) ? x.eventStreamIDs : undefined
  if (!Number.isSafeInteger(count) || (count as number) < 0 || !Array.isArray(ids) || ids.length !== count || !ids.every((i) => typeof i === "string" && RE_STREAM.test(i)) || new Set(ids).size !== ids.length)
    return { ok: false, reason: "this OpenCode does not report its event-stream clients" }
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return { ok: false, reason: "server info did not report the server's PID" }
  return { ok: true, own: before, pid: pid as number, count: count as number, ids: [...ids] as string[] }
}

export type Gate = { open: true } | { open: false; reason: string }
/**
 * The gate itself, for the classified service `pid`: an attach-only window (it cannot start a replacement service
 * after the stop), a sample from that same server, and count 1 AND live IDs exactly `[own ID]`. Neither count nor
 * list alone is enough.
 */
export function streamGate(sample: StreamSample, attached: boolean, pid: number): Gate {
  if (!attached) return { open: false, reason: "this window was not started attach-only (--server), so it could start a new service after the stop" }
  if (!sample.ok) return { open: false, reason: sample.reason }
  if (sample.pid !== pid) return { open: false, reason: "the server this window reads is no longer the one that was checked" }
  if (sample.count === 1 && sample.ids[0] === sample.own) return { open: true }
  if (!sample.ids.includes(sample.own)) return { open: false, reason: "this window's own event stream is not among those counted" }
  const others = sample.count - 1
  return { open: false, reason: `${others} other event-stream client${others === 1 ? "" : "s"} attached; close them first` }
}

/** POSIX single quotes, `'` written as `'\''`. */
export const posixQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`

/** The Interlink roots a printed command names; a null control root is not known for this service, so none is named. */
export type RouteInputs = { bun: string; scratchRoot: string; controlRoot: string | null }
/**
 * The roots for this service, from evidence about it alone, never from defaults or from whatever this window's
 * environment happens to hold. The scratch root is the owned home's own folder: Interlink keeps each home it owns
 * directly inside its scratch root and refuses a stop under any other. The control root is known only when this window
 * carries Interlink's viewer hint for this service (its viewer and its attach command supply one): the hint names this
 * window's own state home, and the roots beside it are the ones it recorded for that service. Otherwise the command
 * names no control root, and the route says to run it where the service was created; a different control root there
 * makes Interlink refuse rather than act on another service.
 */
export function routeInputs(service: OwnedService, stateBase: string | null, env: Readonly<Record<string, string | undefined>>, bun: string): RouteInputs {
  const scratchRoot = dirname(service.home)
  const hint = env.OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME, control = env.OPENCODE_INTERLINK_V2_STATE_ROOT, scratch = env.OPENCODE_INTERLINK_V2_SCRATCH_ROOT
  const viewerOfThis = !!stateBase && !!hint && isAbsolute(hint) && pathSame(hint, stateBase) && (scratch === undefined || (isAbsolute(scratch) && pathSame(scratch, scratchRoot)))
  return { bun, scratchRoot, controlRoot: viewerOfThis && control && isAbsolute(control) ? control : null }
}
/**
 * The route the user can run himself when Stop server is not offered, or why there is none. Only for a proved
 * owned home whose receipt names the creating driver, and only while no dispatch for this generation could have
 * had an effect: the caller never asks after an unconfirmed outcome. It holds no reason, acceptance or token:
 * typed as shown, `<REASON>` fails Interlink's own check.
 */
function command(service: OwnedService, inputs: RouteInputs): string | { none: string } {
  if (!service.driver) return { none: "Interlink's receipt does not name the driver that created this test service" }
  const dir = service.driver.replace(/[\\/][^\\/]*$/, "")
  const control = inputs.controlRoot ? `OPENCODE_INTERLINK_V2_STATE_ROOT=${posixQuote(inputs.controlRoot)} ` : ""
  return `${control}OPENCODE_INTERLINK_V2_SCRATCH_ROOT=${posixQuote(inputs.scratchRoot)} ${posixQuote(inputs.bun)} ${posixQuote(`--config=${dir}/bunfig.toml`)} --no-env-file --no-install ${posixQuote(service.driver)}`
}
/**
 * Where commands with no control root must run: where the service was created, whose environment names it. Interlink
 * refuses a stop or a check from another control root; it does not act on another service instead.
 */
const NO_CONTROL_ROOT = [
  "   This window does not know this service's Interlink control root, so these commands name none:",
  "   run them, the read-only check below included, in the terminal that created the service, whose",
  "   environment sets it. Under a different control root, Interlink refuses rather than acting on another service.",
]
/** The read-only check: which generation the home serves now. It takes no handles and can name a successor. */
const diagnostic = (cli: string, service: OwnedService) => `${cli} instance-address --home ${posixQuote(service.home)} --json`

export function stopRoute(gateReason: string, service: OwnedService, inputs: RouteInputs): string[] | string {
  const cli = command(service, inputs)
  if (typeof cli !== "string") return cli.none
  const i = posixQuote(service.instance), g = posixQuote(service.generation)
  return [
    `Stop server is not offered in this window: ${gateReason}.`,
    "To stop it yourself:",
    "1. Close every client attached to it, this window included: other windows, web pages,",
    "   scripts and viewers.",
    "2. In the terminal that owns it, run this, replacing <REASON>:",
    `   ${cli} retire-instance --home ${posixQuote(service.home)} --instance ${i} --generation ${g} --reason '<REASON>'`,
    ...(inputs.controlRoot ? [] : NO_CONTROL_ROOT),
    "   <REASON> is user-approved: followed by your own words, for example",
    "   'user-approved: finished testing'. Interlink refuses a missing or empty reason.",
    "3. If nothing is in use, it stops the service and reports retired: true, state \"released\".",
    "   If something is in use, it stops nothing, and only this reply means that: retired:",
    `   false, state "listening", instanceId ${i} and generation ${g}, the refusal`,
    "   \"exact current acceptance required; stale/missing items refuse\", the items under",
    "   report, and no stoppingKept field. Only after exactly that reply, and only when no",
    "   earlier stop of this service, from this window or a terminal, is unresolved, run the",
    "   same command again if you accept ending that work, adding each listed item exactly",
    "   as reported:",
    "     --accept '<viewer>'  --accept-active '<session>'  --accept-incomplete '<folder>'",
    "   If the list has changed, it refuses that way again: repeat step 3.",
    "   Interlink also refuses some stops before it acts. Such a reply is exactly one field,",
    "   error, holding one of these texts:",
    ...[...BEFORE_RETIRE].map((reason) => `     ${reason}`),
    "   That stop did nothing; put right what it names before you try again.",
    "   An earlier stop is resolved when it stopped nothing: it got the in-use reply above,",
    "   whatever items it listed, or one of these refusals. One with any other reply, or none,",
    "   is unresolved.",
    "   Any other reply (state \"stopping\" or another, a stoppingKept field, other handles,",
    "   any other refusal or error, or none) means a stop may already have acted: do not run",
    "   the command again; go to step 4.",
    "4. A stop that does not finish may leave the service \"stopping\"; Interlink does not force it.",
    "   If the result is unclear, do not run the command again; check first with:",
    `   ${diagnostic(cli, service)}`,
    `   Compare its "instanceId" and "generation" with ${i} and ${g} above.`,
    "   Matching values only show the address still names this service, not whether it",
    "   is stopping or stopped. If they differ, a newer service has replaced this one.",
    "   The check can also fail while a stop is in progress, or once the registration is",
    "   gone. In every case the result is still unclear: ask the agent that owns the test",
    "   service to reconcile it. Do not run the stop again on that basis.",
  ]
}

/** After an unconfirmed stop: no retire command, only what is unknown, the read-only check and who reconciles it. */
export function unknownStopRoute(service: OwnedService, inputs: RouteInputs): string[] {
  const cli = command(service, inputs)
  return [
    "The last Stop server's outcome is unknown, so it is not offered again for this service.",
    ...(typeof cli === "string" ? ["To check, without changing anything:", `  ${diagnostic(cli, service)}`,
      ...(inputs.controlRoot ? [] : ["Run it in the terminal that created the service: this window does not know its Interlink control root."]),
      `Compare its "instanceId" and "generation" with ${posixQuote(service.instance)} and ${posixQuote(service.generation)}. Matching values only show the address still names this service; different values or no reply are unclear too.`] : []),
    "Ask the agent that owns the test service to reconcile it. Do not run a stop again on that basis.",
  ]
}
