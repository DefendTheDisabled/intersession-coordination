import "../clock-24h.ts"
/** The session layout on v2: the five console pages opt in to the native session frame, so each sits beside the 42-cell
 * sidebar and must fit its rows to its OWN box, not the terminal's. These probes execute the real source slices under the
 * host's browser Solid with inert JSX, as v2-adapter.test.ts does; every family also runs confusable mutations of the
 * implementation. They are NOT native layout qualification: real sidebar toggles and first-layout timing are the native walk's gate. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { hostPath, hostTest, solid, SRC } from "./host.ts"
import * as model from "../../../src/tui/core/model.ts"
import * as present from "../../../src/tui/core/present.ts"
import { fitRow } from "../../../src/tui/core/session-v2.ts"
const source = (name: string) => readFileSync(join(SRC, "v2", name), "utf8")
const between = (text: string, start: string, end?: string) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a + start.length) : text.length
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
/** The mutation is applied BEFORE the expectation, so a stale `from` fails loudly rather than "killing" vacuously, and a
 * mutant that does not parse is a bad mutant, not a kill. */
function killed(check: (code: string) => void, code: string, from: string, to: string) {
  if (!code.includes(from)) throw new Error(`mutation not applied: ${from}`)
  let failure: unknown
  try { check(code.replace(from, to)) } catch (e) { failure = e }
  if (failure === undefined) throw new Error(`mutation survived: ${from}`)
  if (failure instanceof SyntaxError) throw new Error(`mutation does not parse: ${from}`)
}
function root<T>(run: () => T) { let out!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; out = run() }); return { out, dispose } }
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const Fragment = (p: any) => p.children
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))
const api = () => { const layers: Array<() => any> = []; return { layers, keymap: { layer: (f: () => any) => { layers.push(f) } } } }
const { ID, ROUTES } = compile(between(source("host.ts"), "export const ID", "/** The optional `Page.layout`"), ["ID", "ROUTES"])

hostTest("v2 Page measures its own box on ref and every size change, never the terminal's width; eleven mutations killed", () => {
  const code = between(source("shared.tsx"), "export function Page(", "export function Header(")
  const check = (text: string) => {
    const [term, setTerm] = solid.createSignal({ width: 120, height: 40 })
    let provided!: () => number, actual: number | undefined = Number.NaN, widths: number[] = []
    const box = { getComputedLayout: () => ({ left: 0, top: 0, right: 0, bottom: 0, height: 20, width: actual }) }
    const mount = () => {
      widths = []
      const { Page } = compile(text, ["Page"], { ...solid, h, baseMode: () => true, useTerminalDimensions: () => term, Guard: (p: any) => p.children, Header: () => null,
        PageWidth: { Provider: (p: any) => { provided = p.value; return p.children } } })
      const a = api(), r = root(() => Page({ api: a, label: "x", header: { crumbs: [] }, up() {}, onWidth: (w: number) => widths.push(w), children: "body" }))
      return { el: r.out as any, a }
    }
    const first = mount(), el = first.el
    // The box fills the width its parent allots and may shrink below its content; padding and gap are as before. No fixed id:
    // v1's native walk found one id on every page blanked Plan after Job→Plan (the old page's disposal removed the new page's child).
    expect(el.type).toBe("box")
    expect(el.props).toMatchObject({ width: "100%", minWidth: 0, flexDirection: "column", flexGrow: 1, minHeight: 0, paddingLeft: 2, paddingRight: 2, paddingBottom: 1, gap: 1 })
    expect(el.props.id).toBeUndefined()
    expect(first.a.layers.length).toBe(1); expect(first.a.layers[0]().commands[0]).toMatchObject({ bind: "escape", title: "Back" })
    // Unmeasured, the terminal's width stands in (as Core seeds its prompt's) and nothing is reported; OpenTUI answers NaN before layout.
    expect(provided()).toBe(120); el.props.ref(box); expect(provided()).toBe(120); expect(widths).toEqual([])
    actual = 78; el.props.onSizeChange(); expect(provided()).toBe(78) // the first layout: 120 columns less the 42-cell sidebar
    setTerm({ width: 200, height: 40 }); expect(provided()).toBe(78) // a terminal resize alone does not move a measured box
    actual = 120; el.props.onSizeChange(); expect(provided()).toBe(120) // sidebar hidden: not 200, not 200 - 42
    actual = 78; el.props.onSizeChange(); expect(provided()).toBe(78) // and shown again
    for (const bad of [-5, 0, Number.POSITIVE_INFINITY, undefined]) { actual = bad; el.props.onSizeChange(); expect(provided()).toBe(200) }
    actual = 73.9; el.props.onSizeChange(); expect(provided()).toBe(73) // whole cells, never rounded up past the box
    expect(widths).toEqual([78, 120, 78, 73]) // only measured widths reach a page that fits rows before it renders Page
    setTerm({ width: 120, height: 40 }); actual = 78 // a layout that already exists is read on ref itself
    const second = mount(); second.el.props.ref(box); expect(provided()).toBe(78); expect(widths).toEqual([78])
  }
  check(code)
  for (const [from, to] of [
    ["measured() || dims().width", "dims().width"], ["measured() || dims().width", "dims().width - 42"],
    [" onSizeChange={measure}", ""], ["box = r; measure() }", "box = r }"],
    ["Number.isFinite(w) && w > 0 ? Math.floor(w) : 0", "Math.floor(w)"], ["Math.floor(w) : 0", "w : 0"],
    [" if (cells) props.onWidth?.(cells)", ""], ["if (cells) props.onWidth?.(cells)", "props.onWidth?.(cells)"],
    ['width="100%" minWidth={0}', "minWidth={0}"], ['width="100%" minWidth={0}', 'width="100%"'],
    ["onSizeChange={measure} ", 'onSizeChange={measure} id="acf-console-page" '],
  ]) killed(check, code, from, to)
})

