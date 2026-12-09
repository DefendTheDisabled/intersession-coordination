/** @jsxImportSource @opentui/solid */
/** User actions on this window's server. Interlink owns retirement and interrupt; no cross-home route or effect replay. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { copyWith } from "../core/clipboard.ts"
import { postAsUser, type JobView } from "../core/isc.ts"
import type { MenuPoint } from "../core/context-menu.ts"
import { shortSession, USER } from "../core/model.ts"
import { oneToast, postToasts, stopConfirmOne, stopConfirmTwo, stopMessage, stopUnconfirmedLine, interruptConfirm, INTERRUPT_TOAST, STOP_NOT_STOPPED, STOP_UNCONFIRMED } from "../core/present.ts"
import { GO_ITEM, GO_LINE, GO_WHY, goFailureLine, goHoldLine, goOutcome } from "../core/present.ts"
import { activation, answerOf, goOffer, holding, rankHolders, type GoAnswer, type GoOffer, type SurfaceState } from "../core/live-windows.ts"
import { openInDefaultApp } from "../core/shell.ts"
import { EMPTY_ACCEPTANCE, retirement, sameService, serviceKey, sameBinding, pathSame, interruption, type Acceptance, type OwnedService, type WindowBinding } from "../core/service-v2.ts"
import { nativeRows, nativeTree, rootOf, sessionGone, validSession, type NativeNode } from "../core/session-v2.ts"
import { routeInputs, sampleStreams, stopRoute, streamGate, unknownStopRoute } from "../core/stop-gate.ts"
import { folderRefusal, sessionRefusal, type Launcher } from "../core/new-window.ts"
import { freshBinding, revOf } from "./binding.ts"
import { showCursorMenu } from "./context-menu.tsx"
import { copyRoute, outerRoute, presenceOf, type Presence } from "./host.ts"
import { goToSession, readSelectedService, shownRead } from "./presence.ts"
import { launchWindow } from "./window.ts"
import { offsets } from "./mention.ts"
import { fire, isStale, navigate, ROUTES, showToast, STALE, stampOf, type Console, type GoLine, type Stamp } from "./shared.tsx"

type Item = { id: string; title: string; run: () => void }
const toast = (c: Console, message: string, variant: "error" | "warning" | "info" | "success" = "error") => showToast(c.api, { message, variant })
export function showActions(c: Console, title: string, items: Item[], at?: MenuPoint) {
  if (!items.length) return
  if (at) return showCursorMenu(c, at, items, (id) => items.find((i) => i.id === id)?.run())
  c.closeMenu(); c.api.renderer.clearSelection()
  fire(async () => { const id = await c.api.ui.dialog.select({ title, options: items.map((i) => ({ title: i.title, value: i.id })) }); if (id !== undefined) items.find((i) => i.id === id)?.run() })
}
export function showSessionDetails(c: Console, id: string) {
  c.closeMenu(); c.api.ui.dialog.clear(); navigate(c.api, ROUTES.session, { sessionId: id, returnRoute: copyRoute(c.api.ui.router.current()) })
}
async function copy(c: Console, id: string, value: string, identity = false) {
  // OpenTUI's clipboard, as OpenCode's own Copy: the host clipboard and the terminal's OSC 52 (core/clipboard.ts).
  const r = await copyWith(c.clipboard, value)
  if (!r.ok) c.note(id, r.reason)
  toast(c, r.ok ? identity ? "Copied to clipboard" : "Session ID copied to clipboard!" : identity ? "Failed to copy to clipboard" : "Failed to copy session ID", r.ok ? "success" : "error")
}
/**
 * The tab item names what Open does in this window: a new tab, the tab it already has here, or (tabs off) this window's one view.
 * All three are the same navigation; the host opens the root's tab and shows the exact session. Read live from the host's tab strip.
 */
