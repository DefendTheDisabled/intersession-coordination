/** CP-int-022: other live windows in the native tree (src/tui/core/session-v2.ts), and Stop server's count kept apart from the rows. */
import { expect, test } from "bun:test"
import { LIVE, liveFence, nativeRows, nativeTree, readNative, stripRoots, type NativeReader, type NativeSession, type TabStrip } from "../../src/tui/core/session-v2.ts"

const s = (id: string, parentID?: string): NativeSession => ({ id, ...(parentID ? { parentID } : {}), projectID: "p", agent: "builder", title: id, location: { directory: "C:/fixture/demo" }, time: { created: 1, updated: 1 } })
const strip = (key: string, place: string, ...ids: string[]): TabStrip => ({ key, place, enabled: true, tabs: ids.map((sessionID) => ({ sessionID })) })
function reader(rows: NativeSession[], active: string[] = [], over: Partial<NativeReader> = {}): NativeReader & { order: string[] } {
  const stored = new Map(rows.map((r) => [r.id, r])), order: string[] = []
  return { order, peek: () => undefined, get: async (id) => { order.push(id); const v = stored.get(id); if (!v) throw new Error(`missing ${id}`); return v },
    active: async () => { order.push("active"); return Object.fromEntries(active.map((id) => [id, { type: "running" as const }])) }, ...over }
}

test("the live strip adds rows and names no place; its roots keep the places other strips give them", () => {
  const live = strip("live", "", "ses_a", "ses_b"), here = strip("client", "this window", "ses_b"), saved = strip("saved:global", "saved tabs", "ses_a")
  expect(stripRoots([here, live, saved]).map((r) => [r.id, r.place, r.places, r.sources])).toEqual([
    ["ses_b", "this window", ["this window"], ["client", "live"]], ["ses_a", "saved tabs", ["saved tabs"], ["live", "saved:global"]]])
  expect(stripRoots([live]).map((r) => [r.id, r.place, r.places])).toEqual([["ses_a", "", []], ["ses_b", "", []]])
})

test("a row's places: this window first, then the windows that hold it, then its saved layouts; a root only another window holds is a row with that place; its subagent rows repeat none", async () => {
  const rows = [s("ses_here"), s("ses_there"), s("ses_child", "ses_there"), s("ses_run")]
  const read = await readNative([strip("client", "this window", "ses_here"), strip("live", "", "ses_here", "ses_there"), strip("saved:global", "saved tabs", "ses_there", "ses_here")], reader(rows, ["ses_child", "ses_run"]))
  const live = (root: string) => root === "ses_here" ? ["demo window"] : root === "ses_there" ? ["state-model window", "demo watch window"] : root === "ses_run" ? ["ops window"] : []
  const out = nativeRows(nativeTree(read, undefined, 100, live)).map((r) => [r.key, r.place])
  expect(out).toEqual([["ses_run", "ops window"], ["ses_there", "state-model window, demo watch window, saved tabs"], ["ses_child", null], ["ses_here", "this window, demo window, saved tabs"]])
  // Without live places, exactly as before: the live strip itself names nothing; this window's tab and the saved layout keep theirs.
  expect(nativeRows(nativeTree(read, undefined, 100)).map((r) => [r.key, r.place])).toEqual([["ses_run", null], ["ses_there", "saved tabs"], ["ses_child", null], ["ses_here", "this window, saved tabs"]])
  const only = await readNative([strip("live", "", "ses_there")], reader(rows))
  expect(nativeRows(nativeTree(only, undefined, 100)).map((r) => [r.key, r.place])).toEqual([["ses_there", null]]) // a root only another window holds: a row, no place of its own
})

test("the running-sessions answer is read first and handed on at once, known or Unknown, so a later root read that never returns neither hides it nor keeps an older one", async () => {
  const stall = (active: NativeReader["active"]): NativeReader => ({ ...reader([s("ses_a")]), active, get: (_id, signal) => new Promise((_r, reject) => signal?.addEventListener("abort", () => reject(signal.reason))) })
  const held = async (active: NativeReader["active"]) => {
    const handed: (Set<string> | null)[] = [], life = new AbortController()
    const pending = readNative([strip("live", "", "ses_slow")], stall(active), life.signal, undefined, (a) => handed.push(a))
    await new Promise((r) => setTimeout(r, 5))
    const before = handed.map((a) => a && [...a]) // while the slow root's read is still out
    life.abort(new Error("timed out")); await expect(pending).rejects.toThrow("timed out")
    return { before, after: handed.map((a) => a && [...a]) }
  }
  // Known: handed on before the slow root's read, kept though the read failed.
  expect(await held(async () => ({ ses_a: { type: "running" as const } }))).toEqual({ before: [["ses_a"]], after: [["ses_a"]] })
  // Pair: the running-sessions read itself fails: Unknown (null) is handed on at once, never an empty set and never nothing.
  expect(await held(async () => { throw new Error("offline") })).toEqual({ before: [null], after: [null] })
  const failed = await readNative([strip("client", "this window", "ses_a")], reader([s("ses_a")], [], { active: async () => { throw new Error("offline") } }))
  expect(failed.active).toBeNull()
  // Order: the running sessions before any strip root, then the running sessions' own ancestry.
  const r = reader([s("ses_a"), s("ses_b")], ["ses_b"]); await readNative([strip("client", "this window", "ses_a")], r)
  expect(r.order).toEqual(["active", "ses_a", "ses_b"])
})

test("a read shown under a list that no longer names its live roots drops the rows only that list gave; a row also held here, in a saved layout or running stays", async () => {
  const rows = [s("ses_far"), s("ses_both"), s("ses_mine"), s("ses_run")]
  const read = await readNative([strip("client", "this window", "ses_mine"), strip(LIVE, "", "ses_far", "ses_both", "ses_run"), strip("saved:global", "saved tabs", "ses_both")], reader(rows, ["ses_run"]))
  const keys = (r: typeof read) => nativeRows(nativeTree(r, undefined, 100)).map((x) => [x.key, x.place])
  // Pair: the list still names them: the same read, untouched.
  expect(liveFence(read, new Set(["ses_far", "ses_both", "ses_run"]))).toBe(read)
  // Withdrawn: the live-only row goes; the saved one loses only the live source; the running one stays a row through the running list.
  const fenced = liveFence(read, new Set())
  expect(fenced.roots.map((r) => [r.id, r.sources])).toEqual([["ses_mine", ["client"]], ["ses_both", ["saved:global"]]])
  expect(keys(fenced)).toEqual([["ses_run", null], ["ses_both", "saved tabs"], ["ses_mine", "this window"]])
  expect(keys(read).map((k) => k[0])).toContain("ses_far")
  // Another list that names only part of them: what it still names stays.
  expect(liveFence(read, new Set(["ses_far"])).roots.map((r) => r.id)).toEqual(["ses_mine", "ses_far", "ses_both"])
})
