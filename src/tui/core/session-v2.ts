/** OpenCode's own sessions. Strip discovery is an input: another strip source need not change the tree. */
import { agentUuid, cells, headCells, projectName, stamp, unknownPresence, type ModelRef, type Presence } from "./model.ts"

export type NativeSession = {
  id: string; parentID?: string; projectID: string; agent?: string; model?: { providerID: string; id: string; variant?: string }
  title?: string; location: { directory: string }; time: { created: number; updated: number; idle?: number }
}
/** A strip with an empty `place` adds rows but names no place: the live windows' strip, whose places are each row's own (core/live-windows.ts). */
export type TabStrip = { key: string; place: string; enabled: boolean; tabs: readonly { sessionID: string; title?: string }[] }
/** This window's own place, the words of its own strip (v2/presence.ts clientStrip). */
export const HERE = "this window"
/** `places` is every strip label that holds the root, first source first; `place` is them joined, the row's one place column. */
export type OpenRoot = { id: string; title?: string; place: string; places: string[]; sources: string[] }
export type NativeRead = {
  roots: OpenRoot[]; sessions: Map<string, NativeSession>; active: Set<string> | null; errors: Map<string, string>; at: number
}
export type NativeReader = {
  peek: (id: string) => NativeSession | undefined
  get: (id: string, signal?: AbortSignal) => Promise<NativeSession>
  active: (signal?: AbortSignal) => Promise<Record<string, { type: "running" }>>
  /** Supplied only where the host admits it (the adapter, on a host with saved layouts): true when `error` proves `id` was deleted. Without it no failure drops a candidate. */
  deleted?: (error: unknown, id: string) => boolean
}
/**
 * A session ID as the host defines one: a string starting with `ses` (its session schema), however it continues.
 * The host generates `ses_` plus letters and digits, but it also keeps an ID a user chose (`--session ses_review-2`),
 * so the console reads either. An action that hands an ID to another program checks what that program can take.
 */
export const validSession = (id: unknown): id is string => typeof id === "string" && id.startsWith("ses")
const why = (e: unknown) => e instanceof Error ? e.message : String(e)

/** Read only missing metadata. The last item MUST have no parent; an unloaded parent's ID is not a confirmed root. */
export async function ancestry(reader: Pick<NativeReader, "get" | "peek">, id: string, signal?: AbortSignal): Promise<NativeSession[]> {
  const chain: NativeSession[] = [], seen = new Set<string>()
  while (id) {
    signal?.throwIfAborted()
    if (!validSession(id) || seen.has(id)) throw new Error("session ancestry is invalid or cyclic")
    seen.add(id)
    const s = reader.peek(id) ?? await reader.get(id, signal)
    if (s.id !== id || !s.location || typeof s.location.directory !== "string" || !s.time || !Number.isFinite(s.time.created) || !Number.isFinite(s.time.updated)) throw new Error("session metadata is unreadable")
    if (s.parentID !== undefined && !validSession(s.parentID)) throw new Error("session parent is unreadable")
    chain.push(s); id = s.parentID ?? ""
  }
  if (!chain.length) throw new Error("session not found")
  return chain
}

/** Fold `next`'s sources and places into `into`, keeping first-seen order; `place` follows. */
export function mergeRoot(into: OpenRoot, next: Pick<OpenRoot, "places" | "sources">) {
  into.sources = [...new Set([...into.sources, ...next.sources])]; into.places = [...new Set([...into.places, ...next.places])]; into.place = into.places.join(", ")
}
const ids = (s: TabStrip) => s.tabs.map((t) => t.sessionID).join("\n")
/**
 * Every strip that holds a session is a place it is open. The window's own tabs are also one of the saved layouts: the host's
 * `ui.tabs.list()` is its scope's stored strip (acf-opencode tui/src/plugin/api.tsx, context/session-tabs.tsx), so a saved strip
 * naming exactly the same sessions in the same order is this window again, not a second place, and is skipped. Another scope that happens to
 * hold an identical list is skipped with it: one place under-reported, never one invented.
 */
