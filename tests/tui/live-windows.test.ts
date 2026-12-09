/** CP-int-022: other live windows of the service, host-neutral part (src/tui/core/live-windows.ts). */
import { expect, test } from "bun:test"
import { activation, answerOf, counted, goOffer, holding, livePlaces, liveRoots, LiveWindows, placesKey, rankHolders, type LiveClient, type LiveSample, type SurfaceState } from "../../src/tui/core/live-windows.ts"
import { GO_LINE, goNoAnswer, goOutcome, goSent } from "../../src/tui/core/present.ts"

const client = (id: string, over: Partial<LiveClient> = {}): LiveClient => ({ client: id, kind: "tui", label: "demo", folder: "C:\\p\\demo", tabs: [], viewer: false, optIn: true, sameDevice: true, canForward: true, connectedAt: 1, ...over })
const sample = (clients: LiveClient[], over: Partial<LiveSample> = {}): LiveSample => ({ epoch: 0, self: "prs_self", clients, at: 1, ...over })
const ready: SurfaceState = { available: true, optedIn: true, self: "prs_self", epoch: 0 }

test("counted clients: terminal windows other than this one; a web client, this window's own record and a malformed entry are left out", () => {
  const list = [client("prs_a"), client("prs_self"), client("prs_web", { kind: "web" }), { client: "prs_bad", kind: "tui" }, null, "x", client("prs_b", { tabs: ["ses_1", 2 as unknown as string] })]
  expect(counted(list, "prs_self").map((c) => c.client)).toEqual(["prs_a"])
})

test("live roots: every counted client's strip and its root on screen, once each, sorted; not a session ID is no root", () => {
  expect(liveRoots([client("prs_a", { tabs: ["ses_c", "ses_a"], active: "ses_b" }), client("prs_b", { tabs: ["ses_a", "msg_x"], active: "ses_d" })])).toEqual(["ses_a", "ses_b", "ses_c", "ses_d"])
  // A subagent shown elsewhere (`viewed`) is not a root of its own.
  expect(liveRoots([client("prs_a", { viewed: "ses_child", active: "ses_root" })])).toEqual(["ses_root"])
})

test("the holders' order is OpenCode's own: ordinary windows before viewers, on screen before root on screen before strip, then latest focus (none last), latest connection, client ID", () => {
  const S = "ses_s", R = "ses_r"
  const viewerOnScreen = client("prs_v", { viewer: true, viewed: S, focusedAt: 99 })
  const strip = client("prs_t", { tabs: [R], focusedAt: 50 }), rootShown = client("prs_r", { active: R, focusedAt: 10 }), exact = client("prs_e", { viewed: S })
  expect(rankHolders([viewerOnScreen, strip, rootShown, exact], S, R).map((c) => c.client)).toEqual(["prs_e", "prs_r", "prs_t", "prs_v"])
  const unfocused = client("prs_a", { tabs: [R], connectedAt: 9 }), focused = client("prs_b", { tabs: [R], focusedAt: 1, connectedAt: 1 })
  expect(rankHolders([unfocused, focused], S, R).map((c) => c.client)).toEqual(["prs_b", "prs_a"])
  const older = client("prs_c", { tabs: [R], connectedAt: 1 }), newer = client("prs_d", { tabs: [R], connectedAt: 2 })
  expect(rankHolders([older, newer], S, R).map((c) => c.client)).toEqual(["prs_d", "prs_c"])
  expect(rankHolders([client("prs_z", { tabs: [R] }), client("prs_y", { tabs: [R] })], S, R).map((c) => c.client)).toEqual(["prs_y", "prs_z"])
  expect(rankHolders([client("prs_n", { tabs: ["ses_other"] })], S, R)).toEqual([])
  expect([holding(exact, S, R), holding(rootShown, S, R), holding(strip, S, R), holding(client("x"), S, R)]).toEqual([0, 1, 2, undefined])
})

test("live places: '‹label› window', 'watch window', several windows of one folder counted per session, colliding labels name their folders", () => {
  const S = "ses_s", T = "ses_t"
  const one = client("prs_1", { label: "demo", folder: "C:\\p\\demo", tabs: [S, T] }), two = client("prs_2", { label: "demo", folder: "C:\\p\\demo", tabs: [S] })
  const viewer = client("prs_3", { label: "demo", folder: "C:\\p\\demo", viewer: true, tabs: [S] })
  expect(livePlaces([one, two, viewer], S)).toEqual(["demo windows (2)", "demo watch window"])
  expect(livePlaces([one, two, viewer], T)).toEqual(["demo window"]) // T is held by one of them: no count
  const other = client("prs_4", { label: "Demo", folder: "D:\\q\\Demo", tabs: [T] })
  expect(livePlaces([one, other], T)).toEqual(["C:\\p\\demo window", "D:\\q\\Demo window"])
  expect(livePlaces([one], "ses_none")).toEqual([])
  // A folder-less client groups by its label.
  expect(livePlaces([client("prs_5", { label: "x", folder: undefined, tabs: [T] }), client("prs_6", { label: "x", folder: undefined, active: T })], T)).toEqual(["x windows (2)"])
})

