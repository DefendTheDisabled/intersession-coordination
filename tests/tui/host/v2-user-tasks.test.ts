/** The sidebar's User Tasks link: shown only while acf-opencode offers its own User Tasks command in this window, on its
 * own row, and clicking it dispatches exactly that command. The behaviour probe runs acf-opencode's own command list
 * (`useCommands`) and dispatcher under OpenTUI's Solid keymap selector and the host's browser Solid, against one retained
 * registration whose enabled state flips. The sidebar slice runs with inert JSX, as the other host probes do, and its rows
 * are also drawn off-screen with OpenTUI's own renderables in the host sidebar's 42-column frame. NOT native
 * qualification: a click in a real window, and the list it opens, belong to a walk. */
import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { HOST, hostPath, hostTest, solid, SRC } from "./host.ts"

const source = (name: string) => readFileSync(join(SRC, "v2", name), "utf8")
const between = (text: string, start: string, end: string) => {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length)
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
// As v2-tabs.test.ts: a mutation is applied exactly once, and only a failed expect() counts as its kill.
const swapOnce = (code: string, from: string, to: string) => {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  return code.replace(from, to)
}
function killedByAssertion(check: () => void) {
  let failure: unknown
  try { check() } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  const message = failure instanceof Error ? failure.message : String(failure)
  if (failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(message))
    throw new Error(`mutation died for a reason other than a failed assertion (${message.split("\n")[0]})`)
}
function root<T>(run: () => T) { let out!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; out = run() }); return { out, dispose } }
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const Fragment = (p: any) => p.children
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))
const text = (n: any): string => typeof n === "string" ? n : Array.isArray(n) ? n.map(text).join("") : n?.props ? text(n.props.children) : ""
const flat = (n: any): any[] => Array.isArray(n) ? n.flatMap(flat) : n && typeof n === "object" && n.props ? [n, ...flat(n.props.children)] : []

const PREDICATE = between(source("host.ts"), "export const USER_TASKS", "/** Raw, read-only preference.")
const SIDEBAR = between(source("tui.tsx"), "function Sidebar(", "export default Plugin.define")
const CLICKED = between(source("shared.tsx"), "export const clicked", "export type Crumb")
/** The sidebar slice, with the given predicate, rendered with inert JSX for an api whose keymap is given. */
function sidebar(code: string, predicateCode: string, keymap: any, selection = "") {
  const { USER_TASKS, userTasksOffered, USER_ACTIVITY, userActivityOffered } = compile(predicateCode, ["USER_TASKS", "userTasksOffered", "USER_ACTIVITY", "userActivityOffered"])
  const { clicked } = compile(CLICKED, ["clicked"])
  const api = { keymap, renderer: { getSelection: () => selection ? { getSelectedText: () => selection } : null, clearSelection() {} } }
  const c = { api, goodJobs: () => undefined, jobs: () => undefined, home: () => null, refreshJobs: async () => {} }
  const { Sidebar } = compile(code, ["Sidebar"], { ...solid, h, Fragment, Show, For, onMount() {}, onCleanup() {}, onRootChange() {}, fire() {},
    colors: () => ({ text: "t", textMuted: "m", primary: "p" }), sidebarJobs: () => [], sidebarNote: () => null, sidebarTime: () => "", noRoot: () => null,
    claimRight: () => () => {}, onRightClick: () => () => {}, showCursorMenu() {}, openJob() {}, JobId: () => null, Lines: () => null,
    clicked, showJobs() {}, openSessionsPage() {}, userTasksOffered, USER_TASKS, userActivityOffered, USER_ACTIVITY })
  const r = root(() => Sidebar({ c }))
  const rows = flat(r.out).filter((n) => n.type === "box" && n.props.flexDirection === "row" && n.props.paddingLeft === 2)
  return { tree: r.out, rows, link: flat(r.out).find((n) => n.type === "text" && text(n) === "User Tasks"), dispose: r.dispose }
}