export function stripRoots(strips: readonly TabStrip[]): OpenRoot[] {
  const own = strips.find((s) => s.key === "client" && s.enabled), roots = new Map<string, OpenRoot>()
  for (const strip of strips) if (strip.enabled && !(own && strip !== own && strip.key.startsWith("saved:") && ids(strip) === ids(own))) for (const tab of strip.tabs) {
    if (!validSession(tab.sessionID)) continue
    const r = roots.get(tab.sessionID), places = strip.place ? [strip.place] : []
    if (r) mergeRoot(r, { places, sources: [strip.key] })
    else roots.set(tab.sessionID, { id: tab.sessionID, title: tab.title, place: places.join(", "), places, sources: [strip.key] })
  }
  return [...roots.values()]
}

/** The key of other live windows' strip (v2/presence.ts liveStrip): its rows stand only while the latest list still names their roots. */
export const LIVE = "live"
/**
 * A read made under an older list of other windows, shown before the read under the current one completes: a root that
 * only that older list supplied, and the current list no longer names, is dropped at once; a root also held by this window,
 * a saved layout or a running session stays (the live source alone is removed). A read made under the current list is
 * returned as it is.
 */
export function liveFence(read: NativeRead, live: ReadonlySet<string>): NativeRead {
  const stale = (r: OpenRoot) => r.sources.includes(LIVE) && !live.has(r.id)
  if (!read.roots.some(stale)) return read
  const roots = read.roots.flatMap((r) => !stale(r) ? [r] : r.sources.length > 1 ? [{ ...r, sources: r.sources.filter((s) => s !== LIVE) }] : [])
  return { ...read, roots }
}

/**
 * Proof that THIS session was deleted: the client's typed 404 (`isSessionNotFoundError` in @opencode/client, whose `declared()` throws an Error carrying
 * the response body, so `_tag` and the missing `sessionID` are fields of the error) naming exactly `id`. Everything else leaves a session Unknown, never
 * gone and never Idle: transport, authentication, a bad request, an unreadable or non-JSON body, another tag on a 404 (a missing location, say), and the same
 * tag naming an ANCESTOR, since a live child is not removed by its parent's loss. Kept structural so the core needs no client package. It decides nothing
 * by itself: the adapter hands it to the reader as `deleted`, and only on a host that offers saved layouts.
 */
export const sessionGone = (error: unknown, id: string): boolean =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "SessionNotFoundError" && "sessionID" in error && error.sessionID === id

/**
 * The active response is the completeness witness. A failed read is null, NEVER an empty successful map. A strip candidate stays a root, Unknown, whatever
 * its read said, exactly as before; only a reader that supplies `deleted` (saved layouts keep stale IDs) drops one that predicate confirms deleted, and
 * anything it does not confirm stays. A cached session is not re-verified: deletion events evict it from the host's store, and no history census is added.
 * The active list is read even with no tab or saved session: every session running on the home is listed. It is read
 * first, and `onActive` gets a successful answer at once: Stop server's count then stays known when a later read of a
 * strip's root fails or runs out of time (CP-int-022 §6 item 4). A failed one is handed on at once as null (Unknown), never as
 * empty, so an earlier answer is not kept while the roots are still being read.
 */
export async function readNative(strips: readonly TabStrip[], reader: NativeReader, signal?: AbortSignal, inspect?: string, onActive?: (active: Set<string> | null) => void): Promise<NativeRead> {
  const at = Date.now() // A sampled read, not a transaction; don't label an earlier sample with its later completion time.
  const sessions = new Map<string, NativeSession>(), errors = new Map<string, string>(), roots = new Map<string, OpenRoot>(), gone = new Set<string>()
  const cached: NativeReader = { ...reader, peek: (id) => sessions.get(id) ?? reader.peek(id) }
  const load = async (id: string) => {
    try { const chain = await ancestry(cached, id, signal); chain.forEach((s) => sessions.set(s.id, s)); errors.delete(id); return chain }
    catch (e) { signal?.throwIfAborted(); errors.set(id, why(e)); if (reader.deleted?.(e, id)) gone.add(id); return null }
  }
  let active: Set<string> | null = null
  try {
    const r = await reader.active(signal)
    if (!r || Array.isArray(r) || typeof r !== "object" || Object.entries(r).some(([id, v]) => !validSession(id) || !v || v.type !== "running")) throw new Error("active sessions response is unreadable")
    active = new Set(Object.keys(r))
  } catch (e) { signal?.throwIfAborted(); errors.set("active", why(e)) }
  onActive?.(active)
  for (const tab of stripRoots(strips)) {
    const chain = await load(tab.id)
    if (gone.has(tab.id)) continue
    const id = chain?.at(-1)?.id ?? tab.id, previous = roots.get(id)
    if (previous) mergeRoot(previous, tab)
    else roots.set(id, { ...tab, places: [...tab.places], sources: [...tab.sources], id })
  }
  if (inspect) await load(inspect) // Details can inspect metadata without inventing an open tab/root.
  // Only live execution IDs need hydration; never page through the home's historical sessions.
  if (active) for (const id of active) await load(id)
  // A tab's root is decided by the whole read: an ancestry that failed once and was read later in this refresh still nests under its root. First source's place leads; every place is kept.
  const canonical = new Map<string, OpenRoot>()
  for (const r of roots.values()) {
    const top = endOf(sessions, r.id) ?? r.id, previous = canonical.get(top)
    if (previous) mergeRoot(previous, r)
    else canonical.set(top, { ...r, places: [...r.places], sources: [...r.sources], id: top })
  }
  return { roots: [...canonical.values()], sessions, active, errors, at }
}
/** The root of `id` through loaded metadata only, or null when a link is missing or cyclic. */
function endOf(sessions: ReadonlyMap<string, NativeSession>, id: string): string | null {
  const seen = new Set<string>()
  for (;;) { if (seen.has(id)) return null; seen.add(id); const s = sessions.get(id); if (!s) return null; if (!s.parentID) return id; id = s.parentID }
}

