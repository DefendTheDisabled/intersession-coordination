/**
 * The words each screen shows, host-neutral so the tests check what a view renders and the adapter renders the
 * same. Say only what the user needs to decide or act, in plain words; Interlink's and ISC's own reasons go to a
 * session's Details as one muted `Technical:` line, nowhere else.
 */
import type { Archived, Participant, PlanChanged, PostResult, Queue, QueueClaim, WakeOutcome } from "./isc.ts"
import { editClaim } from "./isc.ts"
import { agentName, cells, cutEnd, groupJobs, headCells, instant, iscIdentity, isQueueJob, shortIdentity, stamp, type JobRow, type JobSummary, type Read } from "./model.ts"

/** Interlink's interrupt outcomes. */
export type InterruptOutcome = "refused" | "unknown" | "incomplete" | "not-running" | "stopped" | "active"

/**
 * A line a view draws. `parts`, when given, are its ` · ` phrases: a narrow page wraps between them, never inside
 * one, continuing under the line's own text at `indent`.
 */
export type Line = { tone: "heading" | "text" | "muted" | "warning" | "error"; text: string; parts?: string[]; indent?: number }

const muted = (text: string): Line => ({ tone: "muted", text })
const warn = (text: string): Line => ({ tone: "warning", text })
const n = (v: number) => v.toLocaleString("en-US")
/** `1 message`, `2 messages`: singular forms throughout. */
const count = (k: number, word: string) => `${n(k)} ${word}${k === 1 ? "" : "s"}`

/** Progress text, as OpenCode writes it: `Loading...`. */
export const LOADING = "Loading..."

/** A failed update keeps what is shown and says how old it is; retries stay silent. */
export const notUpdatedLine = (lastGood: number): Line => muted(`Not updated since ${stamp(lastGood)}`)

/** Details' one muted line for agents diagnosing a problem; null when there is nothing to say. */
export const technicalLine = (parts: (string | null | undefined)[]): Line | null => {
  const said = [...new Set(parts.filter((p): p is string => !!p && !!p.trim()))]
  return said.length ? muted(`Technical: ${said.join(" · ")}`) : null
}

// ---------------------------------------------------------------------------
// Sidebar and /jobs
// ---------------------------------------------------------------------------

/** The sidebar's line under its rows: why there are none to read, loading, empty, or how old the rows are after a failed update. */
export function sidebarNote(latest: Read<{ jobs: JobSummary[] }> | undefined, good: { at: number } | undefined, rows: number, noRoot?: string | null): Line | null {
  if (noRoot) return warn(noRoot)
  if (!latest) return muted(LOADING)
  if (!latest.ok) return good ? notUpdatedLine(good.at) : warn("Failed to load jobs")
  return rows === 0 ? muted("No open jobs") : null
}

export const sidebarTime = (job: JobRow) => stamp(job.lastActivity)

export type JobOption = { title: string; footer: string; titleWidth: number; category: "Active" | "Archived"; value: JobRow }

/** `3 participants`: the job page's word (`participants (3)`). */
export const participantsText = (k: number) => count(k, "participant")

/**
 * `/jobs` rows under two headings: Active by latest activity, then Archived. Every footer has the same slots,
 * `participants · messages · time`; a closed live job and the queue's job say so first (the Archived heading says
 * the rest).
 */
export function jobOptions(live: JobSummary[], archived: Archived["jobs"], row = JOBS_ROW): JobOption[] {
  const g = groupJobs(live, archived)
  const fit = (r: JobRow, badge: string | null) => fitJobRow(r.id, badge, [participantsText(r.participants), count(r.messages, "message"), stamp(r.lastActivity)], row)
  const queue = (r: JobRow) => (isQueueJob(r.id) ? "machine queue" : null)
  return [
    ...g.active.map((r): JobOption => ({ title: r.id, category: "Active", value: r, ...fit(r, queue(r)) })),
    ...g.archived.map((r): JobOption => ({ title: r.id, category: "Archived", value: r, ...fit(r, r.badge === "closed" ? "closed" : queue(r)) })),
  ]
}

/** `/jobs`' row: OpenCode's large dialog (88 cells, ui/dialog.tsx:30) less a DialogSelect row's chrome (12, util/dialog-width.ts). */
export const JOBS_ROW = 88 - 12

/**
 * A `/jobs` row's footer and title width, in OpenCode's own budget for a title beside its footer
 * (dialogSelectTitleWidth: name and label within the row less its chrome), which keeps the dialog's gap between
 * them. When they would meet, the label gives way first: whole phrases from its end (time, messages, participants;
 * the badge stays), then the label is cut, and only then the name, which the dialog cuts at `titleWidth`.
 */
