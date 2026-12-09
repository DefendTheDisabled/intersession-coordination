import "../clock-24h.ts"
/** Native normalization and the compiled action behaviours, under stand-ins; real input is the walks'. */
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { EventEmitter } from "node:events"
import { tmpdir } from "node:os"
import ts from "typescript"
import { hostTest, solid, SRC } from "./host.ts"
import * as native from "../../../src/tui/core/session-v2.ts"
import { fitRow } from "../../../src/tui/core/session-v2.ts"
import { agentUuid, projectName, stamp, unknownPresence, USER, cells, headCells } from "../../../src/tui/core/model.ts"
import { offsetWidth } from "../../../src/tui/core/mention.ts"
import { oneToast, postToasts, stopConfirmOne, stopConfirmTwo, stopMessage, stopUnconfirmedLine, interruptConfirm, INTERRUPT_TOAST, STOP_NOT_STOPPED, STOP_UNCONFIRMED } from "../../../src/tui/core/present.ts"
import * as gate from "../../../src/tui/core/stop-gate.ts"
const gate_ = gate
import * as service from "../../../src/tui/core/service-v2.ts"
import { folderRefusal, sessionRefusal } from "../../../src/tui/core/new-window.ts"
import { Coalesce } from "../../../src/tui/core/flight.ts"
import * as liveWindows from "../../../src/tui/core/live-windows.ts"
import * as presentText from "../../../src/tui/core/present.ts"
import { shortSession } from "../../../src/tui/core/model.ts"
import { configOf } from "../../../src/tui/v2/binding.ts"
import { run } from "../../../src/tui/core/run.ts"
const source = (name: string) => readFileSync(join(SRC, name), "utf8")
function compile(text: string, names: string[], deps: Record<string, any> = {}) {
  const code = ts.transpileModule(text.replace(/^import .*$/gm, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h" } }).outputText.replace(/^export /gm, "")
  return new Function(...Object.keys(deps), `${code}; return {${names.join(",")}}`)(...Object.values(deps))
}
const mutate = (text: string, from: string, to: string) => { expect(text.includes(from)).toBe(true); return text.replace(from, to) }
const nativeText = source("core/session-v2.ts")
const build = (text = nativeText) => compile(text, ["ancestry", "stripRoots", "readNative", "nativeTree", "nativeRows", "nativeDetails", "nativeGroups"], { agentUuid, cells, headCells, projectName, stamp, unknownPresence }) as typeof native
const s = (id: string, parentID?: string, updated = 1): native.NativeSession => ({ id, ...(parentID ? { parentID } : {}), projectID: "project", agent: "builder-gpt", model: { providerID: "openai", id: "gpt-6.1-sol" }, title: id, location: { directory: "C:/fixture/demo" }, time: { created: 1, updated } })
const strip = (...ids: string[]): native.TabStrip => ({ key: "client", place: "this window", enabled: true, tabs: ids.map((sessionID) => ({ sessionID })) })
function reader(sessions: native.NativeSession[], active: string[] = []) {
  const stored = new Map(sessions.map((s) => [s.id, s])), gets: string[] = []
  return { stored, gets, peek: (_id: string) => undefined, get: async (id: string) => { gets.push(id); const v = stored.get(id); if (!v) throw new Error(`missing ${id}`); return v }, active: async () => Object.fromEntries(active.map((id) => [id, { type: "running" as const }])) }
}

test("enabled strip admission, deduplication and a second source do not change the tree; three mutations killed", async () => {
  const check = async (mod: typeof native) => {
    const r = reader([s("ses_a"), s("ses_b")]), a = strip("ses_a"), b = { ...strip("ses_a", "ses_b"), key: "future", place: "another window" }
    expect(mod.stripRoots([{ ...a, enabled: false }])).toEqual([])
    const roots = mod.stripRoots([a, b]); expect(roots.map((r) => r.id)).toEqual(["ses_a", "ses_b"]); expect(roots[0].sources).toEqual(["client", "future"])
    expect(mod.nativeTree(await mod.readNative([a, b], r)).map((n) => n.id)).toEqual(["ses_a", "ses_b"])
    // With no tab or saved session the active list is still read, and what runs there is listed, with no place.
    let active = 0; const none = await mod.readNative([{ ...a, enabled: false }], { ...r, active: async () => { active++; return { ses_b: { type: "running" as const } } } }); expect(active).toBe(1)
    expect(mod.nativeTree(none).map((n) => [n.id, n.place, n.state.label])).toEqual([["ses_b", null, "Running"]])
  }
  await check(build())
  for (const [from, to] of [["for (const strip of strips) if (strip.enabled && ", "for (const strip of strips) if (true && "], ["if (r) mergeRoot(r, { places, sources: [strip.key] })", "if (r) mergeRoot(r, { places: [], sources: [] })"],
    ["let active: Set<string> | null = null", 'if (!roots.size && !sessions.has(inspect ?? "")) return { roots: [], sessions, active: null, errors, at }; let active: Set<string> | null = null']]) { // the old no-tab early return
    await diesByAssertionAsync(() => check(build(mutateOnce(nativeText, from, to))))
  }
})
test("a session open in several places says so on its row: a child's tab in a saved layout and its root's tab here are one row with both places; two mutations killed by assertion", async () => {
  const check = async (mod: typeof native) => {
    const here = strip("ses_root"), there = { key: "saved:cwd:C:\\p\\job", place: "saved tabs: job", enabled: true, tabs: [{ sessionID: "ses_leaf" }] }
    const read = await mod.readNative([here, there], reader([s("ses_root"), s("ses_leaf", "ses_root")], ["ses_leaf"]))
    expect(read.roots.map((x) => [x.id, x.place, x.places, x.sources])).toEqual([["ses_root", "this window, saved tabs: job", ["this window", "saved tabs: job"], ["client", "saved:cwd:C:\\p\\job"]]])
    expect(mod.nativeRows(mod.nativeTree(read, undefined, 100)).map((x) => [x.key, x.state, x.place])).toEqual([["ses_root", "Waiting on 1", "this window, saved tabs: job"], ["ses_leaf", "Running", null]])
  }
  await check(build())
  for (const [from, to] of [["into.places = [...new Set([...into.places, ...next.places])]", "into.places = [...into.places]"], ['into.place = into.places.join(", ")', ""]] as const) await diesByAssertionAsync(() => check(build(mutateOnce(nativeText, from, to))))
})
test("a tab whose ancestry read fails once and recovers in the same refresh still nests under its root, with no stale error; two mutations killed by assertion", async () => {
  const check = async (mod: typeof native) => {
    const rows = [s("ses_root"), s("ses_leaf", "ses_root")], r = reader(rows, ["ses_leaf"]); let failures = 1
    const flaky = { ...r, get: async (id: string) => { if (id === "ses_root" && failures-- > 0) throw new Error("transient"); return r.get(id) } }
    const read = await mod.readNative([strip("ses_leaf")], flaky)
    expect(r.gets.filter((id) => id === "ses_root").length).toBe(1) // after the failure, one recovery read: no extra reads
    expect(read.roots.map((x) => [x.id, x.place, x.sources])).toEqual([["ses_root", "this window", ["client"]]]); expect(read.errors.has("ses_leaf")).toBe(false)
    expect(mod.nativeRows(mod.nativeTree(read, undefined, 100)).map((x) => [x.key, x.state, x.place])).toEqual([["ses_root", "Waiting on 1", "this window"], ["ses_leaf", "Running", null]])
  }
  await check(build())
  for (const [from, to] of [["const top = endOf(sessions, r.id) ?? r.id", "const top = r.id"], ["errors.delete(id); return chain", "return chain"]] as const) await diesByAssertionAsync(() => check(build(mutateOnce(nativeText, from, to))))
})

test("tree membership: open primaries and every running root, live descendants and waiting ancestors; five mutations killed", async () => {
  const rows = [s("ses_root"), s("ses_mid", "ses_root"), s("ses_leaf", "ses_mid"), s("ses_inactive", "ses_root"), s("ses_other"), s("ses_outside", "ses_other"), s("ses_quiet")]
  const check = async (mod: typeof native) => {
    const read = await mod.readNative([strip("ses_root")], reader(rows, ["ses_leaf", "ses_outside"]))
    read.sessions.set("ses_inactive", rows.find((s) => s.id === "ses_inactive")!) // Extra cached metadata is not execution/membership.
    read.sessions.set("ses_quiet", rows.find((s) => s.id === "ses_quiet")!) // neither a tab nor running: not listed
    const tree = mod.nativeTree(read, undefined, 100), byId = (id: string) => tree.find((n) => n.id === id)!
    // ses_other is no tab here but has a running subagent, so it is listed, with no place; ties order by ID.
    expect(mod.nativeRows(tree).map((r) => [r.key, r.state, r.place])).toEqual([["ses_other", "Waiting on 1", null], ["ses_outside", "Running", null],
      ["ses_root", "Waiting on 1", "this window"], ["ses_mid", "Waiting on 1", null], ["ses_leaf", "Running", null]])
    expect(byId("ses_root").place).toBe("this window"); expect(byId("ses_root").children[0].place).toBe("this window"); expect(byId("ses_other").place).toBeNull()
    const both = await mod.readNative([strip("ses_root")], reader(rows, ["ses_root", "ses_leaf"]))
    expect(mod.nativeTree(both)[0].state.label).toBe("Running") // own execution beats family activity
  }
  await check(build())
  // all loaded; no waiting ancestors; tabs only; never Running; never Waiting. Each must fail an assertion, not crash.
  for (const [from, to] of [["members = new Set(tops.keys())", "members = new Set(read.sessions.keys())"], ["(chain ?? [id]).forEach((s) => members.add(s))", "members.add(id)"],
    ["if (!tops.has(top)) tops.set(top, null)", ""], ['if (read.active?.has(id)) return', 'if (false) return'], ['descendants ? { label: "Waiting"', 'false ? { label: "Waiting"']] as const) await diesByAssertionAsync(() => check(build(mutateOnce(nativeText, from, to))))
})

test("cold/failing/malformed active snapshots never become Idle; two mutations killed", async () => {
  const check = async (mod: typeof native) => {
    for (const active of [async () => { throw new Error("offline") }, async () => ({ ses_a: { type: "idle" } })]) {
      const read = await mod.readNative([strip("ses_a")], { ...reader([s("ses_a")]), active } as any)
      expect(read.active).toBeNull(); expect(mod.nativeTree(read)[0].state.label).toBe("Unknown"); expect(read.errors.get("active")).toBeTruthy()
    }
    const read = await mod.readNative([strip("ses_a")], reader([s("ses_a")]))
    expect(mod.nativeTree(read)[0].state.label).toBe("Idle")
  }
  await check(build())
  const idle = mutate(nativeText, "let active: Set<string> | null = null", "let active: Set<string> | null = new Set()")
  await expect(check(build(idle))).rejects.toThrow()
  const validate = mutate(nativeText, 'v.type !== "running"', 'false'); await expect(check(build(validate))).rejects.toThrow()
})

test("an ID the host issued in another spelling (--session ses_review-2) is read beside a generated one, each with its own metadata; a non-session key or a mismatched reply never reads as Idle; mutation killed", async () => {
  const GEN = "ses_xture0001"
  const check = async (mod: typeof native) => {
    const rows = [s("ses_review-2"), s(GEN)], tabs = strip("ses_review-2", GEN)
    const read = await mod.readNative([tabs], reader(rows, ["ses_review-2"]))
    expect(read.errors.size).toBe(0); expect([...read.active!]).toEqual(["ses_review-2"])
    expect([read.sessions.get("ses_review-2")!.id, read.sessions.get(GEN)!.id]).toEqual(["ses_review-2", GEN])
    expect(mod.nativeRows(mod.nativeTree(read, undefined, 100)).map((r) => [r.key, r.state])).toEqual([["ses_review-2", "Running"], [GEN, "Idle"]])
    // Otherwise identical replies: a key that is no session ID makes the activity sample unreadable, and a reply for another session is no metadata.
    const badKey = await mod.readNative([tabs], { ...reader(rows), active: async () => ({ "ses_review-2": { type: "running" as const }, msg_x: { type: "running" as const } }) })
    expect(badKey.active).toBeNull(); expect(mod.nativeTree(badKey).map((n) => n.state.label)).toEqual(["Unknown", "Unknown"])
    const wrong = reader(rows, ["ses_review-2"]), mismatch = { ...wrong, get: async (id: string) => id === "ses_review-2" ? s("ses_other") : wrong.get(id) }
    const mixed = await mod.readNative([tabs], mismatch)
    expect(mixed.errors.get("ses_review-2")).toBe("session metadata is unreadable")
    expect(mod.nativeTree(mixed).find((n) => n.id === GEN)!.state.label).toBe("Unknown") // work it could not read is never counted as none
  }
  await check(build())
  await diesByAssertionAsync(() => check(build(mutateOnce(nativeText, 'typeof id === "string" && id.startsWith("ses")', 'typeof id === "string" && /^ses_[A-Za-z0-9]+$/.test(id)'))))
})

test("missing/cyclic/invalid ancestry never promotes an unloaded parent; four mutations killed", async () => {
  const check = async (mod: typeof native) => {
    const incomplete = reader([s("ses_child", "ses_parent")])
    await expect(mod.ancestry(incomplete, "ses_child")).rejects.toThrow()
    const read = await mod.readNative([strip("ses_child")], incomplete), n = mod.nativeTree(read)[0]
    expect(n.resolved).toBe(false); expect(n.state.label).toBe("Unknown")
    await expect(mod.ancestry(reader([s("ses_a", "ses_b"), s("ses_b", "ses_a")]), "ses_a")).rejects.toThrow()
    await expect(mod.ancestry(reader([{ ...s("ses_a"), parentID: null } as any]), "ses_a")).rejects.toThrow()
    const live = await mod.readNative([strip("ses_root")], reader([s("ses_root")], ["ses_missing"])), liveTree = mod.nativeTree(live)
    expect(liveTree.find((n) => n.id === "ses_root")!.state.label).toBe("Unknown")
    // The running session whose ancestry is unreadable is still listed, as its own unresolved Running top (no Open).
    const missing = liveTree.find((n) => n.id === "ses_missing")!; expect([missing.state.label, missing.resolved, missing.place]).toEqual(["Running", false, null])
  }
  await check(build())
  // Don't run a cycle-removal mutant: the opposite-result positive/negative pair above establishes termination.
  const invalid = mutate(nativeText, "if (s.parentID !== undefined && !validSession(s.parentID))", "if (false)"); await expect(check(build(invalid))).rejects.toThrow()
  const promote = mutate(nativeText, 'const session = read.sessions.get(id), chain = chainOf(id), resolved = !!chain', 'const session = read.sessions.get(id), chain = chainOf(id), resolved = true')
  await expect(check(build(promote))).rejects.toThrow()
  const complete = mutate(nativeText, "read.active === null || incomplete", "read.active === null"); await expect(check(build(complete))).rejects.toThrow()
  const wrong = mutate(nativeText, "s.id !== id", "false")
  const badReader = { ...reader([]), get: async () => s("ses_wrong") }
  const checkID = async (mod: typeof native) => { await expect(mod.ancestry(badReader, "ses_a")).rejects.toThrow() }
  await checkID(build()); await expect(checkID(build(wrong))).rejects.toThrow()
})

test("native ranking, full structured identity, tree connectors and wrapped rows preserve the v1 presentation; two mutations killed", async () => {
  const check = async (mod: typeof native) => {
    const root = s("ses_root"), child = { ...s("ses_leaf", "ses_root", 99), title: "漢字 child (@builder-gpt subagent)" }, idle = s("ses_idle", undefined, 50)
    const tree = mod.nativeTree(await mod.readNative([strip("ses_idle", "ses_root")], reader([idle, root, child], [child.id])), child.id, 100)
    const rows = mod.nativeRows(tree); expect(rows.map((r) => r.key)).toEqual(["ses_root", "ses_leaf", "ses_idle"])
    expect(rows[1].prefix).toBe("└─ "); expect(rows[1].title).toBe("漢字 child"); expect(rows[1].node.current).toBe(true)
    expect(rows[1].uuid).toContain("builder-gpt:gpt-6.1-sol@demo:")
    for (const width of [30, 55, 100]) { const lines = fitRow(rows[1], width, 12); expect(lines.every((l) => cells(l.text) + (l.place ? cells(l.place) + 1 : 0) <= width)).toBe(true); expect(lines.map((l) => l.text).join(" ")).toContain("漢字") }
  }
  await check(build())
  const unsorted = mutate(nativeText, "order(roots); return roots", "return roots"); await expect(check(build(unsorted))).rejects.toThrow()
  const title = mutate(nativeText, "stripSubagentSuffix(title)", "title"); await expect(check(build(title))).rejects.toThrow()
})

function root<T>(fn: () => T) { let value!: T, dispose!: () => void; solid.createRoot((d: () => void) => { dispose = d; value = fn() }); return { value, dispose } }
const slice = (text: string, a: string, b?: string) => { const start = text.indexOf(a), end = b ? text.indexOf(b, start + a.length) : text.length; if (start < 0 || end < start) throw new Error("missing test boundary"); return text.slice(start, end) }
const presence = source("v2/presence.ts")
const shownRead = compile(slice(presence, "export const shownRead", "/** Every invocation"), ["shownRead"], { liveFence: native.liveFence }).shownRead
function navApi() {
  const rows = new Map<string, native.NativeSession>(), remote = reader([s("ses_root"), s("ses_mid", "ses_root"), s("ses_leaf", "ses_mid")]), synced: string[] = [], nav: any[] = [], toast: any[] = []
  const api = { data: { session: { get: (id: string) => rows.get(id), sync: async (id: string) => { synced.push(id); rows.set(id, await remote.get(id)) } } }, client: { session: remote }, ui: { router: { navigate: (r: any) => { expect(rows.has("ses_root") && rows.has("ses_mid")).toBe(true); nav.push(r) } }, dialog: { clear() {} }, toast: { show: (t: any) => toast.push(t) } } }
  return { rows, remote, synced, nav, toast, api, c: { api, closeMenu() {}, note() {} } }
}
test("Go to hydrates root-first into the host then navigates EXACT child; two mutations killed", async () => {
  const code = slice(presence, "export async function goToSession")
  const check = async (text: string) => {
    const f = compile(text, ["goToSession"], { ancestry: native.ancestry, nativeReader: (a: any) => ({ peek: a.data.session.get, get: a.client.session.get, active: a.client.session.active }) }).goToSession
    const a = navApi(); expect(await f(a.c, "ses_leaf")).toBe(true); expect(a.synced).toEqual(["ses_root", "ses_mid", "ses_leaf"]); expect(a.nav).toEqual([{ type: "session", sessionID: "ses_leaf" }])
    const broken = navApi(); broken.api.data.session.sync = async () => {}; expect(await f(broken.c, "ses_leaf")).toBe(false); expect(broken.nav).toEqual([])
    const missing = navApi(); missing.remote.stored.delete("ses_root"); expect(await f(missing.c, "ses_leaf")).toBe(false); expect(missing.nav).toEqual([])
  }
  await check(code)
  const wrong = mutate(code, 'sessionID: id', 'sessionID: chain.at(-1).id'); await expect(check(wrong)).rejects.toThrow()
  const skip = mutate(code, 'if (!c.api.data.session.get(s.id)) await c.api.data.session.sync(s.id)', 'if (false) await c.api.data.session.sync(s.id)'); await expect(check(skip)).rejects.toThrow()
})

const actionText = source("v2/actions.tsx")
type Proc = { platform: string; argv: string[]; execPath: string; env: Record<string, string | undefined> }
/** The platform an action test runs as, never the machine's: Windows unless a test names another. */
const WINDOWS: Proc = { platform: "win32", argv: ["bun", "src/index.ts"], execPath: "C:/bun/bun.exe", env: {} }
/** The bound home an action runs under: revision 1, attach-only unless a test says otherwise. */
/** Stand-ins for shared.tsx's Stamp helpers, with the same rules: a root item needs the root's epoch, a binding item the binding's revision. */
const stamps = { STALE: "This menu is out of date; open it again", stampOf: (c: any) => ({ rev: c.home()?.rev ?? null, root: c.rootKey() }),
  isStale: (c: any, s: any, scope: string) => scope === "root" ? c.rootKey() !== s.root : (c.home()?.rev ?? null) !== s.rev }
const boundHome = (over: Record<string, unknown> = {}) => ({ key: "k1", rev: 1, endpoint: { mode: "attach", url: "http://127.0.0.1:28920" }, settings: { root: null }, client: {}, clientMissing: null, launcher: "not configured", ...over })
function actionFixture(text = actionText, proc: Proc = WINDOWS) {
  const posted: any[] = [], toast: any[] = [], nav: any[] = [], tabs: any[] = [], copied: any[] = [], notes: any[] = [], menus: any[] = [], inserted: string[] = []
  const launches: any[] = [], gets: string[] = []
  // The click's session check: resolves unless the test sets c.getFailure, which session.get then throws.
  const client = { session: { get: async (q: { sessionID: string }, _o: unknown) => { gets.push(q.sessionID); if (c.getFailure) throw c.getFailure; return { id: q.sessionID } } } }
  const c: any = { api: { client, renderer: { widthMethod: "unicode", clearSelection() {} }, ui: { dialog: { clear() {}, select: async (o: any) => { menus.push(o); return undefined } }, router: { current: () => ({ type: "home" }) },
    tabs: { enabled: () => c.tabsOn ?? true, list: () => c.tabList ?? [] } } }, drafts: new Map(), wakes: new Set(), stopping: new Set(), stopPending: new Set(), stopUnknown: new Set(), interrupting: new Set(), opening: new Set(), launcher: () => "not configured", binding: () => null,
    bound: boundHome(), home: () => c.bound, root: 0, rootKey: () => c.root,
    stopGate: () => c.gate, setStopGate: (g: any) => { c.gate = g }, ownStreamID: undefined, live: { epoch: 0, membership: 0 }, openMembership: 0, liveRoots: () => c.liveList ?? [], liveSample: () => c.sample ?? null, goResult: () => c.line ?? null, setGoResult: (l: any) => { c.line = l }, going: new Set(), goSeq: 0, goLatest: null, goMount: null,
    goFailures: () => c.failures ?? new Map(), setGoFailure: (id: string, f: any) => { c.failures = new Map(c.failures ?? []).set(id, f) }, openActive: () => c.counted !== undefined ? c.counted : c.openRead ? { rev: c.bound?.rev ?? null, active: c.openRead.active ?? null } : null, service: () => ({ kind: "shared" }), serviceOutcome: () => null, setServiceOutcome: (s: string) => { c.serviceOutcome = () => s }, notes: () => new Map(), note: (...args: any[]) => notes.push(args), closeMenu() {}, touchDrafts() {}, runner() {} }
  let answer: any = { kind: "sent", seq: 1, recipients: 1, wakes: [{ reached: true, text: "pointer admitted to root ses_x, asking it to start a turn" }] }, launched: any = { kind: "handed-off" }
  const f = compile(text, ["sessionItems", "participantItems", "chooseParticipant", "showActions", "showSessionDetails", "mention", "wake", "stopServer", "serverItems", "stopDetails", "interruptSession", "interruptNotice", "openWindow", "newWindowReason", "goChoices", "goToWindow", "clearGo", "liveDetails", "goTarget"], { USER, folderRefusal, sessionRefusal, shownRead, nativeRows: native.nativeRows, nativeTree: native.nativeTree, rootOf: native.rootOf, validSession: native.validSession, sessionGone: native.sessionGone, ...service, ...gate, ...presentText, stopConfirmOne, stopConfirmTwo, stopMessage, stopUnconfirmedLine, STOP_NOT_STOPPED, STOP_UNCONFIRMED, interruptConfirm, INTERRUPT_TOAST,
    existsSync: () => false, join, openInDefaultApp: async () => ({ ok: true }), process: proc, ...liveWindows, shortSession, presenceOf: (api: any) => api.presence, outerRoute: (api: any) => api.ui.router.current(), revOf: (h: any) => h?.rev ?? null, ...stamps, goToSession: async (c2: any, id: string, current?: () => boolean) => { if (c2.hydrate) await c2.hydrate(); if (current && !current()) return false; nav.push(id); return true }, fire: (fn: any) => void fn(),
    launchWindow: async (...args: any[]) => { launches.push(args); if (launched instanceof Error) throw launched; return await launched },
    copyWith: async (_clipboard: unknown, value: string) => { copied.push(value); return { ok: true } }, showToast: (_api: any, t: any) => toast.push(t), showCursorMenu: (_c: any, at: any, items: any) => menus.push({ at, items }), copyRoute: (r: any) => r,
    navigate: (_api: any, name: string, data: any) => nav.push({ name, data }), openInTab: (_api: any, name: string, data: any) => tabs.push({ name, data }), ROUTES: { session: "details", job: "job" }, offsets: () => ({ offsetWidth }), postAsUser: async (...args: any[]) => { posted.push(args); return await answer }, oneToast, postToasts,
    readSelectedService: async () => { if (c.preflightFailure) throw new Error("preflight read timed out"); return c.service() }, freshBinding: async () => { if (c.bindingFailure) throw new Error("selected service differs from this client's server"); return c.freshBinding ?? c.binding() } })
  c.setService = (v: any) => { c.service = () => v }; c.setBinding = (v: any) => { c.binding = () => v }; c.api.ui.dialog.confirm = async (o: any) => { menus.push(o); return true }
  return { f, c, posted, toast, nav, tabs, copied, notes, menus, inserted, launches, gets, answer: (v: any) => { answer = v }, launch: (v: any) => { launched = v } }
}
/** A mutant counts only when it was applied exactly once AND then failed an `expect(` assertion, not when it threw a ReferenceError or TypeError. */
const mutateOnce = (text: string, from: string, to: string) => { if (text.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`); return text.replace(from, to) }
const diesByAssertion = (check: (text: string) => void, text: string) => {
  let failure: unknown
  try { check(text) } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  if (!(failure instanceof Error) || failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(failure.message)) throw new Error(`mutation died for a reason other than a failed assertion: ${String(failure).split("\n")[0]}`)
}
/** The same rule for an async check; `run` applies the mutant (mutateOnce) inside, so a mutation that does not apply exactly once is not a kill. */
async function diesByAssertionAsync(run: () => Promise<void>) {
  let failure: unknown
  try { await run() } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  if (!(failure instanceof Error) || failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(failure.message)) throw new Error(`mutation died for a reason other than a failed assertion: ${String(failure).split("\n")[0]}`)
}
const view = { source: "live", job: { status: "open" } } as any
test("session actions preserve the tab action/Details/Copy and safe Enter on an unbound shared service; mutation killed", () => {
  const check = (text: string) => { const a = actionFixture(text); expect(a.f.sessionItems(a.c, { id: "ses_a", resolved: true }).map((i: any) => i.title)).toEqual(["Open in new tab", "Details", "Copy session ID"]); expect(a.f.sessionItems(a.c, { id: "ses_a", resolved: false })[0].title).toBe("Details"); expect(a.f.sessionItems(a.c, { id: "ses_a", resolved: true, state: { label: "Unknown" } })[0].title).toBe("Details") }
  check(actionText); diesByAssertion(check, mutateOnce(actionText, "const open = node.resolved ?", "const open = true ?"))
})
test("the tab item says what Open does here: a new tab, the tab it has (a child's root counts), or Open with tabs off; one navigation to the exact session; three mutations killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text), title = (id: string) => a.f.sessionItems(a.c, { id, resolved: true })[0].title
    a.c.openRead = { roots: [], sessions: new Map([["ses_root", s("ses_root")], ["ses_leaf", s("ses_leaf", "ses_root")]]), active: new Set(), errors: new Map(), at: 1 }
    expect([title("ses_root"), title("ses_leaf")]).toEqual(["Open in new tab", "Open in new tab"])
    a.c.tabList = [{ sessionID: "ses_root" }]; expect([title("ses_root"), title("ses_leaf"), title("ses_other")]).toEqual(["Go to tab", "Go to tab", "Open in new tab"])
    a.c.tabsOn = false; expect(title("ses_leaf")).toBe("Open")
    for (const on of [true, false]) { a.c.tabsOn = on; a.f.sessionItems(a.c, { id: "ses_leaf", resolved: true })[0].run() }
    await Promise.resolve(); expect(a.nav).toEqual(["ses_leaf", "ses_leaf"]); expect(a.launches).toEqual([])
  }
  await check(actionText)
  for (const [from, to] of [['if (!tabs.enabled()) return "Open"', ""], ["(c.openRead && rootOf(c.openRead, id)) ?? id", "id"], ['? "Go to tab" : "Open in new tab"', '? "Open in new tab" : "Open in new tab"']] as const) {
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
  }
})
// Open in new window exists only on Windows; on Linux Details shows the launcher's command instead (window.test.ts). These
// fixtures follow Windows path rules, such as case-insensitive comparison, so they run on Windows only.
test.skipIf(process.platform !== "win32")("Open in new window: second, in any window of the home (an agent's watch window too), only with the home launcher, a session folder it can pass on (inside the home or not) and a binding to the service registered in the launcher's home; a fresh proof before each launch; hand-off, failure and unknown are shown, the reason goes to Details, nothing retries; seven mutations killed by assertion", async () => {
  const launcher = { argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-File", "C:\\h\\launch\\Start-Daily.ps1", "-OcHome", "C:\\h", "-Verb", "open", "-Project", "{folder}", "-OpenSession", "{session}"],
    home: "C:\\h", registration: "C:\\h\\state\\opencode\\service-local.json", serviceConfig: "C:\\h\\config\\opencode\\service-local.json", cmd: false }, session = s("ses_a")
  const bound = { stateHome: "C:/h/state", file: "C:\\H\\state\\opencode\\service-local.json", pid: 7, nativeID: "native_a" }
  const inHome = { ...s("ses_a"), location: { directory: "C:\\h\\projects\\demo" } }, unpassable = { ...s("ses_a"), location: { directory: "C:\\h\\a;b" } }
  const check = async (text: string) => {
    const a = actionFixture(text), titles = (node: any) => a.f.sessionItems(a.c, node).map((i: any) => i.title)
    a.c.setBinding(bound)
    expect(titles({ id: "ses_a", resolved: true, session })).toEqual(["Open in new tab", "Details", "Copy session ID"]) // no launcher option: no item, and no copy of this window
    // The window's own program no longer matters: the same rows in an agent's watch window (no protected flags, private state) get the item from the launcher alone.
    a.c.launcher = () => launcher; a.c.setBinding(null)
    expect(titles({ id: "ses_a", resolved: true, session })).toEqual(["Open in new tab", "Details", "Copy session ID"]) // not bound: this window's service is not proved to be the home's
    a.c.setBinding({ ...bound, file: "C:/other/state/opencode/service-local.json" })
    expect(titles({ id: "ses_a", resolved: true, session })).toEqual(["Open in new tab", "Details", "Copy session ID"]) // a watch window of another home's service: confusable, refused
    a.c.setBinding(bound)
    expect(titles({ id: "ses_a", resolved: true, session })).toEqual(["Open in new tab", "Open in new window", "Details", "Copy session ID"])
    expect(titles({ id: "ses_a", resolved: true, session: inHome })).toEqual(["Open in new tab", "Open in new window", "Details", "Copy session ID"]) // which folders it opens is the launcher's own rule
    expect(titles({ id: "ses_a", resolved: true, session: unpassable })).toEqual(["Open in new tab", "Details", "Copy session ID"]) // a folder Windows Terminal would split
    expect(titles({ id: "ses_a", resolved: true })).toEqual(["Open in new tab", "Details", "Copy session ID"]) // no directory known
    // Details says why the item is missing when the home sets a launcher; a folder it can open gives no line, and no launcher setting none.
    expect(a.f.newWindowReason(a.c, "ses_a", unpassable.location.directory)).toContain("cannot be passed on intact"); expect(a.f.newWindowReason(a.c, "ses_a", inHome.location.directory)).toBeNull()
    const launcherSet = a.c.launcher; a.c.launcher = () => "not configured"; expect(a.f.newWindowReason(a.c, "ses_a", unpassable.location.directory)).toBeNull(); a.c.launcher = launcherSet
    // A host-issued ID is offered as one argument where the launcher can take it: ses_R&D under PowerShell, not under cmd.exe, which would split it at &.
    expect(titles({ id: "ses_R&D", resolved: true, session: { ...session, id: "ses_R&D" } })).toEqual(["Open in new tab", "Open in new window", "Details", "Copy session ID"])
    a.c.launcher = () => ({ ...launcher, cmd: true })
    expect(titles({ id: "ses_R&D", resolved: true, session: { ...session, id: "ses_R&D" } })).toEqual(["Open in new tab", "Details", "Copy session ID"])
    expect(a.f.newWindowReason(a.c, "ses_R&D", "C:/fixture/demo")).toContain("cmd.exe")
    expect(titles({ id: "ses_review-2", resolved: true, session: { ...session, id: "ses_review-2" } })).toEqual(["Open in new tab", "Open in new window", "Details", "Copy session ID"])
    a.c.launcher = launcherSet
    expect(titles({ id: "ses_a", resolved: false, session })).toEqual(["Details", "Copy session ID"])
    expect(titles({ id: "ses_a", resolved: true, session, state: { label: "Unknown" } })).toEqual(["Details", "Open in new tab", "Open in new window", "Copy session ID"])
    const run = async () => { a.f.sessionItems(a.c, { id: "ses_a", resolved: true, session }).find((i: any) => i.id === "new-window").run(); for (let i = 0; i < 12; i++) await Promise.resolve() }
    await run(); expect(a.launches).toEqual([[launcher, "ses_a", "C:/fixture/demo"]]); expect(a.toast.at(-1)).toEqual({ message: "Opening new window...", variant: "info" }); expect(a.notes).toEqual([])
    a.launch({ kind: "failed", reason: "Windows Terminal (wt.exe) was not found" }); await run(); expect(a.toast.at(-1)).toEqual({ message: "Failed to open new window", variant: "error" }); expect(a.notes.at(-1)).toEqual(["ses_a", "Windows Terminal (wt.exe) was not found"])
    a.launch({ kind: "unknown", reason: "no answer" }); await run(); expect(a.toast.at(-1)).toEqual({ message: "New window not confirmed", variant: "warning" }); expect(a.launches.length).toBe(3) // no retry
    a.launch(new Error("spawn refused")); await run(); expect(a.toast.at(-1)).toEqual({ message: "Failed to open new window", variant: "error" }); expect(a.notes.at(-1)).toEqual(["ses_a", "Error: spawn refused"])
    let done!: (v: any) => void; a.launch(new Promise((r) => { done = r })); await run(); await run(); expect(a.launches.length).toBe(5); expect(a.toast.at(-1)).toEqual({ message: "Already in progress", variant: "info" })
    done({ kind: "handed-off" }); for (let i = 0; i < 12; i++) await Promise.resolve(); expect(a.c.opening.size).toBe(0)
    // The fresh proof: a server that changed, or one that does not answer, starts nothing, and the item waits for the next service check.
    a.c.freshBinding = { ...bound, pid: 8 }; await run(); expect(a.launches.length).toBe(5); expect(a.toast.at(-1)).toEqual({ message: "Failed to open new window", variant: "error" })
    expect(a.notes.at(-1)).toEqual(["ses_a", "not opened: this window's server is no longer the service registered in the launcher's home"]); expect(a.c.binding()).toBeNull()
    a.c.setBinding(bound); a.c.freshBinding = { ...bound, file: "C:/other/state/opencode/service-local.json" }; await run(); expect(a.launches.length).toBe(5); expect(a.c.binding()).toBeNull() // the same server, now registered elsewhere
    a.c.setBinding(bound); a.c.freshBinding = undefined; a.c.bindingFailure = true; await run(); expect(a.launches.length).toBe(5)
    expect(a.notes.at(-1)).toEqual(["ses_a", "not opened: Error: selected service differs from this client's server"]); expect(a.c.binding()).toBeNull()
  }
  await check(actionText)
  for (const [from, to] of [[" && binding && pathSame(binding.file, launcher.registration) ? { launcher", " ? { launcher"], ["pathSame(binding.file, launcher.registration) ? { launcher", "true ? { launcher"],
    ["!folderRefusal(directory, launcher) && binding", "binding"], ["!sessionRefusal(node.id, launcher) && ", ""], ["if (c.opening.has(id))", "if (false)"],
    ['r.kind === "failed" ? "Failed to open new window" : "New window not confirmed"', '"Failed to open new window"'], ["c.note(id, r.reason)\n    toast(c, r.kind", "toast(c, r.kind"],
    ["if (!sameBinding(captured, fresh) || !pathSame(fresh.file, launcher.registration))", "if (false)"]] as const) {
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
  }
})
// Open in new window exists only on Windows; on Linux Details shows the launcher's command instead (window.test.ts). These
// fixtures follow Windows path rules, such as case-insensitive comparison, so they run on Windows only.
test.skipIf(process.platform !== "win32")("Open in new window checks at the click that the service still has the session: a resolving one launches; one the service says is deleted, or one it cannot confirm, is refused with nothing started; two mutations killed by assertion", async () => {
  const launcher = { argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-File", "C:\\h\\launch\\Start-Daily.ps1", "-OcHome", "C:\\h", "-Verb", "open", "-Project", "{folder}", "-OpenSession", "{session}"],
    home: "C:\\h", registration: "C:\\h\\state\\opencode\\service-local.json", serviceConfig: "C:\\h\\config\\opencode\\service-local.json", cmd: false }, session = s("ses_a")
  const bound = { stateHome: "C:/h/state", file: "C:\\H\\state\\opencode\\service-local.json", pid: 7, nativeID: "native_a" }
  // The client's typed 404 (sessionGone): for this session, and the confusable one naming another session.
  const gone = (id: string) => Object.assign(new Error("session not found"), { _tag: "SessionNotFoundError", sessionID: id })
  const check = async (text: string) => {
    const a = actionFixture(text); a.c.launcher = () => launcher; a.c.setBinding(bound)
    const run = async () => { a.f.sessionItems(a.c, { id: "ses_a", resolved: true, session }).find((i: any) => i.id === "new-window").run(); for (let i = 0; i < 12; i++) await Promise.resolve() }
    await run(); expect(a.gets).toEqual(["ses_a"]); expect(a.launches).toEqual([[launcher, "ses_a", "C:/fixture/demo"]]); expect(a.toast.at(-1)).toEqual({ message: "Opening new window...", variant: "info" })
    a.c.getFailure = gone("ses_a"); await run()
    expect(a.launches.length).toBe(1); expect(a.toast.at(-1)).toEqual({ message: "Failed to open new window", variant: "error" })
    expect(a.notes.at(-1)).toEqual(["ses_a", "That session no longer exists, so no window was opened."])
    for (const failure of [gone("ses_parent"), new Error("fetch failed")]) {
      a.c.getFailure = failure; await run()
      expect(a.launches.length).toBe(1); expect(a.notes.at(-1)![1]).toStartWith("not opened: the session could not be confirmed")
    }
    expect(a.c.binding()).toEqual(bound) // a missing session says nothing about the service
  }
  await check(actionText)
  for (const [from, to] of [["try { await c.api.client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5_000) }) }", "try { }"], ["sessionGone(e, id) ?", "false ?"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})
test("Enter on a row with nothing to open is Details, never Interrupt session or Stop server: an actual unreadable running session, bound shared and owned services; mutation killed by assertion", async () => {
  const missing = await native.readNative([], { ...reader([], ["ses_lost"]), get: async () => { throw new Error("offline") } }), node = native.nativeTree(missing)[0]
  expect([node.id, node.resolved, node.state.label]).toEqual(["ses_lost", false, "Running"])
  const check = (text: string) => {
    const a = actionFixture(text), titles = () => a.f.sessionItems(a.c, node).map((i: any) => i.title)
    a.c.setBinding({ stateHome: "C:/h", file: "C:/h/opencode/service-local.json", pid: 7, nativeID: "native_a" })
    expect(titles()).toEqual(["Details", "Interrupt session", "Copy session ID"]) // bound shared service
    a.c.setBinding(null); a.c.setService({ kind: "owned", home: "C:/h", serviceFile: "C:/h/opencode/service-local.json", instance: "i", generation: "g", nativeID: "native_a", pid: 7, port: 5200, directory: "C:/p" })
    expect(titles()).toEqual(["Details", "Stop server", "Copy session ID"]) // owned service, binding not yet current
  }
  check(actionText)
  diesByAssertion(check, mutateOnce(actionText, 'const detailsFirst = node.state?.label === "Unknown" || !open.length', 'const detailsFirst = node.state?.label === "Unknown"'))
})
test("Participant Actions read the rows as the pages show them: a session only a withdrawn list of other windows gave lends its participant no session actions; one a saved layout also gives keeps them; mutation killed", () => {
  const check = (text: string) => {
    const a = actionFixture(text), top = (id: string, sources: string[]) => ({ id, place: "", places: [], sources })
    a.c.openRead = { roots: [top("ses_far", ["live"]), top("ses_kept", ["live", "saved:global"])], sessions: new Map([["ses_far", s("ses_far")], ["ses_kept", s("ses_kept")]]), active: new Set(), errors: new Map(), at: 1 }
    const open = (sid: string) => a.f.participantItems(a.c, "demo/job", `Builder-GPT@demo:${sid}`, view).some((i: any) => i.id === "open")
    a.c.openMembership = 1; a.c.live.membership = 1; a.c.liveList = ["ses_far", "ses_kept"]
    expect([open("ses_far"), open("ses_kept")]).toEqual([true, true]) // the list it was read under is current
    a.c.live.membership = 2; a.c.liveList = [] // withdrawn while no page is mounted
    expect([open("ses_far"), open("ses_kept")]).toEqual([false, true])
  }
  check(actionText)
  diesByAssertion(check, mutateOnce(actionText, "read = shownRead(c), node = id && read ? nativeRows(nativeTree(read))", "read = c.openRead, node = id && read ? nativeRows(nativeTree(read))"))
})
test("Participant Actions: explicit Wake/Mention only in open jobs, user excluded, cursor/keyboard paths share items; two mutations killed", async () => {
  const check = (text: string) => {
    const a = actionFixture(text), by = "Builder-GPT@demo:ses_a"
    expect(a.f.participantItems(a.c, "demo/job", by, view).map((i: any) => i.title)).toEqual(["Wake", "Mention", "Details", "Copy ID"])
    expect(a.f.participantItems(a.c, "demo/job", by, { ...view, source: "archive" }).map((i: any) => i.title)).toEqual(["Details", "Copy ID"])
    expect(a.f.participantItems(a.c, "demo/job", USER, view)).toEqual([])
    const items = a.f.participantItems(a.c, "demo/job", by, view); a.f.showActions(a.c, "Participant Actions", items, { x: 4, y: 8 }); expect(a.menus[0].items.map((i: any) => i.title)).toEqual(items.map((i: any) => i.title))
  }
  check(actionText)
  const readonly = mutate(actionText, 'view.source === "live" && view.job.status === "open"', "true"); expect(() => check(readonly)).toThrow()
  const human = mutate(actionText, "if (by === USER) return []", "if (false) return []"); expect(() => check(human)).toThrow()
})
test("an item, menu or dialog left open across a new root or a rebind does nothing but say it is out of date, and is never aimed at the new one; controls act once; four mutations killed by assertion", async () => {
  const launcher = { argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-File", "C:\\h\\launch\\Start-Daily.ps1", "-OcHome", "C:\\h", "-Verb", "open", "-Project", "{folder}", "-OpenSession", "{session}"],
    home: "C:\\h", registration: "C:\\h\\state\\opencode\\service-local.json", serviceConfig: "C:\\h\\config\\opencode\\service-local.json", cmd: false }, session = s("ses_a")
  const bound = { stateHome: "C:/h/state", file: "C:\\H\\state\\opencode\\service-local.json", pid: 7, nativeID: "native_a" }
  const by = "Builder-GPT@demo:ses_a", STALE = stamps.STALE
  const check = async (text: string) => {
    // Root A's participant menu; then root B, which has a job with the same ID. Neither Wake nor Mention reaches B.
    const a = actionFixture(text), items = a.f.participantItems(a.c, "demo/job", by, view)
    a.c.root = 1
    items.find((i: any) => i.id === "wake").run(); items.find((i: any) => i.id === "mention").run()
    await settle(() => a.toast.length === 2)
    expect(a.posted).toEqual([]); expect(a.c.drafts.size).toBe(0); expect(a.toast.map((t: any) => t.message)).toEqual([STALE, STALE])
    // Control: under its own root the same item posts once, naming that root for the runner's own check.
    const b = actionFixture(text); b.f.participantItems(b.c, "demo/job", by, view).find((i: any) => i.id === "wake").run()
    await settle(() => b.posted.length === 1); expect(b.posted[0][4]).toMatchObject({ wake: [by], expect: { root: 0 } })
    // The host's participant list stays open across the new root; the choice made in it then shows no actions.
    const d = actionFixture(text); d.c.api.ui.dialog.select = async (o: any) => { d.menus.push(o); d.c.root = 1; return by }
    const listed = { ...view, participants: [{ by }] }
    d.f.chooseParticipant(d.c, "demo/job", listed); await settle(() => d.toast.length === 1)
    expect(d.menus.length).toBe(1); expect(d.toast[0].message).toBe(STALE)
    const e = actionFixture(text); e.c.api.ui.dialog.select = async (o: any) => { e.menus.push(o); return e.menus.length === 1 ? by : undefined }
    e.f.chooseParticipant(e.c, "demo/job", listed); await settle(() => e.menus.length === 2); expect(e.toast).toEqual([]) // control: the actions are shown
    // A same-registration rebind removed the launcher while its old menu was open: nothing is launched (Windows only: see above).
    if (process.platform === "win32") {
    const w = actionFixture(text); w.c.launcher = () => launcher; w.c.setBinding(bound)
    const open = w.f.sessionItems(w.c, { id: "ses_a", resolved: true, session }).find((i: any) => i.id === "new-window")
    w.c.bound = boundHome({ rev: 2 }); w.c.launcher = () => "this home has no launcher"
    open.run(); for (let i = 0; i < 12; i++) await Promise.resolve()
    expect(w.launches).toEqual([]); expect(w.toast.at(-1).message).toBe(STALE)
    // Open in new window itself refuses a revision that is not current, whatever item called it.
    await w.f.openWindow(w.c, launcher, bound, "ses_a", "C:/fixture/demo", 1); expect(w.launches).toEqual([]); expect(w.notes.at(-1)).toEqual(["ses_a", "not opened: this window's binding changed"])
    }
    // Interrupt session and Stop server likewise refuse the revision their item was built under, before any dialog.
    const x = actionFixture(text); x.c.setBinding(bound); let runs = 0; x.c.runner = async () => { runs++; return result({}) }
    await x.f.interruptSession(x.c, "ses_a", bound, undefined, 0); await x.f.stopServer(x.c, ownedL, 0); expect(runs).toBe(0); expect(x.menus).toEqual([])
  }
  await check(actionText)
  for (const [from, to] of [['if (isStale(c, stamp, scope)) return toast(c, STALE, "info"); act()', "act()"], ['if (isStale(c, stamp, "root")) return toast(c, STALE, "info")\n    showParticipantActions', "showParticipantActions"],
    ["wake: [by], expect: { root } })", "wake: [by] })"], ['const current = () => revOf(c.home()) === rev\n  if (!current()) {', 'const current = () => revOf(c.home()) === rev\n  if (false) {']] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})
test("Mention preserves Unicode offsets and live cursor insertion, never sends/wakes, and returns to the job page in place (a tab follows, none opens); three mutations killed", () => {
  const check = (text: string) => {
    const a = actionFixture(text), by = "Builder-GPT@demo:ses_a", before = "漢字 👩‍💻"
    a.c.drafts.set("demo/job", { text: before, mentions: [], sending: false }); a.f.mention(a.c, "demo/job", by, { job: "demo/job" })
    const d = a.c.drafts.get("demo/job"); expect(d.text).toBe(`${before} @${by} `); expect(d.mentions[0].start).toBe(offsetWidth(`${before} `)); expect(a.posted).toEqual([])
    expect(a.nav).toEqual([{ name: "job", data: { job: "demo/job" } }]); expect(a.tabs).toEqual([]) // from a leaf page back to the same job: local navigation, not an open
    a.c.address = { job: "demo/job", insert: (id: string) => a.inserted.push(id) }; const old = d.text; a.f.mention(a.c, "demo/job", by); expect(a.inserted).toEqual([by]); expect(d.text).toBe(old)
    expect(a.nav.length).toBe(1); expect(a.tabs).toEqual([]) // the mounted message box takes the mention; nothing navigates
  }
  check(actionText)
  const unicode = mutate(actionText, 'offsets(c.api.renderer.widthMethod).offsetWidth(d.text + separator)', '(d.text + separator).length'); expect(() => check(unicode)).toThrow()
  const live = mutate(actionText, "if (c.address?.job === job)", "if (false)"); expect(() => check(live)).toThrow()
  diesByAssertion(check, mutateOnce(actionText, "navigate(c.api, ROUTES.job, { ...params, job })", "openInTab(c.api, ROUTES.job, { ...params, job })")) // a new tab per mention
})
test("Details stays an in-place page that returns to the page it came from, and no tab opens; two mutations killed", () => {
  const check = (text: string) => {
    const a = actionFixture(text); a.c.api.ui.router.current = () => ({ type: "plugin", id: "acf.coordination-console", name: "open", data: { returnRoute: { type: "home" } } })
    a.f.showSessionDetails(a.c, "ses_a")
    expect(a.nav).toEqual([{ name: "details", data: { sessionId: "ses_a", returnRoute: { type: "plugin", id: "acf.coordination-console", name: "open", data: { returnRoute: { type: "home" } } } } }])
    expect(a.tabs).toEqual([]); expect(JSON.parse(JSON.stringify(a.nav[0].data))).toStrictEqual(a.nav[0].data) // the data the host would copy into a followed tab
  }
  check(actionText)
  diesByAssertion(check, mutateOnce(actionText, "navigate(c.api, ROUTES.session, { sessionId: id,", "openInTab(c.api, ROUTES.session, { sessionId: id,")) // a tab per Details view
  diesByAssertion(check, mutateOnce(actionText, "returnRoute: copyRoute(c.api.ui.router.current())", "returnRoute: { type: \"home\" }")) // loses where it came from
})
test("Wake posts visibly and explicitly, unknown is retained without retry and concurrent clicks are coalesced; two mutations killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text), by = "Builder-GPT@demo:ses_a"
    await a.f.wake(a.c, "demo/job", by, 0); expect(a.posted[0].slice(1, 4)).toEqual(["demo/job", `@${by}`, [by]]); expect(a.posted[0][4]).toMatchObject({ wake: [by], expect: { root: 0 } }); expect(a.toast).toEqual([])
    a.answer({ kind: "unknown", reason: "uncertain wire" }); await a.f.wake(a.c, "demo/job", by, 0); expect(a.posted.length).toBe(2); expect(a.notes).toContainEqual(["ses_a", "uncertain wire"]); expect(a.toast[0].message).not.toContain("wire")
    let done!: (v: any) => void; a.answer(new Promise((r) => { done = r })); const first = a.f.wake(a.c, "demo/job", by, 0); await a.f.wake(a.c, "demo/job", by, 0); expect(a.posted.length).toBe(3); done({ kind: "sent", seq: 2, wakes: [] }); await first
  }
  await check(actionText)
  const implicit = mutate(actionText, "{ wake: [by], expect: { root } }", "{ wake: [], expect: { root } }"); await expect(check(implicit)).rejects.toThrow()
  const checkConcurrent = async (text: string) => {
    const a = actionFixture(text); let done!: (v: any) => void; a.answer(new Promise((r) => { done = r })); const calls = [a.f.wake(a.c, "demo/job", "Builder-GPT@demo:ses_a", 0), a.f.wake(a.c, "demo/job", "Builder-GPT@demo:ses_a", 0)]
    const count = a.posted.length; done({ kind: "sent", seq: 1, wakes: [] }); await Promise.all(calls); expect(count).toBe(1)
  }
  await checkConcurrent(actionText); const duplicate = mutate(actionText, "if (c.wakes.has(key))", "if (false)"); await expect(checkConcurrent(duplicate)).rejects.toThrow()
})
test("Wake keeps a woken session's unconfirmed unarchive in Details and warns; a confirmed one stays silent; one mutation killed", async () => {
  const by = "Builder-GPT@demo:ses_a", text = "idle since 19:05; pointer admitted to root ses_a, asking it to start a turn"
  const unconfirmed = `${text}; ISC could not confirm unarchiving ses_a (service HTTP 500 (PATCH /api/session/ses_a))`
  const check = async (source: string) => {
    const a = actionFixture(source)
    a.answer({ kind: "sent", seq: 1, recipients: 1, wakes: [{ by, reached: true, text: `${text}; ISC unarchived ses_a first` }] })
    await a.f.wake(a.c, "demo/job", by, 0); expect(a.notes).toEqual([]); expect(a.toast).toEqual([])
    a.answer({ kind: "sent", seq: 2, recipients: 1, wakes: [{ by, reached: true, text: unconfirmed, unarchive: "unconfirmed" }] })
    await a.f.wake(a.c, "demo/job", by, 0)
    expect(a.notes).toEqual([["ses_a", unconfirmed]]); expect(a.toast.at(-1)).toMatchObject({ variant: "warning", message: "Woke Builder-GPT, but could not confirm unarchiving" })
  }
  await check(actionText)
  await diesByAssertionAsync(() => check(mutateOnce(actionText, `!w.reached || w.unarchive === "unconfirmed"`, "!w.reached")))
})

test("Copy keeps full IDs and accepted toasts, and native action discovery contains no forbidden action", async () => {
  const a = actionFixture(), id = "ses_x23456789"
  a.f.sessionItems(a.c, { id, resolved: true }).find((i: any) => i.id === "copy").run(); await Promise.resolve(); await Promise.resolve(); expect(a.copied).toEqual([id]); expect(a.toast[0].message).toBe("Session ID copied to clipboard!")
  // Session Open in new tab/window only; no watch, window-focus or job-window entry.
  const forbidden = /title:\s*["'](?:Stop session|Open watch|Bring window|Open job in new (?:window|tab))/
  for (const path of ["v2/actions.tsx", "v2/open.tsx", "v2/tui.tsx", "v2/job.tsx"]) expect(source(path)).not.toMatch(forbidden)
})

hostTest("presence: serialized samples publish during continuing events; disposal fences late reads; two mutations killed", async () => {
  const code = slice(presence, "export function usePresence", "/** Native focus")
  const check = async (text: string) => {
    let listener: any, off = 0, calls = 0; const pending: Array<(v: any) => void> = [], stale = { roots: [], sessions: new Map(), active: new Set(["ses_old"]), errors: new Map(), at: 1 }, fresh = { ...stale, active: new Set(["ses_new"]), at: 2 }
    const c: any = { api: { data: { listen: (fn: any) => { listener = fn; return () => { off++ } } } }, strips: () => [strip("ses_root")], live: { membership: 0, mount: () => () => {} }, liveRoots: () => [], home: () => null, setOpenActive() {} }
    const f = compile(text, ["usePresence"], { ...solid, revOf: () => null, Coalesce: class extends Coalesce { constructor(fn: any) { super(fn, 0) } }, nativeReader: () => ({}), liveFence: native.liveFence, readNative: async () => { calls++; return await new Promise((r) => pending.push(r)) } }).usePresence
    const r = root(() => f(c)); expect(calls).toBe(1); listener({ details: { type: "session.execution.started" } }); pending.shift()!(stale)
    for (let i = 0; i < 20; i++) await Promise.resolve(); expect(r.value.read()?.at).toBe(1); expect(calls).toBe(2)
    listener({ details: { type: "session.execution.started" } }) // Keep changing; a completed sample must still publish.
    pending.shift()!(fresh); for (let i = 0; i < 20; i++) await Promise.resolve(); expect(r.value.read()?.active.has("ses_new")).toBe(true)
    expect(calls).toBe(3); r.dispose(); expect(off).toBe(1); pending.shift()!({ ...stale, at: 3 }); for (let i = 0; i < 20; i++) await Promise.resolve(); expect(c.openRead.at).toBe(2); listener({ details: { type: "session.execution.started" } }); expect(calls).toBe(3)
  }
  await check(code)
  const lost = mutate(code, "madeUnder = membership; setRaw(next)", "madeUnder = membership"); await expect(check(lost)).rejects.toThrow()
  const late = mutate(code, "if (life.signal.aborted) return", "if (false) return"); await expect(check(late)).rejects.toThrow()
})

test("Details can inspect an unlisted target without admitting it; grouping hides one server and keeps two sources distinct; two mutations killed", async () => {
  const check = async (mod: typeof native) => {
    const r = reader([s("ses_root"), s("ses_leaf", "ses_root")], ["ses_leaf"])
    const read = await mod.readNative([], r, undefined, "ses_root")
    // Listed because it runs, not because Details inspects it.
    expect(read.roots).toEqual([]); expect(mod.nativeRows(mod.nativeTree(read)).map((x) => x.key)).toEqual(["ses_root", "ses_leaf"]); expect(mod.nativeDetails(read, "ses_root")?.state.label).toBe("Waiting"); expect(mod.nativeDetails(read, "ses_leaf")?.state.label).toBe("Running")
    expect(mod.nativeDetails(read, "ses_root")?.place).toBeNull()
    const quiet = await mod.readNative([], reader([s("ses_idle")]), undefined, "ses_idle") // an idle, untabbed target: inspected, never admitted
    expect(quiet.roots).toEqual([]); expect(mod.nativeTree(quiet)).toEqual([]); expect(mod.nativeDetails(quiet, "ses_idle")?.state.label).toBe("Idle")
    const opened = await mod.readNative([strip("ses_root")], reader([s("ses_root")]))
    expect(mod.nativeGroups([{ key: "one", label: "server :1", read: opened }])[0].heading).toBeNull()
    const two = mod.nativeGroups([{ key: "one", label: "server :1", read: opened }, { key: "two", label: "server :2", read: opened }])
    expect(two.map((g) => g.heading)).toEqual(["server :1", "server :2"]); expect(new Set(two.flatMap((g) => g.rows.map((r) => r.key))).size).toBe(2)
  }
  await check(build())
  const inspect = mutate(nativeText, "if (inspect) await load(inspect)", "if (false) await load(inspect)"); await expect(check(build(inspect))).rejects.toThrow()
  const grouping = mutate(nativeText, "sources.length > 1 ? s.label : null", "s.label"); await expect(check(build(grouping))).rejects.toThrow()
})

const result = (v: unknown, ok = true): any => ({ ok, code: ok ? 0 : 1, stdout: JSON.stringify(v), stderr: "", timedOut: false, aborted: false, error: ok ? null : "exit code 1", elapsedMs: 1 })
const binding: service.WindowBinding = { stateHome: "C:/fixture/state", file: "C:/fixture/state/opencode/service-local.json", pid: 123, nativeID: "native_a", url: "http://127.0.0.1:28920" }
const owned: service.OwnedService = { kind: "owned", home: "C:/fixture", serviceFile: binding.file, instance: "inst_a", generation: "gen_a", nativeID: binding.nativeID, pid: 123, port: 28920, directory: "C:/fixture/project" }
const address = (home = true): any => ({ class: "external-service", owner: null, targetKey: "a", registrationFile: binding.file, nativeID: "native_a", instanceId: "inst_a", generation: "gen_a", url: "http://127.0.0.1:28920", ...(home ? { home: owned.home, process: { pid: 123 } } : {}) })
const serviceText = source("core/service-v2.ts")
const serviceModule = (text = serviceText) => compile(text, ["selectedService", "retirement", "interruption"], { isAbsolute: (s: string) => /^[A-Z]:|^\//i.test(s), resolve: (s: string) => s.replaceAll("\\", "/") }) as typeof service

test("Interlink alone classifies the selected owned home; shared, mismatched home/PID and unqualified class cannot acquire Stop; three mutations killed", async () => {
  const check = async (mod: typeof service) => {
    const calls: any[] = [], fake = async (req: any) => { calls.push(req); return result(req.op === "address" ? address() : { ...address(), class: "agent-task" }) }
    expect(await mod.selectedService(fake, binding, owned.directory)).toMatchObject({ kind: "owned", home: owned.home, instance: "inst_a", generation: "gen_a" })
    expect(calls.map((c) => c.op)).toEqual(["address", "home-address"]); expect(calls[1].home).toBe(owned.home)
    expect(await mod.selectedService(async () => result(address(false)), binding, owned.directory)).toEqual({ kind: "shared" })
    for (const change of [{ class: "external-service" }, { process: { pid: 999 } }, { home: "C:/foreign" }, { url: "http://127.0.0.1:28921" }]) {
      expect((await mod.selectedService(async (req) => result(req.op === "address" ? address() : { ...address(), class: "agent-task", ...change }), binding, owned.directory)).kind).toBe("unknown")
    }
    for (const change of [{ class: "agent-task" }, { nativeID: "native_b" }, { url: "http://127.0.0.1:28921" }]) { // the first answer must describe the bound registration too
      expect((await mod.selectedService(async (req) => result(req.op === "address" ? { ...address(), ...change } : { ...address(), class: "agent-task" }), binding, owned.directory)).kind).toBe("unknown")
      expect((await mod.selectedService(async () => result({ ...address(false), ...change }), binding, owned.directory)).kind).toBe("unknown") // a shared answer has no second check behind it
    }
  }
  await check(serviceModule())
  for (const [from, to] of [['owned.class !== "agent-task"', "false"], ["owned.process?.pid !== pid", "false"], ["!pathSame(owned.home, first.home)", "false"], ['first.class !== "external-service"', "false"], ["first.nativeID !== expected.nativeID ||", "false ||"]]) { const m = mutate(serviceText, from, to); await expect(check(serviceModule(m))).rejects.toThrow() }
})

test("retirement distinguishes in-use, released, exact pre-effect refusals and post-effect/unknown errors; three mutations killed", () => {
  const base = { home: owned.home, instanceId: owned.instance, generation: owned.generation, nativeID: owned.nativeID, ptyShutdownUnconfirmed: false }
  const check = (mod: typeof service) => {
    expect(mod.retirement(result({ ...base, retired: true, state: "released" }), owned).kind).toBe("retired")
    const report = { dependencies: ["watch_a"], active: ["exact%00session%00running"], incomplete: [] }
    expect(mod.retirement(result({ ...base, state: "listening", retired: false, report, refusal: "exact current acceptance required; stale/missing items refuse" }), owned)).toEqual({ kind: "in-use", accepted: report })
    expect(mod.retirement(result({ ...base, retired: true, state: "listening" }), owned).kind).toBe("unknown")
    expect(mod.retirement(result({ ...base, retired: false, state: "stopping", stoppingKept: true, report }), owned).kind).toBe("unknown")
    expect(mod.retirement(result({ ...base, generation: "gen_other", retired: true, state: "released" }), owned).kind).toBe("unknown")
    expect(mod.retirement(result({ error: "generation/version/retirement state changed" }, false), owned).kind).toBe("not-started")
    expect(mod.retirement(result({ error: "lock changed after release election; repair artifact retained" }, false), owned).kind).toBe("unknown") // withLock can fail after effects
  }
  check(serviceModule())
  const release = mutate(serviceText, 'v.state === "released"', "true"); expect(() => check(serviceModule(release))).toThrow()
  const generation = mutate(serviceText, "v.generation !== target.generation", "false"); expect(() => check(serviceModule(generation))).toThrow()
  const broad = mutate(serviceText, "BEFORE_RETIRE.has(v.error)", "true"); expect(() => check(serviceModule(broad))).toThrow()
})

test("Stop server uses captured home/instance/generation, exact accepted reports, click reason, no creator token and no unknown replay; two mutations killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text), calls: any[] = []; a.c.setService(owned)
    const base = { home: owned.home, instanceId: owned.instance, generation: owned.generation, nativeID: owned.nativeID, ptyShutdownUnconfirmed: false }, report = { dependencies: [], active: ["one%00ses_a%00running"], incomplete: [] }
    a.c.runner = async (r: any) => { calls.push(r); return result(calls.length === 1 ? { ...base, retired: false, state: "listening", refusal: "exact current acceptance required; stale/missing items refuse", report } : { ...base, retired: true, state: "released" }) }
    await a.f.stopServer(a.c, owned, 1); expect(calls.length).toBe(2); expect(calls[1]).toMatchObject({ home: owned.home, instance: owned.instance, generation: owned.generation, accepted: report }); expect(calls[1].owner).toBeUndefined(); expect(a.menus[0].message).toBe(stopMessage("Some sessions on it could not be checked.")); expect(a.menus[1].message).toBe(stopMessage("1 session is running on it."))
    const changed = actionFixture(text); changed.c.setService({ ...owned, generation: "gen_other" }); let changes = 0; changed.c.runner = async () => { changes++; return result({}) }; await changed.f.stopServer(changed.c, owned, 1); expect(changes).toBe(0)
    const unknown = actionFixture(text); unknown.c.setService(owned); let unknownCalls = 0; unknown.c.runner = async () => { unknownCalls++; return result({ ...base, state: "stopping", retired: false, stoppingKept: true }) }; await unknown.f.stopServer(unknown.c, owned, 1)
    unknown.c.setService(owned) // A later positive address read alone does not reconcile the earlier uncertain retirement.
    await unknown.f.stopServer(unknown.c, owned, 1); expect(unknownCalls).toBe(1); expect(unknown.c.stopUnknown.has(service.serviceKey(owned))).toBe(true)
    const shared = actionFixture(text); expect(shared.f.serverItems(shared.c)).toEqual([])
  }
  await check(actionText)
  const wrong = mutate(actionText, "!sameService(target, now)", "false"); await expect(check(wrong)).rejects.toThrow()
  const replay = mutate(actionText, 'if (c.stopUnknown.has(key)) return toast(c, STOP_UNCONFIRMED, "warning")', "if (false) return"); await expect(check(replay)).rejects.toThrow()
})

test("Interrupt is Running-only with a bound selected service; mapping is exactly v1, including active; three mutations killed", () => {
  const check = (text: string) => {
    const a = actionFixture(text); a.c.setBinding(binding)
    const items = (label: string) => a.f.sessionItems(a.c, { id: "ses_a", resolved: true, state: { label } }).map((i: any) => i.title)
    expect(items("Running")).toContain("Interrupt session"); expect(items("Waiting")).not.toContain("Interrupt session"); expect(items("Idle")).not.toContain("Interrupt session"); a.c.setBinding(null); expect(items("Running")).not.toContain("Interrupt session")
    for (const outcome of ["stopped", "not-running", "unknown", "active", "refused"] as const) expect(a.f.interruptNotice(outcome)).toEqual(INTERRUPT_TOAST[outcome])
    expect(a.f.interruptNotice("refused", "not-loaded")).toEqual(INTERRUPT_TOAST["not-running"])
  }
  check(actionText)
  for (const [from, to] of [['node.state?.label === "Running"', "true"], ['&& binding && service.kind !== "unknown"', '&& true && service.kind !== "unknown"'], ['outcome === "refused" && route === "not-loaded"', "false"]]) { const m = mutate(actionText, from, to); expect(() => check(m)).toThrow() }
})

test("Interrupt preflight rejects PID/file drift before any command/POST; unknown dispatch never retries; two mutations killed", async () => {
  const receipt = { session: "ses_a", route: null, address: { serviceFile: binding.file, nativeID: binding.nativeID, url: binding.url }, before: { status: "busy", active: true, subtreeBusy: 1 }, after: null, native: null, outcome: "unknown", reason: "lost answer" }
  const check = async (text: string) => {
    const mismatch = actionFixture(text); mismatch.c.setBinding({ ...binding, pid: 999 }); let posts = 0; mismatch.c.runner = async () => { posts++; return result(receipt, false) }; await mismatch.f.interruptSession(mismatch.c, "ses_a", binding, undefined, 1); expect(posts).toBe(0)
    const a = actionFixture(text); a.c.setBinding(binding); const calls: any[] = []; a.c.runner = async (r: any) => { calls.push(r); return result(receipt, false) }; await a.f.interruptSession(a.c, "ses_a", binding, undefined, 1)
    expect(calls).toEqual([{ tool: "interlink-v2", op: "interrupt", serviceFile: binding.file, session: "ses_a" }]); expect(a.toast.at(-1)).toEqual(INTERRUPT_TOAST.unknown)
  }
  await check(actionText)
  // Exact-once target: Open in new window has its own fresh-binding check, so the bare condition is not unique.
  const drift = mutateOnce(actionText, '!sameBinding(captured, fresh)) { c.setBinding(null); c.note(session, "selected service binding changed")', 'false) { c.setBinding(null); c.note(session, "selected service binding changed")'); await expect(check(drift)).rejects.toThrow()
  const status = mutate(actionText, "const t = interruptNotice(r.outcome, r.route)", 'const t = interruptNotice("stopped", r.route)'); await expect(check(status)).rejects.toThrow()
})

test("interrupt receipt parser rejects mismatched service, unreadable after-state and contradictory outcomes; two mutations killed", () => {
  const sample = (active: boolean) => ({ status: active ? "busy" : "idle", subtreeBusy: Number(active), active })
  const base = { session: "ses_a", route: null, address: { serviceFile: binding.file, nativeID: binding.nativeID, url: binding.url }, before: sample(true), after: sample(false), native: { interrupted: true }, outcome: "stopped", reason: null }
  const check = (mod: typeof service) => {
    expect(mod.interruption(result(base), "ses_a", binding).outcome).toBe("stopped")
    expect(mod.interruption(result({ ...base, native: { interrupted: false } }), "ses_a", binding).outcome).toBe("stopped") // observed stop, not a causal claim
    expect(mod.interruption(result({ ...base, after: { status: "weird", active: false, subtreeBusy: 0 } }), "ses_a", binding).outcome).toBe("unknown") // semantic wrong-result control, before the null control
    expect(mod.interruption(result({ ...base, after: null }), "ses_a", binding).outcome).toBe("unknown")
    expect(mod.interruption(result({ ...base, address: { ...base.address, nativeID: "other" } }), "ses_a", binding).outcome).toBe("unknown")
    expect(mod.interruption(result({ ...base, outcome: "active" }), "ses_a", binding).outcome).toBe("unknown")
  }
  check(serviceModule())
  const identity = mutate(serviceText, "v.address.nativeID !== binding.nativeID", "false"); expect(() => check(serviceModule(identity))).toThrow()
  const after = mutate(serviceText, "!sample(v.after)", "false"); expect(() => check(serviceModule(after))).toThrow()
})

test("Stop Confirm1 precedes every effect, cancel is inert, counted sessions avoid Confirm2, and preflight failure is not sticky; two mutations killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text); a.c.setService(owned); let calls = 0
    a.c.runner = async () => { calls++; return result({ error: "generation/version/retirement state changed" }, false) }
    a.c.api.ui.dialog.confirm = async (q: any) => { a.menus.push(q); return false }
    await a.f.stopServer(a.c, owned, 1); expect(calls).toBe(0); expect(a.menus.length).toBe(1)
    const b = actionFixture(text); b.c.setService(owned); b.c.openRead = { active: new Set(["ses_a"]) }; const accepted = { dependencies: [], active: [encodeURIComponent("C:/p\0ses_a\0running")], incomplete: [] }, base = { home: owned.home, instanceId: owned.instance, generation: owned.generation, nativeID: owned.nativeID, ptyShutdownUnconfirmed: false }; let n = 0
    b.c.runner = async () => result(++n === 1 ? { ...base, retired: false, state: "listening", refusal: "exact current acceptance required; stale/missing items refuse", report: accepted } : { ...base, retired: true, state: "released" })
    await b.f.stopServer(b.c, owned, 1); expect(n).toBe(2); expect(b.menus.map((m) => m.message)).toEqual([stopMessage("1 running session will be interrupted.")])
    const failed = actionFixture(text); failed.c.setService(owned); failed.c.preflightFailure = true; await failed.f.stopServer(failed.c, owned, 1); expect(failed.c.stopUnknown.size).toBe(0); expect(failed.toast.at(-1).message).toBe("Not stopped")
  }
  await check(actionText)
  const noConfirm = mutate(actionText, 'if (!await c.api.ui.dialog.confirm({ title: `Stop server ${p}?`, message: stopMessage(counted', 'if (false && !await c.api.ui.dialog.confirm({ title: `Stop server ${p}?`, message: stopMessage(counted'); await expect(check(noConfirm)).rejects.toThrow()
  const sticky = mutate(actionText, 'if (dispatched) unconfirmed(', 'if (true) unconfirmed('); await expect(check(sticky)).rejects.toThrow()
})

test("a changed later in-use report always asks Confirm2 again, including previously counted sessions; mutation killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text); a.c.setService(owned); a.c.openRead = { active: new Set(["ses_a"]) }; const active = [encodeURIComponent("C:/p\0ses_a\0running")], base = { home: owned.home, instanceId: owned.instance, generation: owned.generation, nativeID: owned.nativeID, ptyShutdownUnconfirmed: false }; let n = 0
    a.c.runner = async () => result(++n < 3 ? { ...base, retired: false, state: "listening", refusal: "exact current acceptance required; stale/missing items refuse", report: { dependencies: n === 1 ? ["watch_a"] : [], active, incomplete: [] } } : { ...base, retired: true, state: "released" })
    await a.f.stopServer(a.c, owned, 1); expect(n).toBe(3); expect(a.menus.length).toBe(3); expect(a.menus[2].message).toBe(stopMessage("1 session is running on it."))
  }
  await check(actionText); const repeat = mutate(actionText, "round === 0 && result.accepted.active.length > 0 && counted", "counted"); await expect(check(repeat)).rejects.toThrow()
})

test("actual older Interlink error is known pre-effect and maps Needs a newer Interlink, not unknown; mutation killed", () => {
  const check = (mod: typeof service) => {
    expect(mod.interruption(result({ error: "unknown v2 command; no legacy fallback" }, false), "ses_a", binding)).toMatchObject({ outcome: "refused", needsNewer: true })
    expect(mod.interruption(result({ error: "unreadable transport" }, false), "ses_a", binding).outcome).toBe("unknown")
  }
  check(serviceModule()); const compatibility = mutate(serviceText, 'v.error === "unknown v2 command; no legacy fallback"', "false"); expect(() => check(serviceModule(compatibility))).toThrow()
})

test("Interrupt warns only when the row shows subagents; cancel sends nothing; mutation killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text); a.c.setBinding(binding); let calls = 0; a.c.runner = async () => { calls++; return result({}) }; a.c.api.ui.dialog.confirm = async (q: any) => { a.menus.push(q); return false }
    await a.f.interruptSession(a.c, "ses_a", binding, { session: { agent: "builder-gpt" }, children: [{}] }, 1); expect(calls).toBe(0); expect(a.menus[0]).toEqual(interruptConfirm("builder-gpt"))
    await a.f.interruptSession(a.c, "ses_a", binding, { children: [] }, 1); expect(calls).toBe(1); expect(a.menus.length).toBe(1)
  }
  await check(actionText); const warning = mutate(actionText, 'node?.children?.length &&', 'false &&'); await expect(check(warning)).rejects.toThrow()
})

// The command templates require absolute paths, so these two tests use the running system's own form.
const ABS = process.platform === "win32" ? "C:/" : "/"
const runConfig = { bun: `${ABS}bun.exe`, iscCli: `${ABS}isc.ts`, iscRoot: `${ABS}root`, interlinkV2: `${ABS}v2.ts`, interlinkV2Config: `${ABS}bunfig.toml` }
const runOwned = { ...owned, home: `${ABS}fixture`, serviceFile: `${ABS}fixture/state/opencode/service-local.json`, directory: `${ABS}fixture/project` }, runFile = runOwned.serviceFile
test("v2 strict argv retain exact authority/acceptance/handles and no owner or extra flags; three mutations killed", () => {
  const text = source("core/run.ts"), config = runConfig, owned = runOwned, binding = { file: runFile }
  const check = (code: string) => {
    const f = compile(code, ["template"], { dirname, isAbsolute }).template
    const args = (r: any) => { const v = f({ tool: "interlink-v2", ...r }, config); expect(v.ok).toBe(true); return v.template.args }
    expect(args({ op: "address", serviceFile: binding.file, directory: owned.directory })).toEqual(["instance-address", "--directory", owned.directory, "--json", "--service-file", binding.file])
    expect(args({ op: "home-address", home: owned.home, directory: owned.directory })).toEqual(["instance-address", "--directory", owned.directory, "--json", "--home", owned.home])
    expect(args({ op: "retire", home: owned.home, directory: owned.directory, instance: owned.instance, generation: owned.generation, accepted: { dependencies: ["watch_a"], active: ["exact%00ses_a%00running"], incomplete: [`${ABS}p`] } })).toEqual(["retire-instance", "--directory", owned.directory, "--json", "--home", owned.home, "--instance", owned.instance, "--generation", owned.generation, "--reason", "user-approved: the user confirmed Stop server in the console", "--accept", "watch_a", "--accept-active", "exact%00ses_a%00running", "--accept-incomplete", `${ABS}p`])
    expect(args({ op: "interrupt", serviceFile: binding.file, session: "ses_a" })).toEqual(["interrupt", "--service-file", binding.file, "--session", "ses_a", "--json"])
    expect(args({ op: "interrupt", serviceFile: binding.file, session: "ses_a", instance: "inst_a", generation: "gen_a" }).slice(-4)).toEqual(["--instance", "inst_a", "--generation", "gen_a"])
    for (const extra of [{ owner: "forged" }, { force: true }, { reason: "forged" }, { port: 28920 }]) expect(f({ tool: "interlink-v2", op: "interrupt", serviceFile: binding.file, session: "ses_a", ...extra }, config).ok).toBe(false)
    expect(f({ tool: "interlink-v2", op: "interrupt", serviceFile: binding.file, session: "ses_a", instance: "inst_a" }, config).ok).toBe(false)
  }
  check(text)
  for (const [from, to] of [['args[0] = "retire-instance"', 'args[0] = "instance-address"'], ['user-approved: the user confirmed Stop server in the console', 'creator'], ['"--accept-active"', '"--accept"']]) { const m = mutate(text, from, to); expect(() => check(m)).toThrow() }
})

test("dispatched v2 effects never die from deadline, abort or output cap; reader policy unchanged; two mutations killed", async () => {
  const text = source("core/run.ts"), config = runConfig, owned = runOwned, binding = { file: runFile }
  const check = async (code: string) => {
    for (const request of [{ tool: "interlink-v2", op: "retire", home: owned.home, directory: owned.directory, instance: owned.instance, generation: owned.generation, accepted: service.EMPTY_ACCEPTANCE() }, { tool: "interlink-v2", op: "interrupt", serviceFile: binding.file, session: "ses_a" }]) {
      const child: any = new EventEmitter(); child.pid = 42; child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); let kills = 0; child.kill = () => { kills++; child.emit("close", null) }
      const f = compile(code, ["run"], { dirname, isAbsolute, spawn: () => child }).run, controller = new AbortController()
      const pending = f(request, config, { timeoutMs: 1, signal: controller.signal }); await Bun.sleep(20); controller.abort(); child.stdout.emit("data", { length: 64 * 1024 * 1024 + 1 }); child.stderr.emit("data", { length: 1024 * 1024 + 1 }); expect(kills).toBe(0)
      child.emit("close", 0); const r = await pending; expect(r.ok).toBe(false); expect(r.error).toContain("exceeded"); expect(r.aborted).toBe(false); expect(r.timedOut).toBe(false)
    }
  }
  await check(text)
  const timer = mutate(text, 'effect ? undefined : setTimeout', 'false ? undefined : setTimeout'); await expect(check(timer)).rejects.toThrow()
  const kill = mutate(text, 'if (!effect) try { child.kill() }', 'try { child.kill() }'); await expect(check(kill)).rejects.toThrow()
})


// Linux Stop server: the same steps as Windows, offered only while the gate is open, with a fresh sample before each dispatch.
const LINUX: Proc = { platform: "linux", argv: ["bun", "src/index.ts", "--server", "http://127.0.0.1:4096"], execPath: "/opt/bun/bun", env: { OPENCODE_INTERLINK_V2_STATE_ROOT: "/state", OPENCODE_INTERLINK_V2_SCRATCH_ROOT: "/scratch" } }
const ownedL: service.OwnedService = { ...owned, home: "/home/fixture/test", serviceFile: "/home/fixture/test/state/opencode/service-local.json", directory: "/work/p", driver: "/opt/acf/skills/sub-instance-interlink/oc-interlink-v2.ts" }
const EVS_A = `evs_${"a".repeat(32)}`, EVS_A2 = `evs_${"b".repeat(32)}`, EVS_B = `evs_${"c".repeat(32)}`
const streams = (ids: string[], pid = 123) => ({ pid, experimental: { eventStreamClients: ids.length, eventStreamIDs: ids } })
const AT = new Date(2026, 9, 30, 19, 20).getTime()
const baseL = { home: ownedL.home, instanceId: ownedL.instance, generation: ownedL.generation, nativeID: ownedL.nativeID, ptyShutdownUnconfirmed: false }
const ACTIVE = [encodeURIComponent("C:/p\0ses_a\0running")], reportL = { dependencies: [], active: ACTIVE, incomplete: [] }
const inUseL = { ...baseL, retired: false, state: "listening", refusal: "exact current acceptance required; stale/missing items refuse", report: reportL }, stoppedL = { ...baseL, retired: true, state: "released" }
const warning = () => stopMessage("x").split("\n").slice(1)
/** A reply the test releases later: for a dispatch still waiting on Interlink's answer. */
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }
const settle = async (until: () => boolean) => { for (let i = 0; i < 200 && !until(); i++) await Bun.sleep(1); expect(until()).toBe(true) }

test("Linux: Stop server only while the gate is open for this service and binding; Details gives the gate's reason, when it was checked and the route; while sent, only that; after an unconfirmed stop only what is unknown; Windows unchanged; five mutations killed", () => {
  const check = (text: string) => {
    const a = actionFixture(text, LINUX), key = service.serviceKey(ownedL), stop = () => a.f.serverItems(a.c).map((i: any) => i.title)
    a.c.setService(ownedL)
    expect(stop()).toEqual([]) // no sample yet
    a.c.gate = { key, rev: 1, gate: { open: true }, at: AT }; expect(stop()).toEqual(["Stop server"]); expect(a.f.stopDetails(a.c)).toEqual([])
    a.c.gate = { key: "another generation", rev: 1, gate: { open: true }, at: AT }; expect(stop()).toEqual([])
    a.c.gate = { key, rev: 0, gate: { open: true }, at: AT }; expect(stop()).toEqual([]) // a sample from an earlier binding
    a.c.gate = { key, rev: 1, gate: { open: false, reason: "1 other event-stream client attached; close them first" }, at: AT }; expect(stop()).toEqual([])
    const route = a.f.stopDetails(a.c); expect(route[0]).toBe("Stop server is not offered in this window: 1 other event-stream client attached; close them first (checked 10-30 19:20).")
    expect(route.join("\n")).toContain("retire-instance --home '/home/fixture/test' --instance 'inst_a' --generation 'gen_a' --reason '<REASON>'")
    a.c.gate = { key, rev: 1, gate: { open: true }, at: AT }; a.c.stopPending.add(key); expect(stop()).toEqual([])
    expect(a.f.stopDetails(a.c)).toEqual(["A Stop server for this service has been sent and has not answered yet, so nothing else is offered for it until it does."])
    a.c.stopPending.delete(key); a.c.stopUnknown.add(key); expect(stop()).toEqual([])
    const unknown = a.f.stopDetails(a.c); expect(unknown[0]).toBe("The last Stop server's outcome is unknown, so it is not offered again for this service."); expect(unknown.join("\n")).not.toContain("retire-instance")
    const win = actionFixture(text, WINDOWS); win.c.setService(ownedL); expect(win.f.serverItems(win.c).map((i: any) => i.title)).toEqual(["Stop server"]); expect(win.f.stopDetails(win.c)).toEqual([])
  }
  check(actionText)
  const gateLine = "if (!g || g.key !== serviceKey(s) || g.rev !== stamp.rev || !g.gate.open) return []"
  for (const [from, to] of [[gateLine, "if (!g || g.key !== serviceKey(s) || g.rev !== stamp.rev) return []"], [gateLine, "if (!g || g.rev !== stamp.rev || !g.gate.open) return []"], [gateLine, "if (!g || g.key !== serviceKey(s) || !g.gate.open) return []"],
    ["if (c.stopUnknown.has(key)) return unknownStopRoute(s, inputs)", ""], ["|| c.stopPending.has(serviceKey(s))) return []", ") return []"]] as const) diesByAssertion(check, mutateOnce(actionText, from, to))
})

test("Linux route: the control root is named only when Interlink's viewer hint names this window's bound state home; the scratch root is always the home's folder", () => {
  const route = (env: Record<string, string>) => {
    const a = actionFixture(actionText, { ...LINUX, env }), key = service.serviceKey(ownedL)
    a.c.setService(ownedL); a.c.bound = boundHome({ registration: { base: "/home/fixture/test/state" } })
    a.c.gate = { key, rev: 1, gate: { open: false, reason: "1 other event-stream client attached; close them first" }, at: AT }
    return a.f.stopDetails(a.c).join("\n")
  }
  const viewer = { OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: "/home/fixture/test/state", OPENCODE_INTERLINK_V2_STATE_ROOT: "/ctl", OPENCODE_INTERLINK_V2_SCRATCH_ROOT: "/home/fixture" }
  expect(route(viewer)).toContain("OPENCODE_INTERLINK_V2_STATE_ROOT='/ctl' OPENCODE_INTERLINK_V2_SCRATCH_ROOT='/home/fixture' '/opt/bun/bun'")
  for (const env of [{ ...viewer, OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: "/elsewhere/state" }, LINUX.env as Record<string, string>]) {
    const text = route(env)
    expect(text).toContain("OPENCODE_INTERLINK_V2_SCRATCH_ROOT='/home/fixture' '/opt/bun/bun'"); expect(text).not.toContain("OPENCODE_INTERLINK_V2_STATE_ROOT=")
    expect(text).toContain("in the terminal that created the service, whose")
  }
})

/** One Linux stop through the compiled flow: own-ID reads and server-info replies in order, Interlink's replies in order, the dialogs' answers. */
async function linuxStop(text: string, opts: { own?: (string | undefined)[]; replies?: unknown[]; answers?: unknown[]; confirm?: (q: any, a: any) => boolean; proc?: Proc; bound?: Record<string, unknown>; enforce?: boolean } = {}) {
  const a = actionFixture(text, opts.proc ?? LINUX), calls: any[] = []; let i = 0, r = 0
  const own = opts.own ?? [EVS_A], replies = opts.replies ?? [streams([EVS_A])], answers = opts.answers ?? [inUseL, stoppedL]
  if (opts.bound) a.c.bound = boundHome(opts.bound)
  a.c.setService(ownedL); a.c.openRead = { active: new Set(["ses_a"]) }; a.c.ownStreamID = () => own[Math.min(i++, own.length - 1)]
  a.c.api.client.server = { info: async () => replies[Math.min(r++, replies.length - 1)] }
  // Like the console's runner: under another binding than the caller names, nothing is started. `enforce: false` drops that, to test the action's own checks.
  a.c.runner = async (q: any, _s: unknown, _o: unknown, expect?: { rev: number | null }) => { if (opts.enforce !== false && expect && expect.rev !== a.c.bound?.rev) return { ...result({}), ok: false, code: null, error: "refused: this window's binding changed, so nothing was sent" }; calls.push({ ...q, expect }); return result(answers[Math.min(calls.length - 1, answers.length - 1)]) }
  if (opts.confirm) a.c.api.ui.dialog.confirm = async (q: any) => { a.menus.push(q); return opts.confirm!(q, a) }
  await a.f.stopServer(a.c, ownedL, a.c.bound?.rev ?? null); return { a, calls }
}
test("Linux: each dispatch takes a fresh sample needing this server, count 1 AND [own ID]; the exact report is confirmed before it is accepted; a failed or spanning sample sends nothing; four mutations killed", async () => {
  const check = async (text: string) => {
    const good = await linuxStop(text) // the gate holds for both dispatches, and the report is confirmed, though Windows would not ask
    expect(good.calls.length).toBe(2); expect(good.a.toast.at(-1).message).toBe("Server :28920 stopped"); expect(good.calls[1].accepted).toEqual(reportL)
    expect(good.a.menus.map((m: any) => m.message)).toEqual([stopMessage(stopConfirmOne(1)), stopMessage("1 session is running on it.")])
    expect(good.a.menus.map((m: any) => m.message.split("\n").slice(-2))).toEqual([warning(), warning()]) // the warning lines in both confirmations
    for (const q of good.calls) expect(q).toMatchObject({ op: "retire", home: ownedL.home, instance: ownedL.instance, generation: ownedL.generation, expect: { rev: 1 } })
    const cancel = await linuxStop(text, { confirm: (_q, a) => a.menus.length === 1 }) // the report is declined: nothing accepts it
    expect(cancel.calls.length).toBe(1)
    const second = await linuxStop(text, { replies: [streams([EVS_A]), streams([EVS_A, EVS_B])] }) // another client attached before the acceptance pass
    expect(second.calls.length).toBe(1); expect(second.a.toast.at(-1).message).toBe(STOP_NOT_STOPPED); expect(second.a.c.stopUnknown.size).toBe(0)
    expect(second.a.c.gate.gate).toEqual({ open: false, reason: "1 other event-stream client attached; close them first" })
    const spanning = await linuxStop(text, { own: [EVS_A, EVS_A2] }) // [A] in flight while A is replaced: the Core review's case
    expect(spanning.calls.length).toBe(0); expect(spanning.a.toast.at(-1).message).toBe(STOP_NOT_STOPPED)
    expect(spanning.a.c.gate.gate).toEqual({ open: false, reason: "the connection changed while checking" })
    expect((await linuxStop(text, { replies: [streams([EVS_B])] })).calls.length).toBe(0) // count 1, but not this window's stream
    expect((await linuxStop(text, { replies: [streams([EVS_A], 124)] })).calls.length).toBe(0) // the same picture from another server
    expect((await linuxStop(text, { bound: { endpoint: { mode: "default", file: "/home/fixture/test/state/opencode/service-local.json" } } })).calls.length).toBe(0) // a default-mode window
    // Windows, the same report: its first confirmation's count already named that running session.
    const win = await linuxStop(text, { proc: WINDOWS }); expect(win.calls.length).toBe(2); expect(win.a.menus.length).toBe(1)
    // Windows, the same count of one but a different running session: the count was not of this one, so the report is confirmed.
    const otherReport = { ...reportL, active: [encodeURIComponent("C:/p\0ses_b\0running")] }
    const other = await linuxStop(text, { proc: WINDOWS, answers: [{ ...inUseL, report: otherReport }, stoppedL] })
    expect(other.calls.length).toBe(2); expect(other.a.menus.length).toBe(2); expect(other.calls[1].accepted).toEqual(otherReport)
  }
  await check(actionText)
  for (const [from, to] of [["if (!await admitted()) return", "await admitted()"], ['if (process.platform === "win32") return true\n    const h', "return true\n    const h"],
    ['attached = !!h && !("refused" in h) && h.endpoint.mode === "attach"', "attached = true"], ['process.platform === "win32" && round === 0', "round === 0"],
    ['parts[2] === "running" && counted.has(parts[1])', 'parts[2] === "running"']] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})
test("a stop belongs to the binding it was confirmed under: a change before either dispatch sends nothing more, and every dispatch names that binding; two mutations killed", async () => {
  const check = async (text: string) => {
    // The runner's own refusal is left out here (enforce: false): these are the action's checks, which hold on their own.
    for (const proc of [LINUX, WINDOWS]) {
      const first = await linuxStop(text, { proc, enforce: false, confirm: (_q, a) => { a.c.bound = boundHome({ rev: 2 }); return true } }) // rebound during the first confirmation
      expect(first.calls.length).toBe(0); expect(first.a.toast.at(-1).message).toBe(STOP_NOT_STOPPED)
      const acceptance = await linuxStop(text, { proc, enforce: false, confirm: (_q, a) => { if (a.menus.length === 2) a.c.bound = boundHome({ rev: 2 }); return true } }) // rebound during the report's confirmation
      if (proc === LINUX) { expect(acceptance.calls.length).toBe(1); expect(acceptance.a.toast.at(-1).message).toBe(STOP_NOT_STOPPED) }
    }
    expect((await linuxStop(text, { enforce: false })).calls.length).toBe(2) // control: no change, two dispatches
    // Rebound while the sample was being read: nothing is sent, and the stale sample is not kept.
    const a = actionFixture(text, LINUX); a.c.setService(ownedL); a.c.ownStreamID = () => EVS_A; let calls = 0
    a.c.api.client.server = { info: async () => { a.c.bound = boundHome({ rev: 2 }); return streams([EVS_A]) } }; a.c.runner = async () => { calls++; return result(stoppedL) }
    await a.f.stopServer(a.c, ownedL, 1); expect(calls).toBe(0); expect(a.c.gate).toBeUndefined()
  }
  await check(actionText)
  // The check before each pass and the check after the sample are one guard each; each mutant removes one.
  for (const [from, to] of [["if (!current()) return changed()\n    if (process.platform", "if (process.platform"], ["if (!current()) return changed()\n    c.setStopGate", "c.setStopGate"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(mutateOnce(actionText, from, to), "if (!current()) return changed()\n      if (now.kind", "if (now.kind")))
})
test("a sent stop is pending until Interlink answers: no button and no route meanwhile, even as the gate closes; a lost answer leaves only the unknown outcome for that generation; contrasts: the exact report and a first-gate refusal; two mutations killed", async () => {
  const check = async (text: string) => {
    const key = service.serviceKey(ownedL), a = actionFixture(text, LINUX), held = deferred<any>(); const calls: any[] = []
    a.c.setService(ownedL); a.c.openRead = { active: new Set() }; a.c.ownStreamID = () => EVS_A; a.c.api.client.server = { info: async () => streams([EVS_A]) }
    a.c.runner = async (q: any) => { calls.push(q); return held.promise }
    const running = a.f.stopServer(a.c, ownedL, 1)
    await settle(() => calls.length === 1)
    expect(a.c.stopPending.has(key)).toBe(true); expect(a.f.serverItems(a.c)).toEqual([])
    a.c.gate = { key, rev: 1, gate: { open: false, reason: "1 other event-stream client attached; close them first" }, at: AT } // a refresh closes the gate meanwhile
    expect(a.f.stopDetails(a.c).join("\n")).not.toContain("retire-instance"); expect(a.f.stopDetails(a.c)[0]).toContain("has been sent and has not answered yet")
    held.resolve({ ...result({}), ok: false, code: null, stdout: "", error: "action process failed after start: EPIPE" }); await running // the answer is lost
    expect(a.c.stopPending.has(key)).toBe(false); expect(a.c.stopUnknown.has(key)).toBe(true)
    a.c.setService(ownedL) // a later refresh still classifies the same generation as owned
    a.c.gate = { key, rev: 1, gate: { open: true }, at: AT }; expect(a.f.serverItems(a.c)).toEqual([])
    const after = a.f.stopDetails(a.c).join("\n"); expect(after).toContain("outcome is unknown"); expect(after).not.toContain("retire-instance")
    // Contrast: the exact report clears the pending state before its confirmation, and a closed first gate gives the route, as nothing was sent.
    let pendingAtReport: boolean | undefined
    const report = await linuxStop(text, { confirm: (_q, b) => { if (b.menus.length === 2) pendingAtReport = b.c.stopPending.has(key); return true } })
    expect(pendingAtReport).toBe(false); expect(report.calls.length).toBe(2)
    const refused = await linuxStop(text, { replies: [streams([EVS_A, EVS_B])] }); expect(refused.calls.length).toBe(0)
    expect(refused.a.f.stopDetails(refused.a.c).join("\n")).toContain("retire-instance")
  }
  await check(actionText)
  for (const [from, to] of [["dispatched = true; c.stopPending.add(key);", "dispatched = true;"], ['if (c.stopPending.has(key)) return ["A Stop server', 'if (false) return ["A Stop server']] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

/** The binding functions of presence.ts, compiled against stand-ins the test drives. */
function presenceFixture(text: string, platform = "linux") {
  const c: any = { bindSeq: 0, ownStreamID: () => EVS_A, roots: [] as (string | null)[], resets: 0, starts: 0, refreshes: 0, services: [] as any[], watch: { setRoot: (r: string | null) => c.roots.push(r) }, refreshJobs: async () => {}, resetRoot: () => { c.resets++ }, startRoot: () => { c.starts++ },
    setBinding: (b: any) => { c.bound_ = b }, binding: () => c.bound_ ?? null, setServiceOutcome() {}, refreshService: () => { c.refreshes++ } }
  let home: any = null, gate: any = "earlier sample", service_: any = { kind: "unknown", reason: "not read" }
  c.home = () => home; c.setHome = (h: any) => { home = h }; c.stopGate = () => gate; c.setStopGate = (g: any) => { gate = g }
  c.service = () => service_; c.setService = (s: any) => { service_ = s; c.services.push(s) }
  c.api = { client: { server: { info: async () => { c.onInfo?.(); return streams([EVS_A]) } } } }
  const binds: { resolve: (v: any) => void }[] = []
  const f = compile(text, ["rebind", "readSelectedService", "readStopGate"], { ...gate_, serviceKey: service.serviceKey, process: { ...LINUX, platform, cwd: () => "/work/p" }, samePath: (x: string, y: string) => x.toLowerCase() === y.toLowerCase(), revOf: (h: any) => h?.rev ?? null,
    bindHome: () => new Promise((resolve) => binds.push({ resolve })), freshBinding: async () => ({ ...binding }), sameBinding: () => true, selectedService: (...args: any[]) => c.classify(...args), ownedClientRefusal: () => null, realFiles: {} })
  const bindTo = async (next: any) => { const p = f.rebind(c); binds.at(-1)!.resolve(next); await p }
  return { c, f, binds, bindTo, gate: () => gate, setHome: (h: any) => { home = h } }
}
/** Settings read this bind: the file, its real path and the folder it had to be inside, which each ISC command checks again. */
const PROOF = { file: "/s/config/opencode/isc.jsonc", real: "/s/config/opencode/isc.jsonc", scope: "/s" }
const reg = (key: string, root: string | null, over: Record<string, unknown> = {}) => ({ key, endpoint: { mode: "attach", url: "http://127.0.0.1:28920" }, registration: { file: "/s/opencode/service-local.json" }, settings: { ...PROOF, root, rootMissing: root ? null : "no root", launcher: "L1" }, client: { driver: "/d1" }, clientMissing: null, launcher: "L1", ...over })
const rebindCode = slice(presence, "export async function rebind", "/** Reads the service while Open sessions")
test("rebinding: the latest bind started wins; a reconnect to the same registration keeps its root and adopts the console settings; a new root drops the old one's views; four mutations killed", async () => {
  const check = async (text: string) => {
    const order = presenceFixture(text) // two binds in flight, finishing out of order: the later-started one is current
    const p1 = order.f.rebind(order.c), p2 = order.f.rebind(order.c)
    order.binds[1]!.resolve(reg("B", "/rB")); await p2; order.binds[0]!.resolve(reg("A", "/rA")); await p1
    expect(order.c.home()).toMatchObject({ key: "B", rev: 2 })
    const x = presenceFixture(text) // A, then B, then A again: each a new revision; each root change drops the old root's views once
    await x.bindTo(reg("A", "/rA")); await x.bindTo(reg("B", "/rB")); await x.bindTo(reg("A", "/rA"))
    expect(x.c.home()).toMatchObject({ key: "A", rev: 3 }); expect(x.c.roots).toEqual(["/rA", "/rB", "/rA"]); expect(x.c.resets).toBe(2); expect(x.c.refreshes).toBe(3)
    const same = presenceFixture(text) // the same registration again, with isc.jsonc edited and the console settings changed
    await same.bindTo(reg("A", "/rA")); same.c.setStopGate({ key: "k", rev: 1, gate: { open: true }, at: AT }); same.c.setService(ownedL)
    await same.bindTo(reg("A", "/edited", { settings: { ...PROOF, root: "/edited", rootMissing: null, launcher: "L2" }, client: { driver: "/d2" }, launcher: "L2" }))
    expect(same.c.home()).toMatchObject({ rev: 2, settings: { root: "/rA", launcher: "L2" }, client: { driver: "/d2" }, launcher: "L2" })
    expect(same.gate()).toBeNull(); expect(same.c.service()).toEqual({ kind: "unknown", reason: "not read" }); expect(same.c.resets).toBe(0); expect(same.c.roots).toEqual(["/rA"])
    const control = presenceFixture(text) // unchanged values: still a new revision, nothing about the root changes
    await control.bindTo(reg("A", "/rA")); await control.bindTo(reg("A", "/rA")); expect(control.c.home().rev).toBe(2); expect(control.c.resets).toBe(0); expect(control.c.roots).toEqual(["/rA"])
    const refused = presenceFixture(text); await refused.bindTo({ refused: "why" }); expect(refused.c.refreshes).toBe(0) // a refusal starts no read
    // A transient refusal between two binds of the same registration: the root bound first stays, though isc.jsonc was edited meanwhile,
    // and nothing of the old root is dropped. Against it, a genuinely new registration after the refusal brings its own root.
    const back = presenceFixture(text); await back.bindTo(reg("A", "/rA")); await back.bindTo({ refused: "server could not be read" })
    expect(back.c.roots).toEqual(["/rA"]); expect(back.c.resets).toBe(0)
    await back.bindTo(reg("A", "/edited", { settings: { ...PROOF, root: "/edited", rootMissing: null, launcher: "L1" } }))
    expect(back.c.home()).toMatchObject({ key: "A", rev: 3, settings: { root: "/rA" } }); expect(back.c.roots).toEqual(["/rA"]); expect(back.c.resets).toBe(0)
    const moved = presenceFixture(text); await moved.bindTo(reg("A", "/rA")); await moved.bindTo({ refused: "server could not be read" }); await moved.bindTo(reg("B", "/rB"))
    expect(moved.c.home()).toMatchObject({ key: "B", settings: { root: "/rB" } }); expect(moved.c.roots).toEqual(["/rA", "/rB"]); expect(moved.c.resets).toBe(1)
    // The first root this console binds starts a root epoch, dropping nothing: pages that read before it read again.
    // So does the same root bound again after a refusal (pages read with no root meanwhile). Binds with no refusal
    // between never start one; a new root resets instead.
    expect(x.c.starts).toBe(1); expect(same.c.starts).toBe(1); expect(control.c.starts).toBe(1); expect(moved.c.starts).toBe(1)
    expect(back.c.starts).toBe(2) // A, refused, A again: once for the first root, once on recovering it
    expect(refused.c.starts).toBe(0) // a refusal binds no root
    const late = presenceFixture(text); await late.bindTo({ refused: "server could not be read" }); await late.bindTo(reg("A", "/rA")) // the first root comes after a refusal
    expect(late.c.starts).toBe(1); expect(late.c.resets).toBe(0); expect(late.c.roots).toEqual(["/rA"])
    const twice = presenceFixture(text); await twice.bindTo(reg("A", "/rA")); await twice.bindTo({ refused: "server could not be read" }); await twice.bindTo({ refused: "still down" }); await twice.bindTo(reg("A", "/rA"))
    expect(twice.c.starts).toBe(2); expect(twice.c.resets).toBe(0); expect(twice.c.roots).toEqual(["/rA"]) // two refusals in a row: one recovery
  }
  await check(rebindCode)
  for (const [from, to] of [["if (seq !== c.bindSeq) return", "if (false) return"], ["...(sameRegistration && !withheld ? { settings:", "...(false ? { settings:"],
    ["if (act) c.resetRoot()", ""], ['if ("refused" in published) return', 'if ("refused" in published) { c.activation = null; return }'],
    ["else c.startRoot()", ""], ["if (act) c.resetRoot()\n    else c.startRoot()", "c.startRoot()"], ["} else if (recovering) {", "} else if (false) {"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(rebindCode, from, to)))
})
test("a new registration whose root differs from the old one only in letter case is a new root: its views reset; the same spelling keeps them; one mutation killed", async () => {
  // Windows folds letter case when comparing paths, but a case-sensitive folder can hold Work and WORK as two folders.
  const check = async (text: string) => {
    const twins = presenceFixture(text, "win32")
    await twins.bindTo(reg("A", "C:\\h\\Work")); await twins.bindTo(reg("B", "C:\\h\\WORK"))
    expect(twins.c.roots).toEqual(["C:\\h\\Work", "C:\\h\\WORK"]); expect(twins.c.resets).toBe(1)
    expect(twins.c.home()).toMatchObject({ key: "B", settings: { root: "C:\\h\\WORK" } })
    const same = presenceFixture(text, "win32")
    await same.bindTo(reg("A", "C:\\h\\Work")); await same.bindTo(reg("B", "C:\\h\\Work"))
    expect(same.c.roots).toEqual(["C:\\h\\Work"]); expect(same.c.resets).toBe(0)
  }
  await check(rebindCode)
  await diesByAssertionAsync(() => check(mutateOnce(rebindCode, "if (!act || oldRoot !== newRoot) {", "if (!act || (oldRoot !== newRoot && !(oldRoot && newRoot && samePath(oldRoot, newRoot)))) {")))
})
test("the same registration with settings that could not be read this time: no root, so no ISC command runs, but the root and its pages wait for the next bind that reads them; three mutations killed", async () => {
  const unread = (key: string) => reg(key, null, { settings: { root: null, rootMissing: "ISC's settings are not read: x is not inside the home", launcher: "L1", unread: "ISC's settings are not read: x is not inside the home" } })
  const check = async (text: string) => {
    const x = presenceFixture(text); await x.bindTo(reg("A", "/rA"))
    await x.bindTo(unread("A"))
    // Withheld: the binding carries no root and the reason, while nothing of the root is dropped.
    expect(x.c.home()).toMatchObject({ key: "A", rev: 2, settings: { root: null, rootMissing: "ISC's settings are not read: x is not inside the home" } })
    expect(x.c.roots).toEqual(["/rA"]); expect(x.c.resets).toBe(0); expect(x.c.activation).toMatchObject({ key: "A", root: "/rA" })
    // Read again: the same root returns, and its pages, which had no root meanwhile, read again.
    await x.bindTo(reg("A", "/edited"))
    expect(x.c.home()).toMatchObject({ key: "A", rev: 3, settings: { root: "/rA" } }); expect(x.c.roots).toEqual(["/rA"]); expect(x.c.resets).toBe(0); expect(x.c.starts).toBe(2)
    // Contrast: settings read again with an edited root keep the bound root, as before.
    const read = presenceFixture(text); await read.bindTo(reg("A", "/rA")); await read.bindTo(reg("A", "/edited"))
    expect(read.c.home().settings.root).toBe("/rA"); expect(read.c.starts).toBe(1)
  }
  await check(rebindCode)
  for (const [from, to] of [["sameRegistration && !withheld ? { settings:", "sameRegistration ? { settings:"],
    ["if (withheld) { if (options.refresh !== false) c.refreshService?.(); return }", ""],
    ['recovering = !!previous && ("refused" in previous || !proved(previous.settings))', 'recovering = !!previous && "refused" in previous']] as const)
    await diesByAssertionAsync(() => check(mutateOnce(rebindCode, from, to)))
})
test("the same registration whose settings file is missing this time: no root and no ISC command until a bind reads them again, as for unreadable settings; then the root returns and its command runs; two mutations killed", async () => {
  const missing = (key: string) => reg(key, null, { settings: { file: PROOF.file, root: null, rootMissing: `no ISC settings at ${PROOF.file}`, launcher: "L1" } })
  // Each command's own settings check reads these stand-ins: the proved file is still there and still itself.
  const files = { kind: () => "file" as const, link: () => false, real: (p: string) => p, read: () => "{}" }
  const check = async (text: string) => {
    const x = presenceFixture(text); await x.bindTo(reg("A", "/rA"))
    const started: unknown[] = [], spawner = ((...args: unknown[]) => { started.push(args); throw new Error("not started in this test") }) as never
    const attempt = () => run({ tool: "isc", op: "status" }, configOf(x.c.home(), { bun: process.execPath, iscCli: "/pkg/src/cli/isc.ts" }), { spawner, files })
    expect((await attempt()).error).toStartWith("spawn failed"); expect(started).toHaveLength(1) // read with its proof: the command starts
    await x.bindTo(missing("A"))
    expect(x.c.home()).toMatchObject({ key: "A", rev: 2, settings: { root: null, rootMissing: `no ISC settings at ${PROOF.file}` } })
    expect(x.c.roots).toEqual(["/rA"]); expect(x.c.resets).toBe(0); expect(x.c.activation).toMatchObject({ key: "A", root: "/rA" })
    expect((await attempt()).error).toBe(`refused: no ISC settings at ${PROOF.file}`); expect(started).toHaveLength(1) // missing: nothing starts
    await x.bindTo(reg("A", "/rA"))
    expect(x.c.home()).toMatchObject({ rev: 3, settings: { root: "/rA" } }); expect(x.c.starts).toBe(2)
    expect((await attempt()).error).toStartWith("spawn failed"); expect(started).toHaveLength(2) // read again: it starts
  }
  await check(rebindCode)
  for (const [from, to] of [["&& !proved(next.settings)", "&& !!next.settings.unread"], ["sameRegistration && !withheld ? { settings:", "sameRegistration ? { settings:"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(rebindCode, from, to)))
})
test("no settings file where the server reports its settings: the default root, a proof each command checks; a file removed while the service runs keeps the root first bound, as its plugin does; two mutations killed", async () => {
  const DEFAULT_ROOT = "/state/opencode/isc"
  const absent = (key: string) => reg(key, DEFAULT_ROOT, { settings: { file: PROOF.file, root: DEFAULT_ROOT, rootMissing: null, launcher: "L1", absent: true } })
  let present = false
  const files = { kind: () => (present ? "file" as const : null), link: () => false, real: (p: string) => p, read: () => "{}" }
  const check = async (text: string) => {
    present = false
    const x = presenceFixture(text); await x.bindTo(absent("A"))
    const started: unknown[] = [], spawner = ((...args: unknown[]) => { started.push(args); throw new Error("not started in this test") }) as never
    const attempt = () => run({ tool: "isc", op: "status" }, configOf(x.c.home(), { bun: process.execPath, iscCli: "/pkg/src/cli/isc.ts" }), { spawner, files })
    expect(x.c.home()).toMatchObject({ key: "A", rev: 1, settings: { root: DEFAULT_ROOT, absent: true } }); expect(x.c.roots).toEqual([DEFAULT_ROOT])
    expect((await attempt()).error).toStartWith("spawn failed"); expect(started).toHaveLength(1) // still none: the command starts
    // A file has appeared since the bind: nothing starts until a bind reads it.
    present = true
    expect((await attempt()).error).toBe(`refused: ISC settings appeared at ${PROOF.file} after this window found none; the console reads them when this window next binds`); expect(started).toHaveLength(1)
    // Settings that named a root, then removed while the service runs: the same registration keeps that root, which its
    // plugin still uses, never the default; and the bind is a proof, so commands run.
    present = false
    const y = presenceFixture(text); await y.bindTo(reg("A", "/rA")); await y.bindTo(absent("A"))
    expect(y.c.home()).toMatchObject({ rev: 2, settings: { root: "/rA", absent: true } }); expect(y.c.roots).toEqual(["/rA"]); expect(y.c.resets).toBe(0)
    expect(configOf(y.c.home(), { bun: "B", iscCli: "I" }).iscRoot).toBe("/rA")
  }
  await check(rebindCode)
  for (const [from, to] of [["const proved = (s: HomeSettings) => !!s.real || !!s.absent", "const proved = (s: HomeSettings) => !!s.real"],
    ["const withheld = sameRegistration && !(\"refused\" in next) && !proved(next.settings)", "const withheld = sameRegistration && !(\"refused\" in next) && !next.settings.real"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(rebindCode, from, to)))
})
test("a classification or sample a rebind spanned is never kept; Windows keeps no sample; three mutations killed", async () => {
  const check = async (text: string) => {
    const x = presenceFixture(text); await x.bindTo(reg("A", "/rA", { rev: 0 }))
    const classifying = deferred<any>(); let asked = false; x.c.classify = () => { asked = true; return classifying.promise }
    const pending = x.f.readSelectedService(x.c)
    await settle(() => asked) // Interlink has been asked: only the result's own check stands between it and the window
    const p = x.f.rebind(x.c); x.binds.at(-1)!.resolve(reg("B", "/rB")); await p // rebound while Interlink was asked
    classifying.resolve(ownedL); expect((await pending).kind).toBe("unknown"); expect(x.c.services.some((s: any) => s.kind === "owned")).toBe(false)
    const y = presenceFixture(text); await y.bindTo(reg("A", "/rA")); y.c.setService(ownedL)
    await y.f.readStopGate(y.c, y.c.service()); expect(y.gate()).toMatchObject({ key: service.serviceKey(ownedL), rev: 1, gate: { open: true } })
    y.c.setStopGate("earlier sample"); y.c.onInfo = () => y.setHome({ ...y.c.home(), rev: 2 }); await y.f.readStopGate(y.c, y.c.service()); expect(y.gate()).toBe("earlier sample") // discarded
    const win = presenceFixture(text, "win32"); await win.bindTo(reg("A", "/rA")); win.c.setService(ownedL); await win.f.readStopGate(win.c, ownedL); expect(win.gate()).toBeNull()
  }
  await check(rebindCode)
  for (const [from, to] of [["const settle = (value: SelectedService): SelectedService => { if (!current()) return superseded; c.setService(value); return value }", "const settle = (value: SelectedService): SelectedService => { c.setService(value); return value }"],
    ["if (revOf(c.home()) !== rev || c.service() !== service) return", "if (false) return"], ['if (service.kind !== "owned" || process.platform === "win32") { c.setStopGate(null); return }', 'if (service.kind !== "owned") { c.setStopGate(null); return }']] as const)
    await diesByAssertionAsync(() => check(mutateOnce(rebindCode, from, to)))
})

// ───────────── CP-int-022: Go to its window, its result line, and Stop server's count kept apart ─────────────

const holder = (client: string, root: string, over: Record<string, unknown> = {}) => ({ client, kind: "tui", label: client === "prs_a" ? "state-model" : "demo", folder: `C:/p/${client}`, tabs: [root], viewer: false, optIn: true, sameDevice: true, canForward: true, connectedAt: 1, ...over })
/** The action fixture with acf-opencode's presence surface: this window opted in, another window holding each session, an answer the test can set. */
function goFixture(text = actionText) {
  const a = actionFixture(text), goes: any[] = []
  a.c.openRead = { roots: [], sessions: new Map([["ses_s", s("ses_s")], ["ses_t", s("ses_t")]]), active: new Set(), errors: new Map(), at: 1 }
  a.c.api.presence = { version: 1, available: () => a.c.up ?? true, self: () => "prs_self", optedIn: () => a.c.optIn ?? true, list: async () => [],
    goTo: async (input: any) => { goes.push(input); return await (a.c.goAnswer ?? { result: "delivered", client: input.client, label: "state-model" }) } }
  a.c.sample = { epoch: 0, self: "prs_self", at: 1, clients: [holder("prs_a", "ses_s"), holder("prs_b", "ses_t")] }
  a.c.goMount = {}
  return { ...a, goes }
}
const node = (id: string) => ({ id, resolved: true, session: s(id) })
const GO = "Go to its window"
const goItem = (a: ReturnType<typeof goFixture>, id = "ses_s") => a.f.sessionItems(a.c, node(id), undefined, { goTo: true }).find((i: any) => i.id === "go-window")

test("Go to its window: only Open sessions' menu passes it; after the open item, before Open in new window; Enter's item unchanged; never on Participant Actions; absent when not opted in, when no holder takes a forward, or when this window holds it; four mutations killed", () => {
  const check = (text: string) => {
    const a = goFixture(text), titles = (opts?: any) => a.f.sessionItems(a.c, node("ses_s"), undefined, opts).map((i: any) => i.title)
    expect(titles({ goTo: true })).toEqual(["Open in new tab", GO, "Details", "Copy session ID"])
    expect(titles()).toEqual(["Open in new tab", "Details", "Copy session ID"]) // Participant Actions and Enter's list: no item
    expect(a.f.sessionItems(a.c, node("ses_s"), undefined, { goTo: true })[0].title).toBe("Open in new tab") // Enter and a click run the open item, as before
    expect(a.f.participantItems(a.c, "demo/job", "Builder-GPT@demo:ses_s", view).map((i: any) => i.title)).not.toContain(GO)
    a.c.launcher = () => ({ argv: ["C:/h/x.exe", "{folder}", "{session}"], home: "C:/h", registration: "C:/h/state/opencode/service-local.json", serviceConfig: "C:/h/config/opencode/service-local.json", cmd: false })
    a.c.setBinding({ file: "C:/h/state/opencode/service-local.json", pid: 7, nativeID: "n" })
    expect(titles({ goTo: true }).slice(0, 3)).toEqual(["Open in new tab", GO, "Open in new window"])
    a.c.optIn = false; expect(titles({ goTo: true })).not.toContain(GO); a.c.optIn = true
    a.c.sample = { ...a.c.sample, clients: [holder("prs_a", "ses_s", { canForward: false })] }; expect(titles({ goTo: true })).not.toContain(GO)
    a.c.sample = { ...a.c.sample, clients: [holder("prs_a", "ses_s")] }; a.c.tabList = [{ sessionID: "ses_s" }]; expect(titles({ goTo: true })).not.toContain(GO); a.c.tabList = []
    a.c.api.ui.router.current = () => ({ type: "session", sessionID: "ses_s" }); expect(titles({ goTo: true })).not.toContain(GO)
  }
  check(actionText)
  for (const [from, to] of [["const go = options.goTo && node.resolved ? goTarget(c, node.id) : null", "const go = node.resolved ? goTarget(c, node.id) : null"], // given to Participant Actions too
    ["...(go ? [{ id: \"go-window\"", "...(go && false ? [{ id: \"go-window\""],
    ["(tabs.enabled() && tabs.list().some((t) => t.sessionID === root)) || ", ""], // offered for a session this window already holds
    ["const detailsFirst = node.state?.label === \"Unknown\" || !open.length\n  const items = [...(detailsFirst ? [details, ...open] : open),", "const detailsFirst = node.state?.label === \"Unknown\" || !open.length\n  const items = [...(detailsFirst ? [details, ...open] : open.slice().reverse()),"]] as const) // the item made the primary action
    diesByAssertion(check, mutateOnce(actionText, from, to))
})

test("activation: one request naming the menu's window, with the row's session and a request label, no route; `delivered` is a toast and opens nothing; a second choice while it is out is 'Already in progress'; two mutations killed", async () => {
  const check = async (text: string) => {
    const a = goFixture(text); goItem(a)!.run(); await settle(() => a.toast.length === 1)
    expect(a.goes).toEqual([{ client: "prs_a", sessionID: "ses_s", request: expect.stringMatching(/^isc-console-[^-]+-1$/) }]); expect(a.goes[0]).not.toHaveProperty("route")
    expect(a.toast).toEqual([{ message: "Sent to the state-model window", variant: "info" }]); expect(a.nav).toEqual([]); expect(a.c.line).toBeFalsy()
    let release!: (v: unknown) => void; a.c.goAnswer = new Promise((r) => { release = r })
    goItem(a)!.run(); await settle(() => a.goes.length === 2); goItem(a)!.run(); await settle(() => a.toast.length === 2)
    expect(a.goes.length).toBe(2); expect(a.toast[1].message).toBe("Already in progress"); release({ result: "delivered", client: "prs_a", label: "state-model" }); await settle(() => a.toast.length === 3)
  }
  await check(actionText)
  for (const [from, to] of [["if (c.going.has(id)) return toast(c, \"Already in progress\", \"info\")", ""], ["{ client: offer.client, sessionID: id, request }", "{ sessionID: id, request }"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

test("the activation check: the same named window, still holding the session and taking forwards, on the same connection and own ID; otherwise nothing is sent and the line says why, with the choices; never re-aimed; two mutations killed", async () => {
  const check = async (text: string) => {
    // The window moved on after the menu was built, and another one holds the session now: nothing is sent to either.
    const a = goFixture(text), item = goItem(a); a.c.sample = { ...a.c.sample, clients: [holder("prs_a", "ses_other"), holder("prs_c", "ses_s")] }
    item!.run(); await settle(() => !!a.c.line); expect(a.goes).toEqual([]); expect(a.c.line.text).toBe("ses_s: That window no longer shows this session")
    expect(a.f.goChoices(a.c, a.c.line).map((i: any) => i.title)).toEqual(["Open in new tab", "Dismiss"])
    const b = goFixture(text), stopped = goItem(b); b.c.sample = { ...b.c.sample, clients: [holder("prs_a", "ses_s", { canForward: false })] }
    stopped!.run(); await settle(() => !!b.c.line); expect(b.goes).toEqual([]); expect(b.c.line.text).toBe("ses_s: That window is no longer available for Go to its window")
    const d = goFixture(text), reconnected = goItem(d); d.c.live.epoch = 1
    reconnected!.run(); await settle(() => !!d.c.line); expect(d.goes).toEqual([]); expect(d.c.line.text).toBe("ses_s: That window is no longer available for Go to its window")
    // An unchanged list in between: the request goes to the same window.
    const e = goFixture(text), kept = goItem(e); e.c.sample = { ...e.c.sample, at: 2 }; kept!.run(); await settle(() => e.goes.length === 1); expect(e.goes[0].client).toBe("prs_a")
    expect(d.c.failures?.get("ses_s")?.text).toBe("That window is no longer available for Go to its window") // Details keeps the last failure
  }
  await check(actionText)
  // The check itself (never re-aimed) is the core's, and its own tests kill its mutants (live-windows.test.ts).
  for (const [from, to] of [["if (!p || !check.ok) return fail(", "if (!p) return fail("], ["c.setGoFailure(id, { at: Date.now(), request, text }); settle(c, line, text)", "settle(c, line, text)"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

test("results: `deadline` and every answer that did not deliver go on the sending page's line, named, with the choices, and nothing opens; `session-unknown` is an error toast; three mutations killed", async () => {
  const check = async (text: string) => {
    for (const [answer, words] of [[{ result: "deadline" }, "Sent to the state-model window, no answer yet"], [{ result: "gone" }, "That window has closed, or could not be reached"], [{ result: "cannot" }, "That window does not take Bring sessions forward"],
      [{ result: "not-on-this-device" }, "That window is not connected from this PC"], [{ result: "refused" }, "OpenCode did not accept the request from this window"], [{ result: "failed" }, "Could not tell whether that window was asked"], [{ result: "garbled" }, "Could not tell whether that window was asked"]] as const) {
      const a = goFixture(text); a.c.goAnswer = answer; goItem(a)!.run(); await settle(() => !!a.c.line)
      expect(a.c.line.text).toBe(`ses_s: ${words}`); expect(a.nav).toEqual([]); expect(a.toast).toEqual([]); expect(a.c.line.sessionID).toBe("ses_s")
    }
    const u = goFixture(text); u.c.goAnswer = { result: "session-unknown" }; goItem(u)!.run(); await settle(() => u.toast.length === 1)
    expect(u.toast).toEqual([{ message: "That session no longer exists", variant: "error" }]); expect(u.c.line).toBeFalsy()
    // The line's open choice navigates once, checking the binding again after the hydration it waits on.
    const o = goFixture(text); o.c.goAnswer = { result: "deadline" }; goItem(o)!.run(); await settle(() => !!o.c.line)
    o.f.goChoices(o.c, o.c.line)[0].run(); await settle(() => o.nav.length === 1); expect(o.nav).toEqual(["ses_s"]); expect(o.c.line).toBeNull() // a choice clears the line
    const r = goFixture(text); r.c.goAnswer = { result: "deadline" }; goItem(r)!.run(); await settle(() => !!r.c.line)
    r.c.hydrate = async () => { r.c.bound = boundHome({ rev: 2 }) }; r.f.goChoices(r.c, r.c.line)[0].run(); await settle(() => r.toast.length === 1)
    expect(r.nav).toEqual([]); expect(r.toast[0].message).toBe(stamps.STALE)
  }
  await check(actionText)
  for (const [from, to] of [["if (out.kind === \"toast\") return toast(c, out.text, out.variant)", "if (out.kind === \"toast\" || answer.result === \"deadline\") return toast(c, out.text, \"info\")"],
    ["if (!await goToSession(c, line.sessionID, current) && !current())", "if (!await goToSession(c, line.sessionID) && !current())"],
    ["return [open, ...window, { id: \"dismiss\", title: \"Dismiss\", run: () => {} }].map((i) => ({ ...i, run: () => { clearGo(c, line.sessionID); i.run() } }))", "return [open, ...window, { id: \"dismiss\", title: \"Dismiss\", run: () => {} }]"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

test("only the latest choice, on the page that sent it, under the same binding, may use the line: a slower earlier answer, a page left or a rebind shows a toast without a session and draws no choices; three mutations killed", async () => {
  const check = async (text: string) => {
    const a = goFixture(text); let releaseA!: (v: unknown) => void; a.c.goAnswer = new Promise((r) => { releaseA = r })
    goItem(a, "ses_s")!.run(); await settle(() => a.goes.length === 1); a.c.goAnswer = { result: "deadline" }
    goItem(a, "ses_t")!.run(); await settle(() => !!a.c.line); expect(a.c.line.text).toBe("ses_t: Sent to the demo window, no answer yet")
    releaseA({ result: "deadline" }); await settle(() => a.toast.length === 1)
    expect(a.c.line.sessionID).toBe("ses_t"); expect(a.toast[0]).toEqual({ message: "ses_s: Sent to the state-model window, no answer yet", variant: "warning" }); expect(a.toast[0]).not.toHaveProperty("sessionID")
    const left = goFixture(text); let releaseL!: (v: unknown) => void; left.c.goAnswer = new Promise((r) => { releaseL = r })
    goItem(left)!.run(); await settle(() => left.goes.length === 1); left.c.goMount = null; releaseL({ result: "gone" }); await settle(() => left.toast.length === 1)
    expect(left.c.line).toBeFalsy(); expect(left.toast[0].message).toBe("ses_s: That window has closed, or could not be reached")
    const rebound = goFixture(text); let releaseR!: (v: unknown) => void; rebound.c.goAnswer = new Promise((r) => { releaseR = r })
    goItem(rebound)!.run(); await settle(() => rebound.goes.length === 1); rebound.c.bound = boundHome({ rev: 2 }); releaseR({ result: "gone" }); await settle(() => rebound.toast.length === 1)
    expect(rebound.c.line).toBeFalsy()
  }
  await check(actionText)
  for (const [from, to] of [["&& c.goLatest === line.request) return", ") return"], ["line.mount && c.goMount === line.mount && ", ""], ["&& revOf(c.home()) === line.rev ", ""]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

test("choosing anything for that row clears its result line; another row's choice does not; mutation killed", async () => {
  const check = async (text: string) => {
    const a = goFixture(text); a.c.line = { sessionID: "ses_s", text: "x" }
    a.f.sessionItems(a.c, node("ses_t"), undefined, { goTo: true }).find((i: any) => i.id === "details").run(); expect(a.c.line).toEqual({ sessionID: "ses_s", text: "x" })
    a.f.sessionItems(a.c, node("ses_s"), undefined, { goTo: true }).find((i: any) => i.id === "details").run(); expect(a.c.line).toBeNull()
  }
  await check(actionText)
  await diesByAssertionAsync(() => check(mutateOnce(actionText, "return options.goTo ? items.map((i) => ({ ...i, run: () => { clearGo(c, node.id); i.run() } })) : items", "return items")))
})

test("Stop server's first count is the last running-sessions answer for its binding, not the rows' read: known while a later root read failed, Unknown for another binding, never zero; two mutations killed", async () => {
  const check = async (text: string) => {
    const a = actionFixture(text); a.c.setService(owned); a.c.api.ui.dialog.confirm = async (q: any) => { a.menus.push(q); return false }
    a.c.openRead = { active: null }; a.c.counted = { rev: 1, active: new Set(["ses_a", "ses_b"]) }
    await a.f.stopServer(a.c, owned, 1); expect(a.menus.at(-1).message).toBe(stopMessage(stopConfirmOne(2)))
    a.c.counted = { rev: 0, active: new Set(["ses_a"]) }; await a.f.stopServer(a.c, owned, 1); expect(a.menus.at(-1).message).toBe(stopMessage("Some sessions on it could not be checked."))
    a.c.counted = { rev: 1, active: null }; await a.f.stopServer(a.c, owned, 1); expect(a.menus.at(-1).message).toBe(stopMessage("Some sessions on it could not be checked."))
  }
  await check(actionText)
  for (const [from, to] of [["counted = known && known.rev === rev ? known.active : null", "counted = known ? known.active : null"], ["const known = c.openActive(), counted", "const known = { rev, active: c.openRead?.active ?? null }, counted"]] as const)
    await diesByAssertionAsync(() => check(mutateOnce(actionText, from, to)))
})

hostTest("presence rows wait on the live membership: a read made under another one is not shown and is read again; a remount starts from the last read only while its membership is current; a shown read whose list was withdrawn drops at once the rows only that list gave, while the next read is held and after it fails; the running-sessions answer is published as it settles, known or Unknown, only for its own binding, and a later metadata failure keeps it for the rows; nine mutations killed", async () => {
  const code = slice(presence, "export function usePresence", "/** Native focus")
  const check = async (text: string) => {
    const reads: Array<{ resolve: (v: any) => void; reject: (e: any) => void; active?: (a: Set<string> | null) => void }> = [], published: any[] = []
    const [liveRoots, setLiveRoots] = solid.createSignal([] as readonly string[])
    let home = { rev: 1 }
    const c: any = { api: { data: { listen: () => () => {} } }, strips: () => [strip("ses_root")], live: { membership: 0, mount: () => () => { c.unmounted = true } }, liveRoots, home: () => home, setOpenActive: (v: any) => published.push(v) }
    const f = compile(text, ["usePresence"], { ...solid, revOf: (h: any) => h?.rev ?? null, Coalesce: class extends Coalesce { constructor(fn: any) { super(fn, 0) } }, nativeReader: () => ({}), liveFence: native.liveFence,
      readNative: (_s: any, _r: any, _sig: any, _i: any, onActive: any) => new Promise((resolve, reject) => reads.push({ resolve, reject, active: onActive })) }).usePresence
    const read = (at: number, roots: any[] = []) => ({ roots, sessions: new Map(), active: new Set([`ses_${at}`]), errors: new Map(), at })
    const top = (id: string, sources: string[]) => ({ id, place: "", places: [], sources })
    const ids = (r: any) => r?.roots.map((x: any) => x.id)
    const r = root(() => f(c)); await settle(() => reads.length === 1)
    reads[0].active!(new Set(["ses_run"])); c.live.membership = 1; reads[0].resolve(read(1)) // another window's roots changed while it read
    await settle(() => reads.length === 2); expect(r.value.read()).toBeUndefined(); expect(published.at(-1)).toEqual({ rev: 1, active: new Set(["ses_run"]) })
    reads[1].resolve(read(2)); await settle(() => r.value.read()?.at === 2); expect(c.openMembership).toBe(1)
    r.dispose(); expect(c.unmounted).toBe(true)
    const same = root(() => f(c)); expect(same.value.read()?.at).toBe(2); same.dispose() // the membership it was read under is current: shown at once
    c.live.membership = 2; const other = root(() => f(c)); expect(other.value.read()).toBeUndefined(); other.dispose() // it is not: read again first
    // A later root read that fails keeps the running-sessions answer already given; one that never gave it publishes Unknown.
    const n = reads.length, d = root(() => f(c)); await settle(() => reads.length === n + 1)
    reads[n].active!(new Set(["ses_kept"])); reads[n].reject(new Error("timed out")); await Bun.sleep(10); expect(published.at(-1)).toEqual({ rev: 1, active: new Set(["ses_kept"]) })
    const m = reads.length, e = root(() => f(c)); await settle(() => reads.length > m); reads.at(-1)!.reject(new Error("offline")); await settle(() => published.at(-1)?.active === null)
    d.dispose(); e.dispose()

    // The running-sessions answer is published the moment it settles, while the rest of the read is still held: Unknown replaces a known
    // answer at once (pair: a known answer does too), and an answer read under an earlier binding is never published.
    const k = reads.length, g = root(() => f(c)); await settle(() => reads.length === k + 1)
    reads[k].active!(new Set(["ses_now"])); expect(published.at(-1)).toEqual({ rev: 1, active: new Set(["ses_now"]) })
    reads[k].resolve(read(3)); await settle(() => g.value.read()?.at === 3)
    c.refreshPresence(); await settle(() => reads.length === k + 2)
    reads[k + 1].active!(null); expect(published.at(-1)).toEqual({ rev: 1, active: null }) // the metadata read is still held
    reads[k + 1].resolve(read(4)); await settle(() => g.value.read()?.at === 4)
    c.refreshPresence(); await settle(() => reads.length === k + 3)
    const before = published.length; home = { rev: 2 }; reads[k + 2].active!(new Set(["ses_old"])); expect(published.length).toBe(before) // another binding is current now
    home = { rev: 1 }; reads[k + 2].resolve(read(5)); await settle(() => g.value.read()?.at === 5)
    g.dispose()

    // Rows only another window's list gave are shown while that list is current; withdrawn, they go at once, before the next read answers
    // and after it fails. A row also held by a saved layout, or this window, stays. Pair: a list that still names them keeps them.
    c.live.membership = 3; setLiveRoots(["ses_far", "ses_both"])
    const h = reads.length, w = root(() => f(c)); await settle(() => reads.length === h + 1)
    reads[h].resolve(read(6, [top("ses_far", ["live"]), top("ses_both", ["live", "saved:global"]), top("ses_mine", ["client"])])); await settle(() => w.value.read()?.at === 6)
    expect(ids(w.value.read())).toEqual(["ses_far", "ses_both", "ses_mine"])
    c.live.membership = 4; setLiveRoots(["ses_far", "ses_both"]) // another list that still names them
    expect(ids(w.value.read())).toEqual(["ses_far", "ses_both", "ses_mine"])
    c.live.membership = 5; setLiveRoots([]) // withdrawn
    expect(ids(w.value.read())).toEqual(["ses_both", "ses_mine"]); expect(w.value.read().roots[0].sources).toEqual(["saved:global"])
    c.refreshPresence(); await settle(() => reads.length === h + 2)
    expect(ids(w.value.read())).toEqual(["ses_both", "ses_mine"]) // the next read is held
    reads[h + 1].reject(new Error("offline")); await Bun.sleep(10)
    expect(ids(w.value.read())).toEqual(["ses_both", "ses_mine"]) // and failed
    w.dispose()

    // A read published under the current list is shown as it is, even where its root is not one the list names (another window holds a child's tab).
    c.live.membership = 6; setLiveRoots(["ses_child"])
    const q = reads.length, v = root(() => f(c)); await settle(() => reads.length === q + 1)
    c.live.membership = 7; reads[q].resolve(read(7)); await settle(() => reads.length === q + 2) // made under 6: read again under 7
    reads[q + 1].resolve(read(8, [top("ses_parent", ["live"])])); await settle(() => v.value.read()?.at === 8)
    expect(ids(v.value.read())).toEqual(["ses_parent"])
    v.dispose()

    // A read that got its running-sessions answer and then failed on the sessions' metadata keeps that answer for the rows: a row the
    // withdrawn list alone gave stays while that answer says it runs. Pairs: when the running-sessions read itself failed, or the binding
    // changed meanwhile, it goes.
    c.live.membership = 8; setLiveRoots(["ses_run"])
    const z = reads.length, y = root(() => f(c)); await settle(() => reads.length === z + 1)
    reads[z].resolve({ ...read(9, [top("ses_run", ["live"])]), active: new Set() }); await settle(() => y.value.read()?.at === 9)
    const tree = () => native.nativeTree(y.value.read()).map((n: any) => n.id)
    expect(tree()).toEqual(["ses_run"])
    c.live.membership = 9; setLiveRoots([]); expect(tree()).toEqual([]) // withdrawn: the live-only row goes at once
    c.refreshPresence(); await settle(() => reads.length === z + 2)
    reads[z + 1].active!(new Set(["ses_run"])); reads[z + 1].reject(new Error("metadata timed out")); await Bun.sleep(10)
    expect(tree()).toEqual(["ses_run"]) // proved running by this read: a row again
    c.refreshPresence(); await settle(() => reads.length === z + 3)
    reads[z + 2].reject(new Error("offline")); await Bun.sleep(10)
    expect(y.value.read().active).toBeNull(); expect(tree()).toEqual([])
    c.refreshPresence(); await settle(() => reads.length === z + 4)
    reads[z + 3].active!(new Set(["ses_run"])); home = { rev: 3 }; reads[z + 3].reject(new Error("metadata timed out")); await Bun.sleep(10)
    expect(y.value.read().active).toBeNull(); home = { rev: 1 }
    y.dispose()
  }
  await check(code)
  const survivors: string[] = []
  for (const [from, to] of [["if (membership !== c.live.membership) { changed(); return }", ""], ["const seed = c.openRead && c.openMembership === c.live.membership ? c.openRead : undefined", "const seed = c.openRead"],
    ["if (!counted) active(null) // the running-sessions read itself did not settle", "active(null) // the running-sessions read itself did not settle"], ["onCleanup(c.live.mount())", ""],
    ["return r && madeUnder !== c.live.membership ? liveFence(r, new Set(roots)) : r", "return r"],
    ["if (!life.signal.aborted && revOf(c.home()) === rev) c.setOpenActive", "c.setOpenActive"], ["madeUnder = membership; setRaw(next)", "setRaw(next)"],
    ["const next = old && ({ ...old, active: running,", "const next = old && ({ ...old, active: null,"], ["const running = revOf(c.home()) === rev ? settled : null", "const running = settled"]] as const)
    if (await check(mutate(code, from, to)).then(() => true, () => false)) survivors.push(from)
  expect(survivors).toEqual([])
})

test("Details: each other window holding the session, in OpenCode's order; why Go to its window is not offered when one holds it; the last failed request; nothing without a ready surface; three mutations killed", () => {
  const check = (text: string) => {
    const a = goFixture(text), details = () => a.f.liveDetails(a.c, "ses_s", "ses_s")
    a.c.sample = { ...a.c.sample, clients: [holder("prs_b", "ses_s", { viewer: true }), holder("prs_a", "ses_x", { viewed: "ses_s", active: "ses_s", tabs: [] })] }
    expect(details()).toEqual(["Shown in the state-model window", "In the tabs of the demo window (watch window)"])
    a.c.optIn = false; expect(details().at(-1)).toBe("Bring sessions forward is off in this window."); a.c.optIn = true
    a.c.sample = { ...a.c.sample, clients: [holder("prs_a", "ses_s", { canForward: false, sameDevice: false })] }; expect(details().at(-1)).toBe("That window is not connected from this PC.")
    a.c.sample = { ...a.c.sample, clients: [holder("prs_a", "ses_s", { canForward: false })] }; expect(details().at(-1)).toBe("The window that holds it does not take Bring sessions forward.")
    a.c.tabList = [{ sessionID: "ses_s" }]; expect(details()).toEqual(["In the tabs of the state-model window"]); a.c.tabList = [] // held here too: no why-not line
    a.c.setGoFailure("ses_s", { at: Date.UTC(2026, 11, 8, 22, 1), request: "isc-console-1-3", text: "That window has closed, or could not be reached" })
    expect(details().at(-1)).toMatch(/^Last Go to its window: That window has closed, or could not be reached \(.+, isc-console-1-3\)$/)
    a.c.up = false; expect(details()).toEqual([details().at(-1)]) // not available: only the kept failure
  }
  check(actionText)
  for (const [from, to] of [["for (const h of holders) out.push(goHoldLine(holding(h, id, root)!, h.label, h.viewer))", ""], ["!state.optedIn ? GO_WHY.off : ", ""], ["if (p && state.available && sample && root", "if (p && sample && root"]] as const)
    diesByAssertion(check, mutateOnce(actionText, from, to))
})