hostTest("behaviour: acf-opencode's own command list and dispatcher under the keymap selector; a kept click after the command is disabled or removed runs nothing and throws nothing", async () => {
  const testing = await import(hostPath("packages/tui/node_modules/@opentui/keymap/src/testing/index.js"))
  const addons = await import(hostPath("packages/tui/node_modules/@opentui/keymap/src/addons/index.js"))
  // OpenTUI's Solid keymap module, run under the host's browser Solid (its own `solid-js` import would resolve to the server build here).
  // From OpenTUI 0.9 it also imports helpers from a shared chunk: that chunk is loaded as a module, the same file the
  // keymap's other modules load, so they share its state, and its names are passed in.
  const keymapSolid = hostPath("packages/tui/node_modules/@opentui/keymap/src/solid/index.js")
  let solidKeymap = readFileSync(keymapSolid, "utf8")
  const shared: Record<string, unknown> = {}
  for (const [line, names, from] of [...solidKeymap.matchAll(/^import \{([^}]*)\} from "(\.\.?\/[^"]+)";/gm)]) {
    const chunk = await import(pathToFileURL(join(dirname(keymapSolid), from)).href)
    for (const spec of names.split(",").map((s) => s.trim()).filter(Boolean)) {
      const [name, local = name] = spec.split(/\s+as\s+/)
      if (!(name in chunk) || local in shared || local in solid) throw new Error(`cannot pass ${spec} from ${from}`)
      shared[local] = chunk[name]
    }
    solidKeymap = solidKeymap.replace(line, "")
  }
  solidKeymap = solidKeymap.replace(/^import \{[^}]*\} from "solid-js";/m, "").replace(/^export \{[^}]*\};/m, "")
  if (/^import /m.test(solidKeymap)) throw new Error("OpenTUI's Solid keymap module has an import this probe does not pass in")
  const { KeymapProvider, useKeymapSelector } = new Function(...Object.keys(shared), ...Object.keys(solid), `${solidKeymap}; return { KeymapProvider, useKeymapSelector }`)(...Object.values(shared), ...Object.values(solid))
  // acf-opencode's own command list and dispatcher, from its keymap context.
  const hostKeymap = readFileSync(hostPath("packages/tui/src/context/keymap.tsx"), "utf8")
  const { keymap, host, cleanup } = testing.createTestKeymap({ defaultKeys: true })
  addons.registerEnabledFields(keymap) // as acf-opencode's createDefaultOpenTuiKeymap does
  const { dispatch } = compile(between(hostKeymap, "  let invocation:", "  const dispose = ["), ["dispatch"], { keymap })
  const { useCommands } = compile(between(hostKeymap, "function useCommands()", "function usePendingSequence()"), ["useCommands"], { useValue: () => ({ dispatch }), useKeymapSelector })
  const { USER_TASKS, userTasksOffered } = compile(PREDICATE, ["USER_TASKS", "userTasksOffered"])
  try {
    const [enabled, setEnabled] = solid.createSignal(true)
    let runs = 0
    let commands!: () => readonly any[], offered!: () => boolean
    const r = root(() => solid.createComponent(KeymapProvider, { keymap, get children() {
      commands = useCommands(); offered = solid.createMemo(() => userTasksOffered({ keymap: { commands } })); return null
    } }))
    await Promise.resolve()
    expect(offered()).toBe(false) // absent: nothing registered under that ID
    // One retained registration, as acf-opencode's app registers it: an enabled callback over reactive state.
    const off = keymap.registerLayer({ commands: [{ name: USER_TASKS, enabled: () => enabled(), run: () => { runs++ } }] })
    expect(offered()).toBe(true)
    const shown = sidebar(SIDEBAR, PREDICATE, { commands, dispatch })
    const kept = shown.link.props.onMouseUp // the click of the link as rendered while offered
    kept({ button: 0 }); expect(runs).toBe(1)
    setEnabled(false)
    expect(offered()).toBe(false)
    expect(sidebar(SIDEBAR, PREDICATE, { commands, dispatch }).link).toBeUndefined()
    expect(() => kept({ button: 0 })).not.toThrow(); expect(runs).toBe(1) // disabled: the stale click runs nothing
    setEnabled(true)
    expect(offered()).toBe(true)
    kept({ button: 0 }); expect(runs).toBe(2)
    setEnabled(false); expect(offered()).toBe(false); setEnabled(true); expect(offered()).toBe(true) // flips both ways, more than once
    off()
    expect(offered()).toBe(false)
    expect(() => kept({ button: 0 })).not.toThrow(); expect(runs).toBe(2) // removed: nothing runs either
    // Registered but not reachable: a layer for a target that does not hold the focus.
    const panel = host.createTarget("panel"); host.rootTarget.append(panel)
    keymap.registerLayer({ target: panel, targetMode: "focus-within", commands: [{ name: USER_TASKS, run: () => { runs++ } }] })
    expect(offered()).toBe(false)
    host.focus(panel); expect(offered()).toBe(true)
    r.dispose(); shown.dispose()
  } finally { cleanup() }
})

