import "../clock-24h.ts"
/** Behaviour probes execute the v2 implementation under real client Solid and inert JSX/host services.
 * They are NOT native input/layout qualification. Every family also runs a confusable implementation mutation. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { HOST, hostPath, hostTest, solid, SRC } from "./host.ts"
import * as model from "../../../src/tui/core/model.ts"
import * as mention from "../../../src/tui/core/mention.ts"
import * as present from "../../../src/tui/core/present.ts"
import { fuzzysort } from "../../../src/tui/core/fuzzysort.ts"
import { selectOptions } from "../../../src/tui/core/filter.ts"
import { Flights, Coalesce } from "../../../src/tui/core/flight.ts"
import { POST } from "../../../src/tui/core/run.ts"
import { menuBounds } from "../../../src/tui/core/context-menu.ts"
import { runtimeRefusal } from "../../../src/tui/core/binding.ts"
const source = (name: string) => readFileSync(join(SRC, "v2", name), "utf8")
/** Core's own fuzzysort, the one its DialogSelect imports, for the parity oracle; the console's side uses its vendored copy. */
const coreFuzzysort: any = HOST ? await import(hostPath("packages/tui/node_modules/fuzzysort/fuzzysort.js")).then((m: any) => typeof m.go === "function" ? m : m.default) : undefined
const between = (text: string, start: string, end?: string) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a + start.length) : text.length
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
function mutant(code: string, from: string, to: string) { if (!code.includes(from)) throw new Error(`mutation not applied: ${from}`); return code.replace(from, to) }
function root<T>(run: () => T) { let out!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; out = run() }); return { out, dispose } }
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const Fragment = (p: any) => p.children
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))
const tick = async () => { for (let n = 0; n < 20; n++) await Promise.resolve() }
const ok = (value: any) => ({ ok: true as const, value, at: 1, warnings: [], elapsedMs: 1 })
const ID = "acf.coordination-console", ROUTES = { job: "acf.console.job", plan: "acf.console.plan", participants: "acf.console.participants" }
const api = () => {
  const layers: Array<() => any> = [], toast: any[] = []
  let mode = "base"
  return { layers, toast, keymap: { layer: (f: () => any) => { layers.push(f) }, mode: { current: () => mode, push: (m: string) => { const prev = mode; mode = m; return () => { mode = prev } } }, shortcuts: () => ["ctrl+p"] },
    renderer: { getSelection: () => undefined, clearSelection() {}, nativeScene: { scene: true }, widthMethod: "unicode" },
    ui: { toast: { show: (t: any) => toast.push(t) }, dialog: { clear() {} }, router: { current: () => ({ type: "home" }), navigate() {} } } }
}
const color = (n: number) => ({ r: n, g: n, b: n, a: 1 })
const theme = () => ({ text: color(1), secondary: color(2) })

test("v2 route family: snapshots mutable session and foreign-plugin routes before navigation; mutation killed", () => {
  const code = between(source("host.ts"), "export const copyRoute", "/** View-role")
  const check = (text: string) => {
    const host = compile(text, ["copyRoute", "outerRoute", "navigate", "goBack"], { ID, ROUTES })
    const current: any = { type: "plugin", id: "other.plugin", name: "stats", title: "Usage statistics", data: { q: 1 } }
    const c: any = { ui: { router: { current: () => current, navigate: (r: any) => { c.last = r; Object.assign(current, r) } }, dialog: { clear() {} } } }
    const back = host.outerRoute(c); host.navigate(c, ROUTES.job, { job: "p/j", returnRoute: back })
    expect(back).toEqual({ type: "plugin", id: "other.plugin", name: "stats", title: "Usage statistics", data: { q: 1 } })
    expect(c.last.title).toBe("p/j")
    host.goBack(c, { returnRoute: back }); expect(c.last.id).toBe("other.plugin"); expect(c.last.title).toBe("Usage statistics")
    const s: any = { type: "session", sessionID: "ses_original" }, saved = host.copyRoute(s); s.sessionID = "ses_other"; expect(saved.sessionID).toBe("ses_original")
    expect(host.outerRoute({ ui: { router: { current: () => ({ type: "plugin", id: ID, name: ROUTES.plan, data: { returnRoute: saved } }) } } })).toEqual(saved)
  }
  check(code); expect(() => check(mutant(code, "{ ...route }", "route"))).toThrow()
})

hostTest.each(["12h", "24h", undefined] as const)("v2 clock: raw getter %s uses Core's locale fallback and v1 date format; two mutations killed", (value) => {
  const code = between(source("host.ts"), "export const clockSetting", "/** The host router")
  const native = readFileSync(hostPath("packages/tui/src/util/locale.ts"), "utf8")
  const { localeClock } = compile(between(native, "export function localeClock", "export function effectiveClock"), ["localeClock"])
  const check = (text: string) => {
    const { clockSetting } = compile(text, ["clockSetting"]), context = Object.freeze({ get clock() { return value } })
    expect(clockSetting(context)).toBe(value)
    model.setClockSource(() => clockSetting(context))
    try {
      const ms = new Date(2026, 10, 1, 16, 35).getTime(), setting = value ?? localeClock()
      const time = setting === "24h" ? "16:35" : new Date(ms).toLocaleTimeString(undefined, { timeStyle: "short", hourCycle: "h12" })
      expect(model.effectiveClock()).toBe(setting); expect(model.stamp(ms)).toBe(`11-01 ${time}`); expect(model.stampYear(ms)).toBe(`2026-11-01 ${time}`)
    } finally { model.setClockSource(() => "24h") }
  }
  check(code)
  expect(() => check(mutant(code, "=> context.clock", `=> ${value === "24h" ? '"12h"' : '"24h"'}`))).toThrow()
  expect(() => check(mutant(code, "=> context.clock", "=> (context.clock as any)()"))).toThrow()
})

hostTest("v2 clock: already-drawn message, sidebar and jobs rows react to the getter; snapshot mutations killed", () => {
  const host = between(source("host.ts"), "export const clockSetting", "/** The host router")
  const setup = between(source("tui.tsx"), "      setClockSource", "      const c =")
  const check = (accessor: string, wire: string) => {
    const [clock, setClock] = solid.createSignal("24h" as model.ClockSetting | undefined)
    const { clockSetting } = compile(accessor, ["clockSetting"]), api = Object.freeze({ get clock() { return clock() } })
    compile(wire, [], { api, clockSetting, setClockSource: model.setClockSource })
    const event = { seq: 1, kind: "message", by: "user", ts: new Date(2026, 10, 1, 16, 35).toISOString() }
    const r = root(() => solid.createMemo(() => { const rows = present.jobOptions([job()], []); return [model.messageHeader(event, true).time, present.sidebarTime(rows[0].value), rows[0].footer] }))
    try {
      const before = r.out(); expect(before[0]).toBe("2026-11-01 16:35")
      setClock("12h"); const after = r.out(); expect(after[0]).toBe(`2026-11-01 ${new Date(event.ts).toLocaleTimeString(undefined, { timeStyle: "short", hourCycle: "h12" })}`)
      expect(after[1]).not.toBe(before[1]); expect(after[2]).not.toBe(before[2])
      setClock("24h"); expect(r.out()).toEqual(before)
      setClock(undefined); expect(r.out()[0]).toBe(model.stampYear(event.ts))
    } finally { r.dispose(); model.setClockSource(() => "24h") }
  }
  check(host, setup)
  expect(() => check(mutant(host, "=> context.clock", '=> "24h"'), setup)).toThrow()
  expect(() => check(host, mutant(setup, "setClockSource(() => clockSetting(api))", "const frozen = clockSetting(api); setClockSource(() => frozen)"))).toThrow()
})