export function tabTitle(c: Console, id: string): string {
  const tabs = c.api.ui.tabs
  if (!tabs.enabled()) return "Open"
  const root = (c.openRead && rootOf(c.openRead, id)) ?? id
  return tabs.list().some((t) => t.sessionID === root) ? "Go to tab" : "Open in new tab"
}
/**
 * An item that acts runs only while the binding or root it was built under is current (Stamp): a menu or dialog
 * left open across a rebind or a new root does nothing but say it is out of date, and is never re-aimed at the new one.
 */
const whileCurrent = (c: Console, stamp: Stamp, scope: "root" | "binding", act: () => void) => () => { if (isStale(c, stamp, scope)) return toast(c, STALE, "info"); act() }
type SessionNode = Pick<NativeNode, "id" | "resolved" | "state"> & Partial<Pick<NativeNode, "session" | "children">>
/**
 * A session's actions. `goTo` is passed only by Open sessions' row menu: there, while another window holds the session and can take a forward,
 * Go to its window follows the open item, before Open in new window. Choosing anything for that row also clears its result line. Participant
 * Actions and Details never pass it, and the first item, which Enter and a click run, is the same as without it.
 */
export function sessionItems(c: Console, node: SessionNode, stamp: Stamp = stampOf(c), options: { goTo?: boolean } = {}): Item[] {
  const launcher = c.launcher(), directory = node.session?.location.directory, binding = c.binding(), service = c.service()
  // From any window of the home, its own or an agent's watch window: the home's launcher opens the new one, so this window must be bound to the service registered in that home.
  const another = typeof launcher === "object" && directory && !sessionRefusal(node.id, launcher) && !folderRefusal(directory, launcher) && binding && pathSame(binding.file, launcher.registration) ? { launcher, directory, binding } : null
  const go = options.goTo && node.resolved ? goTarget(c, node.id) : null
  const open = node.resolved ? [{ id: "open", title: tabTitle(c, node.id), run: () => fire(() => goToSession(c, node.id)) },
    ...(go ? [{ id: "go-window", title: GO_ITEM, run: whileCurrent(c, stamp, "binding", () => fire(() => goToWindow(c, node, go, stamp))) }] : []),
    ...(another ? [{ id: "new-window", title: "Open in new window", run: whileCurrent(c, stamp, "binding", () => fire(() => openWindow(c, another.launcher, another.binding, node.id, another.directory, stamp.rev))) }] : [])] : []
  const details = { id: "details", title: "Details", run: () => showSessionDetails(c, node.id) }
  // Enter runs the first item: Details whenever there is nothing to open, never Interrupt session or Stop server.
  const detailsFirst = node.state?.label === "Unknown" || !open.length
  const items = [...(detailsFirst ? [details, ...open] : open),
    ...(node.state?.label === "Running" && binding && service.kind !== "unknown" ? [{ id: "interrupt", title: "Interrupt session", run: whileCurrent(c, stamp, "binding", () => fire(() => interruptSession(c, node.id, binding, node, stamp.rev))) }] : []), ...serverItems(c, stamp), ...(detailsFirst ? [] : [details]),
    { id: "copy", title: "Copy session ID", run: () => fire(() => copy(c, node.id, node.id)) }]
  return options.goTo ? items.map((i) => ({ ...i, run: () => { clearGo(c, node.id); i.run() } })) : items
}