export type NativeNode = { id: string; session?: NativeSession; state: Presence; place: string | null; resolved: boolean; current: boolean; technical: string | null; children: NativeNode[] }
export type NativeRow = { key: string; prefix: string; guide: string; state: string; uuid: string; title: string | null; place: string | null; node: NativeNode }
export const nativeModel = (s?: NativeSession): ModelRef | null => s?.model ? { ...s.model, variant: s.model.variant ?? null } : null
export const nativeUuid = (id: string, s?: NativeSession, short = true) => agentUuid({ agent: s?.agent, model: nativeModel(s), project: projectName(s?.location.directory), session: id, short })

function knownChain(read: NativeRead, id: string): string[] | null {
  const path: string[] = [], seen = new Set<string>()
  for (;;) { if (seen.has(id)) return null; seen.add(id); path.push(id); const s = read.sessions.get(id); if (!s) return null; if (!s.parentID) return path; id = s.parentID }
}
function observedState(read: NativeRead, id: string, resolved: boolean, descendants: number, incomplete: boolean): Presence {
  if (read.active?.has(id)) return { label: "Running", text: "Running", cause: null, subtreeBusy: descendants, finishedAt: null }
  if (!resolved || read.active === null || incomplete) return unknownPresence(read.errors.get(id) ?? read.errors.get("active") ?? "active session ancestry could not be read")
  return descendants ? { label: "Waiting", text: `Waiting on ${descendants}`, cause: null, subtreeBusy: descendants, finishedAt: null }
    : { label: "Idle", text: "Idle", cause: null, subtreeBusy: 0, finishedAt: read.sessions.get(id)?.time.idle ?? null }
}
/** Details' observed state is independent of membership in Open sessions. It never supplies a fabricated place. */
export function nativeDetails(read: NativeRead, id: string): NativeNode | undefined {
  const session = read.sessions.get(id); if (!session) return undefined
  const chains = [...read.active ?? []].map((active) => knownChain(read, active)), resolved = !!knownChain(read, id)
  const descendants = chains.filter((chain) => chain && chain[0] !== id && chain.includes(id)).length
  const state = observedState(read, id, resolved, descendants, chains.some((c) => !c))
  return { id, session, state, resolved, place: null, current: false, technical: read.errors.get(id) ?? state.cause, children: [] }
}

/** The root of a session whose ancestry this read holds, or null. */
export const rootOf = (read: NativeRead, id: string): string | null => knownChain(read, id)?.at(-1) ?? null

/**
 * Tops: this window's tabs, other live windows' roots and saved layouts, then the root of every session running on the
 * home, which has no strip. A running session whose ancestry cannot be read is its own top, Running and unresolved, never hidden.
 * `live` gives a top the places other windows give it (core/live-windows.ts livePlaces): after "this window", before the
 * saved layouts' places, which stay.
 */
