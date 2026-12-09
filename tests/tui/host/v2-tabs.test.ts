import "../clock-24h.ts"
/** Native tabs on v2: an explicit job open takes its own native tab where the host has one, the console's pages read the route's data live,
 * and the host's saved tab layouts are one more strip source behind Open sessions. These probes execute the real source slices. Two groups go further than the
 * inert-JSX probes of v2-adapter.test.ts: the page-data test runs the console's registrations and wrappers through the host's OWN Solid transform (@opentui/solid's
 * transformSolidSource, babel-preset-solid, universal mode) behind the host's own PluginRoute source and store.js (createStore, reconcile), so prop-getter
 * semantics and the producer are the host's, not modelled; and the deletion tests build their failures with the
 * client's real `declared()`, `ClientError` and `isSessionNotFoundError`. A mutant counts only when it was applied exactly once AND then failed an `expect(`
 * assertion; one that does not parse, names something missing or throws another error is not a kill. Mention and Details are asserted against the real
 * actions.tsx in v2-sessions.test.ts. They are NOT native qualification: the real tab strip, Core's follow-and-retitle behaviour and a real server's 404 are the
 * owner's walks. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import ts from "typescript"
import { HOST, hostPath, hostTest, solid, SRC } from "./host.ts"
import * as native from "../../../src/tui/core/session-v2.ts"
import * as model from "../../../src/tui/core/model.ts"
import * as present from "../../../src/tui/core/present.ts"
import { selectOptions } from "../../../src/tui/core/filter.ts"
import { Coalesce, Flights } from "../../../src/tui/core/flight.ts"

/** The host's own Solid transform, which its plugin loader runs on every console file. */
const { transformSolidSource }: any = HOST ? await import(hostPath("packages/tui/node_modules/@opentui/solid/scripts/solid-transform.js")) : {}
const read = (path: string) => readFileSync(path, "utf8")
const source = (name: string) => read(join(SRC, "v2", name))
const between = (text: string, start: string, end?: string) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a + start.length) : text.length
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
/** The host's real compiler, then the module run with Solid's real createComponent/mergeProps. Components only: a host element in the code under test would
 * need the universal renderer, so any such helper fails loudly instead of being faked. */
const compiled = new Map<string, Promise<string>>()
async function compileReal(code: string, names: string[], deps: Record<string, any> = {}) {
  if (!compiled.has(code)) compiled.set(code, (async () => { const out: any = await transformSolidSource(code, { filename: "slice.tsx", moduleName: "@opentui/solid" }); return typeof out === "string" ? out : out.code })())
  const js = await compiled.get(code)!
  // The compiler imports components and built-ins (Show) from the renderer package; Solid's own are what that package re-exports.
  const known: Record<string, any> = { createComponent: solid.createComponent, mergeProps: solid.mergeProps, memo: solid.createMemo, effect: solid.createRenderEffect, Show: solid.Show }
  const helpers: Record<string, any> = {}
  for (const [, name, alias] of js.matchAll(/^import \{ ([\w$]+) as ([\w$]+) \} from "@opentui\/solid";$/gm))
    helpers[alias] = known[name] ?? (() => { throw new Error(`unstubbed @opentui/solid helper: ${name}`) })
  return new Function(...Object.keys(deps), ...Object.keys(helpers), `${js.replace(/^import .*$/gm, "").replace(/^export /gm, "")}; return {${names.join(",")}}`)(...Object.values(deps), ...Object.values(helpers))
}
function root<T>(run: () => T) { let out!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; out = run() }); return { out, dispose } }
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const Fragment = (p: any) => p.children
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))
const subtree = (n: any): any[] => n == null || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(subtree) : [n, ...subtree(n.children)]
const tick = async () => { for (let n = 0; n < 20; n++) await Promise.resolve() }
const swapOnce = (code: string, from: string, to: string) => {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  return code.replace(from, to)
}
const dieByAssertion = (failure: unknown) => {
  const message = failure instanceof Error ? failure.message : String(failure)
  if (failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(message))
    throw new Error(`mutation died for a reason other than a failed assertion (${failure instanceof Error ? failure.name : typeof failure}: ${message.split("\n")[0]})`)
}
function killedByAssertion(check: (code: string) => void, code: string, mutated: string) {
  if (mutated === code) throw new Error("mutation not applied")
  let failure: unknown
  try { check(mutated) } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  dieByAssertion(failure)
}
async function killedAsync(check: (code: string) => Promise<void>, code: string, mutated: string) {
  if (mutated === code) throw new Error("mutation not applied")
  let failure: unknown
  try { await check(mutated) } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  dieByAssertion(failure)
}
const plain = (value: unknown) => expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value) // what Core's JSON copy into a tab would keep

const { ID, ROUTES } = compile(between(source("host.ts"), "export const ID", "/** The optional `Page.layout`"), ["ID", "ROUTES"])
const hostText = between(source("host.ts"), "export const copyRoute", "/** View-role") // copyRoute, outerRoute, destination, navigate, openInTab, goBack
const placeText = between(source("host.ts"), "const destination", "export function goBack")
const jobsText = source("jobs.tsx"), jobText = source("job.tsx"), planText = source("plan.tsx"), openText = source("open.tsx"), tuiText = source("tui.tsx")
const ok = (value: any) => ({ ok: true as const, value, at: 1, warnings: [], elapsedMs: 1 })
const job = (id: string) => ({ id, path: "C:/fixture", status: "open" as const, participantCount: 1, messageCount: 1, eventCount: 1, lastActivity: "2026-10-31T12:00:00.000Z" })
const origin = { type: "session", sessionID: "ses_origin" }

/** tabs: "opens" (the host opens and shows the tab), "declines" (tabs disabled: false), "silent" (not a boolean), "absent" (an older host). */
type Tabs = "opens" | "declines" | "silent" | "absent"
function rig(tabs: Tabs, current: any = origin) {
  const log: string[] = [], opens: any[] = [], navs: any[] = [], layers: Array<() => any> = [], keep: any = { enabled: () => true, list: () => [] }
  if (tabs !== "absent") keep.openRoute = (d: any) => { log.push("openRoute"); opens.push(d); return tabs === "opens" ? true : tabs === "declines" ? false : undefined }
  const api: any = { keymap: { layer: (f: () => any) => { layers.push(f) }, mode: { current: () => "base" }, shortcuts: () => ["ctrl+p"] }, renderer: { getSelection: () => undefined, clearSelection() {} },
    ui: { tabs: keep, router: { current: () => current, navigate: (d: any) => { log.push("navigate"); navs.push(d) } }, dialog: { clear() { log.push("clear") } } } }
  return { api, log, opens, navs, layers }
}

// ───────────────────────── 1. explicit open: the host's tab where it has one, else in place, never both ─────────────────────────

