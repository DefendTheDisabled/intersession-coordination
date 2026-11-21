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

test("agentColour: Core's rule; two agents with configured colours get those colours, the rest the palette by place, an agent the list lacks the palette's first, nothing when inputs are missing; four mutations killed", () => {
  const P = ["blue", "purple", "green", "orange", "red"], hex = (h: string) => `hex:${h}`
  const agents = [{ id: "principal", color: "#ff8800" }, { id: "compaction", hidden: true }, { id: "partner", color: "#00aaff" }, { id: "associate" }, { id: "explore" }]
  const check = (text: string) => {
    const m = compile(text.replace(/^import .*$/gm, "").replace(/^export /gm, ""), ["agentColour"], { agentUuid, cells, headCells, projectName, stamp, unknownPresence })
    expect(m.agentColour("principal", agents, P, hex)).toBe("hex:#ff8800"); expect(m.agentColour("partner", agents, P, hex)).toBe("hex:#00aaff")
    expect(m.agentColour("associate", agents, P, hex)).toBe("green") // third visible agent: a hidden one takes no place
    expect(m.agentColour("explore", agents, P, hex)).toBe("orange")
    expect(m.agentColour("builder-from-another-project", agents, P, hex)).toBe("blue") // the TUI's own fallback for an agent the list lacks
    expect(m.agentColour(undefined, agents, P, hex)).toBeNull(); expect(m.agentColour("principal", undefined, P, hex)).toBeNull(); expect(m.agentColour("principal", agents, [], hex)).toBeNull()
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `a${i}` })); expect(m.agentColour("a6", many, P, hex)).toBe("purple") // the palette wraps
  }
  check(nativeText)
  killed(check, nativeText, "return color ? fromHex(color) : palette[index % palette.length]!", 'return fromHex("#ff8800")') // one hard-coded colour
  killed(check, nativeText, "const visible = agents.filter((a) => !a.hidden)", "const visible = agents")
  killed(check, nativeText, "if (index === -1) return palette[0]!", "if (index === -1) return null")
  killed(check, nativeText, "if (!agent || !agents || !palette.length) return null", "if (!agents || !palette.length) return null")
})

