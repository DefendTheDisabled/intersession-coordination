import "../clock-24h.ts"
/** Each primary session easy to find in Open sessions, and a count line. These run the real
 * tree, row layout and count on a fixture of several primaries, a running subtree, a tab here and a saved layout; the row
 * component runs under inert JSX, as the other v2 probes do. Mutations are applied once and must fail an assertion. */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { hostPath, hostTest, solid, SRC } from "./host.ts"
import * as native from "../../../src/tui/core/session-v2.ts"
import { agentUuid, cells, headCells, projectName, stamp, unknownPresence } from "../../../src/tui/core/model.ts"
import { fitRow } from "../../../src/tui/core/session-v2.ts"
import { placesKey } from "../../../src/tui/core/live-windows.ts"
const source = (name: string) => readFileSync(join(SRC, name), "utf8")
const between = (text: string, start: string, end?: string) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a + start.length) : text.length
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
/** Applied once, before the check runs; the check must then fail an assertion, not a parse or a missing name. */
function killed(check: (code: string) => void, code: string, from: string, to: string) {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  let failure: unknown
  try { check(code.replace(from, to)) } catch (e) { failure = e }
  if (failure === undefined) throw new Error(`mutation survived: ${from}`)
  if (!(failure instanceof Error) || !/expect\(|toBe|toEqual/.test(`${failure.message}${failure.stack}`) || failure instanceof SyntaxError || failure instanceof ReferenceError) throw new Error(`mutation failed by ${failure}, not an assertion: ${from}`)
}
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p } }
const For = (p: any) => (p.each ?? []).map((x: any, i: number) => p.children(x, () => i))
const Show = (p: any) => p.when ? typeof p.children === "function" ? p.children(() => p.when) : p.children : p.fallback

const NOW = Date.UTC(2026, 10, 20, 22, 0)
const s = (id: string, agent: string | undefined, model: string | undefined, title: string, dir: string, parentID?: string, updated = NOW - 60_000): native.NativeSession => ({
  id, ...(parentID ? { parentID } : {}), projectID: "p", ...(agent ? { agent } : {}), ...(model ? { model: { providerID: "x", id: model } } : {}), title, location: { directory: dir }, time: { created: NOW - 3_600_000, updated } })
/** Five primaries: one running with a Waiting subagent over a running one, one a tab here, one in a saved folder layout, one idle and agent-less. */
function fixture(): native.NativeRead {
  const list = [
    s("ses_xaaaaaaa1", "lead-opus", "opus-5-5", "Sort archives: largest jobs and a limit", "C:\\work\\coordination"),
    s("ses_xaaaaaaa2", "builder-opus", "opus-5-5", "Scanner v3 tests (@builder-opus subagent)", "C:\\work\\coordination", "ses_xaaaaaaa1"),
    s("ses_xaaaaaaa3", "reviewer-gpt", "gpt-6.1-sol", "Verify the new parser (@reviewer-gpt subagent)", "C:\\work\\coordination", "ses_xaaaaaaa2"),
    s("ses_xbbbbbbb1", "lead-opus", "opus-5-5", "q3 budget plan", "C:\\work\\platform"),
    s("ses_xccccccc1", "maker-gpt", "gpt-6.1-sol", "Disk report writer", "C:\\work\\search"),
    s("ses_xddddddd1", undefined, undefined, "Untitled", "C:\\work\\design", undefined, NOW - 7_200_000),
  ]
  const roots: native.OpenRoot[] = [
    { id: "ses_xbbbbbbb1", place: "this window", places: ["this window"], sources: ["client"] },
    { id: "ses_xccccccc1", place: "saved tabs: search", places: ["saved tabs: search"], sources: ["saved:cwd:C:\\work\\search"] },
    { id: "ses_xddddddd1", place: "saved tabs", places: ["saved tabs"], sources: ["saved:global"] },
  ]
  return { roots, sessions: new Map(list.map((x) => [x.id, x])), active: new Set(["ses_xaaaaaaa3", "ses_xccccccc1"]), errors: new Map(), at: NOW }
}
const nativeText = source("core/session-v2.ts")
const build = (text = nativeText) => compile(text.replace(/^import .*$/gm, "").replace(/^export /gm, ""), ["nativeTree", "nativeRows", "rowParts", "sessionCount"], { agentUuid, cells, headCells, projectName, stamp, unknownPresence })
const rowsOf = (m: any = build()) => m.nativeRows(m.nativeTree(fixture(), undefined, NOW)) as native.NativeRow[]

