/** The public native client and enabled strips are the only session sources. No fabricated handles. */
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { ownedClientRefusal, realFiles, type HomeSettings } from "../core/binding.ts"
import { Coalesce } from "../core/flight.ts"
import { ancestry, LIVE, liveFence, readNative, sessionGone, type NativeRead, type NativeReader, type TabStrip } from "../core/session-v2.ts"
import { selectedService, sameBinding, serviceKey, type SelectedService } from "../core/service-v2.ts"
import { sampleStreams, streamGate } from "../core/stop-gate.ts"
import { bindHome, freshBinding, revOf, type Bound } from "./binding.ts"
import type { Context, TabsApi } from "./host.ts"
import type { Console } from "./shared.tsx"

export const nativeReader = (api: Context): NativeReader => ({
  peek: (id) => api.data.session.get(id),
  get: (id, signal) => api.client.session.get({ sessionID: id }, { signal }),
  active: (signal) => api.client.session.active({ signal }),
  // A host that offers saved layouts (the same `scopes()` that adds the saved strips below, tabs on or off) may drop an ID its server proves
  // deleted. Any other host keeps the old Unknown root exactly as before: no capability, no pruning.
  ...(typeof (api.ui.tabs as TabsApi).scopes === "function" ? { deleted: sessionGone } : {}),
})
export const clientStrip = (api: Context): TabStrip => ({ key: "client", place: "this window", enabled: api.ui.tabs.enabled(), tabs: api.ui.tabs.list() })
/**
 * Other live windows' roots (core/live-windows.ts liveRoots) as one strip: it decides which sessions are rows and names no place; each row's
 * live places come from the latest list when it is drawn. None while no valid list is shown.
 */
export const liveStrip = (roots: readonly string[]): TabStrip[] => roots.length ? [{ key: LIVE, place: "", enabled: true, tabs: roots.map((sessionID) => ({ sessionID })) }] : []

const SAVED = "saved tabs"
/**
 * A SAVED LAYOUT, not live clients: the host's `ui.tabs.scopes()` copies every strip stored under this TUI's state root, the global one and one per
 * directory, even with tabs off. It can name deleted sessions and directories no window shows, and says nothing of other homes. Each strip is one more
 * source behind c.strips; the reader still decides what exists, and a host without the method adds none. The place is neutral because a saved tab does not
 * say where, or whether, its session is shown: the session's own location comes from the reader, never from the strip. A folder's layout names its
 * folder (windows grouped by project or job), the global one does not; every strip holding a session becomes one of its places.
 */
const folder = (directory: string) => directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || directory
export function savedStrips(api: Context): TabStrip[] {
  const saved = (api.ui.tabs as TabsApi).scopes?.()
  if (!saved) return []
  const strip = (key: string, place: string, ids: readonly string[]): TabStrip => ({ key, place, enabled: true, tabs: ids.map((sessionID) => ({ sessionID })) })
  // Places merge by their words, so two folders with the same last name (any case) would read as one place: name each of those by its whole path.
  const dirs = Object.entries(saved.cwd), count = new Map<string, number>(), name = (d: string) => folder(d).toLowerCase()
  for (const [d] of dirs) count.set(name(d), (count.get(name(d)) ?? 0) + 1)
  const label = (d: string) => `${SAVED}: ${count.get(name(d))! > 1 ? d : folder(d)}`
  return [strip("saved:global", SAVED, saved.global), ...dirs.map(([directory, ids]) => strip(`saved:cwd:${directory}`, label(directory), ids))]
}

/**
 * The last published read as every page shows it, for lookups made away from a mounted page (Participant Actions): fenced the same way
 * while the live membership has changed since it was made, so a row only a withdrawn list gave lends no session its actions.
 */
export const shownRead = (c: Pick<Console, "openRead" | "openMembership" | "live" | "liveRoots">): NativeRead | undefined =>
  c.openRead && c.openMembership !== c.live.membership ? liveFence(c.openRead, new Set(c.liveRoots())) : c.openRead

