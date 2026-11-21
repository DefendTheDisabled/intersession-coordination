/** The public native client and enabled strips are the only session sources. No fabricated handles. */
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { ownedClientRefusal, realFiles } from "../core/binding.ts"
import { Coalesce } from "../core/flight.ts"
import { ancestry, readNative, sessionGone, type NativeRead, type NativeReader, type TabStrip } from "../core/session-v2.ts"
import { selectedService, sameBinding, serviceKey, type SelectedService } from "../core/service-v2.ts"
import { attachOnly, sampleStreams, streamGate } from "../core/stop-gate.ts"
import { bindHome, freshBinding } from "./binding.ts"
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

/** Every invocation obtains fresh strip inputs. A new source joins c.strips, as the saved layouts did, not this reader or the tree. */
export function usePresence(c: Console, inspect?: string) {
  const life = new AbortController(), [read, setRead] = createSignal<NativeRead | undefined>(c.openRead), [failed, setFailed] = createSignal<string>()
  const refresh = new Coalesce(async () => {
    const strips = c.strips()
    try {
      const next = await readNative(strips, nativeReader(c.api), AbortSignal.any([life.signal, AbortSignal.timeout(15_000)]), inspect)
      if (life.signal.aborted) return
      c.openRead = next; setRead(next); setFailed(next.errors.get("active"))
    } catch (e) { if (!life.signal.aborted) { setFailed(String(e)); setRead((old) => { const next = old && ({ ...old, active: null, errors: new Map([...old.errors, ["active", String(e)]]) }); c.openRead = next; return next }) } }
  }, 50)
  // Reads are serialized by Coalesce. Publish completed samples even during sustained events, then read again.
  const changed = () => refresh.trigger()
  c.refreshPresence = changed
  createEffect(() => { c.strips().forEach((s) => { s.enabled; s.tabs.forEach((t) => { t.sessionID; t.title }) }); changed() })
  const meaningful = new Set(["server.connected", "session.created", "session.deleted", "session.moved", "session.renamed", "session.agent.selected", "session.model.selected", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"])
  onCleanup(c.api.data.listen(({ details }) => { if (meaningful.has(details.type)) changed() }))
  onMount(() => { const timer = setInterval(changed, 60_000); onCleanup(() => clearInterval(timer)) })
  onCleanup(() => { refresh.close(); life.abort(); if (c.refreshPresence === changed) c.refreshPresence = undefined })
  return { read, failed }
}

/**
 * (Re)binds the window's home (v2/binding.ts). A different registration is a new binding: its settings are read
 * afresh, the root watch follows the new root, and every earlier Stop server sample is discarded.
 */
export async function rebind(c: Console, signal?: AbortSignal): Promise<void> {
  let next: Awaited<ReturnType<typeof bindHome>>
  try { next = await bindHome(c.api, signal) } catch (e) { if (signal?.aborted) return; next = { refused: `this window's server could not be read (${e instanceof Error ? e.message : String(e)})` } }
  const old = c.home(), same = old && next && !("refused" in old) && !("refused" in next) && old.key === next.key
  if (same) return
  c.setStopGate(null); c.setBinding(null); c.setService({ kind: "unknown", reason: "not read" }); c.setServiceOutcome(null)
  c.setHome(next)
  c.watch.setRoot("refused" in next ? null : next.settings.root)
  void c.refreshJobs().catch(() => {})
}

/** Classifies the bound service with the selected client: owned only on Interlink's positive proof, never by default. */
export async function readSelectedService(c: Console, signal?: AbortSignal): Promise<SelectedService> {
  const previous = c.binding()
  c.setBinding(null)
  const unknown = (reason: string): SelectedService => { const value: SelectedService = { kind: "unknown", reason }; c.setService(value); return value }
  try {
    if (!c.home() || "refused" in c.home()!) await rebind(c, signal)
    const bound = await freshBinding(c, signal).catch(async (e) => { await rebind(c, signal); throw e })
    if (previous && !sameBinding(previous, bound)) c.setServiceOutcome(null)
    c.setBinding(bound)
    const h = c.home()
    if (!h || "refused" in h) return unknown("this window is not bound to its service's home")
    if (!h.client) return unknown(h.clientMissing ?? "Interlink's command-line client is not available")
    const found = await selectedService(c.runner, bound.file, process.cwd(), bound.pid, signal)
    if (found.kind === "owned") { const refusal = ownedClientRefusal(h.client, found.driver, realFiles); if (refusal) return unknown(refusal) }
    if (found.kind === "shared" && h.viewerOwned) return unknown("the viewer hint's service is no longer classified as owned")
    c.setService(found); return found
  } catch (e) { if (signal?.aborted) throw e; return unknown(e instanceof Error ? e.message : String(e)) }
}

/**
 * Linux Stop server's gate for the owned service just classified: one fresh sample (core/stop-gate.ts). Windows
 * lists and accepts its managed watch windows instead, so no gate is kept there.
 */
export async function readStopGate(c: Console, service: SelectedService): Promise<void> {
  if (service.kind !== "owned" || process.platform === "win32") { c.setStopGate(null); return }
  const key = c.home(), bound = key && !("refused" in key) ? key.key : null
  const sample = await sampleStreams(c.ownStreamID, () => c.api.client.server.info({ signal: AbortSignal.timeout(15_000) }))
  const now = c.home()
  if (!now || "refused" in now || now.key !== bound) return // a rebind spanned the sample: discarded
  c.setStopGate({ key: serviceKey(service), gate: streamGate(sample, attachOnly(process.argv)) })
}

export function useService(c: Console) {
  const life = new AbortController(), refresh = new Coalesce(async () => {
    const s = await readSelectedService(c, AbortSignal.any([life.signal, AbortSignal.timeout(60_000)]))
    await readStopGate(c, s)
  })
  onMount(() => { refresh.trigger(); const timer = setInterval(() => refresh.trigger(), 60_000); onCleanup(() => clearInterval(timer)) })
  onCleanup(c.api.data.on("server.connected", () => refresh.trigger()))
  onCleanup(() => { refresh.close(); life.abort() })
}

/** Native focus(child) means root. Hydrating then navigating the exact ID selects its root tab AND its child view. */
export async function goToSession(c: Console, id: string): Promise<boolean> {
  try {
    const chain = await ancestry(nativeReader(c.api), id, AbortSignal.timeout(15_000))
    // Publish missing ancestry to the host's store before its route/tab root resolver runs.
    for (const s of [...chain].reverse()) {
      if (!c.api.data.session.get(s.id)) await c.api.data.session.sync(s.id)
      const stored = c.api.data.session.get(s.id)
      if (!stored || stored.parentID !== s.parentID) throw new Error("native ancestry hydration did not finish")
    }
    c.api.ui.dialog.clear(); c.closeMenu(); c.api.ui.router.navigate({ type: "session", sessionID: id }); return true
  } catch (e) { c.note(id, String(e)); c.api.ui.toast.show({ variant: "error", message: "Failed to open session" }); return false }
}

