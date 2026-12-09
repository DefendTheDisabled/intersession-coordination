/** @jsxImportSource @opentui/solid */
/** Window state and common presentation. */
import { MacOSScrollAccel, type BoxRenderable, type ScrollAcceleration, type SyntaxStyle } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { join } from "node:path"
import { createContext, createMemo, createSignal, ErrorBoundary, For, onCleanup, Show, useContext, type JSX } from "solid-js"
import { ownIscCli, runtimeRefusal } from "../core/binding.ts"
import type { TextClipboard } from "../core/clipboard.ts"
import { Flights } from "../core/flight.ts"
import { readJobs, type Runner } from "../core/isc.ts"
import type { Mention } from "../core/mention.ts"
import { cells, fitBreadcrumb, shortSession, type JobSummary, type Read, type ChannelWindow } from "../core/model.ts"
import { run, type RunConfig } from "../core/run.ts"
import { RootWatch, type RootEvent } from "../core/watch.ts"
import type { Line } from "../core/present.ts"
import type { NativeNode, NativeRead, TabStrip } from "../core/session-v2.ts"
import { LiveWindows, type LiveSample } from "../core/live-windows.ts"
import type { SelectedService, WindowBinding } from "../core/service-v2.ts"
import type { Gate } from "../core/stop-gate.ts"
import type { Launcher } from "../core/new-window.ts"
import { clientStrip, liveStrip, savedStrips } from "./presence.ts"
import { configOf, freshBinding, revOf, type Bound } from "./binding.ts"
import { baseMode, colors, presenceOf, type Context } from "./host.ts"
export { ROUTES, colors, navigate, openInTab, outerRoute, goBack, keyText } from "./host.ts"
export type Draft = { text: string; mentions: Mention[]; sending: false | object; clearIfShowing?: string }
type Jobs = Read<{ root: string; jobs: JobSummary[] }>
/** In-memory position survives keyed page remounts; never persisted in host storage. */
export type Position = { win: ChannelWindow; top: number; shownAll: Set<number>; seenSeq: number }
export type Console = {
  api: Context; runner: Runner; flights: Flights; watch: RootWatch
  /** The paths and settings each child is run with, from the current home binding. */
  readonly config: RunConfig
  jobs: () => Jobs | undefined; goodJobs: () => Extract<Jobs, { ok: true }> | undefined
  refreshJobs: (signal?: AbortSignal) => Promise<void>; dispose: () => void
  drafts: Map<string, Draft>; styles: Map<string, SyntaxStyle>; positions: Map<string, Position>
  draftsChanged: () => number; touchDrafts: () => void
  /**
   * Source seam: each strip is one more input to the native tree, which does not change. This window's tabs come first, so a session also in a saved
   * layout keeps "this window"; then other live windows' roots (one strip that names no place), while a valid list is shown; the saved layouts follow.
   */
  strips: () => readonly TabStrip[]; openRead?: NativeRead; openSelected: string | null; openTop: number
  /** Other live windows of this window's service (core/live-windows.ts), read only while Open sessions or Details is shown: the latest valid list and its roots. */
  live: LiveWindows; liveSample: () => LiveSample | null; liveRoots: () => readonly string[]
  /** The live membership generation the published read (`openRead`) was made under: a remounted page starts from it only while it is current. */
  openMembership: number
  /** Stop server's first count: the last running-sessions answer, for the binding revision it was read under. `active` null is Unknown, never zero. */
  openActive: () => OpenActive | null; setOpenActive: (a: OpenActive | null) => void
  /**
   * Go to its window: the sessions with a request in flight, the request count, the latest choice made, the Open sessions page that owns the result
   * line (its mount), the line, and each session's last failure, for Details.
   */
  going: Set<string>; goSeq: number; goLatest: string | null; goMount: object | null
  goResult: () => GoLine | null; setGoResult: (l: GoLine | null) => void
  goFailures: () => ReadonlyMap<string, GoFailure>; setGoFailure: (id: string, f: GoFailure) => void
  notes: () => Map<string, string[]>; note: (id: string, text: string) => void; wakes: Set<string>
  address?: { job: string; insert: (by: string) => void }
  /** The home this window's service registered in, its settings and Interlink client, or why there is none (v2/binding.ts). */
  home: () => Bound | null; setHome: (h: Bound | null) => void
  /** How many binds have started; a bind's result is used only if no later one has started. */
  bindSeq: number
  /** The registration last bound and the root read for it; kept through refused binds (presence.ts rebind). */
  activation: { key: string; root: string | null; rootMissing: string | null } | null
  /**
   * Bumped when the bound ISC root changes: pages that show the old root's jobs remount on it. The first root a console
   * binds bumps it too (startRoot), so a page read before any root was bound, which could only fail, is made again.
   */
  rootKey: () => number; resetRoot: () => void; startRoot: () => void
  /** Reruns the service classification for the current binding, where Open sessions or Details is mounted. */
  refreshService?: () => void
  service: () => SelectedService; setService: (s: SelectedService) => void
  /** Per service generation (`home:instance:generation`), across bindings: a stop running here, one sent and not yet answered, and one whose outcome is unknown. */
  stopping: Set<string>; stopPending: KeySet; stopUnknown: KeySet
  serviceOutcome: () => string | null; setServiceOutcome: (s: string | null) => void
  binding: () => WindowBinding | null; setBinding: (b: WindowBinding | null) => void; interrupting: Set<string>; refreshPresence?: () => void
  /** Linux Stop server's gate for the current owned service (core/stop-gate.ts): its service key, binding revision and when it was sampled; reset on every rebind. */
  stopGate: () => StopGate | null; setStopGate: (g: StopGate | null) => void
  /**
   * The accessor for this window's own event-stream subscription ID, where the host exposes one; an older host has no
   * accessor. It returns undefined while the window is not connected, which is not the same as having no accessor.
   */
  ownStreamID?: () => string | undefined
  /** OpenTUI's clipboard, created with the window part and disposed with it. */
  clipboard?: TextClipboard
  /** The home launcher Open in new window opens through (the home's `console.launcher`), or why there is none. */
  launcher: () => Launcher | string; opening: Set<string>
  closeMenu: () => void
}
export type StopGate = { key: string; rev: number; gate: Gate; at: number }
export type OpenActive = { rev: number | null; active: Set<string> | null }
/** The result line on the Open sessions page that sent a Go to its window: its page mount, binding revision, request and session. */
export type GoLine = { mount: object; rev: number | null; request: string; sessionID: string; text: string; node: Pick<NativeNode, "id" | "resolved" | "state"> & Partial<Pick<NativeNode, "session" | "children">>; stamp: Stamp }
export type GoFailure = { at: number; request: string; text: string }
/** A set of keys that Solid tracks: `has` and `size` re-run what read them when the set changes. */
export type KeySet = { has: (key: string) => boolean; add: (key: string) => void; delete: (key: string) => void; readonly size: number }
export function keySet(): KeySet {
  const keys = new Set<string>(), [version, bump] = createSignal(0)
  return { has: (k) => (version(), keys.has(k)), add: (k) => { keys.add(k); bump((n) => n + 1) }, delete: (k) => { if (keys.delete(k)) bump((n) => n + 1) }, get size() { version(); return keys.size } }
}
/**
 * Where a menu item, dialog or queued callback came from: the binding revision and the ISC root's epoch it was
 * built under. One built under a binding or root that is no longer current does nothing but say so; the runner
 * checks the same again before it starts anything (Expect).
 */
