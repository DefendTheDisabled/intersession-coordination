/**
 * One read in flight per source, the latest-selection rule, and the job-page follow
 * rule. Nothing persists: results live in the caller's memory for the window's life.
 */
import { stat } from "node:fs/promises"
import { unavailable, type Read } from "./model.ts"

type Waiter<T> = { resolve: (value: T | undefined) => void; signal?: AbortSignal; onAbort?: () => void }

/**
 * At most one read per key. A second caller joins the running read. Each caller may
 * pass its own signal; aborting it detaches only that caller (it receives
 * `undefined`, which means cancelled and nothing else). When the last caller
 * detaches, the read itself is aborted, which kills its child (run.ts). A read that
 * throws settles as an unavailable result, never as `undefined`.
 */
export class Flights {
  private running = new Map<string, { controller: AbortController; waiters: Set<Waiter<unknown>> }>()

  inFlight(key: string): boolean {
    return this.running.has(key)
  }

  run<T>(key: string, read: (signal: AbortSignal) => Promise<Read<T>>, signal?: AbortSignal): Promise<Read<T> | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    let entry = this.running.get(key)
    if (!entry) {
      const controller = new AbortController()
      const waiters = new Set<Waiter<unknown>>()
      entry = { controller, waiters }
      this.running.set(key, entry)
      const settle = (value: unknown) => {
        if (this.running.get(key)?.controller === controller) this.running.delete(key)
        for (const waiter of waiters) {
          waiter.signal?.removeEventListener("abort", waiter.onAbort!)
          waiter.resolve(value)
        }
        waiters.clear()
      }
      read(controller.signal).then(settle, (error) => settle(unavailable(`read failed: ${error instanceof Error ? error.message : String(error)}`)))
    }
    const current = entry
    return new Promise<Read<T> | undefined>((resolve) => {
      const waiter: Waiter<unknown> = { resolve: resolve as (value: unknown) => void, signal }
      waiter.onAbort = () => {
        current.waiters.delete(waiter)
        resolve(undefined)
        if (current.waiters.size === 0) {
          current.controller.abort()
          if (this.running.get(key) === current) this.running.delete(key)
        }
      }
      signal?.addEventListener("abort", waiter.onAbort, { once: true })
      current.waiters.add(waiter)
    })
  }
}

/**
 * The latest of a series of selections. `begin()` aborts the previous selection's
 * work and returns its own signal plus `current()`, false once a later selection
 * began; a result arriving after that is discarded, whatever order replies come in.
 */
export class Latest {
  private n = 0
  private controller?: AbortController

  begin(parent?: AbortSignal): { signal: AbortSignal; current: () => boolean } {
    this.controller?.abort()
    const controller = (this.controller = new AbortController()), n = ++this.n
    return { signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal, current: () => n === this.n && !controller.signal.aborted }
  }

  /** Abandons the current selection (for example when its parent selection changes). */
  clear(): void {
    this.controller?.abort()
    this.n++
  }
}

/**
 * Rereads coalesced under a burst of changes: one in flight and at most one queued.
 * A trigger during a read queues one more read, since the
 * running one may predate the change; further triggers fold into that one.
 *
 * `settleMs` delays a read started from idle, so one ISC append, which the root watch
 * reports as three events about 100 ms apart (its lock created, the log appended, the
 * lock removed), costs one read rather than two (measured on Windows, Bun 1.3.14).
 */
export class Coalesce {
  private running = false
  private queued = false
  private closed = false
  private settling: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly work: () => Promise<unknown>, private readonly settleMs = 0) {}
  /** A read is settling, running or queued. */
  get busy(): boolean { return this.running || this.settling !== undefined }
  trigger(): void {
    if (this.closed || this.settling) return
    if (this.running) { this.queued = true; return }
    if (this.settleMs > 0) { this.settling = setTimeout(() => { this.settling = undefined; this.start() }, this.settleMs); return }
    this.start()
  }
  private start(): void {
    if (this.closed) return
    this.running = true
    void (async () => {
      do {
        this.queued = false
        try { await this.work() } catch { /* the reader reports its own failure */ }
      } while (this.queued && !this.closed)
      this.running = false
    })()
  }
  close(): void { this.closed = true; this.queued = false; if (this.settling) clearTimeout(this.settling); this.settling = undefined }
}

export type FileMark = { size: number; mtimeMs: number }

export const markOf = async (path: string): Promise<FileMark> => { const s = await stat(path); return { size: s.size, mtimeMs: s.mtimeMs } }

/** A live job page checks its files' size and time every 2 s. */
export const CHECK_MS = 2_000

/** A job's log and plan as one read saw them (null: missing). */
export type JobMark = { log: FileMark | null; plan: FileMark | null }

export const jobMarkOf = async (log: string, plan: string, statFile: (path: string) => Promise<FileMark> = markOf): Promise<JobMark> =>
  ({ log: await statFile(log).catch(() => null), plan: await statFile(plan).catch(() => null) })

const sameFile = (a: FileMark | null, b: FileMark | null) => (a === null || b === null ? a === b : a.size === b.size && a.mtimeMs === b.mtimeMs)
export const sameMark = (a: JobMark, b: JobMark) => sameFile(a.log, b.log) && sameFile(a.plan, b.plan)

/**
 * "Has this job changed since the last read?" A job page asks it on every folder event
 * from the root watch and every 2 s. Measured on Windows: one ISC append fires a folder
 * event (its lock created), the log's own event, and a folder event (lock removed) about
 * 130 ms after the CLI exits; with the window's thread busy, Windows can merge them into
 * folder events alone. The log's own event rereads directly; this check makes a folder
 * event, or the 2 s tick, reread only a change that the last read (`seen`, marked just
 * before it read) did not see. So one append costs one read, and a merged or missed event
 * is still caught. Nothing is checked while a read is due or before the first one.
 */
export function sinceRead(mark: () => Promise<JobMark>, seen: () => JobMark | undefined, busy: () => boolean, changed: () => void): () => Promise<void> {
  return async () => {
    const before = seen()
    if (busy() || !before) return
    const now = await mark()
    if (!busy() && seen() === before && !sameMark(before, now)) changed()
  }
}