hostTest("Sidebar: User Tasks on its own indented row, only when offered; a left click dispatches exactly session.user_tasks; drawn at 42 columns; eight mutations killed", async () => {
  const core: any = await import(Bun.resolveSync("@opentui/core", hostPath("packages/tui")))
  const { createTestRenderer }: any = await import(Bun.resolveSync("@opentui/core/testing", hostPath("packages/tui")))
  const { SESSION_SIDEBAR_WIDTH } = compile(readFileSync(hostPath("packages/tui/src/ui/layout.ts"), "utf8").replace(/^export /gm, ""), ["SESSION_SIDEBAR_WIDTH"])
  /** The slice's rows as OpenTUI's own box and text renderables, inside the host sidebar's frame (routes/session/sidebar.tsx). */
  async function draw(tree: any) {
    const setup = await createTestRenderer({ width: 60, height: 12 }), r = setup.renderer
    const node = (n: any): any => {
      if (n.type === "text") return new core.TextRenderable(r, { content: text(n) })
      const box = new core.BoxRenderable(r, { flexDirection: n.props.flexDirection ?? "column", paddingLeft: n.props.paddingLeft ?? 0 })
      // Its nearest box and text descendants, through inert wrappers such as Show's arrays and <b>.
      for (const child of flat(n.props.children).filter((c) => (c.type === "box" || c.type === "text") && !flat(n.props.children).some((p) => p !== c && flat(p.props.children).includes(c)))) box.add(node(child))
      return box
    }
    const frame = new core.BoxRenderable(r, { width: SESSION_SIDEBAR_WIDTH, height: 10, paddingTop: 1, paddingLeft: 2, paddingRight: 2, flexDirection: "column" })
    const content = new core.BoxRenderable(r, { flexShrink: 0, paddingRight: 1, flexDirection: "column" })
    content.add(node(tree)); frame.add(content); r.root.add(frame)
    await setup.renderOnce()
    const lines = setup.captureCharFrame().split("\n").map((l: string) => l.slice(0, SESSION_SIDEBAR_WIDTH).trimEnd())
    r.destroy()
    return lines
  }
  const OFFERED = [{ id: "session.list" }, { id: "session.user_tasks", enabled: () => true }]
  const check = async (code: string, predicateCode = PREDICATE) => {
    const dispatched: string[] = []
    const keymap = (list?: any[]) => ({ dispatch: (id: string) => dispatched.push(id), ...(list ? { commands: () => list } : {}) })
    const shown = sidebar(code, predicateCode, keymap(OFFERED))
    expect(shown.rows.map(text)).toEqual(["All jobs · Open sessions", "User Tasks"]) // the existing row, then User Tasks alone
    expect(SESSION_SIDEBAR_WIDTH).toBe(42)
    const lines = await draw(shown.tree)
    expect(lines.filter((l: string) => l.trim())).toEqual(["  ISC Jobs", "    All jobs · Open sessions", "    User Tasks"])
    shown.link.props.onMouseUp({ button: 2 }); expect(dispatched).toEqual([]) // a right click is not a click
    sidebar(code, predicateCode, keymap(OFFERED), "selected text").link.props.onMouseUp({ button: 0 }); expect(dispatched).toEqual([]) // nor a selection
    shown.link.props.onMouseUp({ button: 0 }); expect(dispatched).toEqual(["session.user_tasks"])
    for (const list of [[{ id: "session.list" }], [{ id: "session.user_tasks", enabled: false }], [{ id: "session.user_tasks", enabled: () => false }], undefined]) {
      const hidden = sidebar(code, predicateCode, keymap(list))
      expect(hidden.rows.map(text)).toEqual(["All jobs · Open sessions"])
      expect((await draw(hidden.tree)).filter((l: string) => l.trim())).toEqual(["  ISC Jobs", "    All jobs · Open sessions"])
    }
    expect(sidebar(code, predicateCode, keymap([{ id: "session.user_tasks" }])).link).toBeDefined() // no enabled field: enabled
  }
  await check(SIDEBAR)
  const killed = async (run: () => Promise<void>) => { let failure: unknown; try { await run() } catch (e) { failure = e }; killedByAssertion(() => { if (failure) throw failure }) }
  await killed(() => check(swapOnce(swapOnce(SIDEBAR, "<Show when={userTasks() || userActivity()}>", "<Show when={true}>"), "<Show when={userTasks()}>", "<Show when={true}>"))) // always shown
  await killed(() => check(swapOnce(SIDEBAR, "api.keymap.dispatch(USER_TASKS)", `api.keymap.dispatch("session.list")`)))
  await killed(() => check(swapOnce(SIDEBAR, "clicked(api, () => api.keymap.dispatch(USER_TASKS))", "() => api.keymap.dispatch(USER_TASKS)")))
  // Back on the first row: it no longer fits the 42-column sidebar.
  await killed(() => check(swapOnce(swapOnce(SIDEBAR, `>Open sessions</text></box>`, `>Open sessions</text><Show when={userTasks()}><text fg={theme().textMuted}> · </text><text fg={theme().primary} onMouseUp={clicked(api, () => api.keymap.dispatch(USER_TASKS))}>User Tasks</text></Show></box>`),
    `<Show when={userTasks()}><text fg={theme().primary} onMouseUp={clicked(api, () => api.keymap.dispatch(USER_TASKS))}>User Tasks</text></Show>`, "")))
  await killed(() => check(SIDEBAR, swapOnce(PREDICATE, `!== "function") return false`, `!== "function") return true`)))
  await killed(() => check(SIDEBAR, swapOnce(PREDICATE, "if (!command) return false", "if (!command) return true")))
  await killed(() => check(SIDEBAR, swapOnce(PREDICATE, "c.id === id", "c.id !== undefined")))
  await killed(() => check(SIDEBAR, swapOnce(PREDICATE, "command.enabled() === true : command.enabled !== false", "true : true")))
})