export function nativeTree(read: NativeRead, shown?: string, now = Date.now(), live?: (root: string) => readonly string[]): NativeNode[] {
  const tops = new Map<string, OpenRoot | null>(read.roots.map((r) => [r.id, r])), nodes = new Map<string, NativeNode>()
  const placeOf = (top: string): string | null => {
    const own = tops.get(top)?.places ?? [], all = [...own.filter((p) => p === HERE), ...live?.(top) ?? [], ...own.filter((p) => p !== HERE)]
    return all.length ? [...new Set(all)].join(", ") : null
  }
  const chainOf = (id: string) => knownChain(read, id), running = [...read.active ?? []].map((id) => [id, chainOf(id)] as const)
  for (const [id, chain] of running) { const top = chain ? chain.at(-1)! : id; if (!tops.has(top)) tops.set(top, null) }
  const members = new Set(tops.keys())
  for (const [id, chain] of running) (chain ?? [id]).forEach((s) => members.add(s))
  const incomplete = running.some(([, chain]) => !chain)
  for (const id of members) {
    const session = read.sessions.get(id), chain = chainOf(id), resolved = !!chain
    nodes.set(id, { id, session, state: unknownPresence("not observed"), place: tops.has(id) ? placeOf(id) : chain ? placeOf(chain.at(-1)!) : null, resolved, current: id === shown,
      technical: read.errors.get(id) ?? (!resolved ? "session ancestry could not be read" : null), children: [] })
  }
  for (const n of nodes.values()) if (!tops.has(n.id)) { const parent = n.session?.parentID && nodes.get(n.session.parentID); if (parent) parent.children.push(n) }
  const settle = (n: NativeNode): { running: number; rank: number } => {
    const children = n.children.map(settle), descendants = children.reduce((k, c) => k + c.running, 0), own = read.active?.has(n.id) ?? false
    n.state = observedState(read, n.id, n.resolved, descendants, incomplete)
    if (n.state.label === "Unknown") n.technical = n.state.cause
    const rank = Math.max(own ? now : n.session?.time.updated ?? 0, ...children.map((c) => c.rank))
    ranks.set(n.id, rank); return { running: descendants + Number(own), rank }
  }
  const ranks = new Map<string, number>(), roots = [...tops.keys()].map((id) => nodes.get(id)!)
  roots.forEach(settle)
  const order = (list: NativeNode[]) => { list.sort((a, b) => (ranks.get(b.id)! - ranks.get(a.id)!) || (b.session?.time.created ?? 0) - (a.session?.time.created ?? 0) || a.id.localeCompare(b.id)); list.forEach((n) => order(n.children)) }
  order(roots); return roots
}

/** The accepted unfiltered tree: no new search box or flattened child list. */
export function nativeRows(tree: NativeNode[]): NativeRow[] {
  const out: NativeRow[] = []
  const walk = (n: NativeNode, prefix: string, depth: number, last: boolean, parentPlace: string | null = null) => {
    const next = prefix + (depth ? last ? "   " : "│  " : ""), title = n.session?.title ?? null
    out.push({ key: n.id, prefix: prefix + (depth ? last ? "└─ " : "├─ " : ""), guide: next + (n.children.length ? "│" : ""), state: n.state.text,
      uuid: nativeUuid(n.id, n.session), title: title && depth ? stripSubagentSuffix(title) : title, place: n.place === parentPlace ? null : n.place, node: n })
    n.children.forEach((c, i) => walk(c, next, depth + 1, i === n.children.length - 1, n.place))
  }
  tree.forEach((n) => walk(n, "", 0, true))
  return out
}

/**
 * One drawn line of a row in parts: on a top-level row the agent and model, the identity before its `@`, are one
 * strong part, so each primary session is easy to find; child rows have
 * none. Only the identity's first whole occurrence on the line is marked: one broken across lines (a window narrower
 * than the identity) stays plain rather than guessed at.
 */
export function rowParts(text: string, row: Pick<NativeRow, "prefix" | "uuid">): { text: string; strong: boolean }[] {
  const agent = row.uuid.slice(0, Math.max(0, row.uuid.indexOf("@"))), at = row.prefix || !agent ? -1 : text.indexOf(row.uuid)
  if (at < 0) return [{ text, strong: false }]
  return [{ text: text.slice(0, at), strong: false }, { text: agent, strong: true }, { text: text.slice(at + agent.length), strong: false }].filter((p) => p.text)
}