/** The surface now, read once; a throwing member reads as not ready. */
function stateOf(c: Console, p: Presence | undefined): SurfaceState {
  const read = <T,>(f: () => T, fallback: T) => { try { return f() } catch { return fallback } }
  return p ? { available: read(() => p.available() === true, false), optedIn: read(() => p.optedIn() === true, false), self: read(() => p.self(), undefined), epoch: c.live.epoch }
    : { available: false, optedIn: false, self: undefined, epoch: c.live.epoch }
}
/** The root this window has read for a session, or null. */
const rootIn = (c: Console, id: string) => c.openRead ? rootOf(c.openRead, id) : null
/** This window shows the session (the view the console was opened from) or holds its root in its own tabs: Open needs no other window. */
function ownsHere(c: Console, id: string, root: string): boolean {
  const tabs = c.api.ui.tabs, shown = outerRoute(c.api)
  return (tabs.enabled() && tabs.list().some((t) => t.sessionID === root)) || (shown.type === "session" && (shown.sessionID === id || shown.sessionID === root))
}
/** The window Go to its window would name for a session, or null when it is not offered (CP-int-022 §3.3). */
export function goTarget(c: Console, id: string): GoOffer | null {
  const root = rootIn(c, id)
  return goOffer(stateOf(c, presenceOf(c.api)), c.liveSample(), id, root, !!root && ownsHere(c, id, root))
}
/** Clears the result line when it is this session's. */
export function clearGo(c: Console, id: string) { if (c.goResult()?.sessionID === id) c.setGoResult(null) }
/**
 * The result of a choice: on the line of the Open sessions page that sent it, only while that page is still mounted, under the same binding,
 * and only for the latest choice; otherwise a toast with the same named sentence and no session (a toast with one adds OpenCode's own Open).
 */
function settle(c: Console, line: Omit<GoLine, "text">, text: string) {
  const named = `${line.node.session?.title ?? shortSession(line.sessionID)}: ${text}`
  if (line.mount && c.goMount === line.mount && revOf(c.home()) === line.rev && c.goLatest === line.request) return c.setGoResult({ ...line, text: named })
  toast(c, named, "warning")
}
/**
 * Go to its window: one request to the window the menu named, after checking it again against the latest list. It never re-aims at another
 * window, never retries, and opens nothing by itself: what did not deliver goes on the page's result line with the choices to open it here.
 */
export async function goToWindow(c: Console, node: SessionNode, offer: GoOffer, stamp: Stamp) {
  const id = node.id
  if (c.going.has(id)) return toast(c, "Already in progress", "info")
  const request = `isc-console-${process.pid}-${++c.goSeq}`
  c.goLatest = request; c.setGoResult(null) // a later choice replaces the line
  const line = { mount: c.goMount as object, rev: stamp.rev, request, sessionID: id, node, stamp }
  const fail = (text: string) => { c.setGoFailure(id, { at: Date.now(), request, text }); settle(c, line, text) }
  const p = presenceOf(c.api), check = activation(stateOf(c, p), offer, c.liveSample(), id)
  if (!p || !check.ok) return fail(GO_LINE[check.ok ? "unavailable" : check.reason])
  c.going.add(id)
  let answer: GoAnswer
  try { answer = answerOf(await p.goTo({ client: offer.client, sessionID: id, request })) } catch { answer = { result: "failed" } }
  finally { c.going.delete(id) }
  const out = goOutcome(answer, offer.label)
  if (answer.result !== "delivered") c.setGoFailure(id, { at: Date.now(), request, text: out.text })
  if (out.kind === "toast") return toast(c, out.text, out.variant)
  settle(c, line, out.text)
}
/** The result line's choices: the open item's words, Open in new window when offered, and Dismiss. Each is checked against its binding when chosen. */
export function goChoices(c: Console, line: GoLine): Item[] {
  const current = () => revOf(c.home()) === line.rev
  const open: Item = { id: "open", title: tabTitle(c, line.sessionID), run: whileCurrent(c, line.stamp, "binding", () => fire(async () => {
    // Checked again after the ancestry hydration the open waits on, immediately before it navigates.
    if (!await goToSession(c, line.sessionID, current) && !current()) toast(c, STALE, "info")
  })) }
  const window = sessionItems(c, line.node, line.stamp).filter((i) => i.id === "new-window")
  return [open, ...window, { id: "dismiss", title: "Dismiss", run: () => {} }].map((i) => ({ ...i, run: () => { clearGo(c, line.sessionID); i.run() } }))
}
/** Details: each other window holding the session, why Go to its window is not offered when one does, and its last failure. */
export function liveDetails(c: Console, id: string, root: string | null): string[] {
  const p = presenceOf(c.api), state = stateOf(c, p), sample = c.liveSample(), out: string[] = []
  if (p && state.available && sample && root && sample.epoch === state.epoch && sample.self === state.self) {
    const holders = rankHolders(sample.clients, id, root)
    for (const h of holders) out.push(goHoldLine(holding(h, id, root)!, h.label, h.viewer))
    // Why not, only where a window holds it, this one does not, and the item is not offered.
    if (holders.length && !ownsHere(c, id, root) && !(state.optedIn && holders.some((h) => h.canForward)))
      out.push(!state.optedIn ? GO_WHY.off : holders.every((h) => !h.sameDevice) ? GO_WHY.notLocal : GO_WHY.notTaking)
  }
  const failure = c.goFailures().get(id)
  if (failure) out.push(goFailureLine(failure))
  return out
}
/**
 * Windows Terminal's answer is all the console sees: a hand-off, not proof the window opened. Never retried; a failure's reason goes to Details.
 * First a fresh proof, as Interrupt session takes: this window's server answers now and is still the registered one a new window will find.
 * A default-mode window that finds the service not answering replaces it (Core's ordinary recovery), so none is started then.
 */