hostTest("v2 page width context: descendants read the Page's accessor and nothing leaks outside a Page; two mutations killed", () => {
  const code = between(source("shared.tsx"), "const PageWidth =", "/** `onWidth`")
  const check = (text: string) => {
    const { PageWidth, usePageWidth } = compile(text, ["PageWidth", "usePageWidth"], { ...solid }), [width] = solid.createSignal(61)
    const r = root(() => {
      let inside = -1
      const outside = usePageWidth()()
      PageWidth.Provider({ value: width, get children() { inside = usePageWidth()(); return null } })
      return { inside, outside }
    })
    expect(r.out).toEqual({ inside: 61, outside: 0 }); r.dispose()
  }
  check(code)
  killed(check, code, "useContext(PageWidth)", "(() => 0)")
  killed(check, code, "createContext<() => number>(() => 0)", "createContext<() => number>(() => 999)")
})

hostTest("v2 Header fits breadcrumbs to the page's width at the exact padding budget; three mutations killed", () => {
  const code = between(source("shared.tsx"), "export function Header(", "  return <box flexShrink={0}>") + "  return { crumbs }\n}"
  const labels = ["ISC", "Jobs", "demo/a-long-coordination-job-name", "Participants"], right = "updated 11-04 05:12", id = "ses_xLp4sZe82"
  const whole = labels.reduce((n, l) => n + model.cells(l), 0) + 3 * (labels.length - 1) // every crumb with its " > "
  const taken = model.cells(right) + 1 + model.cells(model.shortSession(id)) + 1 // the right text and the short session id, each with its space
  const fitsAt = whole + 10 + taken // the narrowest page that keeps every crumb: 4 padding + 6 for the header's border and gaps
  const check = (text: string) => {
    const [pw, setPw] = solid.createSignal(fitsAt)
    const { Header } = compile(text, ["Header"], { ...solid, colors: () => ({}), usePageWidth: () => pw, cells: model.cells, fitBreadcrumb: model.fitBreadcrumb, shortSession: model.shortSession })
    const r = root(() => Header({ api: {}, spec: { crumbs: labels.map((label) => ({ label })), id, right: () => right } })), crumbs = (r.out as any).crumbs
    const kept = () => crumbs().segments.map((s: any) => s.label)
    expect(crumbs().truncated).toBe(false); expect(kept()).toEqual(labels)
    setPw(fitsAt - 1) // one cell narrower, as when an inline sidebar takes the room
    expect(crumbs().truncated).toBe(true); expect(kept()).toEqual(model.fitBreadcrumb(labels.map(model.cells), fitsAt - 1 - 10 - taken).keep.map((i) => labels[i]))
    expect(kept()[0]).toBe("ISC"); expect(kept().at(-1)).toBe("Participants")
    setPw(60); expect(crumbs().truncated).toBe(true)
    setPw(fitsAt + 90); expect(crumbs().truncated).toBe(false) // wider again, reactively
    r.dispose()
  }
  check(code)
  killed(check, code, "width() - 10 - taken", "150 - 10 - taken") // a terminal-like constant
  killed(check, code, "width() - 10 - taken", "width() - 6 - taken")
  killed(check, code, "width() - 10 - taken", "width() - 10")
})