hostTest("Sidebar: User Activity beside User Tasks on that row, only when offered; a left click dispatches exactly session.user_activity; drawn at 42 columns; five mutations killed", async () => {
  const core: any = await import(Bun.resolveSync("@opentui/core", hostPath("packages/tui")))
  const { createTestRenderer }: any = await import(Bun.resolveSync("@opentui/core/testing", hostPath("packages/tui")))
  const { SESSION_SIDEBAR_WIDTH } = compile(readFileSync(hostPath("packages/tui/src/ui/layout.ts"), "utf8").replace(/^export /gm, ""), ["SESSION_SIDEBAR_WIDTH"])
  async function draw(tree: any) {
    const setup = await createTestRenderer({ width: 60, height: 12 }), r = setup.renderer
    const node = (n: any): any => {
      if (n.type === "text") return new core.TextRenderable(r, { content: text(n) })
      const box = new core.BoxRenderable(r, { flexDirection: n.props.flexDirection ?? "column", paddingLeft: n.props.paddingLeft ?? 0 })
      for (const child of flat(n.props.children).filter((c) => (c.type === "box" || c.type === "text") && !flat(n.props.children).some((p) => p !== c && flat(p.props.children).includes(c)))) box.add(node(child))
      return box
    }
    const frame = new core.BoxRenderable(r, { width: SESSION_SIDEBAR_WIDTH, height: 10, paddingTop: 1, paddingLeft: 2, paddingRight: 2, flexDirection: "column" })
    const content = new core.BoxRenderable(r, { flexShrink: 0, paddingRight: 1, flexDirection: "column" })
    content.add(node(tree)); frame.add(content); r.root.add(frame)
    await setup.renderOnce()
    const lines = setup.captureCharFrame().split("\n").map((l: string) => l.slice(0, SESSION_SIDEBAR_WIDTH).trimEnd())
    r.destroy()
    return lines
  }
  const TASKS = { id: "session.user_tasks", enabled: () => true }, ACTIVITY = { id: "session.user_activity" }
  const check = async (code: string, predicateCode = PREDICATE) => {
    const dispatched: string[] = []
    const keymap = (list: any[]) => ({ dispatch: (id: string) => dispatched.push(id), commands: () => list })
    const link = (s: any) => flat(s.tree).find((n: any) => n.type === "text" && text(n) === "User Activity")
    const both = sidebar(code, predicateCode, keymap([{ id: "session.list" }, TASKS, ACTIVITY]))
    expect(both.rows.map(text)).toEqual(["All jobs · Open sessions", "User Tasks · User Activity"])
    expect((await draw(both.tree)).filter((l: string) => l.trim())).toEqual(["  ISC Jobs", "    All jobs · Open sessions", "    User Tasks · User Activity"])
    link(both).props.onMouseUp({ button: 2 }); expect(dispatched).toEqual([]) // a right click is not a click
    link(sidebar(code, predicateCode, keymap([TASKS, ACTIVITY]), "selected text")).props.onMouseUp({ button: 0 }); expect(dispatched).toEqual([]) // nor a selection
    link(both).props.onMouseUp({ button: 0 }); expect(dispatched).toEqual(["session.user_activity"])
    // Alone (for example, User Tasks not offered on this service): the row holds User Activity only, without a separator.
    const alone = sidebar(code, predicateCode, keymap([ACTIVITY]))
    expect(alone.rows.map(text)).toEqual(["All jobs · Open sessions", "User Activity"])
    expect((await draw(alone.tree)).filter((l: string) => l.trim())).toEqual(["  ISC Jobs", "    All jobs · Open sessions", "    User Activity"])
    // Not offered (Home, where the session view's commands are not reachable; disabled; absent): User Tasks alone, as before.
    for (const list of [[TASKS], [TASKS, { ...ACTIVITY, enabled: false }], [TASKS, { ...ACTIVITY, enabled: () => false }]]) {
      const hidden = sidebar(code, predicateCode, keymap(list))
      expect(hidden.rows.map(text)).toEqual(["All jobs · Open sessions", "User Tasks"]); expect(link(hidden)).toBeUndefined()
    }
  }
  await check(SIDEBAR)
  const killed = async (run: () => Promise<void>) => { let failure: unknown; try { await run() } catch (e) { failure = e }; killedByAssertion(() => { if (failure) throw failure }) }
  await killed(() => check(swapOnce(SIDEBAR, "<Show when={userActivity()}>", "<Show when={true}>"))) // always shown
  await killed(() => check(swapOnce(SIDEBAR, "<Show when={userTasks() && userActivity()}>", "<Show when={true}>"))) // separator alone
  await killed(() => check(swapOnce(SIDEBAR, "api.keymap.dispatch(USER_ACTIVITY)", "api.keymap.dispatch(USER_TASKS)")))
  await killed(() => check(swapOnce(SIDEBAR, "clicked(api, () => api.keymap.dispatch(USER_ACTIVITY))", "() => api.keymap.dispatch(USER_ACTIVITY)")))
  await killed(() => check(SIDEBAR, swapOnce(PREDICATE, `export const USER_ACTIVITY = "session.user_activity"`.replace("export ", ""), `const USER_ACTIVITY = "session.user_tasks"`)))
})

hostTest("host pins: User Activity's command ID, and that the session view registers it", () => {
  // Narrow tripwires: the command lives with the session window's commands, so it is reachable only while a session is shown.
  const tree = readFileSync(hostPath("packages/tui/src/routes/session/dialog-session-tree.tsx"), "utf8")
  expect(tree).toContain('id: "session.user_activity"')
  expect(readFileSync(hostPath("packages/tui/src/routes/session/index.tsx"), "utf8")).toContain("...sessionWindow.commands(),")
})

hostTest("host pins: the command ID and the plugin interface's wiring the link relies on", () => {
  // Narrow tripwires; what the command list and dispatcher do is the behaviour probe's to check.
  expect(readFileSync(hostPath("packages/tui/src/app.tsx"), "utf8")).toContain('name: "session.user_tasks",')
  const api = readFileSync(hostPath("packages/tui/src/plugin/api.tsx"), "utf8")
  expect(api).toContain("dispatch: host.keymap.dispatch,")
  expect(api).toContain("commands: host.keymapState.commands,")
  expect(HOST).toBeDefined()
})
