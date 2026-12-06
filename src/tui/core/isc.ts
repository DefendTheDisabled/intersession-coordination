/**
 * ISC reader: one function per read, each through an identity-free template.
 * The console never interprets ISC's log; `view --json` returns the records replay
 * accepted. Shape checks are minimal: enough that a malformed or
 * foreign document is reported, not drawn.
 */
import type { ReadRequest, RunResult } from "./run.ts"
import { unavailable, type ArchivedJob, type IscEvent, type JobSummary, type Read } from "./model.ts"

/** `onStdout` receives the output so far as it arrives (the user's post reads `wrote seq` before its wakes finish). */
/**
 * `expect` names where the request came from: `rev`, the binding revision, and `root`, the ISC root's epoch (it
 * changes whenever the bound root does). Under another one, the request is refused with nothing started.
 */
export type Expect = { rev?: number | null; root?: number }
export type Runner = (request: ReadRequest, signal?: AbortSignal, onStdout?: (soFar: string) => void, expect?: Expect) => Promise<RunResult>

export type Participant = { by: string; sessionId: string; groups: string[]; lastRecordTs?: string }

/** A plan file time: an ISO instant from the live file, or an archive listing's text, kept as listed (no year or zone guessed). */
export type PlanFileTime = { format: "iso"; ts: string } | { format: "tar-listing"; text: string }

/**
 * ISC's `planChanged`: the last recorded completed plan edit, and a file time ISC
 * attaches when it is later (or an archive listing, whose order is unknown). A part
 * that cannot be decoded is "unreadable", never dropped or guessed.
 */
export type PlanChanged = null | "unreadable" | { edit: { ts: string; by: string; seq: number } | null; file: PlanFileTime | "unreadable" | null }

export type JobView = {
  source: "live" | "archive"
  archive?: string
  job: JobSummary
  participants: Participant[]
  plan: string
  /** Null when ISC gives none (null or absent). */
  planChanged: PlanChanged
  events: IscEvent[]
}

/** ISC's timestamp form (model.ts RE_TS): local time with milliseconds and offset, or Z. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const isoTs = (v: unknown): v is string => typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v))

function fileTime(v: unknown): PlanFileTime | "unreadable" {
  if (!obj(v) || v.source !== "file") return "unreadable"
  if (v.format === "iso" && isoTs(v.ts)) return { format: "iso", ts: v.ts }
  if (v.format === "tar-listing" && str(v.ts) && v.ts.trim() && v.ts.length <= 64 && !/[\r\n]/.test(v.ts)) return { format: "tar-listing", text: v.ts.trim() }
  return "unreadable"
}

/**
 * Decodes ISC's `planChanged` as `view --json` writes it: `{source:"file", ts, format}`
 * or `{source:"edit", ts, by, seq, fileTime?}`, or null. Absent is null.
 */
export function planChanges(v: unknown): PlanChanged {
  if (v === undefined || v === null) return null
  if (!obj(v)) return "unreadable"
  if (v.source === "file") { const file = fileTime(v); return file === "unreadable" ? "unreadable" : { edit: null, file } }
  if (v.source !== "edit" || !isoTs(v.ts) || !str(v.by) || !v.by.trim() || !(Number.isSafeInteger(v.seq) && (v.seq as number) > 0)) return "unreadable"
  return { edit: { ts: v.ts, by: v.by, seq: v.seq as number }, file: v.fileTime === undefined || v.fileTime === null ? null : fileTime(v.fileTime) }
}

export type QueueClaim = {
  claim: number; claimRef?: string; by: string; director: string | null; class: string; eta: number; note: string
  state: string; waiting: string; process: string; pending: string | null; startedAt: string | null
}

export type Queue = { open: true; job: string; claims: QueueClaim[]; warning: unknown } | { open: false; reason: string }

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): v is string => typeof v === "string"
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

/** ISC's six exit symbols and codes (src/core/errors.ts). */
export const EXIT_CODE: Record<string, number> = { INTERNAL: 1, USAGE: 2, NOT_FOUND: 3, LOCKED: 4, VALIDATION: 5 }

/**
 * ISC's error line, when stderr ends with one: the JSON object under `--json`, or
 * `isc: <SYMBOL>: <message>` otherwise (isc.ts top level; `write` has no --json).
 */
export function iscError(stderr: string): { code: string; message: string } | null {
  const last = stderr.trim().split(/\r?\n/).at(-1) ?? ""
  const text = /^isc: (INTERNAL|USAGE|NOT_FOUND|LOCKED|VALIDATION): (.*)$/.exec(last)
  if (text) return { code: text[1]!, message: text[2]! }
  if (!last.startsWith("{")) return null
  try {
    const parsed = JSON.parse(last)
    return obj(parsed) && obj(parsed.error) && str(parsed.error.code) && str(parsed.error.message)
      ? { code: parsed.error.code, message: parsed.error.message } : null
  } catch { return null }
}