hostTest("v2 Participants table wraps at the page's width, at the exact padding budget; two mutations killed", () => {
  const code = between(source("plan.tsx"), "function ParticipantsPage(", "  return <Scrolled") + "  return { table }\n}"
  const ps = [
    { by: "Builder-GPT@demo-coordination:ses_xLp4sZe82", sessionId: "ses_xLp4sZe82", groups: [], lastRecordTs: "2026-11-04T05:10:00.000Z" },
    { by: "Reviewer-Opus@demo-coordination:ses_xTc6yWq0r", sessionId: "ses_xTc6yWq0r", groups: [], lastRecordTs: "2026-11-03T21:40:00.000Z" },
  ]
  const wide = present.participantTable(ps, Infinity), fitsAt = Math.max(...[wide.header, ...wide.rows].map(model.cells)) + 9 // the page's 4 padding, the leaf's 3 and 1, a scrollbar cell
  const check = (text: string) => {
    const [pw, setPw] = solid.createSignal(fitsAt)
    const { ParticipantsPage } = compile(text, ["ParticipantsPage"], { ...solid, colors: () => ({}), usePageWidth: () => pw, participantTable: present.participantTable })
    const view = { loaded: () => ({ value: { participants: ps } }), failed: () => undefined }
    const r = root(() => ParticipantsPage({ c: { api: {} }, job: "p/j", params: {}, view })), table = (r.out as any).table
    expect(table()).toEqual(present.participantTable(ps, fitsAt - 9)); expect(table().rows.some((row: string) => row.includes("\n"))).toBe(false) // one line a participant
    setPw(fitsAt - 1) // one cell narrower: every identity wraps
    expect(table()).toEqual(present.participantTable(ps, fitsAt - 1 - 9)); expect(table().rows.every((row: string) => row.includes("\n"))).toBe(true)
    setPw(fitsAt + 60); expect(table().rows.some((row: string) => row.includes("\n"))).toBe(false)
    r.dispose()
  }
  check(code)
  killed(check, code, "width() - 9", "150 - 9")
  killed(check, code, "width() - 9", "width() - 5")
})