hostTest("an explicit open uses the host's tab when it opens one and the old in-place page otherwise, never both; five mutants killed", () => {
  const data = { job: "demo/big-coord", archive: false, returnRoute: origin }
  const check = (text: string) => {
    const { openInTab } = compile(text, ["openInTab"], { ROUTES })
    const expected = { type: "plugin", name: ROUTES.job, title: "demo/big-coord", data }
    for (const [tabs, opened, navigated] of [["opens", 1, 0], ["declines", 1, 1], ["silent", 1, 1], ["absent", 0, 1]] as const) {
      const r = rig(tabs); openInTab(r.api, ROUTES.job, data)
      expect([tabs, r.opens.length, r.navs.length]).toEqual([tabs, opened, navigated]) // true: the tab only; false, silent or no method: exactly one old navigation
      const placed = r.opens[0] ?? r.navs[0]
      expect(placed).toEqual(expected); expect("id" in placed).toBe(false) // no `id`: both entry points then default to this plugin's
      if (opened && navigated) expect(r.navs[0]).toEqual(r.opens[0]) // the fallback shows exactly what the tab would have
      plain(placed)
    }
  }
  check(placeText)
  for (const [from, to] of [
    ["=== true) return", "=== true) {}"], // navigates after the tab opened
    ["?.(place) === true", "?.(place) !== false"], // a missing or silent method counts as opened
    ["api.ui.router.navigate(place)", "void place"], // no fallback
    ["openRoute?.(place)", 'openRoute?.({ ...place, id: "other.plugin" })'], // the tab gets another destination than the fallback
    ['({ type: "plugin" as const, name,', '({ type: "plugin" as const, id: "acf.coordination-console", name,'], // an explicit id instead of the default
  ] as const) killedByAssertion(check, placeText, swapOnce(placeText, from, to))
  expect(() => killedByAssertion(check, placeText, swapOnce(placeText, "openRoute?.(place)", "openRoute.nope(place)"))).toThrow("reason other than a failed assertion") // helper: a TypeError is no kill
})

hostTest("openJob closes the menu and dialog, then opens the job in its own tab with the page it came from as return route; archive rows keep their flag; two mutants killed", () => {
  const code = `${hostText}\n${between(jobsText, "export function openJob", "/** A coalesced archive")}`
  const check = (text: string) => {
    const { openJob } = compile(text, ["openJob"], { ID, ROUTES })
    for (const [from, archive] of [["live", false], ["archive", true]] as const) {
      // opened from a console page: the return route is where THAT page came from, not the page itself
      const r = rig("opens", { type: "plugin", id: ID, name: ROUTES.plan, data: { job: "demo/other", returnRoute: origin } })
      openJob({ api: r.api, closeMenu() { r.log.push("closeMenu") } }, { id: "demo/big-coord", source: from })
      expect(r.log).toEqual(["closeMenu", "clear", "openRoute"]) // menu and dialog first; one open and no navigation
      expect(r.opens[0]).toEqual({ type: "plugin", name: ROUTES.job, title: "demo/big-coord", data: { job: "demo/big-coord", archive, returnRoute: origin } }); plain(r.opens[0])
    }
    const refused = rig("declines"); openJob({ api: refused.api, closeMenu() {} }, { id: "demo/j", source: "live" }) // tabs off: the page opens in place with the same data
    expect(refused.navs).toEqual([{ type: "plugin", name: ROUTES.job, title: "demo/j", data: { job: "demo/j", archive: false, returnRoute: origin } }])
  }
  check(code)
  killedByAssertion(check, code, swapOnce(code, "openInTab(c.api, ROUTES.job,", "navigate(c.api, ROUTES.job,")) // an in-place open again
  killedByAssertion(check, code, swapOnce(code, 'archive: row.source === "archive"', "archive: false"))
})

// ───────────────────────── 2. every explicit entry point reaches it; local moves stay local ─────────────────────────

hostTest("sidebar click and its menu's Open both open the job in a tab; the other sidebar links are not job opens; two mutants killed", () => {
  const sidebar = between(tuiText, "function Sidebar(", "export default Plugin.define")
  const code = `${sidebar}\n${between(source("shared.tsx"), "export const clicked", "export type Crumb")}\n${between(source("context-menu.tsx"), "export function claimRight")}\n${hostText}\n${between(source("host.ts"), "export const USER_TASKS", "/** Raw, read-only preference.")}\n${between(jobsText, "export function openJob", "/** A coalesced archive")}`
  const check = (text: string) => {
    const r = rig("opens"), menus: any[] = [], links: string[] = [], jobs = [job("p/a"), job("p/b")], expectedIds = present.sidebarJobs(jobs).map((x) => x.id)
    // The window offers acf-opencode's User Tasks command, so its link is shown too (v2-user-tasks.test.ts covers when it is not).
    r.api.keymap.commands = () => [{ id: "session.user_tasks" }]; r.api.keymap.dispatch = (id: string) => links.push(id)
    const c: any = { api: r.api, closeMenu() {}, refreshJobs: async () => {}, jobs: () => ok({ jobs }), goodJobs: () => ok({ jobs }), home: () => null }
    const make = compile(text, ["Sidebar"], { ...solid, h, For, Show, ID, ROUTES, colors: () => ({}), fire: (f: any) => void f(), onRootChange() {}, sidebarJobs: present.sidebarJobs, sidebarNote: present.sidebarNote,
      sidebarTime: present.sidebarTime, noRoot: () => null, showCursorMenu: (_c: any, at: any, items: any, pick: any) => menus.push({ at, items, pick }), JobId: () => null, Lines: () => null,
      showJobs: () => links.push("jobs"), openSessionsPage: () => links.push("open") })
    const rr = root(() => make.Sidebar({ c })), out = rr.out
    const rows = subtree(out).filter((n) => n.type === "box" && n.props?.onMouseDown && n.props?.onMouseUp && n.props?.paddingLeft === 2)
    expect(rows.length).toBe(expectedIds.length); expect(rows.length).toBeGreaterThan(1)
    rows[0].props.onMouseUp({ button: 0 }) // a left click
    expect([r.opens.length, r.navs.length]).toEqual([1, 0]); expect(r.opens[0].data.job).toBe(expectedIds[0]); expect(r.opens[0].name).toBe(ROUTES.job)
    rows[1].props.onMouseUp({ button: 2, x: 4, y: 7, preventDefault() {}, stopPropagation() {} }) // a right click shows the one-item menu, and picking it opens
    expect(menus.length).toBe(1); expect(menus[0].items).toEqual([{ id: "open", title: "Open" }]); expect(menus[0].at).toEqual({ x: 4, y: 7 }); expect(r.opens.length).toBe(1)
    menus[0].pick("open"); expect([r.opens.length, r.navs.length]).toEqual([2, 0]); expect(r.opens[1].data.job).toBe(expectedIds[1])
    for (const text of ["All jobs", "Open sessions", "User Tasks"]) subtree(out).find((n) => n.type === "text" && n.props.children === text)!.props.onMouseUp({ button: 0 }) // the dialog, the sessions page and the host's list
    expect(links).toEqual(["jobs", "open", "session.user_tasks"]); expect([r.opens.length, r.navs.length]).toEqual([2, 0]) // none is a job open
    rr.dispose()
  }
  check(code)
  killedByAssertion(check, code, swapOnce(code, "clicked(api, () => openJob(c, r))(e)", "clicked(api, () => navigate(api, ROUTES.job, { job: r.id }))(e)"))
  killedByAssertion(check, code, swapOnce(code, "[{ id: \"open\", title: \"Open\" }], () => openJob(c, r))", "[{ id: \"open\", title: \"Open\" }], () => {})"))
})

