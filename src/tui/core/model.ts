/**
 * Host-neutral model: read results, job grouping, ordering by instant, the presence
 * table, identity and time formatting. No TUI import, no I/O.
 */

/** A source read. An empty list never stands in for a failure: failure is `ok: false`. */
export type Read<T> =
  | { ok: true; value: T; warnings: string[]; at: number; elapsedMs: number }
  | { ok: false; reason: string; at: number }

export const unavailable = (reason: string, at = Date.now()): Read<never> => ({ ok: false, reason, at })

export type JobSummary = {
  id: string
  path: string
  status: "open" | "closed"
  participantCount: number
  eventCount: number
  messageCount: number
  lastActivity: string
}

export type ArchivedJob = JobSummary & { source: "archive"; archive: string }

export type JobRow = {
  id: string
  badge: "open" | "closed" | "archived"
  source: "live" | "archive"
  /** Live job directory, or the archive file for an archived row. */
  location: string
  lastActivity: string
  participants: number
  messages: number
}

const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/

/** The instant a stored ISC timestamp names. Offsets differ, so lexical order is not time order. */
export function instant(ts: string): number {
  return TS.test(ts) ? Date.parse(ts) : Number.NaN
}

/** Latest first, then by id; an unreadable time sorts last rather than throwing. */
export function byActivity<T extends { lastActivity: string; id: string }>(a: T, b: T): number {
  const x = instant(a.lastActivity), y = instant(b.lastActivity)
  const d = (Number.isNaN(y) ? -Infinity : y) - (Number.isNaN(x) ? -Infinity : x)
  return d > 0 || d < 0 ? d : a.id.localeCompare(b.id)
}

/** ISC's machine queue family, `global/host-queue-<n>` (ISC queue.ts QUEUE_ID): in `/jobs`, never in the sidebar. */
export const isQueueJob = (id: string) => /^global\/host-queue-[1-9][0-9]*$/.test(id)

/**
 * Active = open live jobs. Archived = closed live jobs (badge `closed`) plus archives
 * (badge `archived`). A job with a validated live copy and an archive is listed once,
 * live; `status` only returns validated live rows.
 */
export function groupJobs(live: JobSummary[], archives: ArchivedJob[]): { active: JobRow[]; archived: JobRow[] } {
  const liveIds = new Set(live.map((job) => job.id))
  const row = (job: JobSummary, badge: JobRow["badge"], source: JobRow["source"], location: string): JobRow & { id: string } =>
    ({ id: job.id, badge, source, location, lastActivity: job.lastActivity, participants: job.participantCount, messages: job.messageCount })
  const active = live.filter((job) => job.status === "open").map((job) => row(job, "open", "live", job.path))
  const archived = [
    ...live.filter((job) => job.status === "closed").map((job) => row(job, "closed", "live", job.path)),
    ...archives.filter((job) => !liveIds.has(job.id)).map((job) => row(job, "archived", "archive", job.archive)),
  ]
  return { active: active.sort(byActivity), archived: archived.sort(byActivity) }
}

// ---------------------------------------------------------------------------
// Presence, in state words: Running, Waiting on N, Idle, Unknown. There is no legend:
// each sentence says what it means.
// ---------------------------------------------------------------------------

/** A session's current model selection, as OpenCode records it. */
export type ModelRef = { providerID: string; id: string; variant: string | null }

export type PresenceLabel = "Running" | "Waiting" | "Idle" | "NotHere" | "Unknown"

export type Presence = {
  label: PresenceLabel
  /** The state word: "Running", "Waiting on 2", "Idle", "Can't tell" (NotHere's word is Idle too). */
  text: string
  cause: string | null
  /** `idleSince`: completion evidence ("finished its last turn at"), not a recorded transition. */
  finishedAt: number | null
  subtreeBusy: number | null
}

const make = (label: PresenceLabel, text: string, cause: string | null, finishedAt: number | null, subtreeBusy: number | null): Presence =>
  ({ label, text, cause, finishedAt, subtreeBusy })

/** Unknown with a cause (the cause is Details' `Technical:` line); never shown as idle. */
export const unknownPresence = (cause: string): Presence => make("Unknown", "Unknown", cause, null, null)

// ---------------------------------------------------------------------------
// Identities. ISC's stored `agent@project:session` is shown exactly. Sessions read
// from OpenCode use the agent identity `agent:model@project:session`, the model omitted
// when unresolved, and nothing taken from titles.
// ---------------------------------------------------------------------------

/** ISC's reserved identity for the user's console posts, shown as `user`. */
export const USER = "user@human:user"

export const iscIdentity = (by: string): string => (by === USER ? "user" : by)

