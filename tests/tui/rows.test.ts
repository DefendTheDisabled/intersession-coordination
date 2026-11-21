import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { agentUuid, unknownPresence, type Presence } from "../../src/tui/core/model.ts"
import { fitRow, nativeRows, nativeTree, stateSentence, stripSubagentSuffix, type NativeNode, type NativeRead, type NativeRow, type NativeSession, type RowLine } from "../../src/tui/core/session-v2.ts"

// Open sessions' row layout, state sentence and title rule, on synthetic sessions.

const session = (id: string, parentID: string | null, created: number, title = `t-${id}`): NativeSession =>
  ({ id, ...(parentID ? { parentID } : {}), projectID: "p", agent: "builder", title, location: { directory: "/work/demo" }, time: { created, updated: created } })
const read = (sessions: NativeSession[], running: string[]): NativeRead =>
  ({ roots: [], sessions: new Map(sessions.map((s) => [s.id, s])), active: new Set(running), errors: new Map(), at: 0 })
const rowsOf = (sessions: NativeSession[], running: string[]) => nativeRows(nativeTree(read(sessions, running), undefined, 1e12))

describe("session details' state sentence", () => {
  const p = (over: Partial<Presence>): Presence => ({ label: "Idle", text: "Idle", cause: null, finishedAt: null, subtreeBusy: 0, ...over })
  test("running, waiting, idle (with its last turn as since) and unknown: one word per state", () => {
    expect(stateSentence(p({ label: "Running", text: "Running", subtreeBusy: 1 }), "this window")).toBe("Running · this window")
    expect(stateSentence(p({ label: "Waiting", text: "Waiting on 2", subtreeBusy: 2 }), "tab here")).toBe("Waiting on 2 subagents · tab here")
    expect(stateSentence(p({ label: "Waiting", text: "Waiting on 1", subtreeBusy: 1 }), null)).toBe("Waiting on 1 subagent")
    expect(stateSentence(p({ finishedAt: new Date(2026, 9, 30, 18, 2).getTime() }), null)).toBe("Idle since 10-30 18:02")
    expect(stateSentence(p({}), null)).toBe("Idle")
    expect(stateSentence(p({}), "this window")).toBe("Idle · this window")
    expect(stateSentence(unknownPresence("timed out after 15000 ms"), "this window")).toBe("Unknown") // the cause is Details' Technical line
  })
})