hostTest("v2 Open sessions fits its rows to the width Page reports, seeded with the terminal's until then, and scrolls with OpenCode's wheel; five mutations killed", () => {
  const all = between(source("open.tsx"), "export function OpenRoute(", "\nexport function SessionRoute")
  // Expose the layout and the Page element's props: the real function, with only its return statement turned into a binding.
  const code = all.slice(0, all.lastIndexOf("}")).replace("  return <Page ", "  const page = <Page ") + "  return { layout, page }\n}"
  const row = { key: "ses_a", prefix: "", guide: "", state: "Running", uuid: "agent:model@project:ses_xcdefghij", title: "Fits one line on a wide page, wraps beside the sidebar", place: null,
    node: { state: { label: "Running" }, current: false } }
  const lines = (page: number) => fitRow(row, Math.max(8, page - 10), row.state.length) // the row's lines in a page of that width: 4 padding + 2 for the row's own
  let fitsAt = 20; while (lines(fitsAt).length > 1) fitsAt++ // the narrowest page that keeps the row on one line, found rather than counted by hand
  expect(lines(120).length).toBe(1); expect(fitsAt).toBeLessThan(120); expect(lines(fitsAt - 1).length).toBeGreaterThan(1); expect(lines(78).length).toBeGreaterThan(1) // the fixture does discriminate
  const nativeScroll = compile(between(source("shared.tsx"), "export type ScrollConfig"), ["nativeScroll"], { MacOSScrollAccel: class { tick() { return 99 } reset() {} } }).nativeScroll // the real wheel policy
  const check = (text: string) => {
    const c: any = { liveSample: () => null, goResult: () => null, setGoResult() {}, home: () => null, api: api(), openSelected: null, openTop: 0, flights: {}, runner() {}, rootKey: () => 0 }
    const make = compile(text, ["OpenRoute"], { ...solid, h, Fragment, Show, For, fitRow, stamp: model.stamp, LOADING: present.LOADING, queueLines: present.queueLines,
      useTerminalDimensions: () => () => ({ width: 120, height: 40 }), usePresence: () => ({ read: () => ({ at: 1 }), failed: () => false }), useService() {},
      placesKey: () => "", livePlaces: () => [], clearGo() {}, goChoices: () => [], liveDetails: () => [], revOf: () => null, rootOf: () => null, nativeGroups: () => [{ key: "selected", heading: "", rows: [row] }], colors: () => ({}), baseMode: () => true, onMount() {}, fire() {}, readQueue() {}, atRoot: (c: any) => c.runner,
      runPrimary() {}, showSessionActions() {}, serverItems: () => [], stopDetails: () => [], goBack() {}, claimRight: () => () => {}, onRightClick: () => () => {}, clicked: () => () => {},
      Lines: () => null, SessionLine: () => null, useAgentColours: () => () => null, sessionCount: () => null, useLoad: () => () => null, nativeScroll, Page: (p: any) => ({ pageProps: p }) })
    const r = root(() => make.OpenRoute({ c, params: {} })), { layout, page } = r.out as any
    const wheel = subtree(page.pageProps.children).find((n: any) => n.type === "scrollbox")?.props.scrollAcceleration // OpenCode's wheel (3 lines), not OpenTUI's default of one
    expect(wheel).toBeDefined(); expect(wheel.tick()).toBe(3)
    expect(layout()).toEqual([lines(120)]) // before Page measures anything: the terminal's width
    page.pageProps.onWidth(78); expect(layout()).toEqual([lines(78)]) // Page's measured box: 120 columns beside the 42-cell sidebar
    page.pageProps.onWidth(fitsAt); expect(layout()).toEqual([lines(fitsAt)]); expect(layout()[0].length).toBe(1) // the exact budget: one cell narrower wraps
    page.pageProps.onWidth(fitsAt - 1); expect(layout()).toEqual([lines(fitsAt - 1)]); expect(layout()[0].length).toBeGreaterThan(1)
    r.dispose()
  }
  check(code)
  killed(check, code, " onWidth={setPageWidth}", "")
  killed(check, code, "pageWidth() - 10", "dims().width - 10")
  killed(check, code, "pageWidth() - 10", "pageWidth() - 6")
  killed(check, code, "createSignal(dims().width)", "createSignal(0)")
  killedByAssertion(check, code, swapOnce(code, " viewportCulling scrollAcceleration={nativeScroll()}>", " viewportCulling>")) // the box left on OpenTUI's one-line default
})

hostTest("v2 registration: all five pages opt in to the session layout with their original components; /jobs stays a modal command; five mutations killed", () => {
  const code = source("tui.tsx").slice(source("tui.tsx").indexOf("export default Plugin.define")).replace("export default", "const plugin =")
  const setup = (text: string, register: (page: any) => unknown = () => {}) => {
    const a: any = api(), slots: any[] = [], c: any = { dispose() {} }, jobs: any[] = [], routeOf = (route: string) => (p: any) => ({ route, c: p.c, params: p.params })
    a.options = {}; a.data = { on: () => () => {} }; a.ui = { router: { register }, slot: (s: any) => slots.push(s) }
    const { plugin } = compile(text, ["plugin"], { ...solid, h, ID, ROUTES, Plugin: { define: (p: any) => p }, setClockSource() {}, clockSetting: () => undefined, createConsole: () => c, ownStream: () => undefined, rebind: async () => {}, fire() {},
      createClipboard: () => ({ dispose() {} }), createHostClipboard() {}, createRendererClipboardAdapter() {},
      JobRoute: routeOf("job"), PlanRoute: routeOf("plan"), ParticipantsRoute: routeOf("participants"), OpenRoute: routeOf("open"), SessionRoute: routeOf("session"),
      CursorMenuHost() {}, Guard() {}, Sidebar() {}, showJobs: (x: any) => jobs.push(x), openSessionsPage() {} })
    return { a, c, slots, jobs, dispose: plugin.setup(a) as () => void }
  }
  const check = (text: string) => {
    const pages: any[] = [], s = setup(text, (page) => pages.push(page)), data = { job: "demo/j" }
    expect(pages.map((p) => p.name)).toEqual([ROUTES.job, ROUTES.plan, ROUTES.participants, ROUTES.open, ROUTES.session]) // exactly these five; /jobs is not among them
    expect(pages.map((p) => p.layout)).toEqual(Array(5).fill("session"))
    expect(pages.map((p) => p.render({ data }).route)).toEqual(["job", "plan", "participants", "open", "session"])
    for (const p of pages) { const out = p.render({ data }); expect(out.params).toBe(data); expect(out.c).toBe(s.c) }
    const render = root(() => s.slots.find((slot) => slot.append === "app").render()), command = s.a.layers[0]().commands.find((x: any) => x.id === "acf.console.jobs")
    expect(command).toMatchObject({ slash: { name: "jobs" }, palette: true }); command.run(); expect(s.jobs).toEqual([s.c]) // the native dialog, not a page
    render.dispose(); s.dispose()
  }
  check(code)
  killed(check, code, 'name: ROUTES.plan, layout: "session", ', "name: ROUTES.plan, ")
  killed(check, code, 'name: ROUTES.open, layout: "session"', 'name: ROUTES.open, layout: "full"')
  killed(check, code, "        { name: ROUTES.session,", '        { name: "acf.console.jobs", layout: "session", render: () => null },\n        { name: ROUTES.session,')
  killed(check, code, "for (const page of pages) api.ui.router.register(page)", "")
  killed(check, code, "render: ({ data }) => <PlanRoute", "render: ({ data }) => <ParticipantsRoute") // the original route-to-component mapping
})