/**
 * The page's count line, how many sessions are working at a glance: every listed row once, subagents included, by the
 * state its row shows. A state no row has is left out; null when nothing is listed.
 */
export function sessionCount(rows: readonly { node: Pick<NativeNode, "state"> }[]): string | null {
  if (!rows.length) return null
  const n = { running: 0, waiting: 0, idle: 0, unknown: 0 }
  for (const r of rows) n[r.node.state.label === "Running" ? "running" : r.node.state.label === "Waiting" ? "waiting" : r.node.state.label === "Unknown" ? "unknown" : "idle"]++
  const parts = (Object.entries(n) as [string, number][]).filter(([, k]) => k).map(([w, k]) => `${k} ${w}`)
  return `${rows.length} session${rows.length === 1 ? "" : "s"}: ${parts.join(", ")}`
}

/** Display seam only. The adapter supplies one selected service; a future source must explicitly supply any others. */
export function nativeGroups(sources: readonly { key: string; label: string; read: NativeRead; shown?: string; live?: (root: string) => readonly string[] }[]) {
  return sources.map((s) => ({ key: s.key, heading: sources.length > 1 ? s.label : null, rows: nativeRows(nativeTree(s.read, s.shown, Date.now(), s.live)).map((r) => ({ ...r, key: `${s.key}:${r.key}` })) }))
}

/** OpenCode's session tree drops a subagent title's ` (@agent subagent)` (dialog-session-tree.tsx stripSubagentSuffix); the identity names the agent. */
export const stripSubagentSuffix = (title: string) => title.replace(/\s+\(@[^\s()]+ subagent\)\s*$/, "")

/** Text without C0/C1 control characters (ESC included), which a terminal would act on rather than draw. */
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")

const firstGrapheme = (s: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)][0]?.segment ?? s

/** `s` in lines of at most `n` cells: broken at its spaces, and inside a word only where the word alone is wider. */
function chunks(s: string, n: number): string[] {
  const out: string[] = []
  for (const w of s.split(" ").filter(Boolean)) {
    const last = out.length - 1
    if (last >= 0 && cells(out[last]!) + 1 + cells(w) <= n) { out[last] += ` ${w}`; continue }
    for (let rest = w; rest; ) { const piece = headCells(rest, n) || firstGrapheme(rest); out.push(piece); rest = rest.slice(piece.length) }
  }
  return out
}

/** One drawn line of a row: its text, and its part of the place, drawn on the right. */
export type RowLine = { text: string; place: string }

/**
 * Lays a row out in `width` cells with nothing cut: a row that fits stays one line; one that does not wraps onto
 * more lines, and the page scrolls. The state words pad to `stateWidth` on every row, so the identities line up as
 * the tree's titles do; further lines start under the identity, beside the tree's lines (`guide`). Lines break at
 * ` · ` first (the title starts a line of its own when it does not fit whole beside the identity; the ` ·` stays at
 * the line's end where it fits), then between the title's words. An identity never breaks unless it alone is wider
 * than the room right of the state column; a word that wide breaks likewise. The place stays on the first line, on
 * the right; only a place wider than the room beside the state word goes on, at its ` · `, onto the lines below.
 */