export type Stamp = { rev: number | null; root: number }
export const stampOf = (c: Pick<Console, "home" | "rootKey">): Stamp => ({ rev: revOf(c.home()), root: c.rootKey() })
export const STALE = "This menu is out of date; open it again"
/** `root`: the item acts on the root's jobs; `binding`: on this window's service. */
export const isStale = (c: Pick<Console, "home" | "rootKey">, s: Stamp, scope: "root" | "binding") => scope === "root" ? c.rootKey() !== s.root : revOf(c.home()) !== s.rev
/** A runner for one root's reads and writes: under another root it refuses, starting nothing. */
export const atRoot = (c: Pick<Console, "runner">, root: number): Runner => (request, signal, onStdout, expect) => c.runner(request, signal, onStdout, { ...expect, root })
const refusedRun = (error: string) => ({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, aborted: false, error, elapsedMs: 0 })
export function createConsole(api: Context): Console {
  const life = new AbortController(), flights = new Flights(), iscCli = ownIscCli(join(import.meta.dir, "..", "core"))
  const [home, setHome] = createSignal<Bound | null>(null)
  /**
   * Every child runs under the binding current when it was asked for: the paths and client are taken then, and a
   * caller that names a revision (`expect.rev`) gets a refusal, with nothing started, once another binding is current.
   * A post first takes a fresh proof that the window's server is still the bound one; only a wake also passes that
   * registration and PID to ISC.
   */
  const runner: Runner = async (request, signal, onStdout, expect) => {
    const rev = revOf(home()), root = rootKey(), config = c.config
    // Whatever the request came from must still be current: the binding it was chosen under, and the ISC root whose job it names.
    const changed = () => expect && "rev" in expect && expect.rev !== revOf(home()) ? "refused: this window's binding changed, so nothing was sent"
      : expect?.root !== undefined && expect.root !== rootKey() ? "refused: this window's ISC root changed, so nothing was sent" : null
    const before = changed()
    if (before) return refusedRun(before)
    if (!["isc", "interlink-v2"].includes(request.tool)) return refusedRun("unsupported console reader")
    const runtime = runtimeRefusal(Bun.main)
    if (runtime) return refusedRun(`refused: ${runtime}`)
    let wake: { serviceFile: string; hostPid: number } | undefined
    if (request.op === "write") {
      const who = request.wake ?? []
      try { const b = await freshBinding(c, signal); if (who.length) wake = { serviceFile: b.file, hostPid: b.pid } }
      catch (e) { who.forEach((by) => c.note(by.slice(by.lastIndexOf(":") + 1), String(e))); return refusedRun("refused: this window's service is unverified, so nothing was sent") }
      if (revOf(home()) !== rev) return refusedRun("refused: this window's binding changed, so nothing was sent")
      if (rootKey() !== root) return refusedRun("refused: this window's ISC root changed, so nothing was sent")
    }
    // Disposing a page/plugin cancels reads, never a dispatched effect. No replay of uncertain effects.
    return run(request, config, { signal: request.op === "write" || request.op === "retire" || request.op === "interrupt" ? signal : signal ? AbortSignal.any([life.signal, signal]) : life.signal, onStdout, wake })
  }
  const [jobs, setJobs] = createSignal<Jobs>(), [goodJobs, setGoodJobs] = createSignal<Extract<Jobs, { ok: true }>>()
  const [draftsChanged, bump] = createSignal(0), styles = new Map<string, SyntaxStyle>(), watch = new RootWatch(null)
  const [notes, setNotes] = createSignal(new Map<string, string[]>())
  const [service, setService] = createSignal<SelectedService>({ kind: "unknown", reason: "not read" })
  const [binding, setBinding] = createSignal<WindowBinding | null>(null)
  const [serviceOutcome, setServiceOutcome] = createSignal<string | null>(null)
  const [stopGate, setStopGate] = createSignal<StopGate | null>(null)
  const [rootKey, setRootKey] = createSignal(0)
  const [liveSample, setLiveSample] = createSignal<LiveSample | null>(null), [liveRoots, setLiveRoots] = createSignal<readonly string[]>([])
  // The controller keeps the roots array until the set changes, so the strips (and a session read) change only then.
  const live = new LiveWindows(() => presenceOf(api), (w) => { setLiveSample(w.sample); setLiveRoots(w.roots) })
  const [openActive, setOpenActive] = createSignal<OpenActive | null>(null), [goResult, setGoResult] = createSignal<GoLine | null>(null)
  const [goFailures, setGoFailures] = createSignal<ReadonlyMap<string, GoFailure>>(new Map())
  const c: Console = {
    api, runner, flights, watch, jobs, goodJobs, styles, drafts: new Map(), positions: new Map(), draftsChanged,
    get config() { return configOf(home(), { bun: process.execPath, iscCli }) },
    touchDrafts: () => bump((n) => n + 1), closeMenu: () => {},
    strips: () => [clientStrip(api), ...liveStrip(liveRoots()), ...savedStrips(api)], openSelected: null, openTop: 0, notes, wakes: new Set(),
    live, liveSample, liveRoots, openMembership: 0, openActive, setOpenActive,
    going: new Set(), goSeq: 0, goLatest: null, goMount: null, goResult, setGoResult, goFailures,
    setGoFailure: (id, f) => setGoFailures((old) => new Map(old).set(id, f)),
    note: (id, text) => setNotes((old) => new Map(old).set(id, [...(old.get(id) ?? []), text])),
    home, setHome, bindSeq: 0, activation: null, rootKey,
    // Another root's jobs, drafts and page positions are not this one's: dropped, the console's own cursor menu closed,
    // and the job pages remount on the new root. Host dialogs stay open; what they would run checks the root first.
    resetRoot: () => { c.closeMenu(); c.drafts.clear(); c.positions.clear(); setJobs(undefined); setGoodJobs(undefined); bump((n) => n + 1); setRootKey((n) => n + 1) },
    // Nothing was read from a root before the first one: nothing to drop, only the pages' reads to make again.
    startRoot: () => setRootKey((n) => n + 1),
    service, setService, stopping: new Set(), stopPending: keySet(), stopUnknown: keySet(), binding, setBinding, interrupting: new Set(), serviceOutcome, setServiceOutcome,
    stopGate, setStopGate,
    launcher: () => { const h = home(); return !h ? "this window is not bound to its service's home yet" : "refused" in h ? h.refused : h.launcher }, opening: new Set(),
    // One read per root: a read of the old root is neither joined nor published once the root has changed.
    async refreshJobs(signal) {
      const root = rootKey(), r = await flights.run(`isc:status:${root}`, (s) => readJobs(atRoot(c, root), s), signal)
      if (r && !life.signal.aborted && rootKey() === root) { setJobs(r); if (r.ok) setGoodJobs(r) }
    },
    dispose() { life.abort(); c.closeMenu(); watch.close(); for (const s of styles.values()) s.destroy(); styles.clear() },
  }
  return c
}
/** Why the window has no ISC root to read, or null when it has one. */
export const noRoot = (c: Console) => c.config.iscRoot === undefined ? c.config.iscRootMissing ?? "ISC has no root" : null
export const jobDir = (c: Console, job: string) => join(c.config.iscRoot ?? "", ...job.split("/"))
export const SETTLE_MS = 1_000
export function onRootChange(c: Console, job: string | null, changed: (e: RootEvent) => void) {
  onCleanup(c.watch.subscribe((e) => { if (job === null || e.job === job || e.job === null) changed(e) }, () => {}))
}
export const fire = (work: () => Promise<unknown>) => { try { void work().catch(() => {}) } catch { /* contained */ } }
export const clicked = (api: Context, act: () => void) => (e?: { button?: number }) => {
  if (e?.button === 2 || api.renderer.getSelection()?.getSelectedText()) return
  api.renderer.clearSelection(); act()
}
export type Crumb = { label: string; go?: () => void }
export type Action = { label: string; detail?: string; run: () => void }
export type HeaderSpec = { crumbs: Crumb[]; id?: string; right?: () => string | null; info?: () => string | null; actions?: () => Action[] }
const PageWidth = createContext<() => number>(() => 0)
/** Cells in the enclosing Page's own box, never the terminal's: a page can sit beside the 42-cell native sidebar. */
export const usePageWidth = () => useContext(PageWidth)
/** `onWidth` is for a page that fits rows before it renders its Page (it cannot read the context there): it gets each measured width. */
export function Page(props: { api: Context; label: string; header: HeaderSpec; up: () => void; onWidth?: (width: number) => void; children: JSX.Element }) {
  props.api.keymap.layer(() => ({ enabled: () => baseMode(props.api), commands: [{ bind: "escape", title: "Back", run: props.up }] }))
  const dims = useTerminalDimensions(), [measured, setMeasured] = createSignal(0)
  // Until the first layout the terminal's width stands in, as Core seeds its own prompt's measured width; the measured box replaces it at once.
  const width = () => measured() || dims().width
  let box: BoxRenderable | undefined
  // Native Prompt's measured box, read on ref and on every size change: an inline sidebar narrows this box without any terminal resize.
  // OpenTUI 0.8.0 answers NaN before the first layout, so only a finite positive width counts.
  const measure = () => {
    const w = box?.getComputedLayout().width ?? 0, cells = Number.isFinite(w) && w > 0 ? Math.floor(w) : 0
    setMeasured(cells); if (cells) props.onWidth?.(cells)
  }
  return <box ref={(r: BoxRenderable) => { box = r; measure() }} onSizeChange={measure} width="100%" minWidth={0} flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
    <PageWidth.Provider value={width}>
      <Guard api={props.api} label={`${props.label} header`}><Header api={props.api} spec={props.header} /></Guard>
      <Guard api={props.api} label={props.label}>{props.children}</Guard>
    </PageWidth.Provider>
  </box>
}
export function Header(props: { api: Context; spec: HeaderSpec }) {
  const theme = () => colors(props.api), width = usePageWidth(), [hover, setHover] = createSignal<string | null>(null)
  const bg = (key: string) => hover() === key ? theme().backgroundElement : theme().backgroundPanel
  const crumbs = createMemo(() => {
    const all = props.spec.crumbs, right = props.spec.right?.()
    const taken = (props.spec.id ? cells(shortSession(props.spec.id)) + 1 : 0) + (right ? cells(right) + 1 : 0)
    const fit = fitBreadcrumb(all.map((c) => cells(c.label)), width() - 10 - taken)
    return { truncated: fit.truncated, segments: fit.keep.map((i) => all[i]!) }
  })
  return <box flexShrink={0}>
    <box paddingLeft={2} paddingRight={1} border={["left"]} customBorderChars={SPLIT_BORDER} borderColor={theme().border} backgroundColor={theme().backgroundPanel} flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <box flexDirection="row"><For each={crumbs().segments}>{(c, i) => {
          const last = () => i() === crumbs().segments.length - 1
          return <><box backgroundColor={bg(`crumb-${i()}`)} onMouseOver={() => setHover(`crumb-${i()}`)} onMouseOut={() => setHover(null)} onMouseUp={clicked(props.api, () => c.go?.())}>
            <text fg={last() ? theme().text : theme().textMuted}><Show when={last()} fallback={c.label}><b>{c.label}</b></Show></text>
          </box><Show when={!last()}><text fg={theme().textMuted}>{i() === 0 && crumbs().truncated ? " > ... >" : " > "}</text></Show></>
        }}</For><Show when={props.spec.id}>{(id) => <text fg={theme().textMuted}>{` ${shortSession(id())}`}</text>}</Show></box>
        <Show when={props.spec.right?.()}>{(r) => <text fg={theme().textMuted} wrapMode="none" flexShrink={0}>{r()}</text>}</Show>
      </box>
      <Show when={props.spec.info?.() || props.spec.actions?.().length}>
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={theme().textMuted}>{props.spec.info?.() ?? ""}</text>
          <box flexDirection="row" gap={2} flexShrink={0}><For each={props.spec.actions?.() ?? []}>{(a, i) =>
            <box backgroundColor={bg(`action-${i()}`)} onMouseOver={() => setHover(`action-${i()}`)} onMouseOut={() => setHover(null)} onMouseUp={clicked(props.api, a.run)}>
              <text fg={theme().text} wrapMode="none">{a.label}<Show when={a.detail}><span style={{ fg: theme().textMuted }}>{` ${a.detail}`}</span></Show></text>
            </box>
          }</For></box>
        </box>
      </Show>
    </box>
  </box>
}
/** Native v2 Toast is app-wide. Exactly one post; no console-owned overlay/timer. */
export const showToast = (api: Context, t: Parameters<Context["ui"]["toast"]["show"]>[0]) => api.ui.toast.show(t)
export function showDialog(c: Console, label: string, render: () => JSX.Element, onClose?: () => void) {
  c.closeMenu(); c.api.renderer.clearSelection()
  c.api.ui.dialog.show(() => <box flexDirection="column"><Guard api={c.api} label={label}>{render()}</Guard></box>, onClose)
}
export function JobId(props: { api: Context; id: string }) {
  const parts = () => { const at = props.id.indexOf("/"); return at < 0 ? [props.id] : [props.id.slice(0, at + 1), props.id.slice(at + 1)] }
  return <box flexDirection="row" flexWrap="wrap" flexGrow={1} flexShrink={1} minWidth={0}><For each={parts()}>{(p) => <text fg={colors(props.api).text} wrapMode="word">{p}</text>}</For></box>
}
const TONE = { heading: "text", text: "text", muted: "textMuted", warning: "warning", error: "error" } as const
export function Lines(props: { api: Context; lines: Line[] }) {
  return <For each={props.lines}>{(l) => l.tone === "heading" ? <text fg={colors(props.api).text}><b>{l.text}</b></text>
    : l.parts ? <box flexDirection="row" flexWrap="wrap" columnGap={1} paddingLeft={l.indent ?? 0}><For each={l.parts}>{(p, i) => <text fg={colors(props.api)[TONE[l.tone]]} wrapMode="word">{i() < l.parts!.length - 1 ? `${p} ·` : p}</text>}</For></box>
    : <text fg={colors(props.api)[TONE[l.tone]]}>{l.text}</text>}</For>
}
export function Guard(props: { api: Context; label: string; children: JSX.Element }) {
  return <ErrorBoundary fallback={(error) => <box paddingLeft={1}><text fg={colors(props.api).error}>Failed to show this page ({String(error?.message ?? error)})</text></box>}>{props.children}</ErrorBoundary>
}
export const RE_JOB = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
// OpenCode's EmptyBorder and SplitBorder characters, packages/tui/src/ui/border.ts; see THIRD_PARTY_NOTICES.
export const EMPTY_BORDER = { topLeft: "", bottomLeft: "", vertical: "", topRight: "", bottomRight: "", horizontal: " ", bottomT: "", topT: "", cross: "", leftT: "", rightT: "" }
export const SPLIT_BORDER = { ...EMPTY_BORDER, vertical: "┃" }
export const PLACE = "info" as const

export type ScrollConfig = { scroll?: { acceleration?: boolean; speed?: number } }
class CustomSpeedScroll implements ScrollAcceleration {
  constructor(private speed: number) {}
  tick(_now?: number): number { return this.speed }
  reset(): void {}
}
/**
 * OpenCode's wheel policy for a scroll box: a copy of Core's TUI util/scroll.ts (getScrollAcceleration and CustomSpeedScroll).
 * Native builds one per box with createMemo over its config: macOS-style when `scroll.acceleration`, else `scroll.speed` lines a tick, else 3. A box left without
 * the prop gets OpenTUI's own LinearScrollAccel, one line a tick. Core hands plugins no scroll config (the public Context reads host.config only for
 * `clock`), so pages call this with none and get native's no-config 3; a public getter would be passed here, in this one place.
 * Each call returns a fresh object: the macOS branch keeps wheel history, which two boxes must not share. Popups keep OpenTUI's default.
 */
export function nativeScroll(config?: ScrollConfig): ScrollAcceleration {
  if (config?.scroll?.acceleration) return new MacOSScrollAccel()
  if (config?.scroll?.speed !== undefined) return new CustomSpeedScroll(config.scroll.speed)
  return new CustomSpeedScroll(3)
}