test("primary rows: the agent and model of each top-level row are its one strong part; subagent rows have none; the text is never changed; two mutations killed", () => {
  const check = (text: string) => {
    const m = build(text), rows = rowsOf(m)
    expect(rows.map((r) => r.prefix === "" ? "top" : "child")).toEqual(["top", "child", "child", "top", "top", "top"]) // the fixture does discriminate
    for (const width of [140, 100, 60]) for (const r of rows) for (const line of fitRow(r, width, 12)) {
      const parts = m.rowParts(line.text, r)
      expect(parts.map((p: any) => p.text).join("")).toBe(line.text) // nothing added, dropped or reordered
      if (r.prefix) expect(parts.some((p: any) => p.strong)).toBe(false)
    }
    const first = (r: native.NativeRow, width = 140) => m.rowParts(fitRow(r, width, 12)[0].text, r).filter((p: any) => p.strong).map((p: any) => p.text)
    expect(first(rows[0])).toEqual(["lead-opus:opus-5-5"])
    expect(first(rows[3])).toEqual(["maker-gpt:gpt-6.1-sol"]); expect(first(rows[4])).toEqual(["lead-opus:opus-5-5"])
    expect(first(rows[5])).toEqual(["agent unknown"]) // what the row shows, never an invented name
    // An identity wider than the room is broken across lines: left plain, not half-marked.
    const narrow = fitRow(rows[0], 30, 12); expect(narrow.length).toBeGreaterThan(2)
    expect(narrow.flatMap((l) => m.rowParts(l.text, rows[0])).some((p: any) => p.strong)).toBe(false)
  }
  check(nativeText)
  killed(check, nativeText, "at = row.prefix || !agent ? -1 :", "at = !agent ? -1 :")
  killed(check, nativeText, 'row.uuid.slice(0, Math.max(0, row.uuid.indexOf("@")))', 'row.uuid.slice(0, Math.max(0, row.uuid.indexOf(":")))')
})

test("SessionLine: a top row's agent bold in its own agent colour, ordinary text where none is known; subagent rows muted; Unknown warns; selection wins; three mutations killed", () => {
  const code = between(source("v2/rows.tsx"), "export function SessionLine(")
  const theme = { text: "T", textMuted: "M", warning: "W", selected: "S" }
  const check = (text: string) => {
    const { SessionLine } = compile(text, ["SessionLine"], { h, For, Show, rowParts: native.rowParts })
    const rows = rowsOf(), draw = (r: native.NativeRow, selected = false, agent: string | null = null) => SessionLine({ row: r, line: fitRow(r, 140, 12)[0], first: true, selected, theme, agent })
    const label = (el: any) => el.props.children[0], strong = (el: any) => [label(el).props.children].flat(2).filter((x: any) => x?.type === "b")
    // Two agents, two colours: each drawn in its own.
    expect(strong(draw(rows[0], false, "#5c9cf5")).map((b: any) => [b.props.children, b.props.style.fg])).toEqual([["lead-opus:opus-5-5", "#5c9cf5"]])
    expect(strong(draw(rows[3], false, "#9d7cd8")).map((b: any) => [b.props.children, b.props.style.fg])).toEqual([["maker-gpt:gpt-6.1-sol", "#9d7cd8"]])
    expect(label(draw(rows[0], false, "#5c9cf5")).props.fg).toBe("T")
    expect(strong(draw(rows[5]))[0].props.style.fg).toBe("T") // no colour known: ordinary text, still bold, never a guess
    expect(label(draw(rows[1], false, "#5c9cf5")).props.fg).toBe("M"); expect(strong(draw(rows[1], false, "#5c9cf5"))).toEqual([])
    expect(label(draw(rows[0], true, "#5c9cf5")).props.fg).toBe("S"); expect(strong(draw(rows[0], true, "#5c9cf5"))[0].props.style.fg).toBe("S")
    const unknown = { ...rows[1], node: { ...rows[1].node, state: unknownPresence("x") } }
    expect(label(draw(unknown)).props.fg).toBe("W")
    const unknownTop = { ...rows[0], node: { ...rows[0].node, state: unknownPresence("x") } } // an Unknown primary: its agent warns too, still bold
    expect(label(draw(unknownTop, false, "#5c9cf5")).props.fg).toBe("W"); expect(strong(draw(unknownTop, false, "#5c9cf5"))[0].props.style.fg).toBe("W")
    expect(draw(rows[4]).props.children[1].props.children).toBe("this window") // the place column is unchanged
  }
  check(code)
  const strongFg = 'fg: props.selected ? props.theme.selected : props.row.node.state.label === "Unknown" ? props.theme.warning : props.agent ?? props.theme.text'
  killed(check, code, "props.row.prefix ? props.theme.textMuted : props.theme.text", "props.theme.text")
  killed(check, code, strongFg, 'fg: props.selected ? props.theme.selected : props.row.node.state.label === "Unknown" ? props.theme.warning : "#5c9cf5"') // one colour for every agent
  killed(check, code, strongFg, 'fg: props.row.node.state.label === "Unknown" ? props.theme.warning : props.agent ?? props.theme.text')
  killed(check, code, strongFg, "fg: props.selected ? props.theme.selected : props.agent ?? props.theme.text")
})

