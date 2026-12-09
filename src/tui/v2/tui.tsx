/** @jsxImportSource @opentui/solid */
/**
 * ISC's coordination console: the window part of ISC's package, loaded by every window whose service lists ISC.
 * Enabled strips supply membership; guarded user actions target only this window's service. It acts only on the
 * user's own input in this window: no tool, command or event handler here lets an agent run its actions.
 */
import { createClipboard, createHostClipboard, createRendererClipboardAdapter } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { createRoot, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { setClockSource } from "../core/model.ts"
import { sidebarJobs, sidebarNote, sidebarTime } from "../core/present.ts"
import { ID, USER_ACTIVITY, USER_TASKS, clockSetting, ownStream, userActivityOffered, userTasksOffered, type SessionPage } from "./host.ts"
import { CursorMenuHost, claimRight, onRightClick, showCursorMenu } from "./context-menu.tsx"
import { JobRoute } from "./job.tsx"
import { openJob, showJobs } from "./jobs.tsx"
import { ParticipantsRoute, PlanRoute } from "./plan.tsx"
import { OpenRoute, SessionRoute, openSessionsPage } from "./open.tsx"
import { rebind } from "./presence.ts"
import { clicked, colors, createConsole, fire, Guard, JobId, Lines, noRoot, onRootChange, ROUTES, type Console } from "./shared.tsx"
function Sidebar(props: { c: Console }) {
  const { c } = props, { api } = c, theme = () => colors(api), life = new AbortController()
  let last = 0, pending: ReturnType<typeof setTimeout> | undefined
  const refresh = () => { last = Date.now(); fire(() => c.refreshJobs(life.signal)) }
  const soon = () => { if (!pending) pending = setTimeout(() => { pending = undefined; refresh() }, Math.max(0, last + 10_000 - Date.now())) }
  onMount(() => { refresh(); const timer = setInterval(refresh, 60_000); onCleanup(() => clearInterval(timer)) })
  onRootChange(c, null, (e) => { if (e.file !== "plan") soon() })
  onCleanup(() => { life.abort(); if (pending) clearTimeout(pending) })
  const recent = createMemo(() => c.goodJobs() ? sidebarJobs(c.goodJobs()!.value.jobs) : [])
  // acf-opencode's own User Tasks list and User Activity view: each linked only while the window offers its command.
  const userTasks = createMemo(() => userTasksOffered(api)), userActivity = createMemo(() => userActivityOffered(api))
  return <box flexDirection="column">
    <text fg={theme().text}><b>ISC Jobs</b></text>
    <For each={recent()}>{(r) => <box flexDirection="row" paddingLeft={2} onMouseDown={claimRight(c)} onMouseUp={(e) => {
      clicked(api, () => openJob(c, r))(e)
      onRightClick(c, (at) => showCursorMenu(c, at, [{ id: "open", title: "Open" }], () => openJob(c, r)))(e)
    }}><JobId api={api} id={r.id} /><text fg={theme().textMuted} flexShrink={0} wrapMode="none"> {sidebarTime(r)}</text></box>}</For>
    <Show when={sidebarNote(c.jobs(), c.goodJobs(), recent().length, c.home() ? noRoot(c) : null)}>{(l) => <box paddingLeft={2}><Lines api={api} lines={[l()]} /></box>}</Show>
    <box flexDirection="row" paddingLeft={2}><text fg={theme().primary} onMouseUp={clicked(api, () => showJobs(c))}>All jobs</text><text fg={theme().textMuted}> · </text><text fg={theme().primary} onMouseUp={clicked(api, () => openSessionsPage(c))}>Open sessions</text></box>
    {/* Their own row: a third link on the row above does not fit the host's 42-column sidebar; these two do on theirs. */}
    <Show when={userTasks() || userActivity()}><box flexDirection="row" paddingLeft={2}>
      <Show when={userTasks()}><text fg={theme().primary} onMouseUp={clicked(api, () => api.keymap.dispatch(USER_TASKS))}>User Tasks</text></Show>
      <Show when={userTasks() && userActivity()}><text fg={theme().textMuted}> · </text></Show>
      <Show when={userActivity()}><text fg={theme().primary} onMouseUp={clicked(api, () => api.keymap.dispatch(USER_ACTIVITY))}>User Activity</text></Show>
    </box></Show>
  </box>
}
export default Plugin.define({
  id: ID,
  setup(api) {
    // Explicit root owns plugin-level signals/watch; public Context owns registration lifetimes.
    return createRoot((dispose) => {
      setClockSource(() => clockSetting(api))
      // No options reach a window part loaded from the service's plugin list: every input is found and proved (v2/binding.ts).
      const c = createConsole(api)
      // Read from setup on: a window that connected before the console loaded already holds its own stream's ID.
      c.ownStreamID = ownStream(api)
      // OpenTUI's clipboard, composed as OpenCode composes its own, and disposed with the window part.
      const clipboard = createClipboard({ host: createHostClipboard(), terminal: createRendererClipboardAdapter(api.renderer) })
      c.clipboard = clipboard
      onCleanup(() => { void Promise.resolve(clipboard.dispose()).catch(() => {}) })
      // Bind once now, and again whenever the stream reconnects: a restarted or replaced service is a new binding.
      const life = new AbortController()
      // Other live windows' list belongs to one connection: a new one withdraws it, before anything else reads the strips.
      onCleanup(api.data.on("server.connected", () => c.live.connected()))
      fire(() => rebind(c, life.signal))
      onCleanup(api.data.on("server.connected", () => fire(() => rebind(c, life.signal))))
      onCleanup(() => life.abort())
      // Each page keeps the session's native sidebar beside it. /jobs is a native modal, not a page, so it is not here.
      const pages: SessionPage[] = [
        { name: ROUTES.job, layout: "session", render: ({ data }) => <JobRoute c={c} params={data} /> },
        { name: ROUTES.plan, layout: "session", render: ({ data }) => <PlanRoute c={c} params={data} /> },
        { name: ROUTES.participants, layout: "session", render: ({ data }) => <ParticipantsRoute c={c} params={data} /> },
        { name: ROUTES.open, layout: "session", render: ({ data }) => <OpenRoute c={c} params={data} /> },
        { name: ROUTES.session, layout: "session", render: ({ data }) => <SessionRoute c={c} params={data} /> },
      ]
      for (const page of pages) api.ui.router.register(page)
      api.ui.slot({ after: "sidebar.content", render: () => <Guard api={api} label="ISC jobs"><Sidebar c={c} /></Guard> })
      api.ui.slot({ append: "app", render() {
        // Like native stats: registration runs beneath the host providers, not setup's detached state root.
        api.keymap.layer(() => ({ mode: "global", commands: [
          { id: "acf.console.jobs", title: "Jobs", group: "ISC", slash: { name: "jobs" }, palette: true, run: () => showJobs(c) },
          // The TUI accepts no keybind setting for a plugin command, so the command carries its own default key.
          // <leader>d is free of OpenCode's defaults (config/keybind.ts); the host-coupled key guard rechecks that
          // against each host it runs with.
          { id: "acf.console.open", title: "Open sessions", group: "ISC", palette: true, bind: "<leader>d", run: () => openSessionsPage(c) },
        ] }))
        return <CursorMenuHost c={c} />
      } })
      onCleanup(() => c.dispose())
      return dispose
    })
  },
})