test("v2 titles: every job/plan/participants destination names the job, Core alone prefixes OC; two mutations killed", () => {
  const code = between(source("host.ts"), "const destination", "export function goBack") // the shared builder, then navigate and openInTab
  const check = (text: string) => {
    const { navigate } = compile(text, ["navigate"], { ROUTES }), destinations: any[] = []
    const api = { ui: { router: { navigate: (r: any) => destinations.push(r) } } }
    for (const name of Object.values(ROUTES)) for (const job of ["demo/big-coord", "demo/other"]) navigate(api, name, { job })
    expect(destinations.map((r) => r.title)).toEqual(["demo/big-coord", "demo/other", "demo/big-coord", "demo/other", "demo/big-coord", "demo/other"])
    expect(destinations.every((r) => r.type === "plugin" && !r.title.startsWith("OC |"))).toBe(true)
    navigate(api, ROUTES.job); expect(destinations.at(-1).title).toBe("ISC jobs")
  }
  check(code)
  const removed = mutant(code, 'title: name === ROUTES.open ? "Open sessions" : name === ROUTES.session ? "Session details" : typeof data?.job === "string" ? data.job : "ISC jobs", ', "")
  expect(() => check(removed)).toThrow()
  expect(() => check(mutant(code, '? data.job :', '? `OC | ${data.job}` :'))).toThrow()
})

hostTest("native fuzzy ranking: noncontiguous/case-insensitive title, category weight, grouping and input order match Core; four mutations killed", () => {
  const native = readFileSync(hostPath("packages/tui/src/ui/dialog-select.tsx"), "utf8")
  // Compile the actual native select computations, not a second hand-written scoring oracle.
  const oracleCode = `function nativeSelect(props, store) { ${between(native, "  const filtered = createMemo", "  const rows = createMemo")} return flat() }`
  const { nativeSelect } = compile(oracleCode, ["nativeSelect"], { ...solid, fuzzysort: coreFuzzysort,
    pipe: (x: any, ...fs: any[]) => fs.reduce((v, f) => f(v), x), filter: (fn: any) => (xs: any[]) => xs.filter(fn),
    groupBy: (fn: any) => (xs: any[]) => Object.groupBy(xs, fn), entries: () => Object.entries, flatMap: (fn: any) => (xs: any[]) => xs.flatMap(fn) })
  const options = [
    { title: "demo/big-long-coordinate", category: "Active" }, { title: "demo/big-coord", category: "Archived" },
    { title: "demo/big-coordinator", category: "Active" }, { title: "bcrd", category: "Archived" },
    { title: "Active", category: "Archived" }, { title: "demo/else", category: "Active", searchText: "big coord" },
    { title: "bcrd disabled", category: "Active", disabled: true },
  ]
  const expected = (query: string) => { const r = root(() => nativeSelect({ options }, { filter: query })); r.dispose(); return r.out }
  const code = between(readFileSync(join(import.meta.dir, "../../../src/tui/core/filter.ts"), "utf8"), "export function selectOptions")
  const check = (text: string) => {
    const f = compile(text, ["selectOptions"], { fuzzysort }).selectOptions
    for (const query of ["", "bcrd", "BCRD", "big coord", "active", "archived", "not-a-job"]) expect(f(options, query)).toEqual(expected(query))
    expect(f(options, "BCRD").map((r: any) => r.title)).toContain("demo/big-coord") // substring filter cannot pass
    expect(f(options, "active")[0].title).toBe("Active") // title outranks a category-only match
  }
  check(code); expect(selectOptions(options, "bcrd")).toEqual(expected("bcrd"))
  expect(() => check(mutant(code, 'fuzzysort.go(needle, enabled, {', 'fuzzysort.go("", enabled, {'))).toThrow()
  expect(() => check(mutant(code, "r[0].score * 2 + r[1].score", "r[0].score + r[1].score * 2"))).toThrow()
  expect(() => check(mutant(code, "return [...groups.values()].flat()", "return ranked"))).toThrow()
  expect(() => check(mutant(code, ".map((r) => r.obj)", ".map((r) => r.obj).sort((a,b) => options.indexOf(a) - options.indexOf(b))"))).toThrow()
})