/** The colour hook compiled with stand-ins; `ui` is the host's `ctx.ui` (with or without `agent.color`). */
function colourHook(text: string, api: any) {
  let effect: () => void = () => {}, answers: any = new Map()
  const m = compile(text.replace(/^import .*$/gm, "").replace(/^export /gm, ""), ["useAgentColours"], {
    createEffect: (f: () => void) => { effect = f }, createSignal: () => [() => answers, (f: (m: any) => any) => { answers = f(answers) }], fire: (w: () => Promise<unknown>) => { void w() } })
  return { m, run: async () => { effect(); await new Promise((r) => setTimeout(r, 0)); effect(); await new Promise((r) => setTimeout(r, 0)) } }
}
test("on a host without ctx.ui.agent.color every primary stays plain bold and nothing is asked; no copy of the colour rule remains; two mutations killed", async () => {
  const code = source("v2/agents.ts")
  const check = async (text: string) => {
    for (const ui of [{}, { agent: {} }, { agent: { color: "not a function" } }]) {
      const asked: string[] = []
      const api = { ui, location: { directory: "C:\\elsewhere" }, data: { location: { agent: { list: () => undefined } } }, client: { agent: { list: async (q: any) => { asked.push(q.location.directory); return { data: [] } } } } }
      const h = colourHook(text, api), rows = rowsOf(), of = h.m.useAgentColours({ api }, () => rows)
      await h.run()
      expect(asked).toEqual([]) // no list is fetched for colours that cannot be resolved
      for (const r of rows) expect(of(r)).toBeNull() // plain bold, the state before a list arrives
    }
  }
  await check(code)
  for (const [from, to] of [["if (!accessorOf(c.api)) return", "if (false) return"], ['return typeof color === "function" ? color as AgentColour : null', "return color !== undefined ? color as AgentColour : null"]] as const) {
    if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
    let failure: unknown; try { await check(code.replace(from, to)) } catch (e) { failure = e }
    if (!(failure instanceof Error) || !/expect\(/.test(failure.message)) throw new Error(`mutation survived or failed outside an assertion: ${from}`)
  }
  // The rule lives only in the host: no palette, step, hex conversion or mirrored resolver in the console's code (comments may name them).
  const code_ = (t: string) => t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
  for (const file of ["v2/agents.ts", "core/session-v2.ts", "v2/rows.tsx", "v2/open.tsx"]) expect(code_(source(file))).not.toMatch(/categorical|fromHex|\bSTEP\b|agentColour/)
})

test("useAgentColours through the host's ctx.ui.agent.color: the current location omits the list; another location passes its raw list (this window's cache or a no-load answer, hidden agents and all); a location the service has not loaded stays plain bold; six mutations killed", async () => {
  const code = source("v2/agents.ts")
  const IC = "C:\\work\\coordination", SM = "C:\\work\\search", PR = "C:\\work\\platform"
  // search's raw server list, a hidden agent in it: the host, not the console, filters it.
  const smRaw = [{ id: "compaction", hidden: true }, { id: "build" }, { id: "maker-gpt", color: "#123456" }]
  const check = async (text: string, where: "cache" | "service") => {
    const asked: { dir: string; headers: any }[] = [], calls: { id: string; agents: any }[] = []
    const api = { location: { directory: IC }, // this window's current location: coordination
      ui: { agent: { color: (id: string, agents?: any) => { calls.push({ id, agents }); return { name: `${id}@${agents === undefined ? "current" : agents === smRaw ? "SM" : "other"}` } } } },
      data: { location: { agent: { list: (ref?: any) => where === "cache" && ref?.directory === SM ? smRaw : undefined } } },
      client: { agent: { list: async (input: any, options: any) => {
        asked.push({ dir: input.location.directory, headers: options?.headers ?? null })
        if (options?.headers?.["x-opencode-no-load"] !== "1") return { data: [{ id: "loaded" }] } // without no-load the service would load it
        if (input.location.directory !== SM) throw Object.assign(new Error("unloaded"), { status: 503 })
        return { data: smRaw }
      } } } }
    const h = colourHook(text, api), rows = rowsOf(), of = h.m.useAgentColours({ api }, () => rows)
    await h.run() // re-runs ask nothing twice
    expect(asked.map((a) => a.dir).sort()).toEqual(where === "cache" ? [PR] : [PR, SM]) // never the current location, never a cached one, never agent-less rows
    for (const a of asked) expect(a.headers).toEqual({ "x-opencode-no-load": "1" }) // never a loading request
    const name = (r: native.NativeRow) => of(r)?.name ?? null
    expect(name(rows[0])).toBe("lead-opus@current") // the current location: the host's own list
    expect(name(rows[3])).toBe("maker-gpt@SM")      // search's own raw list
    expect(calls.find((c) => c.id === "maker-gpt")!.agents).toBe(smRaw) // passed whole, the hidden agent included, unfiltered and uncopied
    expect(name(rows[4])).toBeNull()                 // platform is not loaded on the service: plain bold, and it stays unloaded
    expect(name(rows[1])).toBeNull()                 // a subagent row
    expect(name(rows[5])).toBeNull()                 // no recorded agent
  }
  await check(code, "cache"); await check(code, "service")
  for (const [from, to] of [["if (current(c.api, ref)) return color(agent)", "if (false) return color(agent)"], ["return list ? color(agent, list) : null", "return list ? color(agent) : null"],
    ["c.api.data.location.agent.list(ref) ?? answers()", "c.api.data.location.agent.list() ?? answers()"], ["{ headers: NO_LOAD, signal: AbortSignal.timeout(5_000) }", "{ signal: AbortSignal.timeout(5_000) }"],
    ["if (!ref || !key || asked.has(key) ||", "if (!ref || !key ||"], ["asked.has(key) || current(c.api, ref) ||", "asked.has(key) ||"]] as const) {
    if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
    let failure: unknown; try { await check(code.replace(from, to), "cache"); await check(code.replace(from, to), "service") } catch (e) { failure = e }
    if (!(failure instanceof Error) || !/expect\(/.test(failure.message)) throw new Error(`mutation survived or failed outside an assertion: ${from}`)
  }
})

hostTest("pin: the host this console is tested on has ctx.ui.agent.color, resolved by native local.agent.color with a caller-supplied list, and the session view still colours by the session's location", () => {
  // Colours need an acf-opencode with the accessor. On an older one every row is plain bold (test above).
  const tui = hostPath("packages/tui/src")
  expect(readFileSync(hostPath("packages/plugin/src/tui/context.ts"), "utf8")).toContain("color(id: string, agents?: readonly AgentInfo[]): RGBA")
  expect(readFileSync(`${tui}/plugin/api.tsx`, "utf8")).toContain("color: (id, agents) => host.local.agent.color(id, agents),")
  const local = readFileSync(`${tui}/context/local.tsx`, "utf8"), view = readFileSync(`${tui}/routes/session/index.tsx`, "utf8")
  for (const line of ["color(id: string, catalog?: readonly AgentInfo[]) {", "const list = catalog === undefined ? visibleAgents() : visible(catalog)", "const step = newDesigns() ? 400 : 200"])
    expect(local).toContain(line)
  expect(view).toContain("const location = createMemo(() => session()?.location ?? currentLocation.ref)")
  expect(view).toContain("createEffect(() => currentLocation.set(location()))")
  expect(view).toContain("local.agent.color(props.message.agent)")
  // The no-load mode the console asks in: honoured for agent.list only, and a miss never reaches the loader.
  const server = hostPath("packages/server/src")
  expect(readFileSync(`${server}/no-load.ts`, "utf8")).toContain('const NO_LOAD_HEADER = "x-opencode-no-load"')
  expect(readFileSync(`${server}/location.ts`, "utf8")).toContain('if (marker !== "1" || !explicit || options.endpoint.identifier !== "agent.list") return unsupported()')
})
test("count line: every listed row once by the state it shows, absent states left out, nothing when the list is empty; two mutations killed", () => {
  const check = (text: string) => {
    const m = build(text), rows = rowsOf(m)
    expect(rows.map((r) => r.node.state.label)).toEqual(["Waiting", "Waiting", "Running", "Running", "Idle", "Idle"]) // assumed by the line below
    expect(m.sessionCount(rows)).toBe("6 sessions: 2 running, 2 waiting, 2 idle")
    expect(m.sessionCount([rows[2]])).toBe("1 session: 1 running")
    expect(m.sessionCount([...rows, { node: { state: unknownPresence("x") } }])).toBe("7 sessions: 2 running, 2 waiting, 2 idle, 1 unknown")
    expect(m.sessionCount([])).toBeNull()
  }
  check(nativeText)
  killed(check, nativeText, ".filter(([, k]) => k)", "")
  killed(check, nativeText, 'r.node.state.label === "Waiting" ? "waiting"', 'r.node.state.label === "Waiting" ? "running"')
})

/** The real OpenRoute with inert host services: what its page body holds, in order, above and in the list. */
const all = between(source("v2/open.tsx"), "export function OpenRoute(", "\nexport function SessionRoute")
const routeCode = all.slice(0, all.lastIndexOf("}")).replace("  return <Page ", "  const page = <Page ") + "  return page\n}"
function body(text: string, opts: { rows?: native.NativeRow[]; load?: string | null } = {}) {
  const rows = opts.rows ?? rowsOf(), api = { keymap: { layer() {} }, client: { server: {} }, data: { on: () => () => {} } }
  const make = compile(text, ["OpenRoute"], { ...solid, h, Fragment: (p: any) => p.children, Show, For, fitRow, stamp: String, LOADING: "Loading...", queueLines: () => [],
    useTerminalDimensions: () => () => ({ width: 160, height: 40 }), usePresence: () => ({ read: () => ({ at: NOW }), failed: () => false }), useService() {},
    placesKey: () => "", livePlaces: () => [], clearGo() {}, goChoices: () => [], liveDetails: () => [], revOf: () => null, rootOf: () => null, nativeGroups: () => [{ key: "selected", heading: "", rows }], colors: () => ({ text: "T", textMuted: "M" }), baseMode: () => true, onMount() {}, fire() {}, readQueue() {},
    runPrimary() {}, showSessionActions() {}, serverItems: () => [], stopDetails: () => [], goBack() {}, claimRight: () => () => {}, onRightClick: () => () => {}, clicked: () => () => {},
    Lines: () => null, SessionLine: () => null, useAgentColours: () => () => null, sessionCount: native.sessionCount, useLoad: () => () => opts.load ?? null, nativeScroll: () => undefined, Page: (p: any) => p })
  let page: any; solid.createRoot((dispose: () => void) => { page = make.OpenRoute({ c: { liveSample: () => null, goResult: () => null, setGoResult() {}, home: () => null, api, openSelected: null, openTop: 0, flights: {}, runner() {} }, params: {} }); dispose() })
  // Every element in document order, with the box it sits in.
  const out: { node: any; parent: any }[] = []
  const walk = (n: any, parent: any) => { if (Array.isArray(n)) return n.forEach((x) => walk(x, parent)); if (!n || typeof n !== "object") return; out.push({ node: n, parent }); walk(n.props?.children, n) }
  walk(page.children, page)
  return out
}
const LOAD = "OpenCode: CPU 3.1% of machine · I/O read 0 B/s · write 2.0 MB/s"
const find = (nodes: { node: any }[], match: (n: any) => boolean) => nodes.findIndex(({ node }) => match(node))
const textIs = (re: RegExp) => (n: any) => n.type === "text" && typeof n.props.children === "string" && re.test(n.props.children)
hostTest("count and load wiring: one line above the list, the count first in text colour, OpenCode's load beside it muted; each absent when unreadable; three mutations killed", () => {
  const check = (text: string) => {
    let nodes = body(text, { load: LOAD })
    const count = find(nodes, textIs(/^6 sessions: /)), load = find(nodes, textIs(/^OpenCode: CPU /)), list = find(nodes, (n) => n.type === "scrollbox")
    expect(list).toBeGreaterThan(-1); expect(count).toBeGreaterThan(-1); expect(load).toBeGreaterThan(count); expect(load).toBeLessThan(list)
    expect(nodes[count]!.node.props.children).toBe("6 sessions: 2 running, 2 waiting, 2 idle"); expect(nodes[count]!.node.props.fg).toBe("T")
    expect(nodes[load]!.node.props.fg).toBe("M"); expect(nodes[load]!.parent).toBe(nodes[count]!.parent) // the same line, wrapping onto a second only when narrow
    expect(nodes[count]!.parent.props).toMatchObject({ flexDirection: "row", flexWrap: "wrap" })
    nodes = body(text, { load: null }) // load unreadable: the count alone, no empty slot or zero
    expect(find(nodes, textIs(/^OpenCode/))).toBe(-1); expect(find(nodes, textIs(/^6 sessions: /))).toBeGreaterThan(-1)
    nodes = body(text, { rows: [], load: LOAD }) // nothing listed: the load alone
    expect(find(nodes, textIs(/sessions?: /))).toBe(-1); expect(find(nodes, textIs(/^OpenCode: CPU /))).toBeGreaterThan(-1)
  }
  check(routeCode)
  killed(check, routeCode, "<Show when={sessionCount(rows())}>{(count)", "<Show when={false}>{(count)")
  killed(check, routeCode, "<Show when={load()}>{(line)", "<Show when={false}>{(line)")
  killed(check, routeCode, "<Show when={sessionCount(rows()) || load()}>", "<Show when={sessionCount(rows())}>")
})
/** CP-int-022: the Open sessions page owns Go to its window's result line while mounted, and other windows' places follow the latest list only when their words can change. */
function liveRoute(text: string, line?: any) {
  const [sample, setSample] = solid.createSignal(null as any), [rev, setRev] = solid.createSignal(1)
  let groups = 0, live: any
  const c: any = { api: { keymap: { layer() {} }, client: { server: {} }, data: { on: () => () => {} } }, openSelected: null, openTop: 0, flights: { run: async () => undefined }, runner() {}, rootKey: () => 0,
    liveSample: sample, home: () => ({ rev: rev() }), line, goResult: () => c.line ? { ...c.line, mount: c.line.mount ?? c.goMount } : null, setGoResult: (l: any) => { c.line = l } }
  const make = compile(text, ["OpenRoute"], { ...solid, h, Fragment: (p: any) => p.children, Show, For, fitRow, stamp: String, LOADING: "Loading...", queueLines: () => [],
    useTerminalDimensions: () => () => ({ width: 160, height: 40 }), usePresence: () => ({ read: () => ({ at: NOW }), failed: () => false }), useService() {},
    nativeGroups: (sources: any[]) => { groups++; live = sources[0].live; return [{ key: "selected", heading: "", rows: [] }] }, colors: () => ({ text: "T", textMuted: "M", warning: "W", primary: "P" }),
    baseMode: () => true, onMount() {}, fire() {}, readQueue() {}, runPrimary() {}, showSessionActions() {}, serverItems: () => [], stopDetails: () => [], goBack() {},
    claimRight: () => () => {}, onRightClick: () => () => {}, clicked: (_api: any, f: any) => f, Lines: () => null, SessionLine: () => null, useAgentColours: () => () => null,
    sessionCount: () => null, useLoad: () => () => null, nativeScroll: () => undefined, Page: (p: any) => p, placesKey, clearGo() {}, liveDetails: () => [], revOf: (x: any) => x?.rev ?? null, rootOf: () => null,
    livePlaces: (clients: any[], root: string) => clients.filter((x) => x.tabs.includes(root)).map((x) => `${x.label} window`),
    goChoices: (_c: any, l: any) => [{ id: "open", title: "Open in new tab", run() { c.chose = l.sessionID } }, { id: "dismiss", title: "Dismiss", run() {} }] })
  let page: any, dispose!: () => void
  solid.createRoot((d: () => void) => { dispose = d; page = make.OpenRoute({ c, params: {} }) })
  const nodes: any[] = [], walk = (n: any) => { if (Array.isArray(n)) return n.forEach(walk); if (typeof n === "function") return walk(n()); if (!n || typeof n !== "object") return; nodes.push(n); walk(n.props?.children) }
  walk(page.children)
  return { c, nodes, dispose, setSample, setRev, groups: () => groups, live: (root: string) => live(root) }
}
hostTest("Open sessions owns its Go to its window result line while mounted: drawn, named, with its choices, for this page and binding; a rebind or leaving removes it; other windows' places follow the latest list but not a focus change; five mutations killed", () => {
  const LINE = { rev: 1, sessionID: "ses_s", text: "ses_s: Sent to the demo window, no answer yet" }
  const check = (text: string) => {
    const r = liveRoute(text, { ...LINE }), mount = r.c.goMount; expect(mount).toBeTruthy()
    const words = r.nodes.filter((n) => n.type === "text").map((n) => n.props.children)
    expect(words).toContain(LINE.text); expect(words).toContain("Open in new tab"); expect(words).toContain("Dismiss")
    r.nodes.find((n) => n.type === "text" && n.props.children === "Open in new tab").props.onMouseUp(); expect(r.c.chose).toBe("ses_s")
    // Other windows' places: none while no list is shown; the latest list's words once one is; a focus change lays nothing out again.
    expect(r.live("ses_s")).toEqual([]); const before = r.groups()
    r.setSample({ epoch: 0, self: "s", at: 1, clients: [{ client: "prs_a", label: "demo", tabs: ["ses_s"], viewer: false }] })
    expect(r.groups()).toBe(before + 1); expect(r.live("ses_s")).toEqual(["demo window"])
    r.setSample({ epoch: 0, self: "s", at: 2, clients: [{ client: "prs_a", label: "demo", tabs: ["ses_s"], viewer: false, focusedAt: 9 }] }); expect(r.groups()).toBe(before + 1)
    r.setRev(2); expect(r.c.line).toBeNull() // a new binding removes the line
    r.c.line = { ...LINE, rev: 2 }; r.dispose(); expect(r.c.goMount).toBeNull(); expect(r.c.line).toBeNull() // leaving the page removes it
    // A line of another binding, or of another page, is not drawn here.
    for (const other of [{ ...LINE, rev: 2 }, { ...LINE, mount: {} }]) {
      const o = liveRoute(text, other); expect(o.nodes.filter((n) => n.type === "text").map((n) => n.props.children)).not.toContain(LINE.text); o.dispose()
    }
  }
  check(routeCode)
  killed(check, routeCode, "c.goMount = mount\n", "\n")
  killed(check, routeCode, "onCleanup(() => { if (c.goMount === mount) { c.goMount = null; c.setGoResult(null) } })", "")
  killed(check, routeCode, "createEffect(on(() => revOf(c.home()), () => c.setGoResult(null), { defer: true }))", "")
  killed(check, routeCode, "return l && l.mount === mount && l.rev === revOf(c.home()) ? l : null", "return l")
  killed(check, routeCode, "liveKey(); const sample = untrack(c.liveSample)", "const sample = c.liveSample()")
})