test("useAgentColours: each top row coloured from its own session's location list; a list this window lacks asked for once, in no-load mode, and an unloaded project left plain; three mutations killed", async () => {
  const code = source("v2/agents.ts")
  const scale = (name: string) => ({ 200: { name, equals: (o: any) => o.name === name } })
  const IC = "C:\\work\\coordination", SM = "C:\\work\\search", PR = "C:\\work\\platform"
  // This window's cache holds coordination; the service has search loaded (it answers) and platform unloaded (503).
  const cache: Record<string, any[]> = { [IC]: [{ id: "lead-opus" }, { id: "builder-opus" }] }
  const service: Record<string, any[]> = { [SM]: [{ id: "build" }, { id: "maker-gpt", color: "#123456" }] }
  const check = async (text: string) => {
    const asked: { dir: string; headers: any }[] = []
    let effect!: () => void, answers: any = new Map()
    const api = { theme: { categorical: ["blue", "purple", "green", "blue"].map(scale) },
      data: { location: { agent: { list: (ref?: any) => ref ? cache[ref.directory] : [{ id: "maker-gpt" }] } } },
      client: { agent: { list: async (input: any, options: any) => {
        asked.push({ dir: input.location.directory, headers: options?.headers ?? null })
        if (options?.headers?.["x-opencode-no-load"] !== "1") return { data: [{ id: "lead-opus", color: "#loaded" }] } // without no-load the service would load it
        if (!service[input.location.directory]) throw Object.assign(new Error("unloaded"), { status: 503 })
        return { data: service[input.location.directory] }
      } } } }
    const m = compile(text.replace(/^import .*$/gm, "").replace(/^export /gm, ""), ["useAgentColours"], { RGBA: { fromHex: (h: string) => ({ name: h }) },
      createMemo: (f: () => unknown) => f, createEffect: (f: () => void) => { effect = f }, createSignal: () => [() => answers, (f: (m: any) => any) => { answers = f(answers) }],
      agentColour: native.agentColour, fire: (w: () => Promise<unknown>) => { void w() } })
    const rows = rowsOf(), of = m.useAgentColours({ api }, () => rows)
    effect(); await new Promise((r) => setTimeout(r, 0)); effect(); await new Promise((r) => setTimeout(r, 0)) // re-runs ask nothing twice
    expect(asked.map((a) => a.dir).sort()).toEqual([PR, SM]) // the cached project is never asked; agent-less rows ask nothing
    for (const a of asked) expect(a.headers).toEqual({ "x-opencode-no-load": "1" }) // never a loading request
    const name = (r: native.NativeRow) => of(r)?.name ?? null
    expect(name(rows[0])).toBe("blue")        // lead-opus, first in this window's cached coordination list
    expect(name(rows[3])).toBe("#123456")     // maker-gpt's configured colour in search's own list, from the service without loading anything
    expect(name(rows[4])).toBeNull()          // platform is not loaded on the service: plain, and it stays unloaded
    expect(name(rows[1])).toBeNull()          // a subagent row
    expect(name(rows[5])).toBeNull()          // no recorded agent
  }
  await check(code)
  for (const [from, to] of [["c.api.data.location.agent.list(ref) ?? answers()", "c.api.data.location.agent.list() ?? answers()"],
    ["{ headers: NO_LOAD, signal: AbortSignal.timeout(5_000) }", "{ signal: AbortSignal.timeout(5_000) }"],
    ["if (!ref || !key || asked.has(key) ||", "if (!ref || !key ||"]] as const) {
    if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
    let failure: unknown; try { await check(code.replace(from, to)) } catch (e) { failure = e }
    if (!(failure instanceof Error) || !/expect\(/.test(failure.message)) throw new Error(`mutation survived or failed outside an assertion: ${from}`)
  }
})

test("palette: Core's duplicate-free palette, so an agent's place wraps over distinct colours; one mutation killed", () => {
  const code = source("v2/agents.ts")
  const scale = (name: string) => ({ 200: { name, equals: (o: any) => o.name === name } })
  const check = (text: string) => {
    let effect: () => void = () => {}
    const api = { theme: { categorical: ["blue", "purple", "green", "blue"].map(scale) }, data: { location: { agent: { list: () => [0, 1, 2, 3, 4].map((i) => ({ id: `a${i}` })) } } }, client: {} }
    const m = compile(text.replace(/^import .*$/gm, "").replace(/^export /gm, ""), ["useAgentColours"], { RGBA: { fromHex: (h: string) => ({ name: h }) },
      createMemo: (f: () => unknown) => f, createEffect: (f: () => void) => { effect = f }, createSignal: () => [() => new Map(), () => {}], agentColour: native.agentColour, fire() {} })
    const row = { ...rowsOf()[0], node: { ...rowsOf()[0].node, session: { ...rowsOf()[0].node.session!, agent: "a4" } } }
    expect(m.useAgentColours({ api }, () => [row])(row)?.name).toBe("purple") // 4 mod 3 distinct colours; with the duplicate kept it would be 4 mod 4 = blue
    effect()
  }
  check(code)
  killed(check, code, ".filter((x, i, all) => all.findIndex((y) => y.equals(x)) === i)", "")
})
hostTest("parity pin: Core's own agent colour rule and the session view's location are what agentColour and useAgentColours mirror", () => {
  // If Core changes these, the console's colours may stop matching the conversation: re-mirror, then update this pin.
  const tui = hostPath("packages/tui/src")
  const local = readFileSync(`${tui}/context/local.tsx`, "utf8"), view = readFileSync(`${tui}/routes/session/index.tsx`, "utf8")
  for (const line of ["const visible = (list: readonly AgentInfo[]) => list.filter((agent) => !agent.hidden)", "const step = newDesigns() ? 400 : 200", "theme.categorical.map((scale) => scale[step]),",
    "const index = list.findIndex((agent) => agent.id === id)", "if (index === -1) return colors()[0]", "if (agent?.color) return RGBA.fromHex(agent.color)", "return colors()[index % colors().length]"])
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
    nativeGroups: () => [{ key: "selected", heading: "", rows }], colors: () => ({ text: "T", textMuted: "M" }), baseMode: () => true, onMount() {}, fire() {}, readQueue() {},
    runPrimary() {}, showSessionActions() {}, serverItems: () => [], goBack() {}, claimRight: () => () => {}, onRightClick: () => () => {}, clicked: () => () => {},
    Lines: () => null, SessionLine: () => null, useAgentColours: () => () => null, sessionCount: native.sessionCount, useLoad: () => () => opts.load ?? null, nativeScroll: () => undefined, Page: (p: any) => p })
  let page: any; solid.createRoot((dispose: () => void) => { page = make.OpenRoute({ c: { api, openSelected: null, openTop: 0, flights: {}, runner() {} }, params: {} }); dispose() })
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