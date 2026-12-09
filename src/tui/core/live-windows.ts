/**
 * Other live windows of this window's service, host-neutral part (CP-int-022). acf-opencode's client presence lists the
 * service's connected clients; the console reads that list through the window's plugin surface while Open sessions or
 * Details is shown, and uses it two ways: as one more source of rows and places (which windows hold a session), and to
 * name the window "Go to its window" asks. Nothing here opens, switches or retries anything.
 *
 * The surface's `available()` and `self()` are plain values and its `list()` cannot be cancelled, so the sample shown is
 * fenced: by the connection it was read on (an epoch counted on each `server.connected`), by `self()`, by one request
 * outstanding at a time, and by withdrawal on any doubt. Rows made from it are fenced by a membership generation that
 * advances only when the set of roots other windows hold changes.
 */

/** One listed client, as the console reads it: the fields of acf-opencode's `AcfPresence.Client` it uses. */
export type LiveClient = {
  readonly client: string; readonly kind: string; readonly label: string; readonly folder?: string
  readonly active?: string; readonly viewed?: string; readonly tabs: readonly string[]
  readonly viewer: boolean; readonly optIn: boolean; readonly sameDevice: boolean; readonly canForward: boolean
  readonly connectedAt: number; readonly focusedAt?: number
}
/** The latest valid list: the other terminal windows, with the connection epoch and this window's own ID it was read under. */
export type LiveSample = { readonly epoch: number; readonly self: string; readonly clients: readonly LiveClient[]; readonly at: number }
/** What the controller reads of the surface. */
export type LiveSurface = { available(): boolean; self(): string | undefined; list(): Promise<readonly unknown[]> }

const str = (v: unknown) => typeof v === "string"
const opt = (v: unknown, kind: "string" | "number") => v === undefined || typeof v === kind
const listed = (x: unknown): x is LiveClient => {
  if (!x || typeof x !== "object") return false
  const c = x as Record<string, unknown>
  return str(c.client) && str(c.kind) && str(c.label) && opt(c.folder, "string") && opt(c.active, "string") && opt(c.viewed, "string")
    && Array.isArray(c.tabs) && c.tabs.every(str) && typeof c.viewer === "boolean" && typeof c.optIn === "boolean" && typeof c.sameDevice === "boolean"
    && typeof c.canForward === "boolean" && typeof c.connectedAt === "number" && opt(c.focusedAt, "number")
}
/** The clients that count: terminal windows other than this one. A malformed entry is left out, never guessed at. */
export const counted = (list: readonly unknown[], self: string): LiveClient[] => list.filter(listed).filter((c) => c.kind === "tui" && c.client !== self)

const session = (id: string | undefined): id is string => typeof id === "string" && id.startsWith("ses")
/** The roots the counted clients hold, their strips and their roots on screen: the live strip's membership, sorted. */
export function liveRoots(clients: readonly LiveClient[]): string[] {
  const roots = new Set<string>()
  for (const c of clients) { for (const t of c.tabs) if (session(t)) roots.add(t); if (session(c.active)) roots.add(c.active) }
  return [...roots].sort()
}
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/** How a client holds a session, in OpenCode's own order: on screen, its root on screen, its root in the strip; undefined when it does not. */
export const holding = (c: LiveClient, sessionID: string, root: string): 0 | 1 | 2 | undefined =>
  c.viewed === sessionID ? 0 : c.active === root ? 1 : c.tabs.includes(root) ? 2 : undefined
/**
 * The clients holding a session, first first, in the order acf-opencode's service uses for a forward without a named
 * window (server/src/presence-store.ts): ordinary windows before watch viewers, then how it holds it, then the latest
 * focus (none last), the latest connection, the client ID.
 */
export function rankHolders(clients: readonly LiveClient[], sessionID: string, root: string): LiveClient[] {
  return clients.flatMap((c) => { const rank = holding(c, sessionID, root); return rank === undefined ? [] : [{ c, rank }] })
    .sort((a, b) => Number(a.c.viewer) - Number(b.c.viewer) || a.rank - b.rank || (b.c.focusedAt ?? -1) - (a.c.focusedAt ?? -1)
      || b.c.connectedAt - a.c.connectedAt || (a.c.client < b.c.client ? -1 : a.c.client > b.c.client ? 1 : 0))
    .map((x) => x.c)
}