/** Warning lines a successful read printed; ISC's error object is never one. */
export function warnings(stderr: string): string[] {
  return stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !iscError(line))
}

function failure(result: RunResult): string {
  const error = iscError(result.stderr)
  if (error) return `${error.code}: ${error.message}`
  const tail = result.stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300)
  return [result.error ?? "failed", tail].filter(Boolean).join(" — ")
}

/** Runs one read and checks its document; `check` returns the value or a reason. */
export async function read<T>(runner: Runner, request: ReadRequest, check: (doc: unknown) => T | string, signal?: AbortSignal,
  onError?: (result: RunResult) => Read<T> | null): Promise<Read<T>> {
  const at = Date.now()
  const result = await runner(request, signal)
  if (!result.ok) return onError?.(result) ?? unavailable(failure(result), at)
  let doc: unknown
  try { doc = JSON.parse(result.stdout) } catch { return unavailable(`malformed output: not JSON (${result.stdout.length} bytes)`, at) }
  const value = check(doc)
  if (typeof value === "string") return unavailable(`malformed output: ${value}`, at)
  return { ok: true, value, warnings: warnings(result.stderr), at, elapsedMs: result.elapsedMs }
}

function jobSummary(v: unknown): JobSummary | string {
  if (!obj(v)) return "job is not an object"
  if (!str(v.id) || !str(v.path) || (v.status !== "open" && v.status !== "closed") || !str(v.lastActivity)) return "job lacks id, path, status or lastActivity"
  if (!num(v.participantCount) || !num(v.eventCount) || !num(v.messageCount)) return "job lacks its counts"
  return { id: v.id, path: v.path, status: v.status, participantCount: v.participantCount, eventCount: v.eventCount, messageCount: v.messageCount, lastActivity: v.lastActivity }
}

function jobs(list: unknown): JobSummary[] | string {
  if (!Array.isArray(list)) return "jobs is not a list"
  const out: JobSummary[] = []
  for (const item of list) { const job = jobSummary(item); if (typeof job === "string") return job; out.push(job) }
  return out
}

export function readJobs(runner: Runner, signal?: AbortSignal): Promise<Read<{ root: string; jobs: JobSummary[] }>> {
  return read(runner, { tool: "isc", op: "status" }, (doc) => {
    if (!obj(doc) || doc.command !== "status" || doc.scope !== "root" || !str(doc.root)) return "not a root status document"
    const list = jobs(doc.jobs)
    return typeof list === "string" ? list : { root: doc.root, jobs: list }
  }, signal)
}

export type Archived = { jobs: ArchivedJob[]; unreadable: Array<{ archive: string; reason: string }> }

export function readArchived(runner: Runner, signal?: AbortSignal): Promise<Read<Archived>> {
  return read(runner, { tool: "isc", op: "status-archived" }, (doc) => {
    if (!obj(doc) || doc.command !== "status" || !Array.isArray(doc.jobs)) return "not an archived status document"
    const out: ArchivedJob[] = []
    for (const item of doc.jobs) {
      const job = jobSummary(item)
      if (typeof job === "string") return job
      const archive = obj(item) ? item.archive : undefined
      if (!obj(item) || item.source !== "archive" || !str(archive)) return "archived job lacks source 'archive' or its archive path"
      out.push({ ...job, source: "archive", archive })
    }
    const unreadable = Array.isArray(doc.unreadable)
      ? doc.unreadable.filter(obj).map((u) => ({ archive: String(u.archive), reason: String(u.reason) })) : []
    return { jobs: out, unreadable }
  }, signal)
}

function event(v: unknown): IscEvent | string {
  if (!obj(v) || !num(v.seq) || !str(v.kind) || !str(v.ts) || !str(v.by)) return "event lacks seq, kind, ts or by"
  const e: IscEvent = { seq: v.seq, kind: v.kind, ts: v.ts, by: v.by }
  if (str(v.group)) e.group = v.group
  if (str(v.tag)) e.tag = v.tag
  if (str(v.subject)) e.subject = v.subject
  if (str(v.body)) e.body = v.body
  if (Array.isArray(v.to) && v.to.every(str)) e.to = v.to
  if (str(v.note)) e.note = v.note // job_close
  if (str(v.reason)) e.reason = v.reason // reopen
  return e
}