test("the place words' key ignores focus and report times, and follows roots, labels and viewers", () => {
  const a = sample([client("prs_a", { tabs: ["ses_1"] })]), focused = sample([client("prs_a", { tabs: ["ses_1"], focusedAt: 5, viewed: "ses_1" })])
  expect(placesKey(focused)).toBe(placesKey(a)) // `viewed` is not a place: places are per root
  expect(placesKey(sample([client("prs_a", { tabs: ["ses_1", "ses_2"] })]))).not.toBe(placesKey(a))
  expect(placesKey(sample([client("prs_a", { tabs: ["ses_1"], viewer: true })]))).not.toBe(placesKey(a))
  expect(placesKey(null)).toBe("")
})

test("Go to its window is offered only with a ready, opted-in surface, a list of this connection and window, a known root not held here, and a holder that takes a forward; it names the first such holder", () => {
  const S = "ses_s", R = "ses_r", holder = client("prs_a", { tabs: [R], label: "state-model" }), list = sample([holder])
  expect(goOffer(ready, list, S, R, false)).toEqual({ client: "prs_a", label: "state-model", epoch: 0, self: "prs_self", root: R })
  for (const state of [{ ...ready, available: false }, { ...ready, optedIn: false }, { ...ready, self: undefined }, { ...ready, epoch: 1 }, { ...ready, self: "prs_other" }]) expect(goOffer(state, list, S, R, false)).toBeNull()
  expect(goOffer(ready, null, S, R, false)).toBeNull()
  expect(goOffer(ready, list, S, null, false)).toBeNull()
  expect(goOffer(ready, list, S, R, true)).toBeNull() // this window shows it or holds its root
  expect(goOffer(ready, sample([client("prs_a", { tabs: [R], canForward: false })]), S, R, false)).toBeNull()
  // The first that can take a forward, in OpenCode's order: a better-ranked holder that cannot is passed over.
  const better = client("prs_b", { viewed: S, canForward: false }), first = client("prs_c", { active: R }), second = client("prs_d", { tabs: [R], focusedAt: 9 })
  expect(goOffer(ready, sample([second, better, first]), S, R, false)?.client).toBe("prs_c")
})

test("at activation the same named window is checked again in the latest list: never re-aimed; a window that moved on or stopped taking forwards is refused", () => {
  const S = "ses_s", R = "ses_r", offer = { client: "prs_a", label: "demo", epoch: 0, self: "prs_self", root: R }
  expect(activation(ready, offer, sample([client("prs_a", { tabs: [R] })]), S)).toEqual({ ok: true })
  expect(activation(ready, offer, sample([client("prs_a", { tabs: [] }), client("prs_b", { tabs: [R] })]), S)).toEqual({ ok: false, reason: "moved" }) // another holds it: not re-aimed
  expect(activation(ready, offer, sample([client("prs_b", { tabs: [R] })]), S)).toEqual({ ok: false, reason: "moved" })
  expect(activation(ready, offer, sample([client("prs_a", { tabs: [R], canForward: false })]), S)).toEqual({ ok: false, reason: "unavailable" })
  for (const state of [{ ...ready, available: false }, { ...ready, epoch: 1 }, { ...ready, self: "prs_x" }]) expect(activation(state, offer, sample([client("prs_a", { tabs: [R] })]), S)).toEqual({ ok: false, reason: "unavailable" })
  expect(activation(ready, offer, null, S)).toEqual({ ok: false, reason: "unavailable" })
  expect(activation(ready, offer, sample([client("prs_a", { tabs: [R] })], { epoch: 1 }), S)).toEqual({ ok: false, reason: "unavailable" })
})