/** Every invocation obtains fresh strip inputs. A new source joins c.strips, as the saved layouts did, not this reader or the tree.
 * While mounted, the page also keeps other live windows' list (c.live): one tick now, then every 5 seconds, shared by every page that reads it.
 * A read's rows are published only while the live membership it started under is current; a page mounted again starts from the last
 * published read only when its membership still is, and a shown read whose membership has changed since is fenced until the next.
 * The running-sessions answer is published apart, as soon as it settles, for its binding, whatever the membership.
 */
export function usePresence(c: Console, inspect?: string) {
  const seed = c.openRead && c.openMembership === c.live.membership ? c.openRead : undefined
  const life = new AbortController(), [raw, setRaw] = createSignal<NativeRead | undefined>(seed), [failed, setFailed] = createSignal<string>()
  // The live membership the shown read was made under. Once the list of other windows has changed since (withdrawn, or other
  // roots), the read is shown fenced until the next one completes: rows only that list supplied go at once (core/session-v2.ts liveFence).
  let madeUnder = c.live.membership
  const read = () => { const r = raw(), roots = c.liveRoots(); return r && madeUnder !== c.live.membership ? liveFence(r, new Set(roots)) : r }
  const refresh = new Coalesce(async () => {
    const strips = c.strips(), membership = c.live.membership, rev = revOf(c.home())
    let counted = false, settled: Set<string> | null = null
    // The running-sessions answer, known or Unknown, is published as soon as it settles, for the binding it was read under, while this
    // page is current: Stop server's first count never keeps an older answer while the rest of the read is still going.
    const active = (value: Set<string> | null) => { counted = true; settled = value; if (!life.signal.aborted && revOf(c.home()) === rev) c.setOpenActive({ rev, active: value }) }
    try {
      const next = await readNative(strips, nativeReader(c.api), AbortSignal.any([life.signal, AbortSignal.timeout(15_000)]), inspect, active)
      if (life.signal.aborted) return
      if (!counted) active(null)
      // Made with another window's roots that are no longer listed, or without new ones: not shown, and read again.
      if (membership !== c.live.membership) { changed(); return }
      c.openMembership = membership; c.openRead = next; madeUnder = membership; setRaw(next); setFailed(next.errors.get("active"))
    } catch (e) {
      if (life.signal.aborted) return
      if (!counted) active(null) // the running-sessions read itself did not settle
      // A running-sessions answer this read did get, under the binding still current, stands for the rows too: a later metadata read is what
      // failed, so a session it proved running stays a row. Without one, Unknown.
      const running = revOf(c.home()) === rev ? settled : null
      setFailed(String(e)); setRaw((old) => { const next = old && ({ ...old, active: running, errors: new Map([...old.errors, ["active", String(e)]]) }); c.openRead = next; return next })
    }
  }, 50)
  // Reads are serialized by Coalesce. Publish completed samples even during sustained events, then read again.
  const changed = () => refresh.trigger()
  c.refreshPresence = changed
  createEffect(() => { c.strips().forEach((s) => { s.enabled; s.tabs.forEach((t) => { t.sessionID; t.title }) }); changed() })
  const meaningful = new Set(["server.connected", "session.created", "session.deleted", "session.moved", "session.renamed", "session.agent.selected", "session.model.selected", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"])
  onCleanup(c.api.data.listen(({ details }) => { if (meaningful.has(details.type)) changed() }))
  onMount(() => { const timer = setInterval(changed, 60_000); onCleanup(() => clearInterval(timer)) })
  onCleanup(c.live.mount())
  onCleanup(() => { refresh.close(); life.abort(); if (c.refreshPresence === changed) c.refreshPresence = undefined })
  return { read, failed }
}

/**
 * (Re)binds the window's home (v2/binding.ts). Each bind that completes while it is still the latest one started
 * becomes the current binding with a new revision; an older one finishing later is discarded.
 *
 * What a new revision keeps: the ISC root, for the same registration, including across refused binds in between. A
 * root is read when its registration is first bound and changes only with a new registration, never by editing
 * `isc.jsonc` while the service runs. A bind of the same registration whose settings were not read (missing, changed,
 * unreadable, or no longer shown to be this service's) withholds the root: no ISC command runs, with that reason, but
 * the root, its pages and drafts are kept for the next bind that reads the settings again.
 * What it does not: the console settings (launcher and Interlink client), which are adopted from each bind,
 * including a reconnect to the same registration, and the service classification and every Stop server sample,
 * which belong to one binding and are read again. A stop whose outcome is unknown stays unknown for its generation.
 * When the root changes, the old root's jobs, drafts and pages are dropped. A change is any change of spelling:
 * names that differ only in letter case can be two folders (a case-sensitive folder on Windows), so the console
 * never takes them for one, and an old page's action can never reach a job in the other.
 */
export async function rebind(c: Console, signal?: AbortSignal, options: { refresh?: boolean } = {}): Promise<void> {
  const seq = ++c.bindSeq
  let next: Awaited<ReturnType<typeof bindHome>>
  try { next = await bindHome(c.api, signal, { ownID: c.ownStreamID }) } catch (e) { if (signal?.aborted) return; next = { refused: `this window's server could not be read (${e instanceof Error ? e.message : String(e)})` } }
  if (seq !== c.bindSeq) return // a later bind has started: this result is superseded
  // The root last bound (c.activation) outlives a refused bind: a transient refusal neither drops the old root's
  // pages and drafts nor lets the same registration come back with a root edited in the meantime.
  const act = c.activation, sameRegistration = !!act && !("refused" in next) && act.key === next.key
  // The same registration without settings proved this time (unreadable, not shown to be this service's, or missing
  // where they may be elsewhere): the published binding has no root, so no ISC command runs without that proof. No
  // file where the proved server's settings are is a proof: the defaults apply.
  const proved = (s: HomeSettings) => !!s.real || !!s.absent
  const withheld = sameRegistration && !("refused" in next) && !proved(next.settings)
  const previous = c.home(), recovering = !!previous && ("refused" in previous || !proved(previous.settings))
  const published: Bound = "refused" in next ? { ...next, rev: seq }
    : { ...next, rev: seq, ...(sameRegistration && !withheld ? { settings: { ...next.settings, root: act!.root, rootMissing: act!.rootMissing } } : {}) }
  c.setStopGate(null); c.setBinding(null); c.setService({ kind: "unknown", reason: "not read" }); c.setServiceOutcome(null)
  c.setHome(published)
  // A refused bind triggers no read, so a refusal cannot start a loop.
  if ("refused" in published) return
  // The activation, and with it the root's pages and drafts, waits for a bind that reads the settings again.
  if (withheld) { if (options.refresh !== false) c.refreshService?.(); return }
  c.activation = { key: published.key, root: published.settings.root, rootMissing: published.settings.rootMissing }
  const oldRoot = act?.root ?? null, newRoot = published.settings.root
  if (!act || oldRoot !== newRoot) {
    if (act) c.resetRoot()
    else c.startRoot() // a page mounted before this first bind read with no root: it reads again
    c.watch.setRoot(newRoot)
    void c.refreshJobs().catch(() => {})
  } else if (recovering) {
    // The same root after a refused bind, as while a service restarts: pages that read during the refusal had no root,
    // so a new epoch makes them read again rather than wait for their next refresh. It clears no saved draft or
    // position, but the open job pages remount, so what they had not saved yet is lost.
    c.startRoot()
    void c.refreshJobs().catch(() => {})
  }
  // The classification's own first bind passes refresh: false, as it reads next anyway.
  if (options.refresh !== false) c.refreshService?.()
}

/**
 * Classifies the bound service with the selected client: owned only on Interlink's positive proof, never by default.
 * The result belongs to the binding current when it started: once another is current, it is returned to its caller
 * as unknown and never published.
 */
export async function readSelectedService(c: Console, signal?: AbortSignal): Promise<SelectedService> {
  if (!c.home() || "refused" in c.home()!) await rebind(c, signal, { refresh: false })
  const previous = c.binding(), rev = revOf(c.home()), current = () => revOf(c.home()) === rev
  const superseded: SelectedService = { kind: "unknown", reason: "this window's binding changed while its service was being checked" }
  const settle = (value: SelectedService): SelectedService => { if (!current()) return superseded; c.setService(value); return value }
  const unknown = (reason: string) => settle({ kind: "unknown", reason })
  try {
    const h = c.home()
    if (!h || "refused" in h) return unknown("this window is not bound to its service's home")
    c.setBinding(null)
    const bound = await freshBinding(c, signal).catch(async (e) => { if (current()) await rebind(c, signal); throw e })
    if (!current()) return superseded
    if (previous && !sameBinding(previous, bound)) c.setServiceOutcome(null)
    c.setBinding(bound)
    if (!h.client) return unknown(h.clientMissing ?? "Interlink's command-line client is not available")
    const found = await selectedService(c.runner, bound, process.cwd(), signal)
    if (found.kind === "owned") { const refusal = ownedClientRefusal(h.client, found.driver, realFiles); if (refusal) return unknown(refusal) }
    if (found.kind === "shared" && h.viewerOwned) return unknown("the viewer hint's service is no longer classified as owned")
    return settle(found)
  } catch (e) { if (signal?.aborted) throw e; return unknown(e instanceof Error ? e.message : String(e)) }
}

/**
 * Linux Stop server's gate for the owned service just classified: one fresh sample (core/stop-gate.ts), kept only
 * while the same classification and binding are current. Windows lists and accepts its managed watch windows
 * instead, so no gate is kept there.
 */
export async function readStopGate(c: Console, service: SelectedService): Promise<void> {
  if (service.kind !== "owned" || process.platform === "win32") { c.setStopGate(null); return }
  const h = c.home(), rev = revOf(h)
  if (!h || "refused" in h || c.service() !== service) return
  const sample = await sampleStreams(c.ownStreamID, () => c.api.client.server.info({ signal: AbortSignal.timeout(15_000) }))
  if (revOf(c.home()) !== rev || c.service() !== service) return // a rebind or a new classification spanned the sample: discarded
  c.setStopGate({ key: serviceKey(service), rev: rev!, gate: streamGate(sample, h.endpoint.mode === "attach", service.pid), at: Date.now() })
}

/** Reads the service while Open sessions or Details is mounted: on mount, each minute, on reconnect and after every bind. */
export function useService(c: Console) {
  const life = new AbortController(), refresh = new Coalesce(async () => {
    const s = await readSelectedService(c, AbortSignal.any([life.signal, AbortSignal.timeout(60_000)]))
    await readStopGate(c, s)
  })
  const trigger = () => refresh.trigger()
  c.refreshService = trigger
  onMount(() => { trigger(); const timer = setInterval(trigger, 60_000); onCleanup(() => clearInterval(timer)) })
  onCleanup(c.api.data.on("server.connected", trigger))
  onCleanup(() => { refresh.close(); life.abort(); if (c.refreshService === trigger) c.refreshService = undefined })
}

/** Native focus(child) means root. Hydrating then navigating the exact ID selects its root tab AND its child view. `current`, when given, is
 * checked again after the hydration, immediately before navigating: false then navigates nothing and returns false (the caller says why). */
export async function goToSession(c: Console, id: string, current?: () => boolean): Promise<boolean> {
  try {
    const chain = await ancestry(nativeReader(c.api), id, AbortSignal.timeout(15_000))
    // Publish missing ancestry to the host's store before its route/tab root resolver runs.
    for (const s of [...chain].reverse()) {
      if (!c.api.data.session.get(s.id)) await c.api.data.session.sync(s.id)
      const stored = c.api.data.session.get(s.id)
      if (!stored || stored.parentID !== s.parentID) throw new Error("native ancestry hydration did not finish")
    }
    if (current && !current()) return false
    c.api.ui.dialog.clear(); c.closeMenu(); c.api.ui.router.navigate({ type: "session", sessionID: id }); return true
  } catch (e) { c.note(id, String(e)); c.api.ui.toast.show({ variant: "error", message: "Failed to open session" }); return false }
}

