/** @jsxImportSource @opentui/solid */
/** Live /jobs: supported dialog.show, not dialog.select's frozen array. Native list spacing, keys and focus. */
// The list is adapted from OpenCode's DialogSelect, packages/tui/src/ui/dialog-select.tsx; see THIRD_PARTY_NOTICES.
import { type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { Coalesce } from "../core/flight.ts"
import { selectOptions } from "../core/filter.ts"
import { readArchived, type Archived } from "../core/isc.ts"
import { cutEnd, type JobRow, type Read } from "../core/model.ts"
import { jobOptions, jobsNotices, LOADING } from "../core/present.ts"
import { atRoot, colors, fire, goBack, navigate, onRootChange, openInTab, outerRoute, ROUTES, SETTLE_MS, showDialog, type Console, type Crumb } from "./shared.tsx"

export function showJobs(c: Console) { showDialog(c, "ISC jobs list", () => <JobsDialog c={c} />); c.api.ui.dialog.set({ size: "large" }) }
export const upToJobs = (c: Console, params?: Record<string, unknown>) => { goBack(c.api, params); showJobs(c) }
export function jobCrumbs(c: Console, job: string, params: Record<string, unknown> | undefined, leaf?: "plan" | "participants"): Crumb[] {
  return [{ label: "ISC", go: () => goBack(c.api, params) }, { label: "Jobs", go: () => upToJobs(c, params) },
    { label: job, ...(leaf ? { go: () => navigate(c.api, ROUTES.job, params) } : {}) },
    ...(leaf ? [{ label: leaf === "plan" ? "Plan" : "Participants" }] : [])]
}
/** The one explicit job OPEN (sidebar click or menu, /jobs Enter or click): its own native tab where the host offers one, else in place. A job page's Plan, Participants and breadcrumb moves stay local `navigate`s, which the tab follows. */
export function openJob(c: Console, row: Pick<JobRow, "id" | "source">) {
  const back = outerRoute(c.api) // BEFORE mutable host navigation
  c.closeMenu(); c.api.ui.dialog.clear()
  openInTab(c.api, ROUTES.job, { job: row.id, archive: row.source === "archive", returnRoute: back })
}

/** A coalesced archive/live reader. Live membership changes re-read archives without losing the filter. */
export function useJobs(c: Console) {
  const life = new AbortController(), [archived, setArchived] = createSignal<Read<Archived>>()
  const [archUpdate, setArchUpdate] = createSignal<Extract<Read<Archived>, { ok: false }>>()
  const live = new Coalesce(() => c.refreshJobs(life.signal), SETTLE_MS)
  const liveIds = () => c.goodJobs()?.value.jobs.map((j) => j.id).sort().join("\n")
  let archFor: string | undefined | null = null
  const arch: Coalesce = new Coalesce(async (): Promise<void> => {
    const readFor = untrack(liveIds), root = untrack(c.rootKey)
    const r = await c.flights.run(`isc:status-archived:${root}`, (s) => readArchived(atRoot(c, root), s), life.signal)
    if (!r) return
    if (untrack(c.rootKey) !== root) { arch.trigger(); return } // read from the old root: discarded, and the new root's read instead
    if (r.ok) archFor = readFor
    if (r.ok || !archived()?.ok) { setArchived(r); setArchUpdate(undefined) } else setArchUpdate(r)
    if (r.ok && untrack(liveIds) !== undefined && untrack(liveIds) !== readFor) arch.trigger()
  })
  onMount(() => {
    const cold = !untrack(c.goodJobs)
    fire(async () => { await c.refreshJobs(life.signal); if (cold) arch.trigger() })
    if (!cold) arch.trigger()
  })
  onRootChange(c, null, (e) => { if (e.file !== "plan") live.trigger() })
  // A new ISC root: the old root's archived list is not this one's.
  createEffect(on(c.rootKey, () => { setArchived(undefined); setArchUpdate(undefined); archFor = null; arch.trigger() }, { defer: true }))
  createEffect(() => {
    c.jobs(); const ids = liveIds()
    untrack(() => {
      const a = archived()
      if (a && (!a.ok || archUpdate())) return arch.trigger()
      if (ids !== undefined && archFor !== null && ids !== archFor) arch.trigger()
    })
  })
  onCleanup(() => { live.close(); arch.close(); life.abort() })
  return { archived, archUpdate }
}

export function JobsDialog(props: { c: Console }) {
  const { c } = props, { api } = c, theme = () => colors(api, "dialog"), dims = useTerminalDimensions()
  const { archived, archUpdate } = useJobs(c)
  const [query, setQuery] = createSignal(""), [selected, setSelected] = createSignal<string>()
  let input: InputRenderable | undefined, scroll: ScrollBoxRenderable | undefined
  // Host large width is 88; preserve core title/footer budgeting at the actual narrow width.
  const rows = createMemo(() => { const a = archived(); return jobOptions(c.goodJobs()?.value.jobs ?? [], a?.ok ? a.value.jobs : [], Math.max(1, Math.min(88, dims().width - 4) - 12)) })
  const filtered = createMemo(() => selectOptions(rows(), query()))
  const key = (r: (typeof rows extends () => (infer T)[] ? T : never)) => `${r.value.source}:${r.value.id}`
  createEffect(() => { const list = filtered(); if (!list.some((r) => key(r) === selected())) setSelected(list[0] ? key(list[0]) : undefined) })
  const index = () => Math.max(0, filtered().findIndex((r) => key(r) === selected()))
  const moveTo = (i: number) => {
    const list = filtered(), r = list[Math.max(0, Math.min(list.length - 1, i))]; if (!r) return
    setSelected(key(r))
    const row = scroll?.getChildren().find((el) => el.id === `job-${key(r)}`)
    if (!row || !scroll) return
    const top = row.y - scroll.viewport.y
    if (top < 0) scroll.scrollBy(top)
    else if (top + row.height > scroll.viewport.height) scroll.scrollBy(top + row.height - scroll.viewport.height)
  }
  const move = (n: number) => { const length = filtered().length; if (length) moveTo((index() + n + length) % length) }
  const pick = () => { const r = filtered()[index()]; if (r) openJob(c, r.value) }
  api.keymap.layer(() => ({ mode: "modal", commands: [
    { id: "dialog.select.prev", title: "Previous item", run: () => move(-1) },
    { id: "dialog.select.next", title: "Next item", run: () => move(1) },
    { id: "dialog.select.page_up", title: "Page up", run: () => move(-10) },
    { id: "dialog.select.page_down", title: "Page down", run: () => move(10) },
    { id: "dialog.select.home", title: "First item", run: () => moveTo(0) },
    { id: "dialog.select.end", title: "Last item", run: () => moveTo(filtered().length - 1) },
    { id: "dialog.select.submit", title: "Select item", run: pick },
  ] }))
  onMount(() => { if (input && !input.isDestroyed) input.focus() })
  const notices = () => jobsNotices(c.jobs(), archived(), archUpdate())
  // Native DialogSelect caps its actual rows, not a full-height empty viewport (OpenCode's dialog-select.tsx).
  const listHeight = createMemo(() => {
    const list = filtered()
    let rows = list.length
    for (let i = 0; i < list.length; i++) if (i === 0 || list[i - 1]!.category !== list[i]!.category) rows += i === 0 ? 1 : 2
    if (!list.length) rows++ // loading or no results
    if (notices().length) rows += 1 + notices().length
    return Math.max(1, Math.min(rows, Math.floor(dims().height / 2) - 6))
  })
  return <box flexDirection="column" paddingTop={1} paddingBottom={1} gap={1}>
    <box paddingLeft={4} paddingRight={4} flexDirection="row" justifyContent="space-between">
      <text fg={theme().text}><b>ISC Jobs</b></text><text fg={theme().textMuted} onMouseUp={() => api.ui.dialog.clear()}>esc</text>
    </box>
    <box paddingLeft={4} paddingRight={4}><input ref={(r: InputRenderable) => { input = r }} placeholder="Search" focusedTextColor={theme().text} focusedBackgroundColor={theme().background} cursorColor={theme().text} onInput={(v) => { setQuery(v); setSelected(undefined) }} /></box>
    <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} maxHeight={listHeight()} scrollbarOptions={{ visible: false }}>
      <For each={filtered()}>{(r, i) => <>
        <Show when={i() === 0 || filtered()[i() - 1]?.category !== r.category}><box paddingLeft={4} paddingTop={i() === 0 ? 0 : 1}><text fg={theme().accent}><b>{r.category}</b></text></box></Show>
        <box id={`job-${key(r)}`} flexDirection="row" paddingLeft={4} paddingRight={4} gap={1}
          backgroundColor={selected() === key(r) ? theme().selection : undefined}
          onMouseMove={() => setSelected(key(r))} onMouseUp={(e) => { if (e.button === 0) openJob(c, r.value) }}>
          <text fg={selected() === key(r) ? theme().selected : theme().text} flexGrow={1} wrapMode="none">{cutEnd(r.title, r.titleWidth)}</text>
          <text fg={selected() === key(r) ? theme().selected : theme().textMuted} flexShrink={0} wrapMode="none">{r.footer}</text>
        </box>
      </>}</For>
      <Show when={!c.goodJobs() && !c.jobs()}><text paddingLeft={4} fg={theme().textMuted}>{LOADING}</text></Show>
      <Show when={c.goodJobs() && !filtered().length}><text paddingLeft={4} fg={theme().textMuted}>No results found</text></Show>
      <Show when={notices().length}><box paddingLeft={4}><text fg={theme().accent}><b>Problems</b></text><For each={notices()}>{(l) => <text fg={theme().warning}>{l.text}</text>}</For></box></Show>
    </scrollbox>
  </box>
}
