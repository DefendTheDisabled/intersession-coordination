/** @jsxImportSource @opentui/solid */
/** Job/channel and console-owned input. */
// The message box and its `@` list are adapted from OpenCode's packages/tui/src/component/prompt/index.tsx and autocomplete.tsx; see THIRD_PARTY_NOTICES.
import { SyntaxStyle, type BoxRenderable, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { join } from "node:path"
import { createComputed, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { CHECK_MS, Coalesce, jobMarkOf, sinceRead, type JobMark } from "../core/flight.ts"
import { postAsUser, readView, type JobView } from "../core/isc.ts"
import { matchMentions, type Mention } from "../core/mention.ts"
import { offsets } from "./mention.ts"
import { channelItems, firstWindow, foldBody, isMarker, isQueueJob, LATEST_WINDOW, markerLine, mentionParts, messageHeader, newerWindow, olderWindow, USER, windowBounds, windowed, type ChannelWindow, type IscEvent, type Read } from "../core/model.ts"
import { counterLine, LOADING, newBelowLine, notUpdatedLine, oneToast, participantsText, planLine, postToasts, QUEUE_PAGE_LINE, readOnlyLine } from "../core/present.ts"
import { POST } from "../core/run.ts"
import { baseMode } from "./host.ts"
import { jobCrumbs, upToJobs } from "./jobs.tsx"
import { claimRight, onRightClick, showCursorMenu } from "./context-menu.tsx"
import { chooseParticipant, openPlan, showParticipantActions } from "./actions.tsx"
import { atRoot, clicked, colors, EMPTY_BORDER, fire, JobId, jobDir, keyText, Lines, nativeScroll, navigate, onRootChange, Page, PLACE, RE_JOB, ROUTES, showToast, SPLIT_BORDER, type Console, type Draft, type HeaderSpec } from "./shared.tsx"

export function JobRoute(props: { c: Console; params?: Record<string, unknown> }) {
  // The acf-opencode host reconciles data in place on same-name navigation. Key by the values we read, not the data object.
  // The copy is no snapshot: Solid compiles a dynamic prop to a getter, so it is re-made from the CURRENT data on every read. Core hands the page the route's
  // reconciled store proxy, so a return-route-only change reaches it without a remount. tests/v2-tabs.test.ts runs these wrappers behind the host's own PluginRoute.
  // Remounted for another job, the archive flag, or a new ISC root (rootKey): a page shows one root's files.
  return <Show when={`${String(props.params?.job)}:${props.params?.archive === true}:${props.c.rootKey()}`} keyed>{(_key) => <JobRouteForJob c={props.c} params={{ ...props.params }} />}</Show>
}
function JobRouteForJob(props: { c: Console; params?: Record<string, unknown> }) {
  const job = props.params?.job, valid = typeof job === "string" && RE_JOB.test(job)
  const view = valid ? useJobView(props.c, job, props.params?.archive === true) : null
  return <Page api={props.c.api} label="ISC job page" header={jobHeader(props.c, valid ? job : "?", props.params, view?.loaded)} up={() => upToJobs(props.c, props.params)}>
    {valid && view ? <JobPage c={props.c} job={job} archive={props.params?.archive === true} params={props.params} loaded={view.loaded} failed={view.failed} />
      : <text fg={colors(props.c.api).error}>Job not found</text>}
  </Page>
}
export function jobHeader(c: Console, job: string, params: Record<string, unknown> | undefined, loaded?: () => { value: JobView } | undefined, leaf?: "plan" | "participants"): HeaderSpec {
  const v = () => loaded?.()?.value, changed = () => v() ? planLine(v()!.planChanged) : null
  return { crumbs: jobCrumbs(c, job, params, leaf),
    info: () => !v() || !leaf ? null : leaf === "participants" ? participantsText(v()!.participants.length) : changed(),
    actions: () => [
      ...(leaf !== "plan" ? [{ label: "Plan", ...(changed() ? { detail: `· ${changed()}` } : {}), run: () => navigate(c.api, ROUTES.plan, params) }] : []),
      ...(leaf !== "participants" ? [{ label: "Participants", ...(v() ? { detail: `(${v()!.participants.length})` } : {}), run: () => navigate(c.api, ROUTES.participants, params) }] : []),
    ],
  }
}
export function useJobView(c: Console, job: string, archive: boolean) {
  const life = new AbortController(), [loaded, setLoaded] = createSignal<Extract<Read<JobView>, { ok: true }>>()
  const [failed, setFailed] = createSignal<Extract<Read<JobView>, { ok: false }>>()
  let known = new Map<number, IscEvent>(), retry: ReturnType<typeof setTimeout> | undefined, seen: JobMark | undefined
  // This view reads the root it was mounted under (the page remounts on a new one); a reply from another root is never shown.
  const root = untrack(c.rootKey)
  const markNow = () => jobMarkOf(join(jobDir(c, job), "events.jsonl"), join(jobDir(c, job), "plan.md"))
  const reread = new Coalesce(async () => {
    if (!archive) seen = await markNow()
    const r = await c.flights.run(`isc:view:${root}:${job}:${archive}`, (s) => readView(atRoot(c, root), job, archive, s), life.signal)
    if (!r || untrack(c.rootKey) !== root) return
    if (!r.ok) { setFailed(r); retry ??= setTimeout(() => { retry = undefined; reread.trigger() }, 10_000); return }
    r.value.events = r.value.events.map((e) => known.get(e.seq) ?? e)
    known = new Map(r.value.events.map((e) => [e.seq, e]))
    setFailed(undefined); setLoaded(r)
  })
  if (!archive) {
    const changed = sinceRead(markNow, () => seen, () => reread.busy, () => reread.trigger())
    onRootChange(c, job, (e) => e.file === "folder" ? fire(changed) : reread.trigger())
    const timer = setInterval(() => fire(changed), CHECK_MS); onCleanup(() => clearInterval(timer))
  }
  onMount(() => reread.trigger())
  onCleanup(() => { reread.close(); life.abort(); if (retry) clearTimeout(retry) })
  return { loaded, failed }
}
export function ReadState(props: { c: Console; loaded: () => { at: number } | undefined; failed: () => Extract<Read<unknown>, { ok: false }> | undefined }) {
  return <><Show when={!props.loaded() && !props.failed()}><text fg={colors(props.c.api).textMuted}>{LOADING}</text></Show>
    <Show when={props.failed()}><Lines api={props.c.api} lines={[props.loaded() ? notUpdatedLine(props.loaded()!.at) : { tone: "warning", text: "Failed to load job" }]} /></Show></>
}
type Loaded = () => Extract<Read<JobView>, { ok: true }> | undefined
type Failed = () => Extract<Read<JobView>, { ok: false }> | undefined
function JobPage(props: { c: Console; job: string; archive: boolean; params?: Record<string, unknown>; loaded: Loaded; failed: Failed }) {
  const { c } = props, { api } = c, theme = () => colors(api), { loaded, failed } = props
  const positionKey = `${props.job}:${props.archive}`, saved = c.positions.get(positionKey), root = untrack(c.rootKey)
  const [win, setWin] = createSignal<ChannelWindow>(saved?.win ?? LATEST_WINDOW)
  const [shownAll, setShownAll] = createSignal(saved?.shownAll ?? new Set<number>()), [newBelow, setNewBelow] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined, seenSeq = saved?.seenSeq ?? 0, shifting = false, disposed = false
  let nav = 0, going: "first" | "latest" | null = null
  const items = createMemo(() => channelItems(loaded()?.value.events ?? [])), ch = createMemo(() => windowed(items(), win()))
  const firstSeq = createMemo(() => { const c = items(), i = c.at[0]; return i === undefined ? 0 : c.items[i]!.seq })
  const lastSeq = createMemo(() => { const c = items(), i = c.at.at(-1); return i === undefined ? 0 : c.items[i]!.seq })
  const v = () => loaded()?.value, queue = isQueueJob(props.job)
  const readOnly = () => v() ? readOnlyLine(v()!.source, v()!.job.status) : null
  const open = () => !!v() && !readOnly() && !queue, total = () => items().at.length
  const atBottom = () => !scroll || scroll.scrollTop + scroll.viewport.height >= scroll.scrollHeight - 1
  const following = () => ch().atEnd && atBottom()
  const arrived = () => { const c = items(); let k = 0; for (let j = c.at.length - 1; j >= 0 && c.items[c.at[j]!]!.seq > seenSeq; j--) k++; return k }
  const lastShownSeq = () => { const s = ch().shown; for (let i = s.length - 1; i >= 0; i--) if (s[i]!.kind === "message") return s[i]!.seq; return 0 }
  const settleSeen = () => {
    if (shifting || going) return
    if (following()) { seenSeq = Math.max(seenSeq, lastShownSeq()); setNewBelow(0) } else setNewBelow(arrived())
  }
  createEffect(() => { const last = lastSeq(); ch(); if (!seenSeq) { seenSeq = last; return }; settleSeen() })
  createComputed(on(items, (now, before) => {
    const w = win()
    if (!before || going === "latest" || w.kind !== "latest" || now.at.length === before.at.length || atBottom()) return
    const b = windowBounds(w, before.at.length); setWin({ kind: "range", start: b.start, end: b.end })
  }))
  const resume = () => {
    const w = win(); if (w.kind !== "range" || !atBottom()) return
    const b = windowBounds(w, total()); if (b.atEnd) setWin({ kind: "latest", count: b.end - b.start })
  }
  const afterLayout = (ready: () => boolean, act: () => void, tries = 0) => {
    const raf = (globalThis as { requestAnimationFrame?: (f: () => void) => void }).requestAnimationFrame ?? ((f: () => void) => setTimeout(f, 16))
    queueMicrotask(() => raf(() => { if (!disposed) ready() || tries >= 20 ? act() : afterLayout(ready, act, tries + 1) }))
  }
  const anchor = () => {
    if (!scroll) return undefined
    const top = scroll.viewport.y, base = scroll.content.y
    const child = scroll.getChildren().find((k) => k.id?.startsWith("msg-") && k.y + k.height > top)
    return child ? { id: child.id, at: child.y - base } : undefined
  }
  const shift = (next: (w: ChannelWindow, total: number) => ChannelWindow): boolean => {
    const w = win(), moved = next(w, total()); if (!scroll || shifting || going || moved === w) return false
    const n: ChannelWindow = moved.kind === "latest" ? (({ start, end }) => ({ kind: "range" as const, start, end }))(windowBounds(moved, total())) : moved
    shifting = true
    const token = nav, a = anchor(), top = scroll.scrollTop, height = scroll.scrollHeight
    const at = () => { const k = a && scroll?.getChildren().find((x) => x.id === a.id); return k && scroll ? k.y - scroll.content.y : undefined }
    setWin(n)
    afterLayout(() => !!scroll && !!((a && at() !== undefined && at() !== a.at) || scroll.scrollHeight !== height), () => {
      shifting = false; if (token !== nav) return settleSeen()
      const now = at(); if (scroll && a && now !== undefined) scroll.scrollTop = top + now - a.at
      resume(); settleSeen()
    }); return true
  }
  const edges = () => {
    if (!scroll || going) return
    const moved = scroll.scrollTop <= 1 && ch().earlier > 0 ? shift(olderWindow)
      : !ch().atEnd && scroll.scrollHeight - scroll.scrollTop - scroll.viewport.height <= 1 ? shift(newerWindow) : false
    if (!moved) { resume(); settleSeen() }
  }
  const first = () => {
    const token = ++nav, n = firstWindow(win(), total())
    if (n === win()) { going = null; scroll?.scrollTo(0); settleSeen(); return }
    going = "first"; setWin(n)
    afterLayout(() => !!scroll && windowBounds(win(), total()).start === 0, () => { if (token !== nav) return; going = null; scroll?.scrollTo(0); settleSeen() })
  }
  const latest = () => {
    const token = ++nav, done = () => {
      if (token !== nav) return
      going = null; const w = win(), b = windowBounds(w, total())
      if (w.kind === "range" && b.atEnd) setWin({ kind: "latest", count: b.end - b.start })
      scroll?.scrollTo(scroll.scrollHeight); seenSeq = Math.max(seenSeq, lastShownSeq()); setNewBelow(arrived())
    }
    if (windowBounds(win(), total()).atEnd) return done()
    going = "latest"; const height = scroll?.scrollHeight ?? 0; setWin(LATEST_WINDOW)
    afterLayout(() => !!scroll && scroll.scrollHeight !== height, done)
  }
  const scrollBy = (rows: number | "page" | "-page" | "half" | "-half") => {
    if (!scroll) return
    const h = scroll.viewport.height
    scroll.scrollBy(rows === "page" ? h : rows === "-page" ? -h : rows === "half" ? Math.ceil(h / 2) : rows === "-half" ? -Math.ceil(h / 2) : rows)
    setTimeout(() => { if (!disposed) edges() }, 0)
  }
  const toggle = (seq: number) => setShownAll((s) => new Set(s).add(seq))
  api.keymap.layer(() => ({ enabled: () => baseMode(api), commands: [
    { id: "session.first", title: "First message", run: first }, { id: "session.last", title: "Latest message", run: latest },
    { id: "session.page.up", title: "Page up", run: () => scrollBy("-page") }, { id: "session.page.down", title: "Page down", run: () => scrollBy("page") },
    { id: "session.half.page.up", title: "Half page up", run: () => scrollBy("-half") }, { id: "session.half.page.down", title: "Half page down", run: () => scrollBy("half") },
    { id: "session.line.up", title: "Line up", run: () => scrollBy(-1) }, { id: "session.line.down", title: "Line down", run: () => scrollBy(1) },
  ] }))
  api.keymap.layer(() => ({ mode: "global", commands: [
    { id: "acf.console.job.plan", title: "Plan", group: "ISC", palette: true, run: () => navigate(api, ROUTES.plan, props.params) },
    { id: "acf.console.job.participants", title: "Participants", group: "ISC", palette: true, run: () => navigate(api, ROUTES.participants, props.params) },
    { id: "acf.console.job.participant-actions", title: "Participant actions", group: "ISC", palette: true, run: () => { const view = v(); if (view) chooseParticipant(c, props.job, view, props.params) } },
    ...(!props.archive ? [{ id: "acf.console.job.open-plan", title: "Open plan in default app", group: "ISC", palette: true as const, run: () => openPlan(c, props.job) }] : []),
  ] }))
  api.keymap.layer(() => ({ enabled: () => baseMode(api) && !!v() && !open(), commands: [
    { bind: "up", title: "Line up", run: () => scrollBy(-1) }, { bind: "down", title: "Line down", run: () => scrollBy(1) },
  ] }))
  let restored = false
  createEffect(() => {
    if (!saved || !v() || restored) return
    restored = true
    afterLayout(() => !!scroll && scroll.scrollHeight > 0, () => { if (scroll) scroll.scrollTop = saved.top })
  })
  // Kept for this root only: a page torn down by a new root does not put its old position back.
  onCleanup(() => { disposed = true; nav++; if (untrack(c.rootKey) === root) c.positions.set(positionKey, { win: win(), top: scroll?.scrollTop ?? saved?.top ?? 0, shownAll: shownAll(), seenSeq }) })
  // Non-author right clicks retain the accepted local page navigation menu.
  const menu = onRightClick(c, (at) => showCursorMenu(c, at, [{ id: "plan", title: "Plan" }, { id: "participants", title: "Participants" }], (id) => navigate(api, id === "plan" ? ROUTES.plan : ROUTES.participants, props.params)))
  const Head = (p: { h: ReturnType<typeof messageHeader>; author: boolean; by?: string }) => <box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
    <text fg={theme().textMuted} wrapMode="word">{`${p.h.seq} ${p.h.time}`}</text>
    <Show when={p.author}><text fg={theme().secondary} wrapMode="word" onMouseDown={claimRight(c)} onMouseUp={onRightClick(c, (at) => { const view = v(); if (p.by && view) showParticipantActions(c, props.job, p.by, view, props.params, at) })}>{p.h.author}</text></Show>
    <Show when={p.h.tag || p.h.group}><text fg={theme().accent} wrapMode="word">{p.h.tag ?? ""}<Show when={p.h.group}><span style={{ fg: theme().textMuted }}>{`${p.h.tag ? " " : ""}${p.h.group}`}</span></Show></text></Show>
    <For each={p.h.to}>{(a) => <text fg={theme().textMuted} wrapMode="word">{a}</text>}</For>
  </box>
  const Body = (p: { text: string; e: IscEvent }) => {
    const parts = createMemo(() => mentionParts(p.text, [...(p.e.to ?? []), ...(v()?.participants ?? []).map((x) => x.by)]))
    return <text fg={theme().text}><For each={parts()}>{(s) => s.mention ? <span style={{ fg: theme().secondary, bold: true }}>{s.text}</span> : s.text}</For></text>
  }
  const Message = (p: { e: IscEvent; lead: boolean }) => {
    const h = createMemo(() => messageHeader(p.e, p.e.seq === firstSeq())), body = createMemo(() => foldBody(p.e.body ?? "", shownAll().has(p.e.seq)))
    const more = () => <Show when={body().more}><text fg={theme().primary} onMouseUp={clicked(api, () => toggle(p.e.seq))}>{body().more}</text></Show>
    if (p.e.by === USER) return <box id={`msg-${p.e.seq}`} flexShrink={0} marginTop={p.lead ? 0 : 1} border={["left"]} borderColor={theme()[PLACE]} customBorderChars={SPLIT_BORDER}>
      <box paddingTop={1} paddingBottom={1} paddingLeft={2} backgroundColor={theme().backgroundPanel} flexShrink={0}>
        <Show when={p.e.subject}><text fg={theme().text}><b>{p.e.subject}</b></text></Show><Body text={body().text} e={p.e} />{more()}<Head h={h()} author={false} />
      </box></box>
    return <box id={`msg-${p.e.seq}`} flexDirection="column" paddingTop={p.lead ? 0 : 1} paddingLeft={3} flexShrink={0} onMouseDown={claimRight(c)} onMouseUp={menu}>
      <Head h={h()} author={true} by={p.e.by} /><Show when={p.e.subject}><text fg={theme().text}><b>{p.e.subject}</b></text></Show>
      <Show when={p.e.body}><box paddingLeft={4}><Body text={body().text} e={p.e} /></box></Show><Show when={body().more}><box paddingLeft={4}>{more()}</box></Show>
    </box>
  }
  return <box flexDirection="column" flexGrow={1} minHeight={0}>
    <ReadState c={c} loaded={loaded} failed={failed} /><Show when={v()}>{(view) => <box flexDirection="column" flexGrow={1} minHeight={0}>
      <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} flexGrow={1} minHeight={0} stickyScroll={ch().atEnd} stickyStart="bottom" viewportCulling scrollAcceleration={nativeScroll()} onMouseScroll={() => setTimeout(() => { if (!disposed) edges() }, 0)}>
        <For each={ch().shown}>{(e, i) => isMarker(e) ? <box paddingTop={i() === 0 ? 0 : 1} paddingLeft={3} flexShrink={0}><text fg={theme().textMuted}>{markerLine(e)}</text></box> : <Message e={e} lead={i() === 0} />}</For>
        <Show when={!ch().shown.length}><text fg={theme().textMuted} paddingLeft={3}>No messages yet.</text></Show>
      </scrollbox>
      <Show when={newBelow() > 0}><text fg={theme().primary} flexShrink={0} onMouseUp={clicked(api, latest)}>{newBelowLine(newBelow())}</text></Show>
      <Show when={open()} fallback={<box flexDirection="column" flexShrink={0} paddingTop={1}><Show when={queue} fallback={<Show when={readOnly()}>{(l) => <text fg={theme().textMuted}>{l()}</text>}</Show>}><text fg={theme().textMuted}>{QUEUE_PAGE_LINE}</text></Show></box>}>
        <box flexShrink={0} paddingTop={1}><MessageBox c={c} job={props.job} view={view} /></box>
      </Show>
    </box>}</Show>
  </box>
}

/** Cache by actual colors, not a theme name; every mounted input tracks native theme changes. */
function mentionStyle(c: Console): SyntaxStyle {
  const t = colors(c.api), key = [t.text, t.secondary].flatMap((v) => [v.r, v.g, v.b, v.a]).join(":")
  let s = c.styles.get(key)
  if (!s) { s = SyntaxStyle.fromTheme([{ scope: ["default"], style: { foreground: t.text } }, { scope: ["extmark.agent"], style: { foreground: t.secondary, bold: true } }], c.api.renderer.nativeScene); c.styles.set(key, s) }
  return s
}
function MessageBox(props: { c: Console; job: string; view: () => JobView }) {
  const { c } = props, { api } = c, theme = () => colors(api), dims = useTerminalDimensions()
  const { addressing, charAt, offsetWidth } = offsets(api.renderer.widthMethod)
  const draft = (): Draft => { let d = c.drafts.get(props.job); if (!d) c.drafts.set(props.job, d = { text: "", mentions: [], sending: false }); return d }
  const [text, setText] = createSignal(draft().text), tick = () => { c.draftsChanged(); return draft() }
  let input: TextareaRenderable | undefined, box: BoxRenderable | undefined, mentionType = 0, wakeType = 0
  const style = createMemo(() => mentionStyle(c)), styleId = () => style().getStyleId("extmark.agent") ?? undefined
  const [auto, setAuto] = createSignal<{ visible: () => boolean; onInput: () => void }>()
  const named = (m: { start: number; end: number }): string | null => {
    const t = input?.getTextRange(m.start, m.end) ?? ""
    return t.startsWith("@") && props.view().participants.some((p) => p.by === t.slice(1) && p.by !== USER) ? t.slice(1) : null
  }
  const marks = (type: number) => input ? input.extmarks.getAll().filter((m) => m.typeId === type) : []
  const mentions = (): Mention[] => marks(mentionType).flatMap((m) => { const who = named(m); return who ? [{ start: m.start, end: m.end, identity: who }] : [] })
  const sync = () => {
    if (!input) return
    for (const m of marks(mentionType)) if (!named(m)) input.extmarks.delete(m.id)
    for (const m of marks(wakeType)) input.extmarks.delete(m.id)
    for (const w of addressing(input.plainText, mentions()).wakes) input.extmarks.create({ start: w.start, end: w.end, styleId: styleId(), typeId: wakeType })
    const d = draft(); d.text = input.plainText; d.mentions = mentions(); setText(d.text)
  }
  const insertMention = (who: string, at: number) => {
    if (!input) return
    const cur = input.cursorOffset, needsSpace = charAt(input.plainText, cur) !== " "
    input.cursorOffset = at; const start = input.logicalCursor
    input.cursorOffset = cur; const end = input.logicalCursor
    input.deleteRange(start.row, start.col, end.row, end.col); input.insertText(`@${who}${needsSpace ? " " : ""}`)
    input.extmarks.create({ start: at, end: at + offsetWidth(`@${who}`), virtual: true, styleId: styleId(), typeId: mentionType }); sync()
  }
  const restore = (d: Draft) => { if (!input) return; input.extmarks.clear(); input.setText(d.text); for (const m of d.mentions) input.extmarks.create({ start: m.start, end: m.end, virtual: true, styleId: styleId(), typeId: mentionType }); sync() }
  const clear = () => { if (input) { input.extmarks.clear(); input.clear(); sync() } }
  // The box posts to the root it was mounted under. Enter's send is deferred, so it may run after this box was torn
  // down for a new root: then it sends nothing, and the runner refuses the old root's post too.
  const root = untrack(c.rootKey)
  let disposed = false
  onCleanup(() => { disposed = true })
  const send = () => {
    if (disposed || untrack(c.rootKey) !== root || !input || auto()?.visible()) return
    sync(); const d = draft(), body = input.plainText
    if (!body.trim() || d.sending) return
    const { to, wake } = addressing(body, mentions())
    if (to.length > POST.maxTo) { showToast(api, { variant: "error", message: `Not sent: more than ${POST.maxTo} mentions` }); return }
    const token = {}; d.sending = token
    const release = () => { if (d.sending === token) d.sending = false }
    fire(async () => {
      const r = await postAsUser(c.runner, props.job, body, to, { wake, expect: { root },
        onSent: () => { release(); if (d.text === body) { d.text = ""; d.mentions = []; d.clearIfShowing = body; c.touchDrafts() } },
      }); release(); const t = oneToast(postToasts(r)); if (t) showToast(api, t)
    })
  }
  createEffect(() => { const d = tick(); if (d.clearIfShowing === undefined || !input) return; if (input.plainText === d.clearIfShowing) clear(); d.clearIfShowing = undefined })
  onMount(() => {
    if (!input) return
    mentionType = input.extmarks.registerType("console-mention"); wakeType = input.extmarks.registerType("console-wake")
    const d = draft(); d.clearIfShowing = undefined
    if (d.text) { restore(d); input.gotoBufferEnd() }
    input.focus()
    const address = { job: props.job, insert: (by: string) => { input?.focus(); insertMention(by, input?.cursorOffset ?? 0) } }; c.address = address
    onCleanup(() => { if (c.address === address) c.address = undefined })
  })
  // The native dialog owns blur/restore. Do not watch private dialog-stack state or steal its focus.
  api.keymap.layer(() => ({ target: () => input, enabled: () => text() !== "", commands: [{ id: "prompt.clear", title: "Clear the message", run: clear }] }))
  createEffect(() => { if (input) input.traits = { ...input.traits, capture: auto()?.visible() ? ["escape", "navigate", "submit", "tab"] : ["tab"] } })
  return <>
    <box ref={(r: BoxRenderable) => { box = r }} width="100%">
      <box width="100%" border={["left"]} borderColor={theme()[PLACE]} customBorderChars={{ ...SPLIT_BORDER, bottomLeft: "╹" }}>
        <box paddingLeft={2} paddingRight={2} paddingTop={1} flexShrink={0} backgroundColor={theme().backgroundElement} flexGrow={1} width="100%">
          <textarea ref={(r: TextareaRenderable) => { input = r }} width="100%" textColor={theme().text} focusedTextColor={theme().text} minHeight={1} maxHeight={Math.max(6, Math.floor(dims().height / 3))}
            focusedBackgroundColor={theme().backgroundElement} cursorColor={theme().text} syntaxStyle={style()}
            onContentChange={() => { sync(); auto()?.onInput() }} onMouseDown={(e) => e.target?.focus?.()}
            onSubmit={() => setTimeout(() => setTimeout(send, 0), 0)} />
          <box flexDirection="row" flexShrink={0} paddingTop={1} gap={1} justifyContent="space-between">
            <box flexDirection="row" columnGap={1} flexShrink={1} minWidth={0}><text fg={theme()[PLACE]} wrapMode="none" flexShrink={0}>ISC</text><text fg={theme().textMuted} wrapMode="none" flexShrink={0}>·</text><JobId api={api} id={props.job} /></box>
            <Show when={counterLine(text().length)}>{(l) => <text fg={l().tone === "warning" ? theme().warning : theme().textMuted} flexShrink={0}>{l().text}</text>}</Show>
          </box>
        </box>
      </box>
      <box height={1} border={["left"]} borderColor={theme()[PLACE]} customBorderChars={{ ...EMPTY_BORDER, vertical: theme().backgroundElement.a !== 0 ? "╹" : " " }}>
        <box height={1} border={["bottom"]} borderColor={theme().backgroundElement} customBorderChars={{ ...EMPTY_BORDER, horizontal: theme().backgroundElement.a !== 0 ? "▀" : " " }} />
      </box>
      <box width="100%" flexDirection="row" justifyContent="flex-end"><text fg={theme().text}>{keyText(api, "command.palette.show", "ctrl+p")} <span style={{ fg: theme().textMuted }}>commands</span></text></box>
    </box>
    <Mentions c={c} view={props.view} anchor={() => box} input={() => input} insert={insertMention} ref={setAuto} />
  </>
}
function Mentions(props: { c: Console; view: () => JobView; anchor: () => BoxRenderable | undefined; input: () => TextareaRenderable | undefined; insert: (identity: string, at: number) => void; ref: (r: { visible: () => boolean; onInput: () => void }) => void }) {
  const api = props.c.api, theme = () => colors(api, "dialog"), dims = useTerminalDimensions()
  const { mentionTrigger } = offsets(api.renderer.widthMethod)
  const [visible, setVisible] = createSignal(false), [at, setAt] = createSignal(0), [query, setQuery] = createSignal("")
  const [selected, setSelected] = createSignal(0), [mouse, setMouse] = createSignal(false), [tick, setTick] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined
  const candidates = createMemo(() => [...props.view().participants].filter((p) => p.by !== USER).sort((a, b) => (b.lastRecordTs ?? "").localeCompare(a.lastRecordTs ?? "") || a.by.localeCompare(b.by)).map((p) => ({ identity: p.by })))
  const options = createMemo(() => matchMentions(query(), candidates())), hide = () => setVisible(false)
  const onInput = () => {
    const input = props.input(); if (!input) return
    const value = input.plainText, cur = input.cursorOffset
    if (visible()) { if (cur <= at() || /\s/.test(input.getTextRange(at(), cur))) return hide(); setQuery(input.getTextRange(at() + 1, cur)); setSelected(0); setMouse(false); return }
    if (!cur) return
    const idx = mentionTrigger(value, cur); if (idx === undefined) return
    setAt(idx); setQuery(input.getTextRange(idx + 1, cur)); setSelected(0); setVisible(true)
  }
  props.ref({ visible, onInput })
  const moveTo = (i: number) => { setSelected(i); if (!scroll) return; const bottom = scroll.scrollTop + Math.min(height(), options().length); if (i < scroll.scrollTop) scroll.scrollBy(i - scroll.scrollTop); else if (i + 1 > bottom) scroll.scrollBy(i + 1 - bottom) }
  const move = (d: 1 | -1) => { const n = options().length; if (n) { setMouse(false); moveTo((selected() + d + n) % n) } }
  const pick = () => { const o = options()[selected()]; if (o) { hide(); props.insert(o.identity, at()) } }
  createEffect(() => {
    if (!visible()) return
    const pop = api.keymap.mode.push("autocomplete"); onCleanup(pop)
    api.keymap.layer(() => ({ mode: "autocomplete", target: props.input, commands: [
      { id: "prompt.autocomplete.prev", title: "Previous mention", run: () => move(-1) }, { id: "prompt.autocomplete.next", title: "Next mention", run: () => move(1) },
      { id: "prompt.autocomplete.hide", title: "Hide mentions", run: hide }, { id: "prompt.autocomplete.select", title: "Pick mention", run: pick }, { id: "prompt.autocomplete.complete", title: "Pick mention", run: pick },
    ] }))
    let last = ""
    const poll = setInterval(() => { const a = props.anchor(), k = a ? `${a.x}:${a.y}:${a.width}` : ""; if (k !== last) { last = k; setTick((t) => t + 1) } }, 50)
    onCleanup(() => clearInterval(poll))
  })
  const position = createMemo(() => { tick(); dims(); const a = props.anchor(); return !visible() || !a ? { x: 0, y: 0, width: 0 } : { x: a.x - (a.parent?.x ?? 0), y: a.y - (a.parent?.y ?? 0), width: a.width } })
  const height = createMemo(() => { tick(); return Math.min(10, options().length || 1, Math.max(1, props.anchor()?.y ?? 1)) })
  return <box visible={visible()} position="absolute" top={position().y - height()} left={position().x} width={position().width} zIndex={100} border={["left", "right"]} customBorderChars={SPLIT_BORDER} borderColor={theme().border}>
    <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} backgroundColor={theme().backgroundMenu} height={height()} scrollbarOptions={{ visible: false }}>
      <For each={options()} fallback={<box paddingLeft={1} paddingRight={1}><text fg={theme().textMuted}>No matching items</text></box>}>{(o, i) =>
        <box paddingLeft={1} paddingRight={1} backgroundColor={i() === selected() ? theme().selection : undefined} flexDirection="row" onMouseMove={() => setMouse(true)} onMouseOver={() => { if (mouse()) moveTo(i()) }} onMouseDown={() => { setMouse(true); moveTo(i()) }} onMouseUp={pick}>
          <text fg={i() === selected() ? theme().selected : theme().text} flexShrink={0}>@{o.identity}</text>
        </box>
      }</For>
    </scrollbox>
  </box>
}