hostTest("/jobs opens the selected job in a tab on Enter and on a left click, not on another button; two mutants killed", () => {
  const code = `${between(jobsText, "export function JobsDialog")}\n${hostText}\n${between(jobsText, "export function openJob", "/** A coalesced archive")}`
  const check = (text: string) => {
    const r = rig("opens"), jobs = [job("p/a"), job("p/b")]
    const c: any = { api: r.api, closeMenu() {}, goodJobs: () => ok({ jobs }), jobs: () => ok({ jobs }) }
    const make = compile(text, ["JobsDialog"], { ...solid, h, Fragment, For, Show, ID, ROUTES, selectOptions, cutEnd: model.cutEnd, colors: () => ({}), useTerminalDimensions: () => () => ({ width: 120, height: 40 }),
      useJobs: () => ({ archived: () => ok({ jobs: [], unreadable: [] }), archUpdate: () => undefined }), ...present })
    const rr = root(() => make.JobsDialog({ c })), rows = subtree(rr.out).filter((n) => typeof n.props?.id === "string" && n.props.id.startsWith("job-"))
    const jobOf = (n: any) => (n.props.id as string).slice("job-".length).replace(/^[a-z]+:/, "")
    expect(rows.length).toBe(2)
    r.layers.map((f) => f()).find((l) => l.mode === "modal").commands.find((x: any) => x.id === "dialog.select.submit").run() // Enter on the selected row
    expect([r.opens.length, r.navs.length]).toEqual([1, 0]); expect(r.opens[0].data.job).toBe(jobOf(rows[0]))
    rows[1].props.onMouseUp({ button: 2 }); expect(r.opens.length).toBe(1) // another button does nothing
    rows[1].props.onMouseUp({ button: 0 }); expect([r.opens.length, r.navs.length]).toEqual([2, 0]); expect(r.opens[1].data.job).toBe(jobOf(rows[1]))
    rr.dispose()
  }
  check(code)
  killedByAssertion(check, code, swapOnce(code, "if (e.button === 0) openJob(c, r.value)", "if (e.button === 0) {}"))
  killedByAssertion(check, code, swapOnce(code, "const pick = () => { const r = filtered()[index()]; if (r) openJob(c, r.value) }", "const pick = () => { const r = filtered()[index()]; if (r) {} }"))
})

hostTest("Plan, Participants, breadcrumbs and Esc from a leaf are local moves the tab follows, never opens; four mutants killed", async () => {
  const upText = `${between(jobsText, "export const upToJobs", "/** The one explicit job OPEN")}\n${between(jobText, "export function jobHeader", "export function useJobView")}`
  const pageText = between(jobText, "function JobPage", "  // Non-author") + "return {}; }"
  const leafText = between(planText, "function JobLeaf(", "function Scrolled(")
  const params = { job: "demo/big-coord", archive: false, returnRoute: origin }
  const spies = () => { const navs: any[] = [], tabs: any[] = []; return { navs, tabs, navigate: (_api: any, name: string, data: any) => navs.push({ name, data }), openInTab: (_api: any, name: string, data: any) => tabs.push({ name, data }) } }
  const header = (text: string) => {
    const s = spies(), { jobHeader } = compile(text, ["jobHeader"], { ROUTES, goBack() {}, showJobs() {}, planLine: present.planLine, participantsText: present.participantsText, ...s })
    const crumbs = jobHeader({ api: {} }, params.job, params, undefined, "plan").crumbs, jobCrumb = crumbs.find((x: any) => x.label === params.job)
    jobCrumb.go(); expect(s.navs).toEqual([{ name: ROUTES.job, data: params }]) // the job crumb on a leaf: back to the job page, in place
    const top = jobHeader({ api: {} }, params.job, params, undefined)
    for (const a of top.actions()) a.run()
    expect(s.navs.slice(1)).toEqual([{ name: ROUTES.plan, data: params }, { name: ROUTES.participants, data: params }]); expect(s.tabs).toEqual([]); s.navs.forEach(plain)
  }
  header(upText)
  killedByAssertion(header, upText, swapOnce(upText, "...(leaf ? { go: () => navigate(c.api, ROUTES.job, params) } : {})", "...(leaf ? { go: () => openInTab(c.api, ROUTES.job, params) } : {})"))
  killedByAssertion(header, upText, swapOnce(upText, "run: () => navigate(c.api, ROUTES.plan, params)", "run: () => openInTab(c.api, ROUTES.plan, params)"))
  const palette = (text: string) => {
    const s = spies(), a = rig("opens")
    const { JobPage } = compile(text, ["JobPage"], { ...solid, ...model, colors: () => ({}), baseMode: () => true, keyText: () => "ctrl+p", ROUTES, ...s })
    const r = root(() => JobPage({ c: { api: a.api, positions: new Map(), rootKey: () => 0 }, job: "demo/big-coord", archive: false, params, loaded: () => undefined, failed: () => undefined }))
    const commands = a.layers.map((f) => f()).find((l) => l.mode === "global").commands
    for (const id of ["acf.console.job.plan", "acf.console.job.participants"]) commands.find((x: any) => x.id === id).run()
    expect(s.navs).toEqual([{ name: ROUTES.plan, data: params }, { name: ROUTES.participants, data: params }]); expect(s.tabs).toEqual([]); r.dispose()
  }
  palette(pageText)
  killedByAssertion(palette, pageText, swapOnce(pageText, "run: () => navigate(api, ROUTES.participants, props.params)", "run: () => openInTab(api, ROUTES.participants, props.params)"))
  const leaf = async (text: string) => {
    const s = spies(), make = await compileReal(text, ["JobLeaf"], { Show: solid.Show, RE_JOB: /^.+$/, useJobView: () => ({ loaded: () => undefined, failed: () => undefined }), jobHeader: () => ({ crumbs: [] }),
      Page: (p: any) => ({ page: p }), colors: () => ({}), ROUTES, ...s })
    const r = root(() => make.JobLeaf({ c: { api: {}, rootKey: () => 0 }, params, leaf: "participants", children: () => ({ body: true }) })), page = (r.out as any)().page
    page.up(); expect(s.navs).toEqual([{ name: ROUTES.job, data: params }]); expect(s.tabs).toEqual([]); plain(s.navs[0]); r.dispose()
  }
  await leaf(leafText)
  await killedAsync(leaf, leafText, swapOnce(leafText, "up={() => navigate(props.c.api, ROUTES.job, props.params)}", "up={() => openInTab(props.c.api, ROUTES.job, props.params)}"))
})