const lastName = (folder: string) => folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder
/**
 * The places other windows give a session's row: "‹label› window", "‹label› watch window", "‹label› windows (n)" for
 * several windows of one folder. Windows of different folders whose labels collide (in any case) name their whole folder,
 * as the saved layouts do. A client holds the root when it is on screen or in its strip; the order is the holders' order.
 */
export function livePlaces(clients: readonly LiveClient[], root: string): string[] {
  const where = (c: LiveClient) => c.folder ?? c.label, folders = new Map<string, Set<string>>()
  for (const c of clients) { const k = c.label.toLowerCase(); folders.set(k, (folders.get(k) ?? new Set()).add(where(c))) }
  const name = (c: LiveClient) => folders.get(c.label.toLowerCase())!.size > 1 ? where(c) : c.label
  const groups = new Map<string, { name: string; viewer: boolean; n: number }>()
  for (const c of rankHolders(clients, root, root)) {
    const key = `${where(c)}\n${c.viewer}`, g = groups.get(key)
    if (g) g.n++; else groups.set(key, { name: name(c), viewer: c.viewer, n: 1 })
  }
  return [...groups.values()].map((g) => g.n > 1 ? `${g.name} ${g.viewer ? "watch windows" : "windows"} (${g.n})` : `${g.name} ${g.viewer ? "watch window" : "window"}`)
}
/** What the place words depend on, so a focus or report-time change does not lay the rows out again. */
export const placesKey = (s: LiveSample | null) => s ? JSON.stringify(s.clients.map((c) => [c.client, c.label, c.folder ?? null, c.viewer, c.active ?? null, c.tabs]).sort()) : ""
/** A short name of a folder's last part, for words that name the window by its label. */
export const windowName = (c: Pick<LiveClient, "label" | "folder">) => c.label || (c.folder ? lastName(c.folder) : "")

/** What the surface says now, read once. */
export type SurfaceState = { available: boolean; optedIn: boolean; self: string | undefined; epoch: number }
/** The window "Go to its window" names, and what the menu was built under: the activation checks the same again. */
export type GoOffer = { client: string; label: string; epoch: number; self: string; root: string }
/**
 * The window a row's Go to its window names, or null when it is not offered: the surface available and this window opted
 * in, a valid list of this connection and this window, and the first holder that can take a forward. `own` is true when
 * this window shows the session or holds its root, where Open needs no other window.
 */
export function goOffer(state: SurfaceState, sample: LiveSample | null, sessionID: string, root: string | null, own: boolean): GoOffer | null {
  if (!state.available || !state.optedIn || !state.self || !sample || sample.epoch !== state.epoch || sample.self !== state.self || !root || own) return null
  const first = rankHolders(sample.clients.filter((c) => c.canForward), sessionID, root)[0]
  return first ? { client: first.client, label: windowName(first), epoch: sample.epoch, self: sample.self, root } : null
}
/** Why a choice made from the menu sends nothing: the surface or connection changed, or the named window no longer holds the session or takes a forward. */
export type GoRefusal = "unavailable" | "moved"
/**
 * The check at activation: the surface still available, the same connection and own ID, and the SAME named window, in
 * the latest valid list, still holding the session and able to take a forward. It never re-aims at another window.
 */
export function activation(state: SurfaceState, offer: GoOffer, sample: LiveSample | null, sessionID: string): { ok: true } | { ok: false; reason: GoRefusal } {
  if (!state.available || state.epoch !== offer.epoch || state.self !== offer.self || !sample || sample.epoch !== offer.epoch || sample.self !== offer.self) return { ok: false, reason: "unavailable" }
  const named = sample.clients.find((c) => c.client === offer.client)
  if (!named || holding(named, sessionID, offer.root) === undefined) return { ok: false, reason: "moved" }
  return named.canForward ? { ok: true } : { ok: false, reason: "unavailable" }
}

/** A forward's answers, the service's and the helper's own (`deadline`, `failed`). */
export type GoAnswer = { result: "delivered"; client: string; label: string }
  | { result: "none" | "gone" | "not-on-this-device" | "cannot" | "refused" | "session-unknown" | "deadline" | "failed" }
