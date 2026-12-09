/** @jsxImportSource @opentui/solid */
/** Open sessions over OpenCode's own facts; no process or window topology. */
import { type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { readQueue, type Queue } from "../core/isc.ts"
import { stamp, type Read } from "../core/model.ts"
import { LOADING, queueLines, technicalLine } from "../core/present.ts"
import { fitRow, nativeRows, nativeTree, nativeUuid, nativeDetails, nativeGroups, rootOf, sessionCount, stateSentence, validSession } from "../core/session-v2.ts"
import { livePlaces, placesKey } from "../core/live-windows.ts"
import { baseMode, copyRoute, goBack, outerRoute } from "./host.ts"
import { claimRight, onRightClick } from "./context-menu.tsx"
import { clearGo, goChoices, liveDetails, newWindowReason, runPrimary, showSessionActions, serverItems, stopDetails } from "./actions.tsx"
import { launcherLine } from "../core/new-window.ts"
import { usePresence, useService } from "./presence.ts"
import { revOf, serviceTechnical } from "./binding.ts"
import { SessionLine } from "./rows.tsx"
import { useLoad } from "./load.ts"
import { useAgentColours } from "./agents.ts"
import { atRoot, clicked, colors, fire, Lines, nativeScroll, navigate, Page, ROUTES, type Console } from "./shared.tsx"

export const openSessionsPage = (c: Console) => { c.closeMenu(); c.api.ui.dialog.clear(); navigate(c.api, ROUTES.open, { returnRoute: outerRoute(c.api) }) }
export function OpenRoute(props: { c: Console; params?: Record<string, unknown> }) {
  const { c } = props, { api } = c, theme = () => colors(api), dims = useTerminalDimensions(), presence = usePresence(c), load = useLoad(c)
  useService(c)
  const shown = () => { const r = props.params?.returnRoute as ReturnType<typeof copyRoute> | undefined; return r?.type === "session" ? r.sessionID : undefined }
  // No other-home discovery: this array has exactly one selected service. The grouping projection is source-independent.
  // Other live windows' places are drawn from the latest list, and lay the rows out again only when their words can change, not on a focus change.
  const liveKey = createMemo(() => placesKey(c.liveSample()))
  const groups = createMemo(() => {
    liveKey(); const sample = untrack(c.liveSample)
    return presence.read() ? nativeGroups([{ key: "selected", label: "", read: presence.read()!, shown: shown(), live: (root) => sample ? livePlaces(sample.clients, root) : [] }]) : []
  })
  const rows = createMemo(() => groups().flatMap((g) => g.rows)), agentOf = useAgentColours(c, rows)
  const [selected, setSelected] = createSignal(c.openSelected), [mouse, setMouse] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined
  const index = () => Math.max(0, rows().findIndex((r) => r.key === selected()))
  createEffect(() => { const list = rows(); if (!list.some((r) => r.key === selected())) setSelected(list[0]?.key ?? null) })
  onCleanup(() => { c.openSelected = selected(); c.openTop = scroll?.scrollTop ?? 0 })
  // Rows are fitted before Page exists, so they cannot read its width context: Page reports its measured box here (terminal width until then).
  const [pageWidth, setPageWidth] = createSignal(dims().width)
  const layout = createMemo(() => { const list = rows(), width = Math.max(8, pageWidth() - 10), state = Math.max(0, ...list.map((r) => r.state.length)); return list.map((r) => fitRow(r, width, state)) })
  const select = (i: number) => {
    const list = rows(); if (!list.length) return
    const at = (i + list.length) % list.length; setSelected(list[at].key)
    const item = scroll?.getChildren().find((r) => r.id === `native-${list[at].key}`)
    if (scroll && item) { const top = item.y - scroll.content.y; if (top < scroll.scrollTop) scroll.scrollTo(top); else if (top + item.height > scroll.scrollTop + scroll.viewport.height) scroll.scrollTo(top + item.height - scroll.viewport.height) }
  }
  const primary = () => { const r = rows()[index()]; if (r) { clearGo(c, r.node.id); runPrimary(c, r.node) } }
  // This page owns the Go to its window result line while it is mounted; leaving it, or a new binding, removes the line.
  const mount = {}
  c.goMount = mount
  onCleanup(() => { if (c.goMount === mount) { c.goMount = null; c.setGoResult(null) } })
  createEffect(on(() => revOf(c.home()), () => c.setGoResult(null), { defer: true }))
  const goLine = () => { const l = c.goResult(); return l && l.mount === mount && l.rev === revOf(c.home()) ? l : null }
  // Base layer below the global palette: native configured list keys work, but Ctrl+P still opens the palette.
  api.keymap.layer(() => ({ priority: -1, enabled: () => baseMode(api), commands: [
    { id: "dialog.select.prev", title: "Previous session", run: () => { setMouse(false); select(index() - 1) } },
    { id: "dialog.select.next", title: "Next session", run: () => { setMouse(false); select(index() + 1) } },
    { id: "dialog.select.page_up", title: "Previous page", run: () => select(index() - 10) }, { id: "dialog.select.page_down", title: "Next page", run: () => select(index() + 10) },
    { id: "dialog.select.home", title: "First session", run: () => select(0) }, { id: "dialog.select.end", title: "Last session", run: () => select(rows().length - 1) },
    { id: "dialog.select.submit", title: "Open", run: primary },
    { bind: "tab", title: "Session actions", run: () => { const r = rows()[index()]; if (r) showSessionActions(c, r.node) } },
  ] }))
  const [queue, setQueue] = createSignal<Read<Queue>>(), [goodQueue, setGoodQueue] = createSignal<Extract<Read<Queue>, { ok: true }>>()
  // The machine queue is a job in the bound ISC root: one read per root, published only while that root is current.
  const life = new AbortController(), refreshQueue = async () => {
    const root = untrack(c.rootKey), r = await c.flights.run(`isc:queue:${root}`, (s) => readQueue(atRoot(c, root), s), life.signal)
    if (r && untrack(c.rootKey) === root) { setQueue(r); if (r.ok) setGoodQueue(r) }
  }
  createEffect(on(c.rootKey, () => { setQueue(undefined); setGoodQueue(undefined); fire(refreshQueue) }, { defer: true }))
  onMount(() => { fire(refreshQueue); const t = setInterval(() => fire(refreshQueue), 60_000); onCleanup(() => clearInterval(t)); if (scroll) scroll.scrollTop = c.openTop })
  onCleanup(() => life.abort())
  return <Page api={api} label="Open sessions page" onWidth={setPageWidth} header={{ crumbs: [{ label: "ISC", go: () => goBack(api, props.params) }, { label: "Open sessions" }], right: () => presence.read() ? `updated ${stamp(presence.read()!.at)}` : LOADING,
    actions: () => serverItems(c).map((i) => ({ label: i.title, run: i.run })) }} up={() => goBack(api, props.params)}>
    <Show when={presence.failed()}><text fg={theme().textMuted}>{presence.read() ? `Not updated since ${stamp(presence.read()!.at)}` : "Failed to load sessions"}</text></Show>
    <Show when={!presence.read() && !presence.failed()}><text fg={theme().textMuted}>{LOADING}</text></Show>
    <Show when={goLine()}>{(l) => <box flexDirection="row" flexWrap="wrap" columnGap={2} flexShrink={0}>
      <text fg={theme().warning} wrapMode="word">{l().text}</text>
      <For each={goChoices(c, l())}>{(i) => <text fg={theme().primary} wrapMode="none" onMouseUp={clicked(api, i.run)}>{i.title}</text>}</For>
    </box>}</Show>
    <Show when={sessionCount(rows()) || load()}><box flexDirection="row" flexWrap="wrap" columnGap={3} flexShrink={0}>
      <Show when={sessionCount(rows())}>{(count) => <text fg={theme().text}>{count()}</text>}</Show>
      <Show when={load()}>{(line) => <text fg={theme().textMuted}>{line()}</text>}</Show>
    </box></Show>
    <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} flexGrow={1} minHeight={0} viewportCulling scrollAcceleration={nativeScroll()}>
      <For each={groups()}>{(g) => <><Show when={g.heading}><text fg={theme().textMuted}>{g.heading}</text></Show>
      <For each={g.rows}>{(r) => <box id={`native-${r.key}`} flexShrink={0} flexDirection="column" paddingLeft={1} paddingRight={1}
        backgroundColor={selected() === r.key ? theme().selection : undefined} onMouseMove={() => setMouse(true)} onMouseOver={() => { if (mouse()) setSelected(r.key) }}
        onMouseDown={(e) => { if (!api.renderer.getSelection()?.getSelectedText()) setSelected(r.key); claimRight(c)(e) }} onMouseUp={(e) => {
          clicked(api, () => { setSelected(r.key); clearGo(c, r.node.id); runPrimary(c, r.node) })(e)
          onRightClick(c, (at) => { setSelected(r.key); showSessionActions(c, r.node, at) })(e)
        }}>
        <For each={layout()[rows().indexOf(r)] ?? []}>{(line, n) => <SessionLine row={r} line={line} first={n() === 0} selected={selected() === r.key} theme={theme()} agent={agentOf(r)} />}</For>
      </box>}</For></>}</For>
      <Show when={presence.read() && !rows().length}><text fg={theme().textMuted}>No open sessions</text></Show>
      {/* A service with no session rows has no Details page to say why Stop server is not offered: say it here. */}
      <Show when={presence.read() && !rows().length && stopDetails(c).length}><box paddingTop={1} flexShrink={0} flexDirection="column"><For each={stopDetails(c)}>{(line) => <text fg={theme().textMuted}>{line}</text>}</For></box></Show>
      <box paddingTop={1} flexShrink={0}><Lines api={api} lines={queueLines(queue(), goodQueue())} /></box>
    </scrollbox>
  </Page>
}