export async function openWindow(c: Console, launcher: Launcher, captured: WindowBinding, id: string, directory: string, rev: number | null) {
  if (c.opening.has(id)) return toast(c, "Already in progress", "info")
  // The launcher is the one the menu was built with: under another binding it may no longer be the home's.
  if (revOf(c.home()) !== rev) { c.note(id, "not opened: this window's binding changed"); return toast(c, "Failed to open new window") }
  c.opening.add(id)
  try {
    let fresh: WindowBinding | undefined
    try { fresh = await freshBinding(c, AbortSignal.timeout(5_000)) }
    catch (e) { c.setBinding(null); c.note(id, `not opened: ${String(e)}`); return toast(c, "Failed to open new window") }
    if (!sameBinding(captured, fresh) || !pathSame(fresh.file, launcher.registration)) { c.setBinding(null); c.note(id, "not opened: this window's server is no longer the service registered in the launcher's home"); return toast(c, "Failed to open new window") }
    // A --session ID the service no longer has becomes the ID of a new, empty session in the new window (Core default.ts:53-61), as for a deleted
    // session a saved tab strip still lists: launch only when the service answers for it now. Only its own typed not-found says "no longer exists".
    try { await c.api.client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5_000) }) }
    catch (e) { c.note(id, sessionGone(e, id) ? "That session no longer exists, so no window was opened." : `not opened: the session could not be confirmed (${String(e)})`); return toast(c, "Failed to open new window") }
    if (revOf(c.home()) !== rev) { c.note(id, "not opened: this window's binding changed"); return toast(c, "Failed to open new window") }
    const r = await launchWindow(launcher, id, directory)
    if (r.kind === "handed-off") return toast(c, "Opening new window...", "info")
    c.note(id, r.reason)
    toast(c, r.kind === "failed" ? "Failed to open new window" : "New window not confirmed", r.kind === "failed" ? "error" : "warning")
  } catch (e) { c.note(id, String(e)); toast(c, "Failed to open new window") }
  finally { c.opening.delete(id) }
}
/**
 * For Details: why Session Actions has no Open in new window for this session, when the home sets a launcher that
 * cannot take it (its setting, or this session's folder). Nothing when no launcher is set: the item is optional.
 */
export function newWindowReason(c: Console, id: string, directory: string | undefined): string | null {
  const launcher = c.launcher(), h = c.home()
  if (typeof launcher === "string") return h && !("refused" in h) && h.settings.launcher !== undefined ? `Open in new window is not offered: ${launcher}.` : null
  const refusal = sessionRefusal(id, launcher) ?? (directory ? folderRefusal(directory, launcher) : "the session's folder is not known")
  return refusal ? `Open in new window is not offered for this session: ${refusal}.` : null
}
export const showSessionActions = (c: Console, node: NativeNode, at?: MenuPoint) => showActions(c, "Session Actions", sessionItems(c, node, stampOf(c), { goTo: true }), at)
export const runPrimary = (c: Console, node: NativeNode) => sessionItems(c, node)[0]?.run()
const participantSession = (by: string) => { const id = by.slice(by.lastIndexOf(":") + 1); return validSession(id) ? id : null }