export function fitJobRow(title: string, badge: string | null, rest: string[], row = JOBS_ROW): { footer: string; titleWidth: number } {
  const free = row - cells(title), parts = [...(badge ? [badge] : []), ...rest]
  let footer = parts.join(" · ")
  while (cells(footer) > free && parts.length > 1) { parts.pop(); footer = parts.join(" · ") }
  if (cells(footer) > free) footer = cutEnd(footer, Math.max(8, free))
  return { footer, titleWidth: Math.max(1, row - cells(footer)) }
}

/** The sidebar's jobs: open ones, latest first, without the machine queue. */
export const sidebarJobs = (live: JobSummary[], count = 5): JobRow[] => groupJobs(live.filter((j) => !isQueueJob(j.id)), []).active.slice(0, count)

/** The machine queue's page has this line where the message box would be: ISC refuses a user post there. */
export const QUEUE_PAGE_LINE = "Machine queue · read only"

/** The job an ISC archive path holds (`<root>/<project>/_archive/<job>.tar.gz`, isc core/paths.ts archivePathOf). */
export function archiveJob(path: string): string {
  const m = /([^\\/]+)[\\/]_archive[\\/]([^\\/]+)\.tar\.gz$/.exec(path)
  return m ? `${m[1]}/${m[2]}` : path.split(/[\\/]/).pop() ?? path
}

/** `/jobs`' Problems: failed reads, which never stand in as an empty list. `arch` is the archive list shown. */
export function jobsNotices(live: Read<unknown> | undefined, arch: Read<Archived> | undefined, archUpdate?: Extract<Read<unknown>, { ok: false }>): Line[] {
  const out: Line[] = []
  if (live && !live.ok) out.push(warn("Failed to load jobs"))
  if (arch && !arch.ok) out.push(warn("Failed to load archived jobs"))
  if (archUpdate && arch?.ok) out.push(warn(`Archived jobs not updated since ${stamp(arch.at)}`))
  for (const u of arch?.ok ? arch.value.unreadable : []) out.push(warn(`Failed to load archived job ${archiveJob(u.archive)}`))
  return out
}

// ---------------------------------------------------------------------------
// Job page, plan page, participants page
// ---------------------------------------------------------------------------

/**
 * When the plan last changed: the latest change time known, the recorded edit's or the file's, or null. No
 * author, no `again`, and no archive listing text.
 */
export function planChangedAt(changed: PlanChanged): number | null {
  if (changed === null || changed === "unreadable") return null
  const times = [changed.edit?.ts, changed.file && changed.file !== "unreadable" && changed.file.format === "iso" ? changed.file.ts : undefined]
    .map((t) => (t ? instant(t) : NaN)).filter((t) => !Number.isNaN(t))
  return times.length ? Math.max(...times) : null
}

/** `changed 10-31 07:12`, or null. */
export const planLine = (changed: PlanChanged): string | null => { const at = planChangedAt(changed); return at === null ? null : `changed ${stamp(at)}` }

/** `Being edited by <id…> since 10-30 19:20` while an agent holds the plan's edit claim. */
export function claimLine(plan: string): string | null {
  const c = editClaim(plan)
  return c ? `Being edited by ${shortIdentity(c.editor)} since ${stamp(c.since)}` : null
}

/** Read-only jobs replace the message box with one line; the queue's job has its own (QUEUE_PAGE_LINE). */
export function readOnlyLine(source: "live" | "archive", status: "open" | "closed"): string | null {
  if (source === "archive") return "Archived · read only"
  return status === "closed" ? "Closed · read only" : null
}

/**
 * The participants table: `participant · last wrote`, latest first; no groups column. In `width` cells: one line a
 * participant while every row fits; otherwise each participant wraps, never clipped: its identity on its own lines,
 * its last write under it, indented two. A row holds its lines joined by `\n`.
 */
export function participantTable(ps: Participant[], width = Infinity): { header: string; rows: string[]; ids: string[] } {
  const sorted = [...ps].sort((a, b) => (instant(b.lastRecordTs ?? "") || 0) - (instant(a.lastRecordTs ?? "") || 0) || a.by.localeCompare(b.by))
  const cols = sorted.map((p) => [iscIdentity(p.by), p.lastRecordTs ? stamp(p.lastRecordTs) : "—"] as const)
  const w0 = Math.max(cells("participant"), ...cols.map((c) => cells(c[0])))
  const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - cells(s)))
  const row = (c: readonly [string, string]) => `${pad(c[0], w0)}   ${c[1]}`
  const header = row(["participant", "last wrote"]), rows = cols.map(row)
  const ids = sorted.map((p) => p.by) // each row's participant, for its Participant Actions
  if (Math.max(...[header, ...rows].map(cells)) <= width) return { header, rows, ids }
  const stacked = (c: readonly [string, string]) => [...breakIdentity(c[0], width), `  ${c[1]}`].join("\n")
  return { header: ["participant", "  last wrote"].join("\n"), rows: cols.map(stacked), ids }
}