export function SessionRoute(props: { c: Console; params?: Record<string, unknown> }) {
  return <Show when={String(props.params?.sessionId)} keyed>{(_id) => <SessionDetails c={props.c} params={{ ...props.params }} />}</Show>
}
function SessionDetails(props: { c: Console; params?: Record<string, unknown> }) {
  const { c } = props, { api } = c, theme = () => colors(api), id = props.params?.sessionId, p = usePresence(c, validSession(id) ? id : undefined)
  useService(c) // No background inventory: discover while this view is mounted, even before the first list visit.
  const row = createMemo(() => validSession(id) && p.read() ? nativeRows(nativeTree(p.read()!)).find((r) => r.key === id)?.node ?? nativeDetails(p.read()!, id) : undefined)
  const info = () => row()?.session ?? (validSession(id) ? api.data.session.get(id) : undefined), parent = () => { const s = info(); return s?.parentID ? p.read()?.sessions.get(s.parentID) ?? api.data.session.get(s.parentID) : undefined }
  let scroll: ScrollBoxRenderable | undefined
  api.keymap.layer(() => ({ enabled: () => baseMode(api), commands: [{ bind: "up", title: "Line up", run: () => scroll?.scrollBy(-1) }, { bind: "down", title: "Line down", run: () => scroll?.scrollBy(1) }] }))
  const home = () => { const h = c.home(); return h && !("refused" in h) ? h : null }
  const technical = () => {
    const service = c.service(), h = c.home()
    return technicalLine([row()?.technical, validSession(id) ? p.read()?.errors.get(id) : null, ...(validSession(id) ? c.notes().get(id) ?? [] : []), ...c.notes().get("selected-service") ?? [], ...serviceTechnical(service, h)])
  }
  return <Page api={api} label="Session details" header={{ crumbs: [{ label: "ISC", go: () => goBack(api, props.params) }, { label: "Open sessions", go: () => openSessionsPage(c) }, { label: info()?.agent ?? "agent unknown" }], ...(validSession(id) ? { id } : {}) }} up={() => goBack(api, props.params)}>
    <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} flexGrow={1} minHeight={0} scrollAcceleration={nativeScroll()}>
      <Show when={validSession(id)} fallback={<text fg={theme().error}>Session not found</text>}>
        <Show when={!p.read() && !p.failed()}><text fg={theme().textMuted}>{LOADING}</text></Show>
        <Show when={!info() && (p.failed() || p.read()?.errors.has(String(id)))}><text fg={theme().warning}>Failed to load session</text></Show>
        <text fg={theme().text}>{nativeUuid(String(id), info(), false)}</text>
        <Show when={info()?.title}>{(title) => <text fg={theme().text}>"{title()}"</text>}</Show>
        <text fg={row()?.state.label === "Unknown" ? theme().warning : theme().text}>{row() ? stateSentence(row()!.state, row()!.place) : "Unknown"}</text>
        <For each={liveDetails(c, String(id), validSession(id) && p.read() ? rootOf(p.read()!, id) : null)}>{(line) => <text fg={theme().textMuted}>{line}</text>}</For>
        <Show when={parent()}>{(s) => <text fg={theme().textMuted}>{`Started by ${nativeUuid(s().id, s())}${s().title ? ` · "${s().title}"` : ""}`}</text>}</Show>
        <Show when={info()}>{(s) => <text fg={theme().textMuted}>{`Created ${stamp(s().time.created)} · last active ${stamp(s().time.updated)}`}</text>}</Show>
        <Show when={c.serviceOutcome()}>{(line) => <text fg={theme().textMuted}>{line()}</text>}</Show>
        <Show when={process.platform === "win32" && info() && newWindowReason(c, String(id), info()!.location.directory)}>{(line) => <text fg={theme().textMuted}>{line()}</text>}</Show>
        <Show when={process.platform !== "win32" && info() && launcherLine(home()?.settings.launcher, { sessionID: String(id), directory: info()!.location.directory })}>{(line) => <text fg={theme().textMuted}>{line()}</text>}</Show>
        <For each={stopDetails(c)}>{(line) => <text fg={theme().textMuted}>{line}</text>}</For>
        <Show when={technical()}>{(line) => <Lines api={api} lines={[line()]} />}</Show>
      </Show>
    </scrollbox>
  </Page>
}