hostTest("native fuzzy ranking at scale: more than ten matches across both categories, weak, cased, non-ASCII and missing-key pairs match Core, and the vendored copy is what selectOptions uses; two mutations killed", () => {
  const native = readFileSync(hostPath("packages/tui/src/ui/dialog-select.tsx"), "utf8")
  const oracleCode = `function nativeSelect(props, store) { ${between(native, "  const filtered = createMemo", "  const rows = createMemo")} return flat() }`
  const { nativeSelect } = compile(oracleCode, ["nativeSelect"], { ...solid, fuzzysort: coreFuzzysort,
    pipe: (x: any, ...fs: any[]) => fs.reduce((v, f) => f(v), x), filter: (fn: any) => (xs: any[]) => xs.filter(fn),
    groupBy: (fn: any) => (xs: any[]) => Object.groupBy(xs, fn), entries: () => Object.entries, flatMap: (fn: any) => (xs: any[]) => xs.flatMap(fn) })
  const options: { title: string; category?: string; searchText?: string; disabled?: boolean; value?: string }[] = [
    { title: "tie/job", category: "Active", value: "first" }, { title: "tie/job", category: "Active", value: "second" }, // an exact tie, told apart by value
    ...Array.from({ length: 14 }, (_, i) => ({ title: `team-${String.fromCharCode(97 + i)}/job-${i}`, category: "Active" })),
    ...Array.from({ length: 12 }, (_, i) => ({ title: `old-${String.fromCharCode(97 + i)}/job-run-${i}`, category: "Archived" })),
    { title: "j-x-o-x-b far apart", category: "Active" }, { title: "JOB IN CAPITALS", category: "Archived" }, { title: "Jöb with a diaeresis", category: "Active" },
    { title: "日本/仕事 job", category: "Archived" }, { title: "no category at all" }, { title: "only searchText", searchText: "hidden keyword" }, { title: "job disabled", category: "Active", disabled: true },
  ]
  const expected = (query: string) => { const r = root(() => nativeSelect({ options }, { filter: query })); r.dispose(); return r.out }
  const code = between(readFileSync(join(import.meta.dir, "../../../src/tui/core/filter.ts"), "utf8"), "export function selectOptions")
  const check = (text: string) => {
    const f = compile(text, ["selectOptions"], { fuzzysort }).selectOptions
    for (const query of ["job", "JOB", "jb", "bj", "jxoxb", "jöb", "öb", "日本", "仕事", "hidden", "keyword", "category", "no", "zzz", "tie/job", ""]) expect(f(options, query)).toEqual(expected(query))
    const all = f(options, "job"); expect(all.length).toBeGreaterThan(10) // no cap at ten
    expect(new Set(all.map((r: any) => r.category)).size).toBeGreaterThanOrEqual(2); expect(all.map((r: any) => r.title)).not.toContain("job disabled")
    expect(f(options, "jxoxb").map((r: any) => r.title)).toContain("j-x-o-x-b far apart") // a weak, spread match is kept
    expect(f(options, "hidden").map((r: any) => r.title)).toEqual(["only searchText"]); expect(f(options, "zzz")).toEqual([]) // missing keys: positive and negative
    // Pinned independently of the oracle: the unique exact title ranks first; an exact tie comes back in the order
    // fuzzysort gives it, later option first, which is also Core's order (the oracle above runs the same query).
    expect(f(options, "team-a/job-0").map((r: any) => r.title).slice(0, 1)).toEqual(["team-a/job-0"])
    expect(f(options, "tie/job").filter((r: any) => r.title === "tie/job").map((r: any) => r.value)).toEqual(["second", "first"])
    expect(expected("tie/job").filter((r: any) => r.title === "tie/job").map((r: any) => r.value)).toEqual(["second", "first"])
  }
  check(code)
  const failsAnAssertion = /expect\(|toEqual|toBe|toContain|toBeGreaterThan/
  expect(() => check(mutant(code, "keys: [\"title\", \"category\", \"searchText\"],", "keys: [\"title\", \"category\", \"searchText\"], limit: 10,"))).toThrow(failsAnAssertion)
  expect(() => check(mutant(code, "keys: [\"title\", \"category\", \"searchText\"],", "keys: [\"title\", \"category\", \"searchText\"], threshold: 0.5,"))).toThrow(failsAnAssertion)
  // Not a mutant here: dropping the needle's toLowerCase changes nothing, as fuzzysort ignores case itself.
})

hostTest("v2 discovery family: setup state never registers keys without host providers; app-slot discovery is global; two mutations killed", () => {
  const code = source("tui.tsx").slice(source("tui.tsx").indexOf("export default Plugin.define")).replace("export default", "const plugin =")
  const check = (text: string) => {
    const a: any = api(), slots: any[] = [], c = { dispose() {} }
    let underHost = false
    a.options = {}; a.data = { on: () => () => {} }; a.ui.router.register = () => {}; a.ui.slot = (s: any) => slots.push(s)
    a.keymap.layer = (f: () => any) => { if (!underHost) throw new Error("Keymap.Provider is missing"); a.layers.push(f) }
    const { plugin } = compile(text, ["plugin"], { ...solid, h, ID, ROUTES, Plugin: { define: (p: any) => p }, setClockSource() {}, clockSetting: () => undefined, createConsole: () => c, ownStream: () => undefined, rebind: async () => {}, fire() {},
      createClipboard: () => ({ dispose() {} }), createHostClipboard() {}, createRendererClipboardAdapter() {},
      JobRoute() {}, PlanRoute() {}, ParticipantsRoute() {}, OpenRoute() {}, SessionRoute() {}, CursorMenuHost() {}, Guard() {}, Sidebar() {}, showJobs() {}, openSessionsPage() {} })
    const dispose = plugin.setup(a)
    expect(a.layers.length).toBe(0); expect(slots[0].after).toBe("sidebar.content")
    underHost = true; const render = root(() => slots.find((s) => s.append === "app").render())
    expect(a.layers.length).toBe(1)
    const layer = a.layers[0](); expect(layer.mode).toBe("global"); expect(layer.commands[0]).toMatchObject({ id: "acf.console.jobs", palette: true, slash: { name: "jobs" } })
    expect(layer.commands[1]).toMatchObject({ id: "acf.console.open", palette: true, bind: "<leader>d" }) // a default key
    render.dispose(); dispose()
  }
  check(code)
  expect(() => check(mutant(code, ', bind: "<leader>d"', ""))).toThrow(/toMatchObject|expect\(/)
  expect(() => check(mutant(code, "const c = createConsole(api)", "const c = createConsole(api); api.keymap.layer(() => ({commands:[]}))"))).toThrow()
  expect(() => check(mutant(code, 'mode: "global"', 'mode: "base"'))).toThrow()
})

hostTest("v2 Open sessions key: the command's own bind is none of the host's default keys; the comparison finds a default put in its place", () => {
  // The TUI rejects keybind settings for names it does not define (config/keybind.ts parse), so the command carries the key.
  const bind = /id: "acf\.console\.open"[^}]*bind: "([^"]+)"/.exec(source("tui.tsx"))?.[1]
  expect(bind).toBe("<leader>d") // <leader>f until 1.0.1: OpenCode v2.4.3 made it Find in session's default
  const defaults = readFileSync(hostPath("packages/tui/src/config/keybind.ts"), "utf8")
  // Each default is a comma-separated list; OpenTUI trims its entries, so "ctrl+z, <leader>d" binds <leader>d too.
  const read = (text: string) => [...text.matchAll(/keybind\(\s*"([^"]*)"/g)].flatMap((m) => m[1].split(",").map((k) => k.trim()))
  const keys = read(defaults)
  expect(keys.length).toBeGreaterThan(150); expect(keys).toContain("<leader>s"); expect(keys).toContain("<leader>y") // the reader finds the leader keys it must compare
  expect(keys).not.toContain(bind)
  // Confusable controls: the same reader and comparison, with a host default in the command's place, finds the collision,
  // also where the key follows another in a spaced list.
  const collides = (key: string) => keys.includes(key)
  expect(collides("<leader>s")).toBe(true); expect(collides(bind!)).toBe(false)
  expect(read(`"x": keybind("ctrl+z, ${bind}", "X"),`)).toContain(bind!)
})