/** Mention edits the draft only. It cannot post or request a wake. */
export function mention(c: Console, job: string, by: string, params?: Record<string, unknown>) {
  c.closeMenu(); c.api.ui.dialog.clear()
  if (c.address?.job === job) { c.address.insert(by); return }
  let d = c.drafts.get(job)
  if (!d) { d = { text: "", mentions: [], sending: false }; c.drafts.set(job, d) }
  const separator = d.text && !/\s$/.test(d.text) ? " " : "", start = offsets(c.api.renderer.widthMethod).offsetWidth(d.text + separator)
  d.text += `${separator}@${by} `; d.mentions.push({ start, end: start + offsets(c.api.renderer.widthMethod).offsetWidth(`@${by}`), identity: by }); c.touchDrafts()
  navigate(c.api, ROUTES.job, { ...params, job })
}
/** `root`: the ISC root's epoch the job was shown under; under another root nothing is posted. */
export async function wake(c: Console, job: string, by: string, root: number) {
  const key = `${job}:${by}`
  if (c.wakes.has(key)) return toast(c, "Already in progress", "info")
  c.wakes.add(key)
  try {
    const result = await postAsUser(c.runner, job, `@${by}`, [by], { wake: [by], expect: { root } })
    const id = participantSession(by) ?? by
    if (result.kind !== "sent") c.note(id, result.reason)
    else result.wakes.filter((w) => !w.reached || w.unarchive === "unconfirmed").forEach((w) => c.note(id, w.text))
    const t = oneToast(postToasts(result)); if (t) showToast(c.api, t)
  } finally { c.wakes.delete(key) }
}
/** `stamp`: where the job's view was shown. Wake and Mention act on that root's job only. */
export function participantItems(c: Console, job: string, by: string, view: JobView, params?: Record<string, unknown>, stamp: Stamp = stampOf(c)): Item[] {
  if (by === USER) return []
  const id = participantSession(by), read = shownRead(c), node = id && read ? nativeRows(nativeTree(read)).find((r) => r.key === id)?.node : undefined
  const open = view.source === "live" && view.job.status === "open"
  return [...(open ? [{ id: "wake", title: "Wake", run: whileCurrent(c, stamp, "root", () => fire(() => wake(c, job, by, stamp.root))) }, { id: "mention", title: "Mention", run: whileCurrent(c, stamp, "root", () => mention(c, job, by, params)) }] : []),
    ...(node ? sessionItems(c, node, stamp).filter((i) => i.id !== "copy") : id ? [{ id: "details", title: "Details", run: () => showSessionDetails(c, id) }] : []),
    { id: "copy", title: "Copy ID", run: () => fire(() => copy(c, id ?? by, by, true)) }]
}
export const showParticipantActions = (c: Console, job: string, by: string, view: JobView, params?: Record<string, unknown>, at?: MenuPoint, stamp: Stamp = stampOf(c)) => showActions(c, "Participant Actions", participantItems(c, job, by, view, params, stamp), at)
/** The host's list of participants stays open across a new root; the choice made in it then shows no actions for the old root's job. */
export function chooseParticipant(c: Console, job: string, view: JobView, params?: Record<string, unknown>) {
  const stamp = stampOf(c)
  fire(async () => {
    const by = await c.api.ui.dialog.select({ title: "Participants", options: view.participants.filter((p) => p.by !== USER).map((p) => ({ title: p.by, value: p.by })) })
    if (!by) return
    if (isStale(c, stamp, "root")) return toast(c, STALE, "info")
    showParticipantActions(c, job, by, view, params, undefined, stamp)
  })
}
export function openPlan(c: Console, job: string) {
  const root = c.config.iscRoot
  if (!root) { c.note(job, c.config.iscRootMissing ?? "ISC has no root"); return toast(c, "Failed to open plan") }
  const path = join(root, ...job.split("/"), "plan.md")
  if (!existsSync(path)) return toast(c, "No plan yet", "info")
  fire(async () => { const r = await openInDefaultApp(path); if (!r.ok) { c.note(job, r.reason); toast(c, "Failed to open plan") } })
}