hostTest("Open sessions stays an in-place page whose data survives the JSON copy a tab would take; one mutant killed", () => {
  const open = (text: string) => {
    const s: any = { navs: [] as any[], tabs: [] as any[] }
    const { openSessionsPage } = compile(text, ["openSessionsPage"], { outerRoute: () => origin, ROUTES, navigate: (_api: any, name: string, data: any) => s.navs.push({ name, data }), openInTab: (_api: any, name: string, data: any) => s.tabs.push({ name, data }) })
    openSessionsPage({ closeMenu() {}, api: { ui: { dialog: { clear() {} } } } })
    expect(s.navs).toEqual([{ name: ROUTES.open, data: { returnRoute: origin } }]); expect(s.tabs).toEqual([]); plain(s.navs[0].data)
  }
  const code = between(openText, "export const openSessionsPage", "export function OpenRoute")
  open(code); killedByAssertion(open, code, swapOnce(code, "navigate(c.api, ROUTES.open,", "openInTab(c.api, ROUTES.open,"))
  // Details and Mention are exercised against the real actions.tsx in v2-sessions.test.ts, which now also asserts that neither opens a tab.
})

// ───────────────────────── 3. pages follow the route's data, as the ACTUAL host supplies it ─────────────────────────
//
// The producer is run, not modelled: the host's own PluginRoute source (a memo over id/name/data, a keyed Show, and a PLAIN `{ data }` object per mount) over
// the host's own store.js (`createStore`, and the router's `setStore(reconcile(route))`), its one `solid-js` import rebound to the browser Solid used everywhere
// here. On a same-name move reconcile keeps `route.data.data` the SAME store
// proxy and merges fields into it, so the memo does not recompute, the page stays mounted, and the `data` a page destructures once is that live proxy. A nested
// object is merged in place unless reconcile's default key `id` differs, as when a foreign plugin's return route changes plugin: then it is REPLACED. Only a
// data object that appears or disappears re-keys the Show and remounts. No current host passes `props.data` as a getter, so none is modelled; the console's
// registrations still destructure `data`, and what these tests establish is that the existing wrappers are correct behind this producer, not that anything was fixed.
const hostStore = !HOST ? undefined as any : (() => {
  const js = read(hostPath("packages/tui/node_modules/solid-js/store/dist/store.js")).replace(/^import .*$/m, "").replace(/^export \{[^}]*\};?\s*$/m, "")
  return new Function("batch", "$PROXY", "$TRACK", "getListener", "createSignal", `${js}; return { createStore, reconcile }`)(solid.batch, solid.$PROXY, solid.$TRACK, solid.getListener, solid.createSignal) as { createStore: any; reconcile: any }
})()
const pluginRouteText = HOST ? between(read(hostPath("packages/tui/src/plugin/render.tsx")), "export function PluginRoute", "// The nearest enclosing slot") : ""
const pageTail = tuiText.slice(tuiText.indexOf("export default Plugin.define")).replace("export default", "const plugin =")
const settled = (x: any) => { while (typeof x === "function") x = x(); return x } // a component's accessor, resolved as the renderer would

const wrappers: any[] = [
  { page: "job", text: jobText, start: "export function JobRoute(", end: "function JobRouteForJob", keyed: "job", archive: true,
    callback: "{(_key) => <JobRouteForJob c={props.c} params={{ ...props.params }} />}" },
  { page: "plan", text: planText, start: "function JobLeaf(", end: "function JobLeafForJob", keyed: "job", archive: true,
    callback: "{(_key) => <JobLeafForJob {...props} params={{ ...props.params }} />}" },
  { page: "session", text: openText, start: "export function SessionRoute", end: "function SessionDetails(", keyed: "sessionId", archive: false,
    callback: "{(_id) => <SessionDetails c={props.c} params={{ ...props.params }} />}" },
]