hostTest("v2 reconciled-route family: unchanged data identity remounts job AND archive readers, and a new ISC root remounts them too; four mutations per wrapper killed", () => {
  // React-style probe compilation is eager. Give Show's `when` its normal Solid getter semantics explicitly;
  // the expression, keyed child and snapshot below are the implementation's own. Native A->B is also walked.
  for (const [file, name, inner, end] of [["job.tsx", "JobRoute", "JobRouteForJob", "function JobRouteForJob"], ["plan.tsx", "JobLeaf", "JobLeafForJob", "function JobLeafForJob"]]) {
    const code = between(source(file), `${name === "JobRoute" ? "export " : ""}function ${name}(`, end)
      .replace(/when=\{(`[^`]+`)\}/, "when={() => $1}")
    const check = (text: string) => {
      const [job, setJob] = solid.createSignal("p/a"), [archive, setArchive] = solid.createSignal(false), [rootKey, setRootKey] = solid.createSignal(0), mounts: any[] = []
      const params = { get job() { return job() }, get archive() { return archive() } }
      const Show = (p: any) => solid.Show({ get when() { return p.when() }, keyed: p.keyed, children: p.children })
      const make = compile(text, [name], { h, Show, [inner]: (p: any) => { mounts.push(p.params); return p.params } })
      const r = root(() => make[name]({ c: { rootKey }, params, leaf: "plan", children() {} }))
      r.out(); expect(mounts.map((p) => [p.job, p.archive])).toEqual([["p/a", false]])
      setJob("p/b"); r.out(); expect(mounts.map((p) => [p.job, p.archive])).toEqual([["p/a", false], ["p/b", false]])
      setArchive(true); r.out(); expect(mounts.at(-1)).toMatchObject({ job: "p/b", archive: true }); expect(mounts.length).toBe(3)
      setRootKey(1); r.out(); expect(mounts.length).toBe(4) // the same job under a new ISC root: read again, from that root
      expect(params).toBe(params); r.dispose()
    }
    check(code)
    expect(() => check(mutant(code, "String(props.params?.job)", '"p/frozen"'))).toThrow()
    expect(() => check(mutant(code, "${props.params?.archive === true}", "${false}"))).toThrow()
    expect(() => check(mutant(code, ":${props.c.rootKey()}", ""))).toThrow()
    expect(() => check(mutant(code, " keyed", ""))).toThrow()
  }
})

/** The live-window controller where a probe does not test it: no surface, no list, no sample. */
class InertLive { epoch = 0; membership = 0; sample = null; roots: string[] = []; mount() { return () => {} } connected() {} tick() {} withdraw() {} }
/** createConsole under stand-ins: its runner, config getter and binding inputs, no options. */
function consoleOf(text: string, over: Record<string, any> = {}) {
  const calls: any[] = [], closed: any[] = [], fresh: any[] = []
  const deps = { ...solid, Flights, join, RootWatch: class { close() { closed.push("watch") } }, run: async (r: any, config: any, o: any) => { calls.push({ r, config, o }); return { ok: true } },
    readJobs: over.readJobs ?? (async () => ok({ root: "x", jobs: [] })), ownIscCli: () => "C:/pkg/src/cli/isc.ts", runtimeRefusal: over.runtimeRefusal ?? (() => null), clientStrip: () => ({}), savedStrips: () => [], liveStrip: () => [], presenceOf: () => undefined, LiveWindows: InertLive,
    // The runtime the window reports, when a probe stands in for it: its executable's path and its entry (`main`).
    ...(over.runtime ? { Bun: Object.create(Bun, { main: { value: over.runtime.main } }), process: Object.create(process, { execPath: { value: over.runtime.execPath } }) } : {}),
    atRoot: compile(between(source("shared.tsx"), "export const atRoot", "const refusedRun"), ["atRoot"]).atRoot,
    refusedRun: (error: string) => ({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, aborted: false, error, elapsedMs: 0 }),
    configOf: (home: any, base: any) => ({ ...base, ...(home && !("refused" in home) ? { iscRoot: "C:/fixture/isc", iscConfigHome: "C:/fixture/home/config" } : { iscRootMissing: "not bound" }) }),
    keySet: () => new Set<string>(), revOf: (h: any) => h?.rev ?? null,
    freshBinding: async () => { fresh.push(1); over.duringProof?.(); if (over.failBinding) throw new Error("this window's server is no longer the registered one"); return { file: "C:/fixture/home/state/opencode/service-local.json", pid: 4242, nativeID: "n", stateHome: "C:/fixture/home/state", url: "http://127.0.0.1:28920" } } }
  const a = api(), make = compile(text, ["createConsole"], deps)
  const r = root(() => make.createConsole(a)), c = r.out
  return { c, calls, closed, fresh, dispose: () => { c.dispose(); r.dispose() } }
}
/** createConsole's own source; `import.meta` is a module's, so the probe gives it a fixed folder. */
const consoleCode = () => between(source("shared.tsx"), "export function createConsole", "/** Why the window has no ISC root").replace("import.meta.dir", '"C:/pkg/src/tui/v2"')

hostTest("v2 lifecycle family: reads cancel on disposal; posts/retire/interrupt do not; watch and styles close; three mutations killed", async () => {
  const code = consoleCode()
  const check = async (text: string) => {
    const { c, calls, closed } = consoleOf(text)
    await c.runner({ tool: "isc", op: "view", job: "p/j" }); await c.runner({ tool: "isc", op: "write", job: "p/j", body: "x" })
    await c.runner({ tool: "interlink-v2", op: "retire" }); await c.runner({ tool: "interlink-v2", op: "interrupt" })
    c.styles.set("x", { destroy: () => closed.push("style") }); c.dispose()
    expect(calls[0].o.signal.aborted).toBe(true); expect(calls[1].o.signal).toBeUndefined(); expect(closed).toEqual(["watch", "style"])
    expect(calls[2].o.signal).toBeUndefined(); expect(calls[3].o.signal).toBeUndefined()
    expect((await c.runner({ tool: "interlink-v1", op: "instances" })).ok).toBe(false)
  }
  await check(code)
  const cancelled = mutant(code, 'request.op === "write" || request.op === "retire" || request.op === "interrupt" ? signal', 'request.op === "NEVER" ? signal')
  await expect(check(cancelled)).rejects.toThrow()
  for (const op of ["retire", "interrupt"]) { const m = mutant(code, ` || request.op === "${op}"`, ""); await expect(check(m)).rejects.toThrow() }
})

hostTest("createConsole takes no options: its runtime is this process's Bun and its own package's CLI; the root and config home come from the bound home only; two mutations killed", async () => {
  const code = consoleCode()
  const check = async (text: string) => {
    const { c, calls, dispose } = consoleOf(text)
    expect(c.config).toMatchObject({ bun: process.execPath, iscCli: "C:/pkg/src/cli/isc.ts", iscRootMissing: "not bound" }); expect(c.config.iscRoot).toBeUndefined()
    c.setHome({ key: "k", registration: {}, settings: {}, client: null, clientMissing: "x", launcher: "none" })
    expect(c.config).toMatchObject({ iscRoot: "C:/fixture/isc", iscConfigHome: "C:/fixture/home/config" }) // read through the getter, so a rebind is seen
    await c.runner({ tool: "isc", op: "status" }); expect(calls[0].config.iscRoot).toBe("C:/fixture/isc")
    c.setHome({ refused: "no registration matches this window's server" }); expect(c.config.iscRoot).toBeUndefined()
    expect(c.launcher()).toBe("no registration matches this window's server")
    dispose()
  }
  await check(code)
  for (const [from, to] of [["get config() { return configOf(home(), { bun: process.execPath, iscCli }) }", "config: configOf(null, { bun: process.execPath, iscCli })"],
    ["{ bun: process.execPath, iscCli }) }", "{ bun: \"C:/bun.exe\", iscCli }) }"]] as const) await expect(check(mutant(code, from, to))).rejects.toThrow()
})

hostTest("the runner starts children with the window's own executable, whatever it is named; a window running a compiled program starts none; two mutations killed", async () => {
  const code = consoleCode()
  const check = async (text: string) => {
    // The real check and the real runner, under a stand-in runtime: Bun under a versioned file name (a version manager's
    // bun-1.4.4.exe) running source files is still Bun, so the runner reads and posts with that executable.
    for (const runtime of [{ execPath: "C:\\tools\\bun\\bun-1.4.4.exe", main: "C:\\acf\\packages\\cli\\src\\index.ts" }, { execPath: "/opt/bun/bin/bun-1.4.4", main: "/home/u/acf/packages/cli/src/index.ts" }]) {
      const plain = consoleOf(text, { runtimeRefusal, runtime })
      expect((await plain.c.runner({ tool: "isc", op: "status" })).ok).toBe(true); expect(plain.calls.length).toBe(1)
      expect(plain.calls[0].config.bun).toBe(runtime.execPath); plain.dispose()
    }
    // The same executable names running a compiled program's embedded entry would start that program again: every tool refuses, nothing starts.
    for (const runtime of [{ execPath: "C:\\tools\\bun\\bun-1.4.4.exe", main: "B:/~BUN/root/acf.exe" }, { execPath: "/opt/bun/bin/bun-1.4.4", main: "/$bunfs/root/acf" }]) {
      const compiled = consoleOf(text, { runtimeRefusal, runtime })
      for (const r of [{ tool: "isc", op: "status" }, { tool: "isc", op: "write", job: "p/j", body: "x" }, { tool: "interlink-v2", op: "interrupt" }]) {
        const result = await compiled.c.runner(r as any); expect(result.ok).toBe(false); expect(result.error).toContain("compiled program")
      }
      expect(compiled.calls).toEqual([]); compiled.dispose()
    }
  }
  await check(code)
  await expect(check(mutant(code, "if (runtime) return refusedRun", "if (false) return refusedRun"))).rejects.toThrow()
  // A basename rule put back beside the entry check refuses the versioned file name, even though the test's own Bun is named bun.exe.
  await expect(check(mutant(code, "const runtime = runtimeRefusal(Bun.main)", 'const runtime = runtimeRefusal(Bun.main) ?? (/^bun(?:\\.exe)?$/i.test(process.execPath.split(/[\\\\/]/).pop() ?? "") ? null : "the running executable is not bun")'))).rejects.toThrow()
})

hostTest("a new ISC root drops the old root's drafts, page positions and job lists, and bumps the key its job pages remount on; mutation killed", async () => {
  const code = consoleCode()
  const check = async (text: string) => {
    const { c, dispose } = consoleOf(text)
    c.drafts.set("p/j", { text: "for the old root", mentions: [], sending: false }); c.positions.set("p/j:false", {} as any); await c.refreshJobs()
    expect(c.jobs()).toBeDefined(); const key = c.rootKey()
    c.resetRoot()
    expect(c.drafts.size).toBe(0); expect(c.positions.size).toBe(0); expect(c.jobs()).toBeUndefined(); expect(c.goodJobs()).toBeUndefined(); expect(c.rootKey()).toBe(key + 1)
    dispose()
  }
  await check(code)
  await expect(check(mutant(code, "resetRoot: () => { c.closeMenu(); c.drafts.clear(); ", "resetRoot: () => { c.closeMenu(); "))).rejects.toThrow()
})

hostTest("the first root a console binds bumps the key pages read on, and drops nothing; mutation killed", async () => {
  const code = consoleCode()
  const check = async (text: string) => {
    const { c, dispose } = consoleOf(text)
    c.drafts.set("p/j", { text: "typed before the bind", mentions: [], sending: false }); c.positions.set("p/j:false", {} as any); await c.refreshJobs()
    const key = c.rootKey(), jobs = c.jobs()
    c.startRoot()
    expect(c.rootKey()).toBe(key + 1); expect(c.drafts.size).toBe(1); expect(c.positions.size).toBe(1); expect(c.jobs()).toBe(jobs)
    dispose()
  }
  await check(code)
  await expect(check(mutant(code, "startRoot: () => setRootKey((n) => n + 1),", "startRoot: () => {},"))).rejects.toThrow(/expect\(|toBe/)
})

hostTest("Open sessions reads the machine queue again when the root key moves, as after a first bind; a read made before is not shown; mutation killed", async () => {
  const slice = between(source("open.tsx"), "  const [queue, setQueue] = createSignal<Read<Queue>>()", "  onCleanup(() => life.abort())")
  const check = async (text: string) => {
    const reads: { root: number; resolve: (v: any) => void }[] = [], [rootKey, setRootKey] = solid.createSignal(0)
    const c: any = { flights: new Flights(), rootKey, openTop: 0 }
    const make = compile(`function page(c) { let scroll;\n${text}\n return { queue, goodQueue } }`, ["page"], { ...solid, fire: (fn: any) => void fn(),
      atRoot: (_c: any, root: number) => root, readQueue: (root: number) => new Promise((resolve) => { reads.push({ root, resolve }) }) })
    const r = root(() => make.page(c)); await tick()
    expect(reads.map((x) => x.root)).toEqual([0]) // mounted before any root was bound
    reads[0]!.resolve({ ok: false, error: "this window is not bound to its service's home yet" }); await tick()
    expect(r.out.queue()?.ok).toBe(false)
    setRootKey(1); await tick() // the first bind
    expect(r.out.queue()).toBeUndefined(); expect(reads.map((x) => x.root)).toEqual([0, 1])
    reads[1]!.resolve({ ok: true, value: { claims: [] }, at: new Date(0) }); await tick()
    expect(r.out.queue()?.ok).toBe(true); expect(r.out.goodQueue()?.ok).toBe(true)
    r.dispose()
  }
  await check(slice)
  await expect(check(mutant(slice, "createEffect(on(c.rootKey, () => { setQueue(undefined); setGoodQueue(undefined); fire(refreshQueue) }, { defer: true }))", ""))).rejects.toThrow(/expect\(|toBe|toEqual/)
})

hostTest("a read of the old ISC root is neither joined nor shown once the root changes; the runner refuses a request from another root, before it starts and after a post's proof; four mutations killed", async () => {
  const code = consoleCode(), home = (rev: number) => ({ key: "k", rev, registration: {}, settings: {}, client: null, clientMissing: "x", launcher: "none" })
  const check = async (text: string) => {
    const held: ((v: any) => void)[] = []
    const x = consoleOf(text, { readJobs: () => new Promise((resolve) => { held.push(resolve) }) }); x.c.setHome(home(1))
    const a = x.c.refreshJobs(); x.c.resetRoot(); const b = x.c.refreshJobs()
    expect(held.length).toBe(2) // the new root's read is its own, not the old root's joined
    held[0]!(ok({ root: "A", jobs: [] })); await a; expect(x.c.jobs()).toBeUndefined() // the old root's answer, after the change: not shown
    held[1]!(ok({ root: "B", jobs: [] })); await b; expect(x.c.goodJobs()?.value.root).toBe("B")
    const before = x.calls.length
    expect((await x.c.runner({ tool: "isc", op: "status" }, undefined, undefined, { root: 0 })).error).toBe("refused: this window's ISC root changed, so nothing was sent")
    expect(x.calls.length).toBe(before)
    await x.c.runner({ tool: "isc", op: "status" }, undefined, undefined, { root: 1 }); expect(x.calls.length).toBe(before + 1) // control: the current root runs
    x.dispose()
    // A new root while a post's proof is taken, as for a deferred send or an old participant menu's Wake: nothing is sent.
    let moved: any; const y = consoleOf(text, { duringProof: () => moved.c.resetRoot() }); moved = y; y.c.setHome(home(1))
    expect((await y.c.runner({ tool: "isc", op: "write", job: "p/j", body: "plain" }, undefined, undefined, { root: 0 })).error).toBe("refused: this window's ISC root changed, so nothing was sent")
    expect(y.calls).toEqual([]); y.dispose()
  }
  await check(code)
  for (const [from, to] of [["flights.run(`isc:status:${root}`", "flights.run(`isc:status`"], ["&& rootKey() === root) { setJobs(r)", ") { setJobs(r)"],
    ["expect?.root !== undefined && expect.root !== rootKey() ?", "false ?"], ["if (rootKey() !== root) return refusedRun(", "if (false) return refusedRun("]] as const)
    await expect(check(mutant(code, from, to))).rejects.toThrow(/expect\(|toBe|toEqual|Undefined/)
})

hostTest("archived jobs are read for one root: a held read of the old root is not shown after a new root, and the new root is read instead; mutation killed", async () => {
  const code = between(source("jobs.tsx"), "export function useJobs", "export function JobsDialog")
  const check = async (text: string) => {
    const held: ((v: any) => void)[] = [], [rootKey, setRootKey] = solid.createSignal(0), [good] = solid.createSignal(ok({ root: "x", jobs: [] }))
    const c: any = { flights: new Flights(), runner() {}, rootKey, goodJobs: good, jobs: good, refreshJobs: async () => {} }
    const make = compile(text, ["useJobs"], { ...solid, Coalesce, SETTLE_MS: 0, onRootChange() {}, fire: (fn: any) => void fn(), atRoot: (x: any) => x.runner,
      readArchived: () => new Promise((resolve) => { held.push(resolve) }) })
    const r = root(() => make.useJobs(c)); await tick()
    expect(held.length).toBe(1)
    setRootKey(1); held[0]!(ok({ jobs: [{ id: "old/root" }] })); await tick()
    expect(r.out.archived()).toBeUndefined(); expect(held.length).toBe(2) // the old root's answer is dropped; the new root is read
    held[1]!(ok({ jobs: [{ id: "new/root" }] })); await tick(); expect(r.out.archived()?.value.jobs[0].id).toBe("new/root")
    r.dispose()
  }
  await check(code)
  await expect(check(mutant(code, "if (untrack(c.rootKey) !== root) { arch.trigger(); return }", ""))).rejects.toThrow(/expect\(|toBe/)
})

hostTest("the message box's deferred send posts only to the root it was mounted under, naming it; torn down or under a new root it sends nothing; two mutations killed", async () => {
  const slice = between(source("job.tsx"), "  // The box posts to the root it was mounted under.", "  createEffect(() => { const d = tick();")
  const check = async (text: string) => {
    const posted: any[] = [], cleanups: (() => void)[] = []
    const make = compile(`function box(c, props, input) { const auto = () => undefined, sync = () => {}, drafts = new Map(), mentions = () => [], addressing = () => ({ to: [], wake: [] }), api = {}
      const draft = () => { let d = drafts.get(props.job); if (!d) drafts.set(props.job, d = { text: "", mentions: [], sending: false }); return d }
      ${text}; return send }`, ["box"], { untrack: (f: any) => f(), onCleanup: (f: any) => cleanups.push(f), POST, showToast() {}, fire: (fn: any) => void fn(),
      postAsUser: async (...args: any[]) => { posted.push(args); return { kind: "sent" } }, oneToast: () => undefined, postToasts: () => [] })
    let root = 0; const c = { rootKey: () => root, runner: {} }
    const send = make.box(c, { job: "p/j" }, { plainText: "hello" })
    send(); await tick(); expect(posted.length).toBe(1); expect(posted[0][4]).toMatchObject({ expect: { root: 0 } })
    root = 1; send(); await tick(); expect(posted.length).toBe(1) // a new root before the deferred send ran: nothing
    root = 0; cleanups.forEach((f) => f()); send(); await tick(); expect(posted.length).toBe(1) // torn down: nothing
  }
  await check(slice)
  for (const [from, to] of [["if (disposed || untrack(c.rootKey) !== root || !input", "if (!input"], ["{ wake, expect: { root },", "{ wake,"]] as const)
    await expect(check(mutant(slice, from, to))).rejects.toThrow(/expect\(|toBe|toMatchObject/)
})

hostTest("every post proves the binding first; only a wake passes its service file and server PID together; a failed proof or a rebind during it sends nothing; other requests prove nothing; a caller naming another binding is refused; five mutations killed", async () => {
  const code = consoleCode()
  const home = (rev: number) => ({ key: "k", rev, registration: {}, settings: {}, client: null, clientMissing: "x", launcher: "none" })
  const check = async (text: string) => {
    const good = consoleOf(text); good.c.setHome(home(1))
    await good.c.runner({ tool: "isc", op: "write", job: "p/j", body: "@a", to: ["a@p:ses_x"], wake: ["a@p:ses_x"] })
    expect(good.fresh.length).toBe(1); expect(good.calls[0].o.wake).toEqual({ serviceFile: "C:/fixture/home/state/opencode/service-local.json", hostPid: 4242 })
    await good.c.runner({ tool: "isc", op: "write", job: "p/j", body: "plain" }); await good.c.runner({ tool: "isc", op: "status" })
    expect(good.fresh.length).toBe(2); expect(good.calls[1].o.wake).toBeUndefined(); expect(good.calls[2].o.wake).toBeUndefined() // a plain post is proved, with no Wake pair
    // A caller that names its binding: run under it, refused with nothing started once another is current.
    await good.c.runner({ tool: "interlink-v2", op: "interrupt" }, undefined, undefined, { rev: 1 }); expect(good.calls.length).toBe(4)
    const stale = await good.c.runner({ tool: "interlink-v2", op: "interrupt" }, undefined, undefined, { rev: 0 })
    expect(stale.error).toBe("refused: this window's binding changed, so nothing was sent"); expect(good.calls.length).toBe(4)
    good.dispose()
    for (const body of ["@a", "plain"]) {
      const bad = consoleOf(text, { failBinding: true }); bad.c.setHome(home(1))
      const r = await bad.c.runner({ tool: "isc", op: "write", job: "p/j", body, ...(body === "@a" ? { to: ["a@p:ses_x"], wake: ["a@p:ses_x"] } : {}) })
      expect(r.ok).toBe(false); expect(r.error).toBe("refused: this window's service is unverified, so nothing was sent"); expect(bad.calls).toEqual([])
      if (body === "@a") expect(bad.c.notes().get("ses_x")).toEqual(["Error: this window's server is no longer the registered one"])
      bad.dispose()
    }
    // Rebound while the proof was taken: the post would go to a root of the old binding, so nothing is sent.
    let rebound: any; const moved = consoleOf(text, { duringProof: () => rebound.c.setHome(home(2)) }); rebound = moved; moved.c.setHome(home(1))
    expect((await moved.c.runner({ tool: "isc", op: "write", job: "p/j", body: "plain" })).error).toBe("refused: this window's binding changed, so nothing was sent"); expect(moved.calls).toEqual([])
    moved.dispose()
  }
  await check(code)
  for (const [from, to] of [['if (request.op === "write") {', "if (false) {"], ["if (who.length) wake = { serviceFile: b.file, hostPid: b.pid }", "wake = { serviceFile: b.file, hostPid: b.pid }"],
    ["wake = { serviceFile: b.file, hostPid: b.pid }", "wake = { serviceFile: b.file, hostPid: process.pid }"], ['expect && "rev" in expect && expect.rev !== revOf(home()) ?', "false ?"],
    ["if (revOf(home()) !== rev) return refusedRun(", "if (false) return refusedRun("]] as const)
    await expect(check(mutant(code, from, to))).rejects.toThrow()
})
test("v2 theme family: native tokens/surfaces and actual-color syntax cache; mutation killed", () => {
  const code = between(source("job.tsx"), "function mentionStyle", "function MessageBox")
  const check = (text: string) => {
    let value = theme(); const seen: any[] = []
    const c = { api: api(), styles: new Map() }
    const { mentionStyle } = compile(text, ["mentionStyle"], { colors: () => value, SyntaxStyle: { fromTheme: (tokens: any, owner: any) => { seen.push(owner); return { tokens } } } })
    const s = mentionStyle(c); expect(mentionStyle(c)).toBe(s); value = { ...value, secondary: color(3) }; expect(mentionStyle(c)).not.toBe(s); expect(seen.every((s) => s === c.api.renderer.nativeScene)).toBe(true)
  }
  check(code); expect(() => check(mutant(code, '[v.r, v.g, v.b, v.a]', '[v.a]'))).toThrow()
})

test("v2 toast family: one app-wide native post, not a console mirror; mutation killed", () => {
  const code = between(source("shared.tsx"), "export const showToast", "export function showDialog")
  const check = (text: string) => { const a = api(), { showToast } = compile(text, ["showToast"]); showToast(a, { message: "Not sent" }); expect(a.toast).toEqual([{ message: "Not sent" }]) }
  check(code); expect(() => check(mutant(code, "=> api.ui.toast.show(t)", "=> { api.ui.toast.show(t); api.ui.toast.show(t) }"))).toThrow()
})

hostTest("v2 /jobs family: custom live dialog reactivity keeps filter/selection on changing rows; mutation killed", () => {
  const all = source("jobs.tsx"), code = between(all, "export function JobsDialog", "  return <box") + "return {filtered,setQuery,selected,index,pick,move,listHeight}; }"
  const check = (text: string) => {
    const a = api(), [jobs, setJobs] = solid.createSignal([job("p/a"), job("p/b")]), opened: string[] = []
    const make = compile(text, ["JobsDialog"], { ...solid, selectOptions, colors: () => ({}), useTerminalDimensions: () => () => ({ width: 120, height: 40 }), useJobs: () => ({ archived: () => ok({ jobs: [], unreadable: [] }), archUpdate: () => undefined }), ...present, openJob: (_: any, v: any) => opened.push(v.id) })
    const r = root(() => make.JobsDialog({ c: { api: a, goodJobs: () => ok({ jobs: jobs() }), jobs: () => ok({ jobs: jobs() }) } })), v = r.out
    expect(v.listHeight()).toBe(3)
    v.setQuery("p/b"); expect(v.filtered().map((r: any) => r.value.id)).toEqual(["p/b"]); expect(v.listHeight()).toBe(2)
    setJobs([job("p/new"), job("p/b")]); expect(v.filtered().map((r: any) => r.value.id)).toEqual(["p/b"]); v.pick(); expect(opened).toEqual(["p/b"])
    v.setQuery(""); expect(v.filtered().length).toBe(2)
    expect(a.layers[0]().commands.map((c: any) => c.id)).toContain("dialog.select.submit"); expect(a.layers[0]().mode).toBe("modal"); r.dispose()
  }
  check(code); expect(() => check(mutant(code, "selectOptions(rows(), query())", "selectOptions(untrack(rows).slice(0,1), query())"))).toThrow()
  expect(() => check(mutant(code, "Math.min(rows, Math.floor(dims().height / 2) - 6)", "Math.floor(dims().height / 2) - 6"))).toThrow()
})
function job(id = "p/j") { return { id, path: "C:/fixture", status: "open" as const, participantCount: 1, messageCount: 1, eventCount: 1, lastActivity: "2026-10-31T12:00:00.000Z" } }

hostTest("v2 watch family: job reads follow local events; archived views do not subscribe; mutation killed", async () => {
  const code = between(source("job.tsx"), "export function useJobView", "export function ReadState")
  const check = async (text: string) => {
    for (const archive of [false, true]) {
      let reads = 0, notify: ((event: { file: string }) => void) | undefined
      const make = compile(text, ["useJobView"], { ...solid, Coalesce, CHECK_MS: 100_000, sinceRead: () => async () => {}, join, jobDir: () => "C:/fixture", jobMarkOf: async () => ({}), readView: async () => { reads++; return ok({ events: [], job: job() }) }, onRootChange: (_: any, _j: any, fn: (event: { file: string }) => void) => { notify = fn }, fire: (fn: any) => void fn(), atRoot: (c: any) => c.runner })
      const r = root(() => make.useJobView({ flights: new Flights(), runner() {}, rootKey: () => 0 }, "p/j", archive)); await tick(); expect(reads).toBe(1)
      if (archive) expect(notify).toBeUndefined()
      else { notify!({ file: "events" }); await tick(); expect(reads).toBe(2) }
      r.dispose()
    }
  }
  await check(code); await expect(check(mutant(code, "if (!archive) {", "if (archive) {"))).rejects.toThrow()
})

test("v2 offset family: negotiated editor widths preserve Unicode and explicit per-mention wake; mutation killed", () => {
  const code = between(source("mention.ts"), "export function offsets")
  const check = (text: string) => {
    let methods: any[] = []
    const { offsets } = compile(text, ["offsets"], { measureEditText: (t: string, o: any) => { methods.push(o.widthMethod); return mention.offsetWidth(t) } })
    const o = offsets("unicode"), by = "Builder-GPT@p:ses_x", before = "漢字 👩‍💻\n", start = o.offsetWidth(before)
    expect(o.mentionTrigger(`${before}@Buil`, start + 5)).toBe(start)
    const value = `${before}@${by} --wake`, m = { start, end: start + o.offsetWidth(`@${by}`), identity: by }
    expect(o.addressing(value, [m])).toMatchObject({ to: [by], wake: [by] }); expect(o.addressing(value.replace(" --wake", "\n--wake"), [m]).wake).toEqual([])
    expect(o.charAt(value, start)).toBe("@"); expect(methods.every((m) => m === "unicode")).toBe(true)
  }
  check(code); expect(() => check(mutant(code, "text.slice(indexAt(text, m.end))", "text.slice(m.end)"))).toThrow()
})

hostTest("v2 composer family: native IDs, confirmed post clears; a newer draft and uncertain sends survive; mutation killed", async () => {
  const code = between(source("job.tsx"), "function MessageBox", "  return <>") + "return { attach:(r)=>input=r, send, sync, clear, draft, text }; }"
  const check = async (text: string) => {
    const a = api(), [changed, bump] = solid.createSignal(0), mounts: Array<() => void> = []
    let sent: any, finish!: (value: any) => void
    const c: any = { api: a, drafts: new Map(), draftsChanged: changed, touchDrafts: () => bump((n: number) => n + 1), rootKey: () => 0 }
    const make = compile(text, ["MessageBox"], { ...solid, onMount: (f: () => void) => mounts.push(f), colors: () => theme(), useTerminalDimensions: () => () => ({ width: 120, height: 40 }), offsets: () => mention,
      mentionStyle: () => ({ getStyleId: () => 1 }), POST, fire: (f: any) => void f(), postAsUser: (...args: any[]) => { sent = args; return new Promise((r) => { finish = r }) }, oneToast: () => null, postToasts: () => [], showToast() {} })
    const r = root(() => make.MessageBox({ c, job: "p/j", view: () => ({ participants: [] }) })), box = r.out
    const input: any = { plainText: "hello", traits: {}, extmarks: { getAll: () => [], clear() {}, registerType: () => 1 }, focus() {}, gotoBufferEnd() {}, clear() { this.plainText = "" }, setText(t: string) { this.plainText = t } }
    box.attach(input); for (const m of mounts) m(); box.sync(); box.send(); expect(sent[2]).toBe("hello"); expect(sent[3]).toEqual([])
    expect(box.draft().sending).toBeTruthy(); input.plainText = "newer"; box.sync(); sent[4].onSent(); expect(box.draft().text).toBe("newer"); finish({}); await tick()
    input.plainText = "confirmed"; box.sync(); box.send(); sent[4].onSent(); expect(box.draft().text).toBe(""); finish({}); await tick()
    input.plainText = "uncertain"; box.sync(); box.send(); finish({}); await tick(); expect(box.draft().text).toBe("uncertain")
    expect(a.layers[0]().commands[0].id).toBe("prompt.clear"); expect(a.layers[0]().target()).toBe(input); r.dispose()
  }
  await check(code); await expect(check(mutant(code, "if (d.text === body)", "if (true)"))).rejects.toThrow()
})

hostTest("v2 completion family: @ pick uses native autocomplete IDs/mode; Esc dismisses, not page back; mutation killed", () => {
  const code = between(source("job.tsx"), "function Mentions", "  return <box") + "return {onInput,pick,hide,visible,options,selected}; }"
  const check = (text: string) => {
    const a = api(), input: any = { plainText: "@Buil", cursorOffset: 5, getTextRange: (s: number, e: number) => input.plainText.slice(s, e) }, picked: any[] = []
    const make = compile(text, ["Mentions"], { ...solid, colors: () => ({}), useTerminalDimensions: () => () => ({ width: 120, height: 40 }), offsets: () => mention, USER: model.USER, matchMentions: mention.matchMentions })
    const r = root(() => make.Mentions({ c: { api: a }, view: () => ({ participants: [{ by: "Builder-GPT@p:ses_x" }, { by: "user" }] }), anchor: () => undefined, input: () => input, ref() {}, insert: (...a: any[]) => picked.push(a) })), v = r.out
    v.onInput(); expect(v.visible()).toBe(true); expect(v.options().map((o: any) => o.identity)).toEqual(["Builder-GPT@p:ses_x"])
    expect(a.keymap.mode.current()).toBe("autocomplete"); expect(a.layers[0]().target()).toBe(input)
    const cmds = a.layers[0]().commands; expect(cmds.map((c: any) => c.id)).toContain("prompt.autocomplete.hide")
    cmds.find((c: any) => c.id === "prompt.autocomplete.select").run(); expect(picked).toEqual([["Builder-GPT@p:ses_x", 0]]); expect(v.visible()).toBe(false)
    r.dispose(); expect(a.keymap.mode.current()).toBe("base")
  }
  check(code); expect(() => check(mutant(code, 'mode.push("autocomplete")', 'mode.push("base")'))).toThrow()
})

hostTest("v2 cursor-menu family: Portal uses terminal origin, safe first selection, no click-through; mutation killed", () => {
  const code = between(source("context-menu.tsx"), "function CursorMenu(", "export function claimRight")
  const check = (text: string) => {
    const a: any = api(), mounts: Array<() => void> = [], picked: string[] = []
    const previous = { isDestroyed: false, blur() {}, focus() {} }; a.renderer.currentFocusedRenderable = previous
    class Box { position = ""; left = -1; top = -1; zIndex = 0 }
    const wrapper = new Box()
    const make = compile(text, ["CursorMenu"], { ...solid, h, Fragment, Show, For, onMount: (f: () => void) => mounts.push(f), colors: () => ({}), useTerminalDimensions: () => () => ({ width: 80, height: 25 }), menuBounds, BoxRenderable: Box, Portal: (p: any) => { p.ref(wrapper); return p.children } })
    const r = root(() => make.CursorMenu({ c: { api: a }, menu: { at: { x: 79, y: 24 }, items: [{ id: "plan", title: "Plan" }, { id: "participants", title: "Participants" }], pick: (x: string) => picked.push(x) }, close() {} }))
    for (const f of mounts) f()
    expect([wrapper.position, wrapper.left, wrapper.top, wrapper.zIndex]).toEqual(["absolute", 0, 0, 2500])
    const layer = a.layers[0](); expect(layer.mode).toBe("menu"); expect(layer.target).toBeUndefined(); layer.commands.find((c: any) => c.id === "dialog.select.submit").run(); expect(picked).toEqual(["plan"])
    const outer = r.out, e = { prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    outer.props.onMouseUp(e); expect([e.prevented, e.stopped]).toEqual([true, true]); r.dispose()
  }
  check(code); expect(() => check(mutant(code, "r.left = 0", "r.left = 8"))).toThrow()
})

hostTest("v2 page family: job scroll/draft state is window-memory, native navigation commands keep configured IDs; mutation killed", () => {
  const code = between(source("job.tsx"), "function JobPage", "  // Non-author") + "return {win,setWin,shownAll,first,latest,attach:(r)=>scroll=r}; }"
  const check = (text: string) => {
    const a = api(), c: any = { api: a, rootKey: () => 0, positions: new Map([["p/j:false", { win: { kind: "range", start: 0, end: 2 }, top: 7, shownAll: new Set([1]), seenSeq: 2 }]]) }
    const make = compile(text, ["JobPage"], { ...solid, ...model, colors: () => ({}), baseMode: () => true, navigate() {}, ROUTES, keyText: () => "ctrl+p" })
    const r = root(() => make.JobPage({ c, job: "p/j", archive: false, loaded: () => undefined, failed: () => undefined })), v = r.out
    expect(v.win()).toEqual({ kind: "range", start: 0, end: 2 }); expect(v.shownAll().has(1)).toBe(true)
    v.attach({ scrollTop: 14 }); r.dispose(); expect(c.positions.get("p/j:false").top).toBe(14)
    expect(a.layers[0]().commands.map((v: any) => v.id)).toEqual(["session.first", "session.last", "session.page.up", "session.page.down", "session.half.page.up", "session.half.page.down", "session.line.up", "session.line.down"])
  }
  check(code); expect(() => check(mutant(code, "saved?.win ?? LATEST_WINDOW", "LATEST_WINDOW"))).toThrow()
})