hostTest("the host's own register() and route lookup take every page and render it through render(); a page missing render fails; mutation killed", () => {
  const plugin = source("tui.tsx").slice(source("tui.tsx").indexOf("export default Plugin.define")).replace("export default", "const plugin =")
  // The host's OWN register() and route lookup, extracted from its source rather than restated here.
  const router = between(readFileSync(hostPath("packages/tui/src/plugin/api.tsx"), "utf8"), "register(page) {", "navigate(destination) {")
  const lookup = between(readFileSync(hostPath("packages/tui/src/plugin/context.tsx"), "utf8"), "route: (id, name) =>", "\n")
  const check = (text: string) => {
    const routes: Record<string, any> = {}, registered: string[] = []
    const input = { registry: { has: (kind: string, name: string) => kind === "routes" && name in routes, set: (kind: string, name: string, page: any) => { if (kind === "routes") routes[name] = page } } }
    const { register } = compile(`function make(input, provide, registration) { return { ${router} } }`, ["make"]).make(input, (render: () => any) => render(), () => () => {})
    const { route } = compile(`const host = { ${lookup} }`, ["host"], { store: { registrations: { [ID]: { routes } } } }).host
    const a: any = api(), c: any = { dispose() {} }
    a.options = {}; a.data = { on: () => () => {} }; a.ui = { router: { register: (page: any) => { register(page); registered.push(page.name) } }, slot() {} }
    const { plugin: def } = compile(text, ["plugin"], { ...solid, h, ID, ROUTES, Plugin: { define: (p: any) => p }, setClockSource() {}, clockSetting: () => undefined, createConsole: () => c, ownStream: () => undefined, rebind: async () => {}, fire() {},
      createClipboard: () => ({ dispose() {} }), createHostClipboard() {}, createRendererClipboardAdapter() {},
      JobRoute: (p: any) => ({ route: "job", params: p.params }), PlanRoute: (p: any) => ({ route: "plan", params: p.params }), ParticipantsRoute: (p: any) => ({ route: "participants", params: p.params }),
      OpenRoute: (p: any) => ({ route: "open", params: p.params }), SessionRoute: (p: any) => ({ route: "session", params: p.params }), CursorMenuHost() {}, Guard() {}, Sidebar() {}, showJobs() {}, openSessionsPage() {} })
    const dispose = def.setup(a), data = { sessionId: "ses_x" }
    expect(registered).toEqual(Object.values(ROUTES)) // the host accepted every page, extra field included
    for (const name of Object.values(ROUTES) as string[]) {
      expect(routes[name].layout).toBe("session") // kept in the stored page
      expect(typeof route(ID, name)).toBe("function"); expect(route(ID, name)({ data }).params).toBe(data) // the page renders as before
    }
    expect(route(ID, "acf.console.nowhere")).toBeUndefined()
    expect(() => register({ name: ROUTES.job, render() {} })).toThrow("Route already registered") // the extracted code is the real register()
    dispose()
  }
  check(plugin)
  killed(check, plugin, "render: ({ data }) => <JobRoute", "view: ({ data }) => <JobRoute")
})

