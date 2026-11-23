/** The sidebar's User Tasks link: shown only while acf-opencode offers its own User Tasks command in this window, and
 * clicking it dispatches exactly that command. The predicate runs against the host's own keymap (OpenTUI's, with the
 * enabled fields acf-opencode registers), read through acf-opencode's reachable-command list; the sidebar slice runs
 * under the host's browser Solid with inert JSX, as the other host probes do. Pins tie that contract to the host's
 * source. NOT native qualification: a click in a real window, and the list it opens, belong to a walk. */
import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { hostPath, hostTest, solid, SRC } from "./host.ts"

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
/** The mutation is applied before the check, so a stale `from` fails loudly; only an assertion failure counts as a kill. */
function killed(check: (code: string) => void, code: string, from: string, to: string) {
  if (!code.includes(from)) throw new Error(`mutation not applied: ${from}`)
  let failure: unknown
  try { check(code.replace(from, to)) } catch (e) { failure = e }
  if (failure === undefined) throw new Error(`mutation survived: ${from}`)
  if (!/expect\(|toBe|toEqual/.test(String((failure as Error)?.message ?? failure))) throw new Error(`mutation failed without an assertion: ${from}: ${String(failure)}`)
}
function root<T>(run: () => T) { let out!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; out = run() }); return { out, dispose } }
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const Fragment = (p: any) => p.children
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))

const PREDICATE = between(source("host.ts"), "export const USER_TASKS", "/** Raw, read-only preference.")
const predicate = (code = PREDICATE) => compile(code, ["USER_TASKS", "userTasksOffered"])

hostTest("User Tasks predicate against the host's keymap: shown only while reachable and enabled; four mutations killed", async () => {
  const testing = await import(hostPath("packages/tui/node_modules/@opentui/keymap/src/testing/index.js"))
  const addons = await import(hostPath("packages/tui/node_modules/@opentui/keymap/src/addons/index.js"))
  const check = (code: string) => {
    const { USER_TASKS, userTasksOffered } = predicate(code)
    expect(USER_TASKS).toBe("session.user_tasks")
    const { keymap, host, cleanup } = testing.createTestKeymap({ defaultKeys: true })
    addons.registerEnabledFields(keymap) // as acf-opencode's createDefaultOpenTuiKeymap does
    // acf-opencode's useCommands (context/keymap.tsx): the reachable entries, each with its ID and enabled field.
    const commands = () => keymap.getCommandEntries({ visibility: "reachable" }).map((e: any) => ({ id: e.command.name, enabled: e.command.enabled }))
    const offered = () => userTasksOffered({ keymap: { commands, dispatch() {} } })
    try {
      keymap.registerLayer({ commands: [{ name: "session.list", run() {} }] })
      expect(offered()).toBe(false) // absent: an older Core lists nothing under that ID, whatever else it lists
      let on = true
      const off = keymap.registerLayer({ commands: [{ name: USER_TASKS, enabled: () => on, run() {} }] })
      expect(offered()).toBe(true) // reachable and enabled
      on = false
      expect(offered()).toBe(false) // disabled: the service does not offer User Tasks
      on = true
      expect(offered()).toBe(true)
      off()
      // Registered but not reachable: a layer for a target that does not hold the focus.
      const panel = host.createTarget("panel"); host.rootTarget.append(panel)
      keymap.registerLayer({ target: panel, targetMode: "focus-within", commands: [{ name: USER_TASKS, run() {} }] })
      expect(offered()).toBe(false)
      host.focus(panel)
      expect(offered()).toBe(true)
      // An enabled field the list carries is honoured too, should a host list a command it has disabled.
      expect(userTasksOffered({ keymap: { commands: () => [{ id: USER_TASKS, enabled: false }] } })).toBe(false)
      expect(userTasksOffered({ keymap: { commands: () => [{ id: USER_TASKS, enabled: () => false }] } })).toBe(false)
      expect(userTasksOffered({ keymap: { commands: () => [{ id: USER_TASKS }] } })).toBe(true)
      // A host whose plugin interface has no keymap.commands shows no link, and is not called.
      expect(userTasksOffered({ keymap: { dispatch() {} } })).toBe(false)
    } finally { cleanup() }
  }
  check(PREDICATE)
  killed(check, PREDICATE, `!== "function") return false`, `!== "function") return true`)
  killed(check, PREDICATE, "if (!command) return false", "if (!command) return true")
  killed(check, PREDICATE, "c.id === USER_TASKS", "c.id !== undefined")
  killed(check, PREDICATE, `command.enabled() === true : command.enabled !== false`, `true : true`)
})

hostTest("User Tasks predicate is reactive: a Solid memo follows the command as it appears and goes", () => {
  const { USER_TASKS, userTasksOffered } = predicate()
  const [list, setList] = solid.createSignal([] as any[])
  const r = root(() => solid.createMemo(() => userTasksOffered({ keymap: { commands: list } })))
  expect(r.out()).toBe(false)
  setList([{ id: USER_TASKS, enabled: () => true }]); expect(r.out()).toBe(true)
  setList([]); expect(r.out()).toBe(false)
  r.dispose()
})