/**
 * A passing mention of a session, as OpenCode writes one everywhere (util/session-id.ts
 * formatSessionIdShort): its prefix, `…` and the last 8 characters, `ses_…ZG3RqDsk`, so it
 * matches the ID in OpenCode's own header and session tree.
 */
export function shortSession(id: string, tail = 8): string {
  if (!id) return ""
  const sep = id.indexOf("_"), head = sep >= 0 ? id.slice(0, sep + 1) : ""
  const rest = id.slice(head.length)
  return rest.length <= tail ? id : `${head}…${id.slice(-tail)}`
}

/** Terminal cells, as OpenCode measures text (Bun.stringWidth); string length only where Bun is absent. */
export const cells = (s: string): number => (typeof Bun !== "undefined" ? Bun.stringWidth(s) : s.length)

const graphemes = (s: string) => Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s), (g) => g.segment)

/** The first `n` cells of `s`, whole graphemes only. */
export function headCells(s: string, n: number): string {
  let out = "", w = 0
  for (const g of graphemes(s)) { const gw = cells(g); if (w + gw > n) break; out += g; w += gw }
  return out
}

/** `s` cut at its end to `n` cells with `…` (OpenCode's Locale.truncate, counted in cells and whole graphemes). */
export const cutEnd = (s: string, n: number): string => (cells(s) <= n ? s : n < 1 ? "" : `${headCells(s, n - 1)}…`)

/**
 * OpenCode's breadcrumb fitting, copied (util/session-id.ts fitBreadcrumb): with too little room, keep the
 * first segment and as many of the last as fit, behind ` > ... >`. Lengths are given in cells here.
 */
export function fitBreadcrumb(lengths: number[], available: number): { truncated: boolean; keep: number[] } {
  const count = lengths.length, separator = 3, truncatedSeparator = 8
  const all = lengths.map((_, index) => index)
  const full = lengths.reduce((sum, length) => sum + length, 0) + separator * Math.max(0, count - 1)
  if (full <= available || count <= 2) return { truncated: false, keep: all }
  for (let keepLast = count - 1; keepLast >= 1; keepLast -= 1) {
    const keep = [0, ...all.slice(count - keepLast)]
    const length = keep.reduce((sum, index) => sum + (lengths[index] ?? 0), 0) + truncatedSeparator + separator * (keepLast - 1)
    if (length <= available || keepLast === 1) return { truncated: true, keep }
  }
  return { truncated: true, keep: [0, count - 1] }
}

/** `agent@project:ses_…ZG3RqDsk` for ISC identities; `user` stays `user`. */
export function shortIdentity(by: string): string {
  if (by === USER) return "user"
  const i = by.lastIndexOf(":")
  return i < 0 ? by : `${by.slice(0, i + 1)}${shortSession(by.slice(i + 1))}`
}

/** Last path component of a session's directory. */
export function projectName(directory: string | null | undefined): string | null {
  if (!directory) return null
  const parts = directory.split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? null
}

/**
 * The agent identity `agent:model@project:session`: the model's `id`, left out when no
 * structured field gives it; a missing agent reads `agent unknown`, never guessed.
 * `short` shortens the session part (tree rows); details show it whole.
 */
export function agentUuid(input: { agent?: string | null; model?: ModelRef | null; project?: string | null; session: string; short?: boolean }): string {
  const agent = input.agent ? (input.model ? `${input.agent}:${input.model.id}` : input.agent) : "agent unknown"
  return `${agent}@${input.project ?? "project unknown"}:${input.short ? shortSession(input.session) : input.session}`
}

// ---------------------------------------------------------------------------
// Time: every time carries its date, `MM-DD HH:MM`; the job's first message
// `YYYY-MM-DD HH:MM`. No day divider. The clock follows the user's OpenCode `clock`
// setting as OpenCode reads it (app.tsx: the toggle, else tui.json, else the locale's):
// 24-hour `10-31 04:35`, or OpenCode's 12-hour `10-31 4:35 AM`.
// ---------------------------------------------------------------------------

export type ClockSetting = "12h" | "24h"
let clockSource: () => unknown = () => undefined
/** The adapter names where the setting lives; a reactive source makes times redraw when the user toggles it. */
export const setClockSource = (source: () => unknown) => { clockSource = source }

/** OpenCode's Locale.localeClock: the locale's own hour cycle. */
function localeClock(): ClockSetting {
  const cycle = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).resolvedOptions().hourCycle
  return cycle === "h23" || cycle === "h24" ? "24h" : "12h"
}

export function effectiveClock(): ClockSetting {
  const v = clockSource()
  return v === "12h" || v === "24h" ? v : localeClock()
}

const pad = (n: number) => String(n).padStart(2, "0")