describe("laying out a row with nothing cut: one line when it fits, else wrapped; the list scrolls", () => {
  const uuid = "builder-gpt:gpt-6.1-sol@demo-project-alpha:ses_…kRw7tPa2"
  const row = (title: string | null, place: string | null, prefix = "", guide = ""): NativeRow =>
    ({ key: "k", prefix, guide, state: "Running", uuid, title, place, node: {} as NativeNode })
  const title = "Write the archive checker for the imported files"
  const place = "window :51122 · watch window open"
  const pad = (n: number) => " ".repeat(n)
  /** The widest line: its text, a space and its part of the place. */
  const width = (ls: RowLine[]) => Math.max(...ls.map((l) => Bun.stringWidth(l.text) + (l.place ? 1 + Bun.stringWidth(l.place) : 0)))

  test("with room, the whole row on one line, the whole place on its right", () => {
    expect(fitRow(row(title, place), 200)).toEqual([{ text: `Running · ${uuid} · "${title}"`, place }])
  })
  test("a title that does not fit beside the identity breaks at ` · ` first: it starts its own line, under the identity", () => {
    expect(fitRow(row(title, place), 120)).toEqual([
      { text: `Running · ${uuid} ·`, place },
      { text: `${pad(10)}"${title}"`, place: "" },
    ])
  })
  test("then between the title's words, every line starting under the identity", () => {
    const long = `${title} and check every file before the user reviews the totals tomorrow morning`
    const ls = fitRow(row(long, "this window"), 80)
    expect(ls[0]).toEqual({ text: `Running · ${uuid} ·`, place: "this window" })
    expect(ls.length).toBeGreaterThan(2)
    for (const l of ls.slice(1)) { expect(l.text).toStartWith(pad(10)); expect(l.text[10]).not.toBe(" ") }
    expect(ls.slice(1).map((l) => l.text.slice(10)).join(" ")).toBe(`"${long}"`) // broken only at spaces, nothing lost
    expect(width(ls)).toBeLessThanOrEqual(80)
  })
  test("an identity never splits: with too little room beside the place it moves whole to the next line", () => {
    expect(fitRow(row(title, place), 90)).toEqual([
      { text: "Running ·", place },
      { text: `${pad(10)}${uuid} ·`, place: "" },
      { text: `${pad(10)}"${title}"`, place: "" },
    ])
    // an identity holding a space (no agent recorded) moves whole too, never split at its space
    const unknown = "agent unknown@demo-project-alpha:ses_…ZG3RqDsk"
    expect(fitRow({ ...row(title, place), uuid: unknown }, 80).map((l) => l.text)).toContain(`${pad(10)}${unknown} ·`)
  })
  test("an identity that fits a line only without its ` ·` stays whole; the line break separates it from the title", () => {
    const id = "assistant-sonnet:claude-sonnet-5-5@other:ses_…gChild07"
    const ls = fitRow({ ...row(title, null, "├─ ", "│  "), uuid: id }, 72, 12)
    expect(ls.map((l) => l.text)).toEqual([`├─ Running      · ${id}`, `│                 "Write the archive checker for the imported files"`])
  })
  test("an identity wider than the room right of the state column breaks before its own `:` or `@`, then keeps its ` ·`", () => {
    const id = "assistant-sonnet:claude-sonnet-5-5@other-place:ses_…4tqPzneB"
    const ls = fitRow({ ...row("Fix parsing of tables", null, "│  └─ ", "│     "), uuid: id }, 72, 13)
    expect(ls.map((l) => l.text)).toEqual(["│  └─ Running       · assistant-sonnet:claude-sonnet-5-5@other-place", `│${pad(21)}:ses_…4tqPzneB · "Fix parsing of tables"`])
  })
  test("only an identity wider than the room right of the state column breaks, and nothing of it is lost", () => {
    const ls = fitRow(row(null, null), 40)
    expect(ls.length).toBeGreaterThan(1)
    expect(width(ls)).toBeLessThanOrEqual(40)
    expect(ls[0]!.text.slice(10) + ls.slice(1).map((l) => l.text.slice(10)).join("")).toBe(uuid)
  })
  test("the state column keeps its width on every row and every line: padding never gives way", () => {
    expect(fitRow({ ...row("t", null), state: "Idle" }, 200, 12)).toEqual([{ text: `Idle         · ${uuid} · "t"`, place: "" }])
    const narrow = fitRow({ ...row(title, place), state: "Idle" }, 80, 12)
    expect(narrow[0]).toEqual({ text: "Idle         ·", place })
    for (const l of narrow.slice(1)) expect(l.text).toStartWith(pad(15))
    expect(narrow.map((l) => l.text.trim())).toContain(`${uuid} ·`)
  })
  test("further lines draw the tree's lines (the row's guide) and start at its text column", () => {
    const ls = fitRow(row(title, place, "├─ ", "│  │"), 90)
    expect(ls[0]!.text).toBe("├─ Running ·")
    for (const l of ls.slice(1)) expect(l.text).toStartWith(`│  │${pad(9)}`) // 13 cells: the prefix and `Running · `
    const rows = rowsOf([session("r", null, 4), session("a", "r", 3), session("b", "r", 2), session("c", "a", 1)], ["r", "a", "b", "c"])
    expect(rows.map((r) => [r.key, r.prefix, r.guide])).toEqual([["r", "", "│"], ["a", "├─ ", "│  │"], ["c", "│  └─ ", "│     "], ["b", "└─ ", "   "]])
  })
  test("the place stays on the first line, on the right; one wider than the room beside the state goes on at its ` · `, whole", () => {
    expect(fitRow(row(null, "this window"), 80)[0]).toEqual({ text: `Running · ${uuid}`, place: "this window" })
    const ls = fitRow(row(null, place), 40)
    expect(ls.map((l) => l.place).filter(Boolean)).toEqual(["window :51122 ·", "watch window open"])
    expect(ls[0]!.place).toBe("window :51122 ·")
    expect(width(ls)).toBeLessThanOrEqual(40)
  })
  test("terminal controls in a title are dropped; an agent holding `@` or `:` stays whole", () => {
    expect(fitRow(row("a\u0007b\u009bc \x1b[31mred", null), 200)[0]!.text).toEndWith(' · "abc [31mred"')
    const m = { providerID: "openai", id: "gpt-6.1-sol", variant: null }
    for (const agent of ["Support@night", "ops:night"]) {
      const id = agentUuid({ agent, model: m, project: "project", session: "ses_x12345678", short: true })
      expect(fitRow({ ...row(title, "window :51122"), uuid: id }, 80, 12).some((l) => l.text.includes(`${id} ·`))).toBe(true)
    }
  })
  test("across widths, characters, depths and places: nothing cut, nothing lost, identities whole, columns kept", () => {
    const titles = [`${title} and every gate before the review`, "漢".repeat(30), "👩‍👩‍👧‍👦".repeat(20), "क्षि".repeat(30), "x", null]
    const places = [null, "this window", place, `${place} · watch window open`]
    const depths: [string, string][] = [["", "│"], ["├─ ", "│  │"], ["│  └─ ", "│     "]]
    for (const t of titles) for (const p of places) for (const [prefix, guide] of depths) for (let w = 20; w <= 200; w += 3) {
      const r = row(t, p, prefix, guide), ls = fitRow(r, w, 12)
      const first = `${prefix}Running${pad(5)} ·`, col = Bun.stringWidth(first) + 1, indent = guide + pad(col - Bun.stringWidth(guide))
      const where = `w=${w} prefix=${JSON.stringify(prefix)} place=${p} title=${t?.slice(0, 8)}`
      expect(ls[0]!.text.startsWith(first), where).toBe(true)
      if (w >= col + 2) expect(width(ls), where).toBeLessThanOrEqual(w)
      const all = ls.map((l) => l.text + l.place).join("")
      expect(all.split("…").length - 1, where).toBe(1) // only the session ID's own `…`
      const text = ls[0]!.text.slice(first.length) + ls.slice(1).map((l) => (l.text === guide ? "" : l.text.slice(indent.length))).join("")
      // (the ` ·` before a title may give way to a line break when the identity fits a line only without it)
      expect(text.replace(/\s+|·/g, ""), where).toBe(`${uuid}${t === null ? "" : `"${t}"`}`.replace(/\s+|·/g, ""))
      if (ls.length === 1 && t !== null) expect(ls[0]!.text, where).toContain(` · "`)
      expect(ls.map((l) => l.place).join("").replace(/\s+/g, ""), where).toBe((p ?? "").replace(/\s+/g, ""))
      if (p) expect(ls[0]!.place, where).not.toBe("")
      if (Bun.stringWidth(uuid) <= w - col) expect(ls.some((l) => l.text.includes(uuid)), where).toBe(true)
      for (const l of ls.slice(1)) expect(l.text === guide || l.text.startsWith(indent), where).toBe(true)
    }
  })
})