export function readView(runner: Runner, job: string, archive: boolean, signal?: AbortSignal): Promise<Read<JobView>> {
  return read(runner, { tool: "isc", op: "view", job, ...(archive ? { archive: true } : {}) }, (doc) => {
    if (!obj(doc) || doc.command !== "view" || (doc.source !== "live" && doc.source !== "archive")) return "not a view document"
    if (archive !== (doc.source === "archive")) return `asked for ${archive ? "an archive" : "a live job"}, got source '${doc.source}'`
    const summary = jobSummary(doc.job)
    if (typeof summary === "string") return summary
    if (!str(doc.plan) || !Array.isArray(doc.participants) || !Array.isArray(doc.events)) return "view lacks plan, participants or events"
    const participants: Participant[] = []
    for (const p of doc.participants) {
      if (!obj(p) || !str(p.by) || !str(p.sessionId) || !Array.isArray(p.groups)) return "participant lacks by, sessionId or groups"
      participants.push({ by: p.by, sessionId: p.sessionId, groups: p.groups.map(String), ...(str(p.lastRecordTs) ? { lastRecordTs: p.lastRecordTs } : {}) })
    }
    const events: IscEvent[] = []
    for (const item of doc.events) { const e = event(item); if (typeof e === "string") return e; events.push(e) }
    return { source: doc.source, ...(str(doc.archive) ? { archive: doc.archive } : {}), job: summary, participants, plan: doc.plan, planChanged: planChanges(doc.planChanged), events }
  }, signal)
}

/**
 * The user's post's outcome. `not-sent`: ISC refused before writing (its USAGE, NOT_FOUND,
 * LOCKED or VALIDATION, or the console's own refusal); `unknown`: it may have been
 * written (timeout, ISC's INTERNAL, an unreadable failure). Never retried.
 * `sent` once ISC printed `wrote seq`, whatever happened after: the wakes run after the
 * lock is released, and each reports on its own.
 */
export type PostResult =
  | { kind: "sent"; seq: number; recipients: number | null; wakes: WakeOutcome[] }
  | { kind: "not-sent"; reason: string }
  | { kind: "unknown"; reason: string }

/**
 * One woken addressee's report: `reached` only when ISC delivered a pointer (or found it waiting on subagents). A running member
 * ISC sent no pointer is not reached: `notice` says whether this home's notices tell it (`on`) or nothing does until it reads the job (`off`).
 * No report at all is `wake result unknown`. `unarchive: "unconfirmed"` marks a report that ends by saying ISC could not
 * confirm bringing the session back from the archive before its turn pointer; it does not change `reached`.
 */
export type WakeOutcome = { by: string; reached: boolean; text: string; notice?: "on" | "off"; unarchive?: "unconfirmed" }

const REFUSED = new Set(["USAGE", "NOT_FOUND", "LOCKED", "VALIDATION"])
const WROTE = /^wrote seq (\d+)/m
/** ISC's advice to an agent. It omits it for a user's post (src/core/reach.ts); kept off the console's words if it ever appears. */
const ESCALATION = /; if this blocks you, (?:prompt it another way, or )?tell the user \(--tag USER\)$/
/** ISC puts a running addressee's activity first (`<activity>; not delivered: …`, src/core/reach.ts), so the outcome may follow a `; `. */
const NOT_REACHED = /(^|; )(not delivered|admission unknown|wake failed)\b/
/** The reached forms ISC prints (src/core/reach.ts). Anything else is not counted as reached. */
const REACHED = /(^|; )(pointer admitted with running root|pointer admitted to root|pointer stored with)\b/
/** A running member ISC sent no pointer, told by its notice or, with notices off in this home, by nothing until it reads the job. */
const NO_POINTER = /(^|; )no pointer sent: (left to its ISC notice|notices are off)\b/
/** The ending ISC adds when its request to unarchive the session before a turn pointer got an error or no answer (src/core/reach.ts). */
const UNARCHIVE_UNCONFIRMED = /(^|; )ISC could not confirm unarchiving\b/

/**
 * The wake report lines: after `wrote seq`, the unread count and the addressee lines,
 * one `<identity>: <outcome>` per woken addressee. An addressee line
 * (`in job; last ISC record …` or `left at …; last ISC record …`) is not a report.
 * A woken addressee with no report (the child was killed or timed out) is
 * `wake result unknown`, never retried.
 */
export function wakeOutcomes(stdout: string, woken: string[]): WakeOutcome[] {
  // Only complete lines: a child stopped mid-line leaves a fragment that is no report.
  const lines = stdout.split(/\r?\n/).slice(0, -1)
  return woken.map((by) => {
    const own = lines.filter((l) => l.startsWith(`${by}: `)).map((l) => l.slice(by.length + 2)).filter((l) => !/; last ISC record \d\d:\d\d; /.test(l))
    const text = own.at(-1)?.replace(ESCALATION, "")
    if (text === undefined) return { by, reached: false, text: "wake result unknown" }
    const unarchive = UNARCHIVE_UNCONFIRMED.test(text) ? { unarchive: "unconfirmed" as const } : {}
    if (NOT_REACHED.test(text)) return { by, reached: false, text, ...unarchive }
    const none = NO_POINTER.exec(text)
    if (none) return { by, reached: false, text, notice: none[2] === "notices are off" ? "off" : "on" }
    return REACHED.test(text) ? { by, reached: true, text, ...unarchive } : { by, reached: false, text: `wake result unknown: ${text}` }
  })
}