/** The time of day: `04:35`, or OpenCode's 12-hour Locale.time, `4:35 AM`. */
function timeOfDay(ms: number): string {
  const d = new Date(ms)
  if (effectiveClock() === "24h") return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toLocaleTimeString(undefined, { timeStyle: "short", hourCycle: "h12" })
}

const toMs = (value: string | number) => (typeof value === "number" ? value : instant(value))

/** `10-30 19:36` (or `10-30 7:36 PM`). Status times use it too: a page can stay open past midnight. */
export function stamp(value: string | number): string {
  const ms = toMs(value)
  if (Number.isNaN(ms)) return `time unreadable (${String(value)})`
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${timeOfDay(ms)}`
}

/** `2026-10-27 15:38`: the job's first message, so the record says exactly when the job began. */
export function stampYear(value: string | number): string {
  const ms = toMs(value)
  if (Number.isNaN(ms)) return `time unreadable (${String(value)})`
  return `${new Date(ms).getFullYear()}-${stamp(ms)}`
}

// ---------------------------------------------------------------------------
// Channel rows.
// ---------------------------------------------------------------------------

export type IscEvent = {
  seq: number; kind: string; ts: string; by: string
  group?: string; tag?: string; subject?: string; body?: string; to?: string[]
  /** job_close's note and reopen's reason, shown on their channel markers. */
  note?: string; reason?: string
}

/** Messages loaded at a time; reaching the top loads this many earlier ones. */
export const CHANNEL_PAGE = 200
/** The most messages drawn at once; loading past it drops a page from the far end, as OpenCode's session view does (its 500). */
export const CHANNEL_MAX = 3 * CHANNEL_PAGE
export const FOLD_LINES = 20
/** A folded body shows at most this many characters, so one long paragraph folds too. */
export const FOLD_CHARS = 2_000

/** Job-history records the channel shows as one-line markers; joins and leaves stay in the roster. */
const MARKERS = new Set(["job_close", "reopen"])
export const isMarker = (e: IscEvent) => MARKERS.has(e.kind)

/**
 * A job's messages in sequence order, the most recent `limit` of them, with the close and
 * reopen markers that fall among them in their sequence position. `earlier` counts
 * messages only.
 */
export function channel(events: IscEvent[], limit = CHANNEL_PAGE): { shown: IscEvent[]; earlier: number; otherRecords: number } {
  const c = channelItems(events), w = windowed(c, { kind: "latest", count: limit })
  return { shown: w.shown, earlier: w.earlier, otherRecords: c.otherRecords }
}

/**
 * Which messages the job page draws, like OpenCode's session window (jumpToOldest,
 * loadNewer, jumpToLatest): `latest` follows the end with the newest `count` messages;
 * `range` is messages [start, end) by position, reached by First and left by scrolling
 * down to the end or by Latest. Never more than CHANNEL_MAX messages at once.
 */
export type ChannelWindow = { kind: "latest"; count: number } | { kind: "range"; start: number; end: number }
export const LATEST_WINDOW: ChannelWindow = { kind: "latest", count: CHANNEL_PAGE }

/** The channel's items (messages and markers, by sequence) and where each message sits among them. */
export type ChannelItems = { items: IscEvent[]; at: number[]; otherRecords: number }

export function channelItems(events: IscEvent[]): ChannelItems {
  const items = events.filter((e) => e.kind === "message" || isMarker(e)).sort((a, b) => a.seq - b.seq)
  const at: number[] = []
  items.forEach((e, i) => { if (e.kind === "message") at.push(i) })
  return { items, at, otherRecords: events.length - items.length }
}

/** A window as message positions: [start, end), `atEnd` when nothing after it is hidden. */
export function windowBounds(win: ChannelWindow, total: number): { start: number; end: number; atEnd: boolean } {
  if (win.kind === "latest") return { start: Math.max(0, total - win.count), end: total, atEnd: true }
  const end = Math.min(Math.max(win.end, 0), total), start = Math.min(Math.max(win.start, 0), end)
  return { start, end, atEnd: end >= total }
}

const settle = (start: number, end: number, total: number): ChannelWindow =>
  end >= total ? { kind: "latest", count: total - start } : { kind: "range", start, end }

/** First: the earliest page, or the same window when it already starts at message one. */
export function firstWindow(win: ChannelWindow, total: number): ChannelWindow {
  return windowBounds(win, total).start === 0 ? win : settle(0, Math.min(CHANNEL_PAGE, total), total)
}

/** Scrolled past the top: a page earlier, dropping from the end past CHANNEL_MAX. */
export function olderWindow(win: ChannelWindow, total: number): ChannelWindow {
  const b = windowBounds(win, total)
  if (b.start === 0) return win
  const start = Math.max(0, b.start - CHANNEL_PAGE)
  return settle(start, Math.min(b.end, start + CHANNEL_MAX), total)
}

/** Scrolled past the bottom of a window short of the end: a page later, dropping from the start past CHANNEL_MAX. */
export function newerWindow(win: ChannelWindow, total: number): ChannelWindow {
  const b = windowBounds(win, total)
  if (b.atEnd) return win
  const end = Math.min(total, b.end + CHANNEL_PAGE)
  return settle(Math.max(b.start, end - CHANNEL_MAX), end, total)
}

/** The drawn items of a window, with the hidden message counts before and after it. */
export function windowed(c: ChannelItems, win: ChannelWindow): { shown: IscEvent[]; earlier: number; later: number; atEnd: boolean } {
  const total = c.at.length, b = windowBounds(win, total)
  const from = b.start > 0 ? c.at[b.start]! : 0, to = b.end < total ? c.at[b.end]! : c.items.length
  return { shown: c.items.slice(from, to), earlier: b.start, later: total - b.end, atEnd: b.atEnd }
}

/** `── Closed by <id…> · 10-30 20:02 · "done" ──`; Reopened likewise, with its reason. */
export function markerLine(e: IscEvent): string {
  const what = e.kind === "reopen" ? "Reopened" : "Closed", why = e.kind === "reopen" ? e.reason : e.note
  return `── ${what} by ${shortIdentity(e.by)} · ${stamp(e.ts)}${why ? ` · "${why}"` : ""} ──`
}

/**
 * A message's first line, in parts: number, `MM-DD HH:MM` (the job's first message with
 * its year), the author's full identity, tag, group when not `main`, and the full
 * addressees, each one unit the view never breaks across lines: `→ a, b`.
 */
export function messageHeader(e: IscEvent, first = false): { seq: string; time: string; author: string; tag: string | null; group: string | null; to: string[] } {
  return {
    // No tag shows no tag; another group is said after the tag.
    seq: `#${e.seq}`, time: first ? stampYear(e.ts) : stamp(e.ts), author: iscIdentity(e.by), tag: e.tag || null,
    group: e.group && e.group !== "main" ? `· ${e.group} group` : null,
    to: (e.to ?? []).map((a, i, all) => `${i === 0 ? "→ " : ""}${iscIdentity(a)}${i < all.length - 1 ? "," : ""}`),
  }
}