hostTest("v2 pages follow the route's data under the host's actual PluginRoute and store: a nested or replaced return route reaches the mounted page without a remount, another job or archive flag remounts; real compiled wrappers, fourteen mutants killed", async () => {
  for (const w of wrappers) {
    const code = between(w.text, w.start, w.end), key = w.keyed === "job" ? "String(props.params?.job)" : "String(props.params?.sessionId)"
    const names = w.page === "plan" ? [ROUTES.plan, ROUTES.participants] : [w.page === "job" ? ROUTES.job : ROUTES.session]
    const drive = async (text: string, only: string[] = names) => {
      for (const name of only) {
        const mounts: any[] = [], stub = (p: any) => { mounts.push([p.params[w.keyed], p.params.archive]); return { mounted: p } }, inert: Record<string, any> = { JobRoute: () => null, PlanRoute: () => null, ParticipantsRoute: () => null, SessionRoute: () => null }
        // the wrapper under test, with the console's real glue around it and a stub for the page it mounts
        if (w.page === "job") inert.JobRoute = (await compileReal(text, ["JobRoute"], { JobRouteForJob: stub })).JobRoute
        if (w.page === "plan") Object.assign(inert, await compileReal([text, between(planText, "export function PlanRoute", "function PlanPage"), between(planText, "export function ParticipantsRoute", "function ParticipantsPage")].join("\n"),
          ["PlanRoute", "ParticipantsRoute"], { JobLeafForJob: stub, PlanPage: () => null, ParticipantsPage: () => null }))
        if (w.page === "session") inert.SessionRoute = (await compileReal(text, ["SessionRoute"], { SessionDetails: stub })).SessionRoute
        // the console's real registrations (tui.tsx as committed), then the host's real PluginRoute over a real reconciled store
        const pages: any[] = [], api: any = { options: {}, data: { on: () => () => {} }, ui: { router: { register: (p: any) => pages.push(p) }, slot() {} }, keymap: { layer() {} } }
        const { plugin } = await compileReal(pageTail, ["plugin"], { createRoot: solid.createRoot, onCleanup: solid.onCleanup, Plugin: { define: (x: any) => x }, ID, ROUTES, setClockSource() {}, clockSetting: () => undefined,
          createConsole: () => ({ dispose() {}, rootKey: () => 0 }), ownStream: () => undefined, rebind: async () => {}, fire() {}, createClipboard: () => ({ dispose() {} }), createHostClipboard() {}, createRendererClipboardAdapter() {}, OpenRoute: () => null, Guard: () => null, Sidebar: () => null, CursorMenuHost: () => null, showJobs() {}, openSessionsPage() {}, ...inert })
        const undo = plugin.setup(api), renders = Object.fromEntries(pages.map((p) => [p.name, p.render]))
        const route = (data?: any) => ({ type: "plugin", id: ID, name, ...(data ? { data } : {}) })
        const data = (job: string, archive: boolean, returnRoute: any) => ({ job, sessionId: job, archive, returnRoute })
        const [store, setStore] = hostStore.createStore(route(data("p/a", false, { type: "home" })))
        const go = (d?: any) => setStore(hostStore.reconcile(route(d))) // the router's navigate
        const { PluginRoute } = await compileReal(pluginRouteText, ["PluginRoute"], { createMemo: solid.createMemo, createComponent: solid.createComponent,
          usePlugin: () => ({ route: (_id: string, n: string) => renders[n] }), useRoute: () => ({ data: store }), PluginBoundary: (p: any) => p.children })
        const r = root(() => PluginRoute({ fallback: () => null })), mounted = () => settled(r.out).mounted, seen = () => JSON.stringify(mounted().params.returnRoute)
        const foreign = { type: "plugin", id: "other.a", name: "stats", data: { q: 1 } }
        mounted(); expect(mounts).toEqual([["p/a", false]]); expect(seen()).toBe(JSON.stringify({ type: "home" }))
        go(data("p/a", false, origin)) // a return-route-only move: the nested object is merged in place (home → session)
        expect(mounts.length).toBe(1); expect(seen()).toBe(JSON.stringify(origin))
        go(data("p/a", false, foreign)) // another plugin's return route: reconcile's key `id` differs, so the nested object is REPLACED
        expect(mounts.length).toBe(1); expect(seen()).toBe(JSON.stringify(foreign))
        go(data("p/b", false, foreign)); mounted(); expect(mounts).toEqual([["p/a", false], ["p/b", false]]); expect(seen()).toBe(JSON.stringify(foreign)) // another job: a fresh page on the current data
        if (w.archive) { go(data("p/b", true, foreign)); mounted(); expect(mounts.length).toBe(3); expect(mounts.at(-1)).toEqual(["p/b", true]) } // the archive flag flips
        const before = mounts.length
        go(); go(data("p/c", false, { type: "home" })); mounted() // the data object disappears and returns: the one real replacement, answered by a fresh render
        expect(mounts.length).toBeGreaterThan(before); expect(mounts.at(-1)).toEqual(["p/c", false]); expect(seen()).toBe(JSON.stringify({ type: "home" }))
        r.dispose(); undo()
      }
    }
    await drive(code)
    // Only mutants the actual producer discriminates. A copy made ONCE at mount is no longer a single case: a shallow spread keeps the nested proxy, which reconcile
    // updates in place, so it is wrong only when the nested object is replaced; a deep snapshot is wrong at the first nested change. (A reference held from mount is
    // the stable proxy and is equivalent, so it is not a mutant.)
    const callback = (body: (jsx: string) => string) => w.callback.replace(/^\{(\(\w+\)) => (<.*>)\}$/, (_m: string, arrow: string, jsx: string) => `{${arrow} => { ${body(jsx)} }}`)
    const mutants: Array<[string, string]> = [
      [w.callback, callback((jsx) => `const frozen = { ...props.params }; return ${jsx.replace("{ ...props.params }", "frozen")}`)], // shallow copy made once at mount
      [w.callback, callback((jsx) => `const snap = JSON.parse(JSON.stringify(props.params ?? {})); return ${jsx.replace("{ ...props.params }", "snap")}`)], // deep snapshot made once at mount
      [key, `${key} + JSON.stringify(props.params?.returnRoute)`], // a return-route change remounts
      [key, '"frozen"'], // another job or session does not
    ]
    if (w.archive) mutants.push([":${props.params?.archive === true}", ""]) // the archive flag is not in the key
    for (const [from, to] of mutants) await killedAsync((text) => drive(text, [names[0]!]), code, swapOnce(code, from, to))
  }
})

// ───────────────────────── 4. saved layouts are one more strip source ─────────────────────────

const presenceText = source("presence.ts")
const stripText = between(presenceText, "export const clientStrip", "/** Every invocation")
const saved = { global: ["ses_b", "ses_c"], cwd: { "C:\\proj\\a": ["ses_c", "ses_d"], "C:\\proj\\empty": [] as string[] } }
const tabsApi = (enabled: boolean, own: string[], scopes?: () => unknown) => ({ ui: { tabs: { enabled: () => enabled, list: () => own.map((sessionID) => ({ sessionID, title: sessionID })), ...(scopes ? { scopes } : {}) } } })

test("saved layouts join the window's own tabs as another strip source: read even with tabs off, a neutral place naming a folder's layout, every place a session is open, same-named folders kept apart, the window's own saved copy not counted twice, none from a host without scopes(); seven mutants killed", () => {
  const check = (text: string) => {
    const { clientStrip, savedStrips } = compile(text, ["clientStrip", "savedStrips"])
    expect(savedStrips(tabsApi(true, ["ses_a"]))).toEqual([]) // an older host adds nothing and fails nothing
    const strips = savedStrips(tabsApi(true, ["ses_a"], () => saved))
    expect(strips.map((s: any) => [s.key, s.enabled, s.place, s.tabs.map((t: any) => t.sessionID)])).toEqual([
      ["saved:global", true, "saved tabs", ["ses_b", "ses_c"]], ["saved:cwd:C:\\proj\\a", true, "saved tabs: a", ["ses_c", "ses_d"]], ["saved:cwd:C:\\proj\\empty", true, "saved tabs: empty", []]])
    const both = (enabled: boolean, own = ["ses_a", "ses_b"]) => { const a = tabsApi(enabled, own, () => saved); return native.stripRoots([clientStrip(a), ...savedStrips(a)]) }
    // Every strip holding a session is one of its places, this window first.
    expect(both(true).map((r) => [r.id, r.place, r.sources])).toEqual([["ses_a", "this window", ["client"]], ["ses_b", "this window, saved tabs", ["client", "saved:global"]],
      ["ses_c", "saved tabs, saved tabs: a", ["saved:global", "saved:cwd:C:\\proj\\a"]], ["ses_d", "saved tabs: a", ["saved:cwd:C:\\proj\\a"]]])
    // This window's own scope is one of the saved layouts: the same strip, so the same place, not a second one.
    expect(both(true, ["ses_b", "ses_c"]).map((r) => [r.id, r.place])).toEqual([["ses_b", "this window"], ["ses_c", "this window, saved tabs: a"], ["ses_d", "saved tabs: a"]])
    expect(both(false).map((r) => [r.id, r.place])).toEqual([["ses_b", "saved tabs"], ["ses_c", "saved tabs, saved tabs: a"], ["ses_d", "saved tabs: a"]]) // tabs off: no own strip, the saved layouts are still read
    // Two different layouts whose folders share a last name stay two places: each is named by its whole path.
    const twin = tabsApi(true, [], () => ({ global: [], cwd: { "C:\\one\\worktree": ["ses_shared", "ses_a"], "C:\\two\\Worktree\\": ["ses_shared", "ses_b"], "C:\\three\\solo": ["ses_c"] } }))
    expect(native.stripRoots([clientStrip(twin), ...savedStrips(twin)]).map((r) => [r.id, r.place])).toEqual([["ses_shared", "saved tabs: C:\\one\\worktree, saved tabs: C:\\two\\Worktree\\"], ["ses_a", "saved tabs: C:\\one\\worktree"], ["ses_b", "saved tabs: C:\\two\\Worktree\\"], ["ses_c", "saved tabs: solo"]])
  }
  check(stripText)
  for (const [from, to] of [
    ["place, enabled: true,", "place, enabled: api.ui.tabs.enabled(),"], // tied to the window's tabs switch
    ['const SAVED = "saved tabs"', 'const SAVED = "another window"'], // presence it cannot know
    ["...dirs.map(([directory, ids]) => strip(`saved:cwd:${directory}`, label(directory), ids))", "...[]"], // the directory strips dropped
    ["`${SAVED}: ${count.get(name(d))! > 1 ? d : folder(d)}`", "SAVED"], // the folder not named
    ["count.get(name(d))! > 1 ? d : folder(d)", "folder(d)"], // two folders with one last name collapse into one place
    ["if (!saved) return []", 'if (!saved) return [{ key: "saved:global", place: SAVED, enabled: true, tabs: [] }]'], // a strip invented for a host that has none
  ] as const) killedByAssertion(check, stripText, swapOnce(stripText, from, to))
  // The own-copy rule lives in the core: without it the window's own saved copy is a second, invented place.
  const coreSlice = between(read(join(import.meta.dir, "../../../src/tui/core/session-v2.ts")), "export const validSession", "export const sessionGone")
  const ownCopy = (text: string) => {
    const { stripRoots } = compile(text, ["stripRoots"]), { clientStrip, savedStrips } = compile(stripText, ["clientStrip", "savedStrips"]), a = tabsApi(true, ["ses_b", "ses_c"], () => saved)
    expect(stripRoots([clientStrip(a), ...savedStrips(a)]).map((r: any) => r.place)).toEqual(["this window", "this window, saved tabs: a", "saved tabs: a"])
  }
  ownCopy(coreSlice)
  killedByAssertion(ownCopy, coreSlice, swapOnce(coreSlice, ' && !(own && strip !== own && strip.key.startsWith("saved:") && ids(strip) === ids(own))', ""))
})