/** The post is confirmed by `wrote seq` within this; a wake's reports may take longer. */
export const POST_CONFIRM_MS = 15_000

export async function postAsUser(runner: Runner, job: string, body: string, to: string[],
  options: { wake?: string[]; signal?: AbortSignal; onSent?: (seq: number) => void; confirmMs?: number; expect?: Expect } = {}): Promise<PostResult> {
  const wake = options.wake ?? []
  let announced = false
  // No `wrote seq` in time: stop the child; whether it wrote is then unknown (the box keeps the text).
  const unconfirmed = new AbortController()
  const timer = setTimeout(() => { if (!announced) unconfirmed.abort() }, options.confirmMs ?? POST_CONFIRM_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, unconfirmed.signal]) : unconfirmed.signal
  const result = await runner({ tool: "isc", op: "write", job, body, ...(to.length ? { to } : {}), ...(wake.length ? { wake } : {}) }, signal, (soFar) => {
    const seq = WROTE.exec(soFar)
    if (seq && !announced) { announced = true; try { options.onSent?.(Number(seq[1])) } catch { /* the view's problem, not the post's */ } }
  }, options.expect).finally(() => clearTimeout(timer))
  const seq = WROTE.exec(result.stdout)
  if (seq) {
    if (!announced) { announced = true; try { options.onSent?.(Number(seq[1])) } catch { /* as above */ } }
    const unread = /^unread for (\d+) other active participant/m.exec(result.stdout)
    return { kind: "sent", seq: Number(seq[1]), recipients: unread ? Number(unread[1]) : null, wakes: wakeOutcomes(result.stdout, wake) }
  }
  // Nothing ran: refused by the template, or the process never started.
  if (result.error?.startsWith("refused: ")) return { kind: "not-sent", reason: result.error.slice(9) }
  if (result.error?.startsWith("spawn failed") || result.error === "aborted before start") return { kind: "not-sent", reason: result.error }
  const error = !result.timedOut && !result.aborted ? iscError(result.stderr) : null
  // Not sent only when ISC's symbol and its exit code agree that it refused before writing.
  if (error && REFUSED.has(error.code) && result.code === EXIT_CODE[error.code]) return { kind: "not-sent", reason: error.message }
  if (result.ok) return { kind: "unknown", reason: "ISC finished without saying what it wrote" }
  if (unconfirmed.signal.aborted && !options.signal?.aborted) return { kind: "unknown", reason: `ISC did not confirm the post within ${Math.round((options.confirmMs ?? POST_CONFIRM_MS) / 1000)} s` }
  return { kind: "unknown", reason: error ? `${error.code}: ${error.message}` : result.error ?? "no outcome" }
}
/**
 * The plan's open edit claim, from the front matter ISC writes at byte zero of
 * `plan.md` (isc src/core/plan.ts renderEditing): exactly that form, or nothing.
 */
export function editClaim(plan: string): { editor: string; reason: string; since: string } | null {
  // After a BOM, and with CRLF line endings, it is the same claim, as ISC's own parser reads it.
  const m = /^\uFEFF?---(\r?\n)isc-status: editing\1isc-editor: (.+?)\1isc-reason: (.+?)\1isc-since: (.+?)\1isc-updated: (.+?)\1---\1/.exec(plan)
  if (!m) return null
  try {
    const [editor, reason, since] = [m[2], m[3], m[4]].map((v) => JSON.parse(v!))
    return typeof editor === "string" && typeof reason === "string" && isoTs(since) ? { editor, reason, since } : null
  } catch { return null }
}

export function readQueue(runner: Runner, signal?: AbortSignal): Promise<Read<Queue>> {
  return read<Queue>(runner, { tool: "isc", op: "queue" }, (doc) => {
    if (!obj(doc) || doc.command !== "queue" || !str(doc.job) || !Array.isArray(doc.claims)) return "not a queue document"
    for (const c of doc.claims) if (!obj(c) || !num(c.claim) || !str(c.by) || !str(c.state)) return "claim lacks claim, by or state"
    return { open: true, job: doc.job, claims: doc.claims as QueueClaim[], warning: doc.warning ?? null }
  }, signal, (result) => {
    // "not open yet" and "no open job" are recorded facts, not a failed read.
    const error = iscError(result.stderr)
    return error?.code === "NOT_FOUND" && /machine queue (not open yet|has no open job)/.test(error.message)
      ? { ok: true, value: { open: false, reason: error.message }, warnings: [], at: Date.now(), elapsedMs: result.elapsedMs } : null
  })
}