/** A body folded to FOLD_LINES lines and FOLD_CHARS characters; `more` says what is hidden. */
export function foldBody(body: string, open: boolean): { text: string; more: string | null } {
  const lines = body.split(/\r?\n/)
  if (open || (lines.length <= FOLD_LINES && body.length <= FOLD_CHARS)) return { text: lines.join("\n"), more: null }
  let text = lines.slice(0, FOLD_LINES).join("\n")
  if (text.length > FOLD_CHARS) {
    const cut = text.lastIndexOf(" ", FOLD_CHARS)
    text = text.slice(0, cut > FOLD_CHARS * 0.8 ? cut : FOLD_CHARS)
  }
  const hiddenLines = lines.length - text.split("\n").length
  const hiddenChars = body.length - text.length
  const plural = (k: number, word: string) => `${k.toLocaleString("en-US")} more ${word}${k === 1 ? "" : "s"}`
  return { text, more: hiddenLines > 0 ? `Show ${plural(hiddenLines, "line")}` : `Show ${plural(hiddenChars, "character")}` }
}

/** The agent's name in an ISC identity, `Builder` of `Builder@project:ses_…`; `user` stays `user`. */
export const agentName = (identity: string): string => (identity === USER ? "user" : identity.slice(0, identity.indexOf("@") > 0 ? identity.indexOf("@") : undefined))

/**
 * A body split for display: each `@<identity>` of one of `known` becomes `@<agent name>`, marked
 * as a mention for its highlight. Display only: the stored body keeps the full identity. Longest identities first, so
 * one identity that begins another is not matched inside it.
 */
export function mentionParts(text: string, known: string[]): { text: string; mention: boolean }[] {
  const ids = [...new Set(known.filter((k) => k && k !== USER))].sort((a, b) => b.length - a.length)
  const out: { text: string; mention: boolean }[] = []
  let plain = "", i = 0
  while (i < text.length) {
    const at = text[i] === "@" ? ids.find((id) => text.startsWith(id, i + 1) && !/[A-Za-z0-9_]/.test(text[i + 1 + id.length] ?? "")) : undefined
    if (at) {
      if (plain) out.push({ text: plain, mention: false })
      out.push({ text: `@${agentName(at)}`, mention: true })
      plain = ""; i += 1 + at.length
    } else { plain += text[i]; i++ }
  }
  if (plain) out.push({ text: plain, mention: false })
  return out
}