/** An identity in lines of at most `width` cells: whole when it fits, else broken before its `@` or `:`, by cells only inside a part still wider. */
function breakIdentity(id: string, width: number): string[] {
  if (cells(id) <= width) return [id]
  const lines: string[] = []
  for (const part of id.match(/[@:]?[^@:]+/g) ?? [id]) {
    const last = lines.length - 1
    if (last >= 0 && cells(lines[last]! + part) <= width) { lines[last] += part; continue }
    for (let rest = part; rest; ) {
      const piece = headCells(rest, Math.max(1, width)) || [...rest][0]!
      lines.push(piece); rest = rest.slice(piece.length)
    }
  }
  return lines
}

// ---------------------------------------------------------------------------
// Message box: OpenCode's toasts for what went wrong; nothing for what went right.
// ---------------------------------------------------------------------------

/** ISC's body limit; the counter appears past 7,500 characters. */
export const BODY_LIMIT = 8_000, COUNTER_FROM = 7_500

export const counterLine = (length: number): Line | null =>
  length > COUNTER_FROM ? (length > BODY_LIMIT ? warn(`${n(length)} / ${n(BODY_LIMIT)} · too long`) : muted(`${n(length)} / ${n(BODY_LIMIT)}`)) : null

export type Toast = { variant: "error" | "warning"; message: string }

/** `Not sent: …` for the refusals the user can act on; any other refusal is plain `Not sent` (its reason is the lower layer's). */
export function notSentText(reason: string): string {
  if (/too long|NUL|exceeds/i.test(reason)) return "Not sent: message too long"
  if (/addressees must be up to|more than \d+ (addressees|mentions)/i.test(reason)) return "Not sent: more than 16 mentions"
  if (/is closed/i.test(reason)) return "Not sent: job is closed"
  return "Not sent"
}

/**
 * What a send shows: a toast when the post was refused or unconfirmed; after a confirmed post, one line each, by agent
 * name, for the wakes that failed, the running members that were not woken (left to their ISC notice, or, with notices
 * off in this home's settings, to their next read of the job), and the wakes not confirmed; and for sessions woken
 * whose unarchiving ISC could not confirm. Nothing for what went right.
 */
export function postToasts(r: PostResult): Toast[] {
  if (r.kind === "not-sent") return [{ variant: "error", message: notSentText(r.reason) }]
  if (r.kind === "unknown") return [{ variant: "warning", message: "Not confirmed: check the job before resending" }]
  const missed = r.wakes.filter((w) => !w.reached)
  const archived = r.wakes.filter((w) => w.reached && w.unarchive === "unconfirmed")
  const failed = missed.filter((w) => /(?:^|; )(?:not delivered|wake failed)\b/.test(w.text))
  const noticed = missed.filter((w) => w.notice === "on"), untold = missed.filter((w) => w.notice === "off")
  const unknown = missed.filter((w) => !failed.includes(w) && w.notice === undefined)
  const names = (ws: WakeOutcome[]) => [...new Set(ws.map((w) => agentName(w.by)))].join(", ")
  return [
    ...(failed.length ? [{ variant: "warning" as const, message: `Failed to wake ${names(failed)}` }] : []),
    ...(untold.length ? [{ variant: "warning" as const, message: `Not woken: ${names(untold)} (running; ISC notices are off in this home's settings)` }] : []),
    ...(noticed.length ? [{ variant: "warning" as const, message: `Not woken: ${names(noticed)} (running; left to its ISC notice)` }] : []),
    ...(unknown.length ? [{ variant: "warning" as const, message: `Wake not confirmed: ${names(unknown)}` }] : []),
    ...(archived.length ? [{ variant: "warning" as const, message: `Woke ${names(archived)}, but could not confirm unarchiving` }] : []),
  ]
}

/**
 * OpenCode shows one toast at a time (a new one replaces the last), so a send's toasts become one: a line each, in
 * order. Error if any is an error.
 */
export function oneToast(ts: Toast[]): (Toast & { duration: number }) | null {
  if (!ts.length) return null
  return { variant: ts.some((t) => t.variant === "error") ? "error" : "warning", message: ts.map((t) => t.message).join("\n"), duration: Math.min(15_000, 6_000 + 3_000 * (ts.length - 1)) }
}