export function fitRow(row: Pick<NativeRow, "prefix" | "guide" | "state" | "uuid" | "title" | "place">, width: number, stateWidth = 0): RowLine[] {
  // Terminal controls (an ANSI escape in a title, say) neither draw nor measure as text: they are dropped.
  const uuid = printable(row.uuid), title = row.title === null ? null : printable(row.title).split(/ +/).filter(Boolean).join(" ") || null
  const first = `${row.prefix}${row.state}${" ".repeat(Math.max(0, stateWidth - cells(row.state)))} ·`
  const col = cells(first) + 1, full = width - col
  const indent = row.guide + " ".repeat(Math.max(0, col - cells(row.guide)))

  // The place, right of the state word's line; split at its ` · ` only when the room beside that is too small.
  const places: string[] = []
  const placeRoom = Math.max(1, width - col)
  const parts = row.place ? printable(row.place).split(" · ") : []
  parts.forEach((p, i) => {
    const unit = i < parts.length - 1 ? `${p} ·` : p, last = places.length - 1
    if (last >= 0 && cells(places[last]!) + 1 + cells(unit) <= placeRoom) places[last] += ` ${unit}`
    else places.push(...chunks(unit, placeRoom))
  })

  // The text right of the state column, as words on lines; each line's room leaves its part of the place a space.
  const lines: string[][] = [[]]
  const room = (i: number) => width - (places[i] ? cells(places[i]!) + 1 : 0) - col
  const used = (i: number) => cells(lines[i]!.join(" ")) + (lines[i]!.length ? 1 : 0)
  const fits = (i: number, t: string) => used(i) + cells(t) <= room(i)
  const next = (i: number) => (i + 1 < lines.length ? i + 1 : lines.push([]) - 1)
  /** A word (no spaces) across lines from `from`, in as large pieces as each line holds: for one wider than any line. */
  const broken = (t: string, from: number) => {
    let i = from
    for (let rest = t; rest; ) {
      let piece = headCells(rest, room(i) - used(i))
      if (!piece && (lines[i]!.length || room(i) < full)) { i = next(i); continue }
      piece ||= firstGrapheme(rest)
      lines[i]!.push(piece); rest = rest.slice(piece.length)
      if (rest) i = next(i)
    }
    return i
  }
  /** `t` on the first line from `from` with room for it; broken only when no line could hold it whole. */
  const put = (t: string, from: number) => {
    let i = from
    while (!fits(i, t) && (lines[i]!.length > 0 || (cells(t) <= full && room(i) < full))) i = next(i)
    if (fits(i, t)) { lines[i]!.push(t); return i }
    return broken(t, i)
  }
  /**
   * An identity wider than every line, across lines from `from`: broken before its own `:` and `@` (`agent`,
   * `:model`, `@project`, `:ses_…`) where those leave pieces a line holds, and by cells only inside a wider piece.
   */
  const breakId = (from: number) => {
    const parts = (uuid.match(/[@:]?[^@:]+/g) ?? [uuid]).flatMap((p) => {
      const out: string[] = []
      for (let rest = p; rest; ) { const piece = headCells(rest, full) || firstGrapheme(rest); out.push(piece); rest = rest.slice(piece.length) }
      return out
    })
    let i = from, cur = ""
    for (const p of parts) {
      if (cells(cur + p) <= room(i) - used(i)) { cur += p; continue }
      if (cur) { lines[i]!.push(cur); cur = ""; i = next(i) }
      while (cells(p) > room(i) && room(i) < full) i = next(i) // past a short line beside the place
      cur = p
    }
    if (cur) lines[i]!.push(cur)
    return i
  }
  // The identity whole, with the ` ·` before its title while a line holds both; one that fits a line only without
  // it ends its line bare (the break separates). Only one wider than the room right of the state column breaks.
  const id = title === null ? uuid : `${uuid} ·`
  const at = cells(id) <= full ? put(id, 0) : cells(uuid) <= full ? put(uuid, 0) : breakId(0)
  if (title !== null && cells(uuid) > full && fits(at, "·")) lines[at]!.push("·")
  if (title !== null) {
    const quoted = `"${title}"`
    if (fits(at, quoted)) lines[at]!.push(quoted)
    else quoted.split(" ").reduce((i, w) => put(w, i), next(at))
  }

  return Array.from({ length: Math.max(lines.length, places.length) }, (_, i) => {
    const text = (lines[i] ?? []).join(" ")
    return { text: i === 0 ? (text ? `${first} ${text}` : first) : text ? indent + text : row.guide, place: places[i] ?? "" }
  })
}

/**
 * Session details' state line: `Running · this window`, `Waiting on 2 subagents · …`, `Idle since 10-31 18:02 · …`,
 * `Unknown`. `where` is where it was found running. An Unknown's cause is the Technical line, never this one.
 */
export function stateSentence(p: Presence, where: string | null): string {
  const at = where ? ` · ${where}` : ""
  const since = p.finishedAt ? ` since ${stamp(p.finishedAt)}` : ""
  if (p.label === "Running") return `Running${p.cause === "retrying" ? " (retrying)" : ""}${at}`
  if (p.label === "Waiting") return `Waiting on ${p.subtreeBusy} subagent${p.subtreeBusy === 1 ? "" : "s"}${at}`
  if (p.label === "Idle") return `Idle${since}${at}`
  // NotHere is Idle in words, but placed nowhere: `where` would name a last recorded place, which proves no window shows it now.
  if (p.label === "NotHere") return `Idle${since}`
  return "Unknown"
}