/**
 * Stop server: only for the positively classified owned test service this window uses, never a shared one. On
 * Windows, as before; on Linux only while this window is the one client attached to it (core/stop-gate.ts).
 */
export function serverItems(c: Console, stamp: Stamp = stampOf(c)): Item[] {
  const s = c.service()
  if (s.kind !== "owned" || c.stopUnknown.has(serviceKey(s)) || c.stopPending.has(serviceKey(s))) return []
  if (process.platform !== "win32") { const g = c.stopGate(); if (!g || g.key !== serviceKey(s) || g.rev !== stamp.rev || !g.gate.open) return [] }
  return [{ id: "stop", title: "Stop server", run: whileCurrent(c, stamp, "binding", () => fire(() => stopServer(c, s, stamp.rev))) }]
}

/** "10-30 19:20": when the gate's sample was taken; it is not refreshed by another client leaving, only by a new check. */
const checkedAt = (at: number) => { const d = new Date(at), two = (n: number) => String(n).padStart(2, "0"); return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}` }
/**
 * Details' lines about Stop server where it is not offered: on Linux, the gate's reason and the route the user can
 * run himself, while no stop of this generation has been sent; while one is sent and unanswered, only that; after
 * an unconfirmed one, only what is unknown. A sent stop may already have had effects, so neither offers the route.
 */
export function stopDetails(c: Console): string[] {
  const s = c.service()
  if (s.kind !== "owned") return []
  const key = serviceKey(s)
  if (c.stopPending.has(key)) return ["A Stop server for this service has been sent and has not answered yet, so nothing else is offered for it until it does."]
  if (process.platform === "win32") return []
  // The printed command's roots come from evidence about this service, not from this window's environment alone.
  const h = c.home(), base = h && !("refused" in h) ? h.registration?.base ?? null : null
  const inputs = routeInputs(s, base, process.env, process.execPath)
  if (c.stopUnknown.has(key)) return unknownStopRoute(s, inputs)
  const g = c.stopGate()
  if (!g || g.key !== key || g.rev !== revOf(c.home()) || g.gate.open) return []
  const reason = `${g.gate.reason} (checked ${checkedAt(g.at)})`, route = stopRoute(reason, s, inputs)
  return typeof route === "string" ? [`Stop server is not offered in this window: ${reason}.`, `No route to stop it from here: ${route}.`] : route
}

const sameAcceptance = (a: Acceptance, b: Acceptance) => (["dependencies", "active", "incomplete"] as const).every((k) => JSON.stringify([...a[k]].sort()) === JSON.stringify([...b[k]].sort()))

/**
 * The confirmed menu path is the only place a stop is dispatched from, with the user-approved reason built in the
 * template (core/run.ts STOP_REASON): the Confirm click supplies the user's authority, never a creator token. Every
 * confirmation says what the stop can still do (STOP_WARNING); "Not stopped" means nothing happened, and only then.
 *
 * The stop belongs to the binding it was confirmed under: once another binding is current, nothing more is sent.
 * From each dispatch until Interlink answers that it stopped or that nothing happened, the stop is pending: no
 * second Stop server and no route are offered for that generation.
 */
export async function stopServer(c: Console, target: OwnedService, rev: number | null) {
  const key = serviceKey(target), p = `:${target.port}`, note = (text: string) => c.note("selected-service", `${target.port} ${target.instance} ${target.generation} · ${text}`)
  if (c.stopping.has(key)) return toast(c, "Already in progress", "info")
  if (c.stopUnknown.has(key)) return toast(c, STOP_UNCONFIRMED, "warning")
  // `rev`: the binding the item was shown under. Under another one nothing is asked or sent.
  const current = () => revOf(c.home()) === rev
  if (!current()) { note("not sent: this window's binding changed"); return toast(c, STOP_NOT_STOPPED) }
  c.stopping.add(key)
  let accepted = EMPTY_ACCEPTANCE(), dispatched = false
  const leave = (message: string, variant: "error" | "warning" | "success" = "error") => { c.setServiceOutcome(message === STOP_UNCONFIRMED ? `${message} · server ${p}` : null); toast(c, message, variant) }
  const unconfirmed = (line: string) => { c.stopUnknown.add(key); c.stopPending.delete(key); if (current()) c.setService({ kind: "unknown", reason: line }); note(line); leave(STOP_UNCONFIRMED, "warning") }
  const changed = () => { note("not sent: this window's binding changed"); leave(STOP_NOT_STOPPED); return false }
  /** A fresh check right before each dispatch, still under the same binding; on Linux also a fresh sample, needing this server's PID, count 1 and [own ID]. */
  const admitted = async () => {
    if (!current()) return changed()
    if (process.platform === "win32") return true
    const h = c.home(), attached = !!h && !("refused" in h) && h.endpoint.mode === "attach"
    const gate = streamGate(await sampleStreams(c.ownStreamID, () => c.api.client.server.info({ signal: AbortSignal.timeout(15_000) })), attached, target.pid)
    if (!current()) return changed()
    c.setStopGate({ key, rev: rev!, gate, at: Date.now() })
    if (gate.open) return true
    note(`not sent: ${gate.reason}`); leave(STOP_NOT_STOPPED); return false
  }
  try {
    // The native active map covers this service, including execution outside the strip. Unknown is never zero. It is the last
    // running-sessions answer for this binding, kept apart from the rows (a slow read of another window's root does not make it Unknown).
    const known = c.openActive(), counted = known && known.rev === rev ? known.active : null
    if (!await c.api.ui.dialog.confirm({ title: `Stop server ${p}?`, message: stopMessage(counted ? stopConfirmOne(counted.size) : "Some sessions on it could not be checked.") })) return
    for (let round = 0; round < 5; round++) {
      const now = await readSelectedService(c, AbortSignal.timeout(60_000))
      if (!current()) return changed()
      if (now.kind !== "owned" || !sameService(target, now)) { note("selected service changed or is unknown"); return leave(now.kind === "unknown" ? STOP_NOT_STOPPED : "Not stopped: the server changed. Try again.") }
      if (!await admitted()) return
      const timer = setTimeout(() => toast(c, `Stopping server ${p}...`, "info"), 800)
      let result
      // The runner refuses, starting nothing, if another binding became current after this check.
      try { dispatched = true; c.stopPending.add(key); result = retirement(await c.runner({ tool: "interlink-v2", op: "retire", home: target.home, directory: target.directory, instance: target.instance, generation: target.generation, accepted }, undefined, undefined, { rev }), target) }
      finally { clearTimeout(timer) }
      if (result.kind === "unknown") return unconfirmed(stopUnconfirmedLine(result))
      c.stopPending.delete(key) // Interlink answered: stopped, nothing started, or the exact in-use refusal before any effect.
      if (result.kind === "retired") { if (current()) { c.setService({ kind: "unknown", reason: "server stopped" }); c.setBinding(null) } c.refreshPresence?.(); return leave(`Server ${p} stopped`, "success") }
      if (result.kind === "not-started") { note(result.reason); return leave(result.reason === "generation/version/retirement state changed" ? "Not stopped: the server changed. Try again." : STOP_NOT_STOPPED) }
      dispatched = false
      note(`in use: ${JSON.stringify(result.accepted)}`)
      if (sameAcceptance(accepted, result.accepted) || round === 4) return leave(STOP_NOT_STOPPED)
      const body = stopConfirmTwo({ dependencies: result.accepted.dependencies.map(() => ({ kind: "managed-watch", sessionId: null })), active: result.accepted.active.map((sessionId) => ({ sessionId })), incomplete: result.accepted.incomplete })
      // Windows only, the existing behaviour: when the report lists nothing but running sessions the first confirmation counted
      // (that dialog showed only their number), the accepting pass asks nothing more. Otherwise, and always on Linux, the second
      // dialog summarizes the report (its counts and unknowns, not the sessions themselves) before any accepting request, which
      // carries the report's exact items. An unchanged repeat refusal, or the last round, ends without another confirmation.
      const alreadyAgreed = process.platform === "win32" && round === 0 && result.accepted.active.length > 0 && counted && !result.accepted.dependencies.length && !result.accepted.incomplete.length && result.accepted.active.every((raw) => { try { const parts = decodeURIComponent(raw).split("\0"); return parts.length === 3 && parts[2] === "running" && counted.has(parts[1]) } catch { return false } })
      if (!alreadyAgreed && !await c.api.ui.dialog.confirm({ title: `Stop server ${p}?`, message: stopMessage(body) })) return
      accepted = result.accepted // Exact strings, never counts, and only for this captured generation.
    }
  } catch (e) {
    if (dispatched) unconfirmed(stopUnconfirmedLine({ reason: e instanceof Error ? e.message : String(e), stoppingKept: null, ptyShutdownUnconfirmed: null }))
    else { note(String(e)); leave(STOP_NOT_STOPPED) }
  }
  finally { c.stopping.delete(key) }
}

/** The interrupt's words, including its generic after-active text; no claim that new work caused it. */
export const interruptNotice = (outcome: keyof typeof INTERRUPT_TOAST, route: string | null = null) => INTERRUPT_TOAST[outcome === "refused" && route === "not-loaded" ? "not-running" : outcome]
/** Authority: the user, on the server this window is connected to. Never manufacture a model-tool caller session. */
export async function interruptSession(c: Console, session: string, captured: WindowBinding, node: Partial<Pick<NativeNode, "session" | "children">> | undefined, rev: number | null) {
  const key = `${captured.file}:${captured.nativeID}:${session}`
  if (c.interrupting.has(key)) return toast(c, "Already in progress", "info")
  // `rev`: the binding the item was shown under; under another one nothing is sent.
  if (revOf(c.home()) !== rev) { c.note(session, "not sent: this window's binding changed"); const t = interruptNotice("refused"); return toast(c, t.message, t.variant) }
  c.interrupting.add(key)
  try {
    if (node?.children?.length && !await c.api.ui.dialog.confirm(interruptConfirm(node.session?.agent ?? null))) return
    let fresh: WindowBinding
    try { fresh = await freshBinding(c, AbortSignal.timeout(15_000)) }
    catch (e) { c.setBinding(null); c.note(session, String(e)); const t = interruptNotice("refused"); return toast(c, t.message, t.variant) }
    if (!sameBinding(captured, fresh)) { c.setBinding(null); c.note(session, "selected service binding changed"); const t = interruptNotice("refused"); return toast(c, t.message, t.variant) }
    const service = c.service(), handles = service.kind === "owned" ? { instance: service.instance, generation: service.generation } : {}
    // Under the binding the click was made in: once another is current, the runner refuses with nothing started.
    const r = interruption(await c.runner({ tool: "interlink-v2", op: "interrupt", serviceFile: fresh.file, session, ...handles }, undefined, undefined, { rev }), session, fresh)
    c.note(session, `interrupt ${r.raw}`); c.refreshPresence?.()
    const t = interruptNotice(r.outcome, r.route); toast(c, r.needsNewer ? "Needs a newer Interlink" : t.message, r.needsNewer ? "error" : t.variant)
  } catch (e) { c.note(session, String(e)); const t = interruptNotice("unknown"); toast(c, t.message, t.variant) }
  finally { c.interrupting.delete(key) }
}