const RESULTS = new Set(["delivered", "none", "gone", "not-on-this-device", "cannot", "refused", "session-unknown", "deadline", "failed"])
/** An answer the console knows, or `failed`: an unreadable answer proves nothing was asked, nor that it was not. */
export function answerOf(v: unknown): GoAnswer {
  const r = v && typeof v === "object" ? (v as { result?: unknown }).result : undefined
  if (typeof r !== "string" || !RESULTS.has(r)) return { result: "failed" }
  if (r === "delivered") { const d = v as { client?: unknown; label?: unknown }; return typeof d.client === "string" && typeof d.label === "string" ? { result: r, client: d.client, label: d.label } : { result: "failed" } }
  return { result: r } as GoAnswer
}

/**
 * Keeps the latest valid list while a presence page is shown. `changed` runs after every change of the sample or roots;
 * `roots` keeps its identity until the set changes, and `membership` advances only then.
 */
export class LiveWindows {
  epoch = 0
  membership = 0
  sample: LiveSample | null = null
  roots: readonly string[] = []
  private pending = false
  private users = 0
  private timer: ReturnType<typeof setInterval> | undefined
  constructor(private surface: () => LiveSurface | undefined, private changed: (w: LiveWindows) => void, private every = 5_000, private now = () => Date.now()) {}
  /**
   * A presence page mounted: the first one starts the ticks (one at once), the last one stops them. A host without the
   * surface gets no timer at all. A sample kept while no page was shown is withdrawn when the first page mounts again
   * after it has aged a tick or more: rows and Go to its window wait for a fresh list instead.
   */
  mount(): () => void {
    if (!this.surface()) return () => {}
    if (this.users++ === 0) {
      if (this.sample && this.now() - this.sample.at >= this.every) this.withdraw()
      this.tick(); this.timer = setInterval(() => this.tick(), this.every)
    }
    let done = false
    return () => { if (done) return; done = true; if (--this.users === 0) { clearInterval(this.timer); this.timer = undefined } }
  }
  /** The window's stream connected again: a new epoch; the sample read on the old connection is withdrawn. */
  connected() { this.epoch++; this.withdraw(); if (this.users) this.tick() }
  /** Read the list when the surface is ready and no request is unanswered; otherwise withdraw what is shown. */
  tick() {
    const s = this.surface()
    if (!s) return this.withdraw()
    let available = false, self: string | undefined
    try { available = s.available() === true; self = s.self() } catch { available = false }
    if (!available || typeof self !== "string" || !self) return this.withdraw()
    if (this.sample && this.sample.self !== self) this.withdraw()
    // One request per console, across page remounts: a tick that falls due while one is unanswered withdraws and sends nothing.
    if (this.pending) return this.withdraw()
    const token = { epoch: this.epoch, self }
    let answer: Promise<readonly unknown[]>
    try { answer = Promise.resolve(s.list()) } catch { return this.withdraw() }
    this.pending = true
    answer.then((list) => {
      this.pending = false
      if (token.epoch !== this.epoch) return // read on an older connection: discarded (the new connection already withdrew what was shown)
      let current = false
      try { current = s.available() === true && s.self() === token.self } catch { current = false }
      // The surface went unavailable, or this window's own ID changed, while the list was read: nothing it lists is shown.
      if (!current) return this.withdraw()
      if (!Array.isArray(list)) return this.withdraw()
      this.publish({ epoch: token.epoch, self: token.self, clients: counted(list, token.self), at: this.now() })
    }, () => { this.pending = false; this.withdraw() })
  }
  /** Whether a list request is unanswered. */
  get outstanding() { return this.pending }
  private publish(sample: LiveSample) {
    this.sample = sample
    const roots = liveRoots(sample.clients)
    if (!sameList(roots, this.roots)) { this.roots = roots; this.membership++ }
    this.changed(this)
  }
  /** No sample is shown: no live places, no Go to its window, and no live roots (a change of roots when there were some). */
  withdraw() {
    if (!this.sample) return
    this.sample = null
    if (this.roots.length) { this.roots = []; this.membership++ }
    this.changed(this)
  }
}