hostTest("the console's strips are the window's own tabs first, then other live windows' roots, then the saved layouts; four mutants killed", () => {
  const code = between(source("shared.tsx"), "export function createConsole", "/** Why the window has no ISC root").replace("import.meta.dir", '"C:/pkg/src/tui/v2"')
  const check = (text: string) => {
    const a: any = { ui: {}, data: {} }
    const make = compile(text, ["createConsole"], { ...solid, Flights, join, RootWatch: class { close() {} }, run: async () => ({}), readJobs: async () => ok({ root: "x", jobs: [] }), keySet: () => new Set(), revOf: () => null,
      ownIscCli: () => "C:/isc.ts", runtimeRefusal: () => null, configOf: (_h: any, base: any) => base, freshBinding: async () => { throw new Error("not under test") }, refusedRun: () => ({ ok: false }),
      clientStrip: () => ({ key: "client" }), savedStrips: () => [{ key: "saved:global" }, { key: "saved:cwd:x" }], liveStrip: () => [{ key: "live" }], presenceOf: () => undefined,
      LiveWindows: class { epoch = 0; membership = 0; sample = null; roots = []; mount() { return () => {} } connected() {} } })
    const r = root(() => make.createConsole(a))
    expect(r.out.strips().map((s: any) => s.key)).toEqual(["client", "live", "saved:global", "saved:cwd:x"]); r.dispose()
  }
  check(code)
  killedByAssertion(check, code, swapOnce(code, "[clientStrip(api), ...liveStrip(liveRoots()), ...savedStrips(api)]", "[...savedStrips(api), ...liveStrip(liveRoots()), clientStrip(api)]"))
  killedByAssertion(check, code, swapOnce(code, "[clientStrip(api), ...liveStrip(liveRoots()), ...savedStrips(api)]", "[clientStrip(api), ...liveStrip(liveRoots())]"))
  killedByAssertion(check, code, swapOnce(code, "[clientStrip(api), ...liveStrip(liveRoots()), ...savedStrips(api)]", "[clientStrip(api), ...savedStrips(api), ...liveStrip(liveRoots())]"))
  killedByAssertion(check, code, swapOnce(code, "[clientStrip(api), ...liveStrip(liveRoots()), ...savedStrips(api)]", "[clientStrip(api), ...savedStrips(api)]"))
})

hostTest("a change in the saved layouts refreshes the presence read through the existing effect, with no watcher of the console's own; an untracked source would not; mutant killed", async () => {
  const code = `${stripText}\n${between(presenceText, "export function usePresence", "/** Native focus")}`
  const check = async (text: string) => {
    const [layout, setLayout] = solid.createSignal({ global: ["ses_b"], cwd: {} }), seen: string[][] = []
    const a: any = { data: { listen: () => () => {} }, ui: tabsApi(true, ["ses_a"], () => layout()).ui }
    const make = compile(text, ["clientStrip", "savedStrips", "usePresence"], { ...solid, revOf: () => null, Coalesce: class extends Coalesce { constructor(fn: any) { super(fn, 0) } }, nativeReader: () => ({}),
      readNative: async (strips: any[]) => { seen.push(strips.flatMap((s) => s.tabs.map((t: any) => t.sessionID))); return { roots: [], sessions: new Map(), active: new Set(), errors: new Map(), at: seen.length } } })
    const c: any = { api: a, strips: () => [make.clientStrip(a), ...make.savedStrips(a)], live: { membership: 0, mount: () => () => {} }, home: () => null, setOpenActive() {} }
    const r = root(() => make.usePresence(c)); await tick(); expect(seen).toEqual([["ses_a", "ses_b"]])
    setLayout({ global: ["ses_b", "ses_new"], cwd: {} }); await tick(); expect(seen.at(-1)).toEqual(["ses_a", "ses_b", "ses_new"]) // another window saved a tab: read again
    const reads = seen.length; await tick(); expect(seen.length).toBe(reads); r.dispose() // and no polling of its own
  }
  await check(code)
  await killedAsync(check, code, swapOnce(code, "const saved = (api.ui.tabs as TabsApi).scopes?.()", "const saved = untrack(() => (api.ui.tabs as TabsApi).scopes?.())"))
})

// ───────────────────────── 5. only a server-proved deletion drops a saved ID ─────────────────────────