/** The 200-message window's "new below" line, when the user has scrolled up. */
export const newBelowLine = (k: number) => `↓ ${count(k, "new message")}`

// ---------------------------------------------------------------------------
// Open sessions
// ---------------------------------------------------------------------------

const ordinal = (i: number) => `${i}${i % 100 >= 11 && i % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][i % 10] ?? "th"}`

/** One machine-queue claim in plain words, as its phrases (ISC's recorded facts; no estimate is invented). */
function claimParts(c: QueueClaim, i: number): string[] {
  const position = i === 0 ? (c.startedAt ? "In use" : "Its turn") : `${ordinal(i + 1)} in line`
  const since = i === 0 && c.startedAt ? [`since ${stamp(c.startedAt)}`] : []
  const work = Number.isInteger(c.eta) && c.eta > 0 ? [`needs ~${c.eta} min`] : []
  return [position, shortIdentity(c.by), c.class, ...since, ...work]
}

/** The machine queue under Open sessions. `good` is the last successful read, for a failed update's age. */
export function queueLines(r: Read<Queue> | undefined, good?: Extract<Read<Queue>, { ok: true }>): Line[] {
  if (!r) return [muted(`Machine queue · ${LOADING.toLowerCase()}`)]
  if (!r.ok) return [good ? muted(`Machine queue · not updated since ${stamp(good.at)}`) : warn("Machine queue · failed to load")]
  const q = r.value
  // A forced or started-host-exit release leaves its load possibly running, with or without claims left.
  const w = (q.open ? q.warning : null) as { claim?: { seq?: unknown; by?: unknown }; release?: { reason?: unknown; ts?: unknown } } | null
  const released = w && typeof w === "object" && w.claim && w.release
    ? [warn(`${shortIdentity(String(w.claim.by))} left the queue ${stamp(String(w.release.ts))} · its work may still be running`)] : []
  if (!q.open || q.claims.length === 0) return [muted("Machine queue · empty"), ...released]
  return [{ tone: "heading", text: "Machine queue" }, ...q.claims.map((c, i): Line => { const parts = claimParts(c, i); return { tone: "text", text: `  ${parts.join(" · ")}`, parts, indent: 2 } }), ...released]
}

// ---------------------------------------------------------------------------
// Interrupting a session
// ---------------------------------------------------------------------------

/** The one toast after an interrupt, by Interlink's outcome: what can be seen afterwards, never why. */
export const INTERRUPT_TOAST: Record<InterruptOutcome, { message: string; variant: "success" | "info" | "warning" | "error" }> = {
  stopped: { message: "Stopped", variant: "success" },
  "not-running": { message: "Wasn't running", variant: "info" },
  active: { message: "Still running", variant: "warning" },
  incomplete: { message: "Interrupt incomplete. Try again.", variant: "warning" },
  unknown: { message: "Not yet confirmed", variant: "warning" },
  refused: { message: "Failed to interrupt", variant: "error" },
}

/** The confirmation, asked only when Open sessions shows subagents under the row. */
export const interruptConfirm = (agent: string | null) => ({ title: `Interrupt ${agent ?? "this session"}?`, message: "This may also interrupt its running subagents." })

// ---------------------------------------------------------------------------
// Stopping a server
// ---------------------------------------------------------------------------

/** Confirm 1's one line, from the sessions Open sessions shows running on that server. */
export const stopConfirmOne = (running: number): string =>
  running === 0 ? "Nothing is running on it." : running === 1 ? "1 running session will be interrupted." : `${n(running)} running sessions will be interrupted.`

/**
 * What the user accepts with any Stop server confirmation, the first and every acceptance pass: retirement shuts the
 * service's terminals down before its last check of what is in use, and work admitted after that check meets the
 * graceful stop.
 */
export const STOP_WARNING = [
  "Its terminals are shut down first. They may close even if the stop then does not finish, and their shutdown may not be confirmed.",
  "Work that starts on it from now on may be interrupted or left pending.",
] as const
/** A Stop server confirmation's message: its own sentences, then the two warning lines. */
export const stopMessage = (text: string) => [text, ...STOP_WARNING].join("\n")