test("answers: the service's and the helper's are kept; anything else is `failed`; the words never say switched, and only `delivered` and `session-unknown` are toasts", () => {
  expect(answerOf({ result: "delivered", client: "prs_a", label: "demo" })).toEqual({ result: "delivered", client: "prs_a", label: "demo" })
  expect(answerOf({ result: "delivered" })).toEqual({ result: "failed" })
  expect(answerOf({ result: "switched" })).toEqual({ result: "failed" })
  expect(answerOf(undefined)).toEqual({ result: "failed" })
  for (const r of ["none", "gone", "not-on-this-device", "cannot", "refused", "session-unknown", "deadline", "failed"]) expect(answerOf({ result: r })).toEqual({ result: r } as never)
  expect(goOutcome({ result: "delivered", label: "state-model" }, "x")).toEqual({ kind: "toast", variant: "info", text: goSent("state-model") })
  expect(goOutcome({ result: "deadline" }, "state-model")).toEqual({ kind: "line", text: goNoAnswer("state-model") })
  expect(goOutcome({ result: "session-unknown" }, "x")).toEqual({ kind: "toast", variant: "error", text: "That session no longer exists" })
  expect(goOutcome({ result: "none" }, "x")).toEqual({ kind: "line", text: GO_LINE.gone })
  for (const r of ["gone", "cannot", "not-on-this-device", "refused", "failed"] as const) expect(goOutcome({ result: r }, "x")).toEqual({ kind: "line", text: GO_LINE[r] })
  expect(Object.values(GO_LINE).concat(goSent("x"), goNoAnswer("x")).some((t) => /switch/i.test(t))).toBe(false)
})

/** A scripted surface: the list answers the test holds, counts its calls, and its plain values. */
function surface() {
  const answers: { resolve: (v: any) => void; reject: (e: unknown) => void }[] = []
  const s = { up: true, self: "prs_self" as string | undefined, calls: 0, throwList: false,
    available: () => s.up, selfID: () => s.self,
    api: { available: () => s.up, self: () => s.self, list: () => { s.calls++; if (s.throwList) throw new Error("sync"); return new Promise<readonly unknown[]>((resolve, reject) => answers.push({ resolve, reject })) } },
    answer: (list: unknown) => answers.shift()!.resolve(list), fail: () => answers.shift()!.reject(new Error("offline")), pending: () => answers.length }
  return s
}
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const make = (s: ReturnType<typeof surface>, present = true) => { const changes: number[] = [], w = new LiveWindows(() => present ? s.api : undefined, (x) => changes.push(x.membership), 60_000, () => 7); return { w, changes } }

test("no surface: no list and no sample; a surface not available or with no own ID reads nothing and withdraws what was shown", async () => {
  const s = surface(), none = make(s, false); none.w.tick(); expect(s.calls).toBe(0); expect(none.w.sample).toBeNull()
  const { w } = make(s); w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle()
  expect(w.sample?.clients.map((c) => c.client)).toEqual(["prs_a"]); expect(w.roots).toEqual(["ses_a"])
  s.up = false; w.tick(); expect(s.calls).toBe(1); expect(w.sample).toBeNull(); expect(w.roots).toEqual([])
  s.up = true; s.self = undefined; w.tick(); expect(s.calls).toBe(1)
})

test("a failed list, or a tick that falls due while a list is unanswered, withdraws the sample; one request at a time, across page mounts", async () => {
  const s = surface(), { w } = make(s)
  w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample).not.toBeNull()
  w.tick(); expect(s.calls).toBe(2)
  s.fail(); await settle(); expect(w.sample).toBeNull() // a failed list
  w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample).not.toBeNull()
  w.tick(); expect(s.calls).toBe(4); w.tick(); expect(s.calls).toBe(4); expect(w.sample).toBeNull() // overdue: withdrawn, nothing more sent
  const off = w.mount(); off(); const again = w.mount(); expect(s.calls).toBe(4); again() // a remount sends no second request while one is out
  s.answer([client("prs_b", { tabs: ["ses_b"] })]); await settle(); expect(w.sample?.clients[0].client).toBe("prs_b") // the late answer is still this connection's
  s.throwList = true; w.tick(); expect(w.sample).toBeNull(); expect(w.outstanding).toBe(false) // a list that throws at once counts as failed
})

test("this window's own ID changing withdraws the shown sample at once, before a new list answers", async () => {
  const s = surface(), { w } = make(s); w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle()
  expect(w.sample?.self).toBe("prs_self"); expect(w.roots).toEqual(["ses_a"]); const m = w.membership
  s.self = "prs_new"; w.tick()
  expect(w.sample).toBeNull(); expect(w.roots).toEqual([]); expect(w.membership).toBe(m + 1); expect(s.calls).toBe(2)
  s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample?.self).toBe("prs_new"); expect(w.roots).toEqual(["ses_a"])
})

test("an answer read on an older connection or for another own ID is discarded", async () => {
  const s = surface(), { w } = make(s)
  w.tick(); w.connected(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle()
  expect(w.sample).toBeNull(); expect(w.epoch).toBe(1)
  w.tick(); s.self = "prs_new"; s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample).toBeNull()
  w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample?.self).toBe("prs_new")
  // A connection that ends withdraws at once, before any new list.
  w.connected(); expect(w.sample).toBeNull()
})