test("every console page is drawn by the common Page, so each one gets the measured box", () => {
  for (const [file, marker] of [
    ["job.tsx", '<Page api={props.c.api} label="ISC job page"'], ["plan.tsx", "<Page api={props.c.api} label={`ISC ${props.leaf} page`}"],
    ["open.tsx", '<Page api={api} label="Open sessions page" onWidth={setPageWidth}'], ["open.tsx", '<Page api={api} label="Session details"'],
  ]) expect(source(file)).toContain(marker)
  expect(source("jobs.tsx")).not.toContain("router.register") // /jobs is a native dialog over the current screen, not a page
})

// Page composition (added after review). The measurement test captures only the Provider's value, so a Header or body moved OUT of the
// Provider (reading the context default of 0) survived. These keep the inert JSX's markers and assert where they sit. A mutant counts
// only when it was applied AND then failed an assertion; one that does not parse, names something missing or throws is not a kill.
const subtree = (n: any): any[] => n == null || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(subtree) : [n, ...subtree(n.children)]
const swapOnce = (code: string, from: string, to: string) => {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  return code.replace(from, to)
}
const moveAfter = (code: string, piece: string, anchor: string) => {
  if (code.split(piece).length !== 2 || code.split(anchor).length !== 2) throw new Error(`mutation not applied exactly once: move ${piece}`)
  return code.replace(piece, "").replace(anchor, `${anchor}\n${piece}`)
}
function killedByAssertion(check: (code: string) => void, code: string, mutated: string) {
  if (mutated === code) throw new Error("mutation not applied")
  let failure: unknown
  try { check(mutated) } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  const message = failure instanceof Error ? failure.message : String(failure)
  if (failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(message))
    throw new Error(`mutation died for a reason other than a failed assertion (${failure instanceof Error ? failure.name : typeof failure}: ${message.split("\n")[0]})`)
}

hostTest("v2 Page composition: Header and body sit inside the one width Provider, whose value is the Page's width; three mutants killed", () => {
  const code = between(source("shared.tsx"), "export function Page(", "export function Header(")
  const header = "<Guard api={props.api} label={`${props.label} header`}><Header api={props.api} spec={props.header} /></Guard>"
  const body = "<Guard api={props.api} label={props.label}>{props.children}</Guard>", close = "</PageWidth.Provider>"
  const check = (text: string) => {
    const { Page } = compile(text, ["Page"], { ...solid, h, baseMode: () => true, useTerminalDimensions: () => () => ({ width: 120, height: 40 }),
      Guard: (p: any) => ({ guard: p.label, children: p.children }), Header: () => ({ marker: "header" }),
      PageWidth: { Provider: (p: any) => ({ provider: p.value, children: p.children }) } })
    const r = root(() => Page({ api: api(), label: "x", header: { crumbs: [] }, up() {}, children: { marker: "body" } })), el = r.out as any
    const providers = subtree(el).filter((n) => "provider" in n), count = (n: any, name: string) => subtree(n).filter((x) => x.marker === name).length
    expect(providers.length).toBe(1) // one Provider, not one per piece
    for (const name of ["header", "body"]) { expect(count(el, name)).toBe(1); expect(count(providers[0], name)).toBe(1) } // inside it, not merely somewhere in the box
    el.props.ref({ getComputedLayout: () => ({ width: 78 }) }); expect(providers[0].provider()).toBe(78) // its value is this Page's measured width
    r.dispose()
  }
  check(code)
  killedByAssertion(check, code, moveAfter(code, header, close))
  killedByAssertion(check, code, moveAfter(code, body, close))
  killedByAssertion(check, code, swapOnce(code, "<PageWidth.Provider value={width}>", "<PageWidth.Provider value={() => 150}>"))
  // the helper itself: a mutant that dies of a TypeError (a missing function) is not a kill
  expect(() => killedByAssertion(check, code, swapOnce(code, "props.api.keymap.layer(", "props.api.keymap.nope("))).toThrow("reason other than a failed assertion (TypeError")
})