/** "Not stopped" only for the decoder's pre-effect classes; anything else unconfirmed says so. */
export const STOP_NOT_STOPPED = "Not stopped", STOP_UNCONFIRMED = "Stop not confirmed"
/** Details' line for an unconfirmed stop: the receipt's refusal and what it said, field by field; an absent field is unknown. */
export function stopUnconfirmedLine(u: { reason: string; stoppingKept: boolean | null; ptyShutdownUnconfirmed: boolean | null }): string {
  const kept = u.stoppingKept === null ? "unknown" : u.stoppingKept ? "yes" : "no"
  const pty = u.ptyShutdownUnconfirmed === null ? "unknown" : u.ptyShutdownUnconfirmed ? "not confirmed" : "confirmed"
  return `${STOP_UNCONFIRMED}: ${u.reason} · kept stopping: ${kept} · terminal shutdown: ${pty}`
}

/**
 * Confirm 2's sentences, counting what is in use: watch windows, other windows, running sessions (Interlink's active
 * sessions and its sessions' work turns, once each), then anything else.
 */
export function stopConfirmTwo(items: { dependencies: { kind: string; sessionId: string | null }[]; active: { sessionId: string }[]; incomplete: unknown[] }): string {
  const kind = (k: string) => items.dependencies.filter((d) => d.kind === k).length
  const watches = kind("managed-watch"), windows = kind("visible-client"), holds = kind("lifecycle-hold")
  const sessions = new Set([...items.active.map((a) => a.sessionId), ...items.dependencies.filter((d) => d.kind === "work-turn").map((d) => d.sessionId ?? "?")]).size
  const other = items.dependencies.filter((d) => !["managed-watch", "visible-client", "lifecycle-hold", "work-turn"].includes(d.kind)).length
  return [
    ...(watches ? [watches === 1 ? "A watch window is open on it." : `${n(watches)} watch windows are open on it.`] : []),
    ...(windows ? [windows === 1 ? "A window is open on it." : `${n(windows)} windows are open on it.`] : []),
    ...(sessions ? [sessions === 1 ? "1 session is running on it." : `${n(sessions)} sessions are running on it.`] : []),
    ...(holds + other ? [holds + other === 1 ? "Another action is in progress on it." : `${n(holds + other)} other actions are in progress on it.`] : []),
    ...(items.incomplete.length ? ["Some sessions on it could not be checked."] : []),
  ].join(" ") // ordinary sentences: one space
}

/** Go to its window (CP-int-022 §3.4, §3.6): the item, its results and the Details lines. Never "switched": `delivered` means queued for that window. */
export const GO_ITEM = "Go to its window"
export const goSent = (label: string) => `Sent to the ${label} window`
export const goNoAnswer = (label: string) => `Sent to the ${label} window, no answer yet`
export const GO_UNKNOWN_SESSION = "That session no longer exists"
/** The answers that did not deliver, and the two checks at activation. Each is shown with the choices to open the session here or in a new window. */
export const GO_LINE: Record<"gone" | "none" | "cannot" | "not-on-this-device" | "refused" | "failed" | "moved" | "unavailable", string> = {
  gone: "That window has closed, or could not be reached",
  none: "That window has closed, or could not be reached",
  cannot: "That window does not take Bring sessions forward",
  "not-on-this-device": "That window is not connected from this PC",
  refused: "OpenCode did not accept the request from this window",
  failed: "Could not tell whether that window was asked",
  moved: "That window no longer shows this session",
  unavailable: "That window is no longer available for Go to its window",
}
export type GoOutcome = { kind: "toast"; variant: "info" | "error"; text: string } | { kind: "line"; text: string }
/** What one answer shows: a toast for `delivered` and `session-unknown`, else the result line with its choices. Nothing opens by itself. */
export function goOutcome(answer: { result: string; label?: string }, label: string): GoOutcome {
  if (answer.result === "delivered") return { kind: "toast", variant: "info", text: goSent(answer.label || label) }
  if (answer.result === "session-unknown") return { kind: "toast", variant: "error", text: GO_UNKNOWN_SESSION }
  if (answer.result === "deadline") return { kind: "line", text: goNoAnswer(label) }
  return { kind: "line", text: GO_LINE[answer.result as keyof typeof GO_LINE] ?? GO_LINE.failed }
}
/** Details: how one other window holds the session. */
export function goHoldLine(how: 0 | 1 | 2, label: string, viewer: boolean): string {
  const where = `the ${label} window`, tail = viewer ? " (watch window)" : ""
  return `${how === 0 ? `Shown in ${where}` : how === 1 ? `Its root is shown in ${where}` : `In the tabs of ${where}`}${tail}`
}
export const GO_WHY = { off: "Bring sessions forward is off in this window.", notTaking: "The window that holds it does not take Bring sessions forward.", notLocal: "That window is not connected from this PC." } as const
export const goFailureLine = (f: { at: number; request: string; text: string }) => `Last Go to its window: ${f.text} (${stamp(f.at)}, ${f.request})`