hostTest("Sidebar: User Tasks link only when offered, after Open sessions; a left click dispatches exactly session.user_tasks; three mutations killed", () => {
  const code = between(source("tui.tsx"), "function Sidebar(", "export default Plugin.define")
  const { clicked } = compile(between(readFileSync(join(SRC, "v2", "shared.tsx"), "utf8"), "export const clicked", "export type Crumb"), ["clicked"])
  const text = (n: any): string => typeof n === "string" ? n : Array.isArray(n) ? n.map(text).join("") : n?.props ? text(n.props.children) : ""
  const flat = (n: any): any[] => Array.isArray(n) ? n.flatMap(flat) : n && typeof n === "object" && n.props ? [n, ...flat(n.props.children)] : []
  const render = (code: string, list: any[] | undefined) => {
    const dispatched: string[] = []
    const keymap: any = { dispatch: (id: string) => dispatched.push(id) }
    if (list) keymap.commands = () => list
    const api = { keymap, renderer: { getSelection: () => null, clearSelection() {} } }
    const { userTasksOffered, USER_TASKS } = predicate()
    const c = { api, goodJobs: () => undefined, jobs: () => undefined, home: () => null, refreshJobs: async () => {} }
    const { Sidebar } = compile(code, ["Sidebar"], { ...solid, h, Fragment, Show, For, onMount() {}, onCleanup() {}, onRootChange() {}, fire() {},
      colors: () => ({ text: "t", textMuted: "m", primary: "p" }), sidebarJobs: () => [], sidebarNote: () => null, sidebarTime: () => "", noRoot: () => null,
      claimRight: () => () => {}, onRightClick: () => () => {}, showCursorMenu() {}, openJob() {}, JobId: () => null, Lines: () => null,
      clicked, showJobs() {}, openSessionsPage() {}, userTasksOffered, USER_TASKS })
    const r = root(() => Sidebar({ c }))
    const nodes = flat(r.out), row = nodes.filter((n) => n.type === "box" && /All jobs/.test(text(n))).pop()
    const links = flat(row?.props.children).filter((n) => n.type === "text" && n.props.onMouseUp)
    r.dispose()
    return { links: links.map((n) => text(n)), link: links.find((n) => text(n) === "User Tasks"), row: text(row), dispatched }
  }
  const check = (code: string) => {
    const shown = render(code, [{ id: "session.list" }, { id: "session.user_tasks", enabled: () => true }])
    expect(shown.links).toEqual(["All jobs", "Open sessions", "User Tasks"])
    expect(shown.row).toBe("All jobs · Open sessions · User Tasks")
    shown.link.props.onMouseUp({ button: 2 }); expect(shown.dispatched).toEqual([]) // a right click is not a click
    shown.link.props.onMouseUp({ button: 0 }); expect(shown.dispatched).toEqual(["session.user_tasks"])
    for (const list of [[{ id: "session.list" }], [{ id: "session.user_tasks", enabled: false }], [{ id: "session.user_tasks", enabled: () => false }], undefined]) {
      const hidden = render(code, list)
      expect(hidden.links).toEqual(["All jobs", "Open sessions"])
      expect(hidden.row).toBe("All jobs · Open sessions")
    }
  }
  check(code)
  killed(check, code, "<Show when={userTasks()}>", "<Show when={true}>") // always shown
  killed(check, code, "api.keymap.dispatch(USER_TASKS)", `api.keymap.dispatch("session.list")`)
  killed(check, code, "clicked(api, () => api.keymap.dispatch(USER_TASKS))", "() => api.keymap.dispatch(USER_TASKS)")
})

hostTest("host pins: the command, its enabled rule, the reachable list and the plugin interface the link relies on", () => {
  const file = (path: string) => readFileSync(hostPath(path), "utf8")
  const app = file("packages/tui/src/app.tsx")
  expect(app).toContain('name: "session.user_tasks",')
  expect(app).toContain("enabled: () => data.session.userTasks.get().enabled,")
  const keymap = file("packages/tui/src/context/keymap.tsx")
  expect(keymap).toContain('visibility: "reachable",')
  expect(keymap).toContain('import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"')
  expect(file("packages/tui/node_modules/@opentui/keymap/src/opentui.js")).toMatch(/function createDefaultOpenTuiKeymap[\s\S]{0,300}registerEnabledFields\(keymap\)/)
  const context = file("packages/plugin/src/tui/context.ts")
  expect(context).toContain("commands(): readonly KeymapCommand[]")
  expect(context).toContain("dispatch(id: string, input?: string): void")
  const api = file("packages/tui/src/plugin/api.tsx")
  expect(api).toContain("dispatch: host.keymap.dispatch,")
  expect(api).toContain("commands: host.keymapState.commands,")
})
