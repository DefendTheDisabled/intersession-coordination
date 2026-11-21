/** @jsxImportSource @opentui/solid */
/** Accepted plan/participants presentation, with participant actions bound to the selected v2 service. */
import type { ScrollBoxRenderable } from "@opentui/core"
import { For, Show, type JSX } from "solid-js"
import type { JobView } from "../core/isc.ts"
import type { Read } from "../core/model.ts"
import { claimLine, participantTable } from "../core/present.ts"
import { baseMode } from "./host.ts"
import { claimRight, onRightClick } from "./context-menu.tsx"
import { showParticipantActions } from "./actions.tsx"
import { jobHeader, ReadState, useJobView } from "./job.tsx"
import { colors, nativeScroll, navigate, Page, RE_JOB, ROUTES, usePageWidth, type Console } from "./shared.tsx"
type View = { loaded: () => Extract<Read<JobView>, { ok: true }> | undefined; failed: () => Extract<Read<JobView>, { ok: false }> | undefined }
function JobLeaf(props: { c: Console; params?: Record<string, unknown>; leaf: "plan" | "participants"; children: (job: string, view: View) => JSX.Element }) {
  // Remounted for another job, the archive flag, or a new ISC root (rootKey): a page shows one root's files.
  return <Show when={`${String(props.params?.job)}:${props.params?.archive === true}:${props.c.rootKey()}`} keyed>{(_key) => <JobLeafForJob {...props} params={{ ...props.params }} />}</Show>
}
function JobLeafForJob(props: { c: Console; params?: Record<string, unknown>; leaf: "plan" | "participants"; children: (job: string, view: View) => JSX.Element }) {
  const job = props.params?.job, valid = typeof job === "string" && RE_JOB.test(job)
  const view = valid ? useJobView(props.c, job, props.params?.archive === true) : null
  return <Page api={props.c.api} label={`ISC ${props.leaf} page`} header={jobHeader(props.c, valid ? job : "?", props.params, view?.loaded, props.leaf)} up={() => navigate(props.c.api, ROUTES.job, props.params)}>
    {valid && view ? props.children(job, view) : <text fg={colors(props.c.api).error}>Job not found</text>}
  </Page>
}
function Scrolled(props: { c: Console; head: JSX.Element; children: JSX.Element }) {
  const api = props.c.api; let scroll: ScrollBoxRenderable | undefined
  const by = (n: number | "page" | "-page") => { if (scroll) scroll.scrollBy(n === "page" ? scroll.viewport.height : n === "-page" ? -scroll.viewport.height : n) }
  api.keymap.layer(() => ({ enabled: () => baseMode(api), commands: [
    { id: "session.page.up", title: "Page up", run: () => by("-page") }, { id: "session.page.down", title: "Page down", run: () => by("page") },
    { bind: "up", title: "Line up", run: () => by(-1) }, { bind: "down", title: "Line down", run: () => by(1) },
  ] }))
  return <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={3} paddingRight={1}>{props.head}<scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} flexGrow={1} minHeight={0} scrollAcceleration={nativeScroll()}>{props.children}</scrollbox></box>
}
export function PlanRoute(props: { c: Console; params?: Record<string, unknown> }) {
  return <JobLeaf c={props.c} params={props.params} leaf="plan">{(_job, view) => <PlanPage c={props.c} view={view} />}</JobLeaf>
}
function PlanPage(props: { c: Console; view: View }) {
  const theme = () => colors(props.c.api), { loaded, failed } = props.view, v = () => loaded()?.value
  return <Scrolled c={props.c} head={<box flexDirection="column" flexShrink={0}><ReadState c={props.c} loaded={loaded} failed={failed} /><Show when={v() && claimLine(v()!.plan)}>{(line) => <text fg={theme().warning}>{line()}</text>}</Show></box>}>
    <Show when={v()}>{(view) => <text fg={theme().text}>{view().plan.length ? view().plan : "The plan is empty"}</text>}</Show>
  </Scrolled>
}
export function ParticipantsRoute(props: { c: Console; params?: Record<string, unknown> }) {
  return <JobLeaf c={props.c} params={props.params} leaf="participants">{(job, view) => <ParticipantsPage c={props.c} job={job} params={props.params} view={view} />}</JobLeaf>
}
function ParticipantsPage(props: { c: Console; job: string; params?: Record<string, unknown>; view: View }) {
  const theme = () => colors(props.c.api), { loaded, failed } = props.view, v = () => loaded()?.value, width = usePageWidth()
  const table = () => v() ? participantTable(v()!.participants, width() - 9) : null
  return <Scrolled c={props.c} head={<box flexDirection="column" flexShrink={0}><ReadState c={props.c} loaded={loaded} failed={failed} /><Show when={table()}>{(t) => <text fg={theme().textMuted} wrapMode="none">{t().header}</text>}</Show></box>}>
    <Show when={v()}>{(view) => <box flexDirection="column"><For each={table()?.rows ?? []}>{(row, i) => <text fg={theme().text} wrapMode="none" onMouseDown={claimRight(props.c)} onMouseUp={onRightClick(props.c, (at) => { const by = table()?.ids[i()]; if (by) showParticipantActions(props.c, props.job, by, view(), props.params, at) })}>{row}</text>}</For><Show when={!view().participants.length}><text fg={theme().textMuted}>No participants</text></Show></box>}</Show>
  </Scrolled>
}