test("the membership generation advances only when the live roots change, or a sample with roots is withdrawn; an unchanged poll keeps the roots' identity", async () => {
  const s = surface(), { w } = make(s), poll = async (list: unknown) => { w.tick(); s.answer(list); await settle() }
  await poll([client("prs_a", { tabs: ["ses_a"] })]); expect(w.membership).toBe(1); const roots = w.roots
  await poll([client("prs_a", { tabs: ["ses_a"], focusedAt: 5, viewed: "ses_child" })]); expect(w.membership).toBe(1); expect(w.roots).toBe(roots) // focus and view only
  await poll([client("prs_a", { tabs: ["ses_a"] }), client("prs_b", { active: "ses_a" })]); expect(w.membership).toBe(1) // another holder of the same root: same membership
  await poll([client("prs_a", { tabs: ["ses_a", "ses_b"] })]); expect(w.membership).toBe(2)
  w.connected(); expect(w.membership).toBe(3) // withdrawn with roots
  w.connected(); expect(w.membership).toBe(3) // nothing shown: nothing changes
  await poll([]); expect(w.membership).toBe(3); expect(w.sample?.clients).toEqual([])
})

test("ticks run only while a presence page is mounted: one at the first mount, none for a second, none after the last leaves", async () => {
  const s = surface(), w = new LiveWindows(() => s.api, () => {}, 15)
  const a = w.mount(); expect(s.calls).toBe(1); const b = w.mount(); expect(s.calls).toBe(1)
  s.answer([]); await settle(); await new Promise((r) => setTimeout(r, 40)); s.answer([]); await settle(); expect(s.calls).toBeGreaterThanOrEqual(2)
  a(); b(); b(); const after = s.calls; while (s.pending()) s.answer([])
  await new Promise((r) => setTimeout(r, 60)); expect(s.calls).toBe(after)
  w.connected(); expect(s.calls).toBe(after) // a reconnect with no page mounted reads nothing
})

test("a host without the surface gets no timer: a page mounts and nothing is scheduled; a supported surface that is not available still ticks, and sends no list", async () => {
  let looked = 0
  const absent = new LiveWindows(() => { looked++; return undefined }, () => {}, 10), off = absent.mount()
  await new Promise((r) => setTimeout(r, 60)); off()
  expect(looked).toBe(1) // the mount's one look: no tick after it
  // Pair: present but not available: the ticks run, each looks, none lists.
  const s = surface(); s.up = false; let ticks = 0
  const w = new LiveWindows(() => { ticks++; return s.api }, () => {}, 10), stop = w.mount()
  await new Promise((r) => setTimeout(r, 60)); stop()
  expect(ticks).toBeGreaterThan(2); expect(s.calls).toBe(0)
})

test("a sample kept while no page was shown is withdrawn when one mounts again after it aged a tick: no rows or Go to its window from it while the new list is out; a quick remount keeps it", async () => {
  let clock = 1_000
  const s = surface(), w = new LiveWindows(() => s.api, () => {}, 5_000, () => clock)
  const first = w.mount(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); first()
  expect(w.sample?.clients[0].client).toBe("prs_a")
  const state = { available: true, optedIn: true, self: "prs_self", epoch: w.epoch }
  // Pair: back within the tick: kept, and offered at once.
  clock += 4_000; const quick = w.mount(); expect(w.sample).not.toBeNull()
  expect(goOffer(state, w.sample, "ses_a", "ses_a", false)?.client).toBe("prs_a")
  s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); quick()
  // Away a minute: withdrawn before the new list answers.
  clock += 60_000; const late = w.mount(); expect(w.sample).toBeNull(); expect(w.roots).toEqual([]); expect(s.pending()).toBe(1)
  expect(goOffer(state, w.sample, "ses_a", "ses_a", false)).toBeNull()
  s.answer([client("prs_b", { tabs: ["ses_b"] })]); await settle(); expect(w.sample?.clients[0].client).toBe("prs_b"); late()
})

test("an answer that settles after the surface went unavailable, or this window's own ID changed, withdraws what was shown; pair: one that settles with both unchanged replaces it", async () => {
  const shown = async () => { const s = surface(), { w } = make(s); w.tick(); s.answer([client("prs_a", { tabs: ["ses_a"] })]); await settle(); expect(w.sample).not.toBeNull(); w.tick(); return { s, w } }
  const a = await shown(); a.s.answer([client("prs_b", { tabs: ["ses_b"] })]); await settle(); expect(a.w.sample?.clients[0].client).toBe("prs_b")
  const b = await shown(); b.s.up = false; b.s.answer([client("prs_b", { tabs: ["ses_b"] })]); await settle(); expect(b.w.sample).toBeNull(); expect(b.w.roots).toEqual([])
  const d = await shown(); d.s.self = "prs_new"; d.s.answer([client("prs_b", { tabs: ["ses_b"] })]); await settle(); expect(d.w.sample).toBeNull()
})