const CLIENT = hostPath("packages/client/src/promise/generated")
const { declared }: any = HOST ? compile(between(read(`${CLIENT}/client.ts`), "function declared", "function isContentType"), ["declared"]) : {} // the real thrower of a declared 404
const { isSessionNotFoundError }: any = HOST ? compile(between(read(`${CLIENT}/types.ts`), "export const isSessionNotFoundError", "export type MessageNotFoundError"), ["isSessionNotFoundError"]) : {}
const { ClientError }: any = HOST ? compile(between(read(`${CLIENT}/client-error.ts`), "export class ClientError"), ["ClientError"]) : {}
const body = (tag: string, extra: object = {}) => ({ _tag: tag, message: `${tag} fixture`, ...extra })
const nativeText = read(join(import.meta.dir, "../../../src/tui/core/session-v2.ts"))
const build = (text = nativeText) => {
  const js = ts.transpileModule(text.replace(/^import .*$/gm, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace(/^export /gm, "")
  return new Function("agentUuid", "projectName", "unknownPresence", "cells", "headCells", "stamp", `${js}; return {sessionGone,readNative,nativeTree,nativeRows}`)(model.agentUuid, model.projectName, model.unknownPresence, model.cells, model.headCells, model.stamp) as typeof native
}
const sess = (id: string, parentID?: string): native.NativeSession => ({ id, ...(parentID ? { parentID } : {}), projectID: "project", agent: "builder-gpt", model: { providerID: "openai", id: "gpt-6.1-sol" }, title: id, location: { directory: "C:/fixture/demo" }, time: { created: 1, updated: 1 } })
const strip = (place: string, ...ids: string[]): native.TabStrip => ({ key: place, place, enabled: true, tabs: ids.map((sessionID) => ({ sessionID })) })
/** A server: a stored session answers; any other ID gets the declared 404 the real client would throw, naming that ID. `fail` overrides one ID's answer. */
function server(sessions: native.NativeSession[], fail: Record<string, unknown> = {}, running: string[] = []) {
  const stored = new Map(sessions.map((s) => [s.id, s])), gets: string[] = []
  return { gets, peek: (_id: string): native.NativeSession | undefined => undefined, active: async () => Object.fromEntries(running.map((id) => [id, { type: "running" as const }])),
    get: async (id: string) => { gets.push(id); if (id in fail) throw fail[id]; const found = stored.get(id); if (found) return found; throw declared(body("SessionNotFoundError", { sessionID: id, message: `Session not found: ${id}` })) } }
}

hostTest("sessionGone is the client's own typed-404 guard plus an identity check, and nothing else counts; three mutants killed", () => {
  const values = [declared(body("SessionNotFoundError", { sessionID: "ses_a" })), declared(body("SessionNotFoundError", { sessionID: "ses_other" })), declared(body("SessionNotFoundError")),
    declared(body("UnauthorizedError")), declared(body("InvalidRequestError")), declared(body("LocationNotFoundError", { sessionID: "ses_a" })), declared({ message: "a 404 body without a tag" }),
    new ClientError("Transport", { cause: new Error("offline") }), new ClientError("UnexpectedStatus", { detail: "404" }), new Error("missing ses_a"),
    "SessionNotFoundError", null, undefined, 404, { _tag: 5, sessionID: "ses_a" }, { _tag: "SessionNotFoundError", sessionID: "ses_a" }]
  const check = (mod: typeof native) => {
    for (const v of values) expect(mod.sessionGone(v, "ses_a")).toBe(isSessionNotFoundError(v) && (v as any).sessionID === "ses_a") // the client's guard, with the ID
    expect(values.filter((v) => mod.sessionGone(v, "ses_a")).length).toBe(2) // the thrown Error and an equivalent plain envelope; nothing else
    expect(mod.sessionGone(values[0], "ses_b")).toBe(false) // the envelope names ses_a, not ses_b
  }
  check(build())
  const checkText = (text: string) => check(build(text))
  for (const [from, to] of [
    [' && "sessionID" in error && error.sessionID === id', ""], // any session's 404 counts
    ['error._tag === "SessionNotFoundError"', 'typeof error._tag === "string"'], // any tagged error naming the session counts
    ['"_tag" in error && error._tag === "SessionNotFoundError" && ', ""], // the tag is not checked
  ] as const) killedByAssertion(checkText, nativeText, swapOnce(nativeText, from, to))
})

hostTest("readNative changes nothing until its reader confirms deletions, then drops only what that proves; old-host controls keep the Unknown root; a parent's loss never drops a live child; six mutants killed", async () => {
  const check = async (mod: typeof native) => {
    const confirmed = (s: ReturnType<typeof server>) => ({ ...s, deleted: mod.sessionGone }) // the reader of a host that offers saved layouts
    // OLD HOST (no confirmation), success: a live candidate is a plain Idle root
    const fine = await mod.readNative([strip("client", "ses_live")], server([sess("ses_live")]))
    expect(fine.roots.map((r) => r.id)).toEqual(["ses_live"]); expect(mod.nativeTree(fine).map((n) => [n.id, n.state.label])).toEqual([["ses_live", "Idle"]])
    // OLD HOST, typed 404: exactly as before, the deleted ID stays an Unknown root with the server's words, and the live one is unaffected
    const old = await mod.readNative([strip("client", "ses_live", "ses_gone")], server([sess("ses_live")]))
    expect(old.roots.map((r) => r.id)).toEqual(["ses_live", "ses_gone"]); expect(old.errors.get("ses_gone")).toBe("Session not found: ses_gone")
    expect(mod.nativeTree(old).map((n) => [n.id, n.state.label])).toEqual([["ses_live", "Idle"], ["ses_gone", "Unknown"]])
    // NEW CAPABILITY, success: unchanged
    const fineNew = await mod.readNative([strip("client", "ses_live")], confirmed(server([sess("ses_live")])))
    expect(fineNew.roots.map((r) => r.id)).toEqual(["ses_live"]); expect(mod.nativeTree(fineNew).map((n) => [n.id, n.state.label])).toEqual([["ses_live", "Idle"]])
    // NEW CAPABILITY, the same typed 404: omitted from the roots, the live one unaffected and still Idle
    const gone = await mod.readNative([strip("client", "ses_live", "ses_gone")], confirmed(server([sess("ses_live")])))
    expect(gone.roots.map((r) => r.id)).toEqual(["ses_live"]); expect(mod.nativeTree(gone).map((n) => [n.id, n.state.label])).toEqual([["ses_live", "Idle"]])
    expect((await mod.readNative([strip("client", "ses_gone")], confirmed(server([])))).roots).toEqual([]) // every candidate deleted: nothing listed
    // an inspected (Details) session that is deleted keeps the server's explanation but is no root
    const inspected = await mod.readNative([], confirmed(server([])), undefined, "ses_gone")
    expect(inspected.roots).toEqual([]); expect(inspected.errors.get("ses_gone")).toBe("Session not found: ses_gone")
    // anything else the server or transport says leaves the candidate a root, Unknown, and never Idle, even with the capability
    for (const [label, failure] of [["transport", new ClientError("Transport", { cause: new Error("offline") })], ["unauthorized", declared(body("UnauthorizedError"))], ["bad request", declared(body("InvalidRequestError"))],
      ["another 404 tag", declared(body("LocationNotFoundError", { sessionID: "ses_x" }))], ["404 without a tag", declared({ message: "gone" })], ["unexpected status", new ClientError("UnexpectedStatus", { detail: "502" })],
      ["tag without an id", declared(body("SessionNotFoundError"))], ["tag naming another session", declared(body("SessionNotFoundError", { sessionID: "ses_other" }))], ["plain error", new Error("boom")]] as const) {
      const read = await mod.readNative([strip("client", "ses_x", "ses_live")], confirmed(server([sess("ses_live")], { ses_x: failure }))), tree = mod.nativeTree(read)
      expect([label, tree.map((n) => n.id).sort()]).toEqual([label, ["ses_live", "ses_x"]]) // not dropped
      expect([label, tree.find((n) => n.id === "ses_x")!.state.label]).toEqual([label, "Unknown"]) // and not Idle
      expect(tree.find((n) => n.id === "ses_live")!.state.label).toBe("Idle")
    }
    // a child whose PARENT was deleted is live evidence: it stays, unresolved and Unknown; the parent, if also listed, is the one dropped
    const orphan = await mod.readNative([strip("client", "ses_child")], confirmed(server([sess("ses_child", "ses_parent")]))), node = mod.nativeTree(orphan)[0]!
    expect([orphan.roots.map((r) => r.id), node.resolved, node.state.label]).toEqual([["ses_child"], false, "Unknown"])
    expect((await mod.readNative([strip("client", "ses_child", "ses_parent")], confirmed(server([sess("ses_child", "ses_parent")])))).roots.map((r) => r.id)).toEqual(["ses_child"])
    // cached metadata is not re-verified and no history is read: a cached ID costs no request at all
    const cached = server([]), withCache = confirmed({ ...cached, peek: (id: string) => id === "ses_cached" ? sess("ses_cached") : undefined })
    expect((await mod.readNative([strip("client", "ses_cached")], withCache)).roots.map((r) => r.id)).toEqual(["ses_cached"]); expect(cached.gets).toEqual([])
  }
  await check(build())
  for (const [from, to] of [
    ["    if (gone.has(tab.id)) continue\n", "\n"], // a confirmed deletion stays a root
    ["if (reader.deleted?.(e, id)) gone.add(id)", "gone.add(id)"], // every failure counts as a deletion, on every host
    ["if (reader.deleted?.(e, id)) gone.add(id)", "if (reader.deleted) gone.add(id)"], // the capability alone drops every candidate that failed
    ["if (reader.deleted?.(e, id)) gone.add(id)", "if (sessionGone(e, id)) gone.add(id)"], // the gate removed: the core prunes by itself, on an older host too
    ["errors.set(id, why(e)); if (reader.deleted", "if (reader.deleted"], // the explanation is lost
    ["if (reader.deleted?.(e, id)) gone.add(id)", "if (reader.deleted?.(e, (e as any).sessionID)) gone.add(id)"], // the envelope's own ID trusted: a missing parent drops its child
  ] as const) await killedAsync((text) => check(build(text)), nativeText, swapOnce(nativeText, from, to))
})

hostTest("the adapter supplies the deletion confirmation exactly when the host offers saved layouts, tabs on or off; an older host keeps every deleted ID as an Unknown root; four mutants killed", async () => {
  const code = between(presenceText, "export const nativeReader", "export const clientStrip")
  const check = async (text: string) => {
    const { nativeReader } = compile(text, ["nativeReader"], { sessionGone: native.sessionGone })
    for (const [label, scopes, enabled] of [["older host", false, true], ["older host, tabs off", false, false], ["host with saved layouts", true, true], ["host with saved layouts, tabs off", true, false]] as const) {
      const srv = server([sess("ses_live")]) // the same server for all four: its typed 404 for ses_gone is identical
      const api: any = { data: { session: { get: () => undefined } }, client: { session: { get: ({ sessionID }: any) => srv.get(sessionID), active: () => srv.active() } },
        ui: { tabs: { enabled: () => enabled, list: () => [], ...(scopes ? { scopes: () => ({ global: [], cwd: {} }) } : {}) } } }
      const reader = nativeReader(api)
      expect([label, "deleted" in reader, reader.deleted === native.sessionGone]).toEqual([label, scopes, scopes]) // supplied with scopes() alone, and it is the core's predicate
      const read = await native.readNative([strip("client", "ses_live", "ses_gone")], reader)
      expect([label, read.roots.map((r) => r.id)]).toEqual([label, scopes ? ["ses_live"] : ["ses_live", "ses_gone"]]) // older: still a root; saved layouts: omitted
      if (!scopes) expect([label, native.nativeTree(read).find((n) => n.id === "ses_gone")!.state.label]).toEqual([label, "Unknown"]) // and Unknown, as ever
    }
  }
  await check(code)
  for (const [from, to] of [
    ['typeof (api.ui.tabs as TabsApi).scopes === "function" ? { deleted: sessionGone } : {}', "{ deleted: sessionGone }"], // the gate removed: pruning on every host
    ["{ deleted: sessionGone } : {}", "{} : {}"], // never, even where saved layouts exist
    ['typeof (api.ui.tabs as TabsApi).scopes === "function" ?', 'typeof (api.ui.tabs as TabsApi).scopes === "function" && api.ui.tabs.enabled() ?'], // tied to the tabs switch
    ["{ deleted: sessionGone }", "{ deleted: () => true }"], // the capability alone proves every failure a deletion
  ] as const) await killedAsync(check, code, swapOnce(code, from, to))
})

hostTest("end to end: saved layouts list sessions no window of this server shows, deleted IDs vanish, unreadable ones stay Unknown, and an own tab leads with this window, then every other layout holding it", async () => {
  const { clientStrip, savedStrips } = compile(stripText, ["clientStrip", "savedStrips"])
  const a = tabsApi(true, ["ses_a"], () => ({ global: ["ses_a", "ses_run", "ses_gone"], cwd: { "C:\\proj\\a": ["ses_flaky", "ses_gone"] } }))
  const srv = server([sess("ses_a"), sess("ses_run")], { ses_flaky: new ClientError("Transport", { cause: new Error("offline") }) }, ["ses_run"])
  const read = await native.readNative([clientStrip(a), ...savedStrips(a)], { ...srv, deleted: native.sessionGone }) // a host with saved layouts, as the adapter supplies it
  expect(native.nativeRows(native.nativeTree(read)).map((r) => [r.key, r.state, r.place])).toEqual([["ses_run", "Running", "saved tabs"], ["ses_a", "Idle", "this window, saved tabs"], ["ses_flaky", "Unknown", "saved tabs: a"]])
})