describe("copied from OpenCode's session tree and list rows", () => {
  test("a subagent's title drops ` (@agent subagent)`, a root's keeps its title (dialog-session-tree.tsx stripSubagentSuffix)", () => {
    expect(stripSubagentSuffix("Build the contract (@builder-gpt subagent)")).toBe("Build the contract")
    expect(stripSubagentSuffix("Ask (@builder-gpt) about it")).toBe("Ask (@builder-gpt) about it")
    const rows = rowsOf([session("r", null, 2, "Lead (@lead-opus subagent)"), session("c", "r", 1, "Child work (@builder-gpt subagent)")], ["c"])
    expect(rows.map((r) => fitRow(r, 9999)[0]!.text.split(" · ").at(-1))).toEqual(['"Lead (@lead-opus subagent)"', '"Child work"'])
  })
})

describe("continuation lines draw the tree's connectors", () => {
  /** The connectors a wrapped row's further lines must draw, from the tree alone: for each level on its path, `│` where
   *  that level's node has a later sibling; then, under its own state word, `│` when it has children. */
  const oracle = (path: NativeNode[], siblings: NativeNode[][]) => {
    const cols = new Map<number, string>()
    path.forEach((n, j) => { if (j > 0 && siblings[j]!.indexOf(n) < siblings[j]!.length - 1) cols.set(3 * (j - 1), "│") })
    if (path.at(-1)!.children.length) cols.set(3 * (path.length - 1), "│")
    return cols
  }
  const long = "Write the archive checker for the imported files and check every file before the review"
  // R ─ A (middle: B follows) ─ A1 (middle: A2 follows, long title) ─ A1a; A2; B (last, long title)
  const tree = nativeTree(read([
    session("r", null, 9, long), session("a", "r", 8), session("b", "r", 1, long),
    session("a1", "a", 7, long), session("a2", "a", 2, long), session("a1a", "a1", 6, long),
  ], ["r", "a", "b", "a1", "a2", "a1a"]), undefined, 1e12)
  const walkPaths = (nodes: NativeNode[], path: NativeNode[] = [], sibs: NativeNode[][] = []): [NativeNode[], NativeNode[][]][] =>
    nodes.flatMap((n) => [[[...path, n], [...sibs, nodes]] as [NativeNode[], NativeNode[][]], ...walkPaths(n.children, [...path, n], [...sibs, nodes])])
  test("a wrapped middle child whose parent has later siblings keeps both bars; every row, at every width", () => {
    const rows = nativeRows(tree), paths = walkPaths(tree)
    expect(rows.map((r) => r.key)).toEqual(["r", "a", "a1", "a1a", "a2", "b"])
    const a1 = rows[2]!
    expect(a1.prefix).toBe("│  ├─ ")
    const ls = fitRow(a1, 60, 7)
    expect(ls.length).toBeGreaterThan(2)
    for (const l of ls.slice(1)) expect(l.text.slice(0, 7)).toBe("│  │  │") // B follows A; A2 follows A1; A1a is A1's child
    for (let w = 40; w <= 140; w += 7) rows.forEach((r, i) => {
      const [path, sibs] = paths[i]!, want = oracle(path, sibs)
      const col = Bun.stringWidth(r.prefix) + 7 + 3
      for (const l of fitRow(r, w, 7).slice(1)) for (let c = 0; c < col; c++) expect(l.text[c] ?? " ", `${r.key} w=${w} c=${c}`).toBe(want.get(c) ?? " ")
    })
  })
})
