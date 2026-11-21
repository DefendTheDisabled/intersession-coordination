/**
 * One recursive file watch on the ISC root, shared by the sidebar and every page of
 * this window. It is opened by the first subscriber and closed with the last, or with
 * the plugin, and follows the bound home's root when it changes (setRoot). It only says
 * that something under the root changed; every subscriber rereads through the owning
 * command line.
 *
 * Events are named by job: `<project>/<id>/events.jsonl` or `plan.md`, or the job's
 * folder itself (created, archived away, restored). Lock and temporary files are
 * dropped. A watch that cannot start, or fails later, tells each subscriber once, and
 * the subscriber falls back to its own timer, silently.
 */
import { watch as fsWatch, type FSWatcher } from "node:fs"

export type RootEvent = { job: string | null; file: "events" | "plan" | "folder" | "unknown" }
export type WatchOpen = (root: string, listener: (event: string, filename: string | Buffer | null) => void) => FSWatcher

const defaultOpen: WatchOpen = (root, listener) => fsWatch(root, { recursive: true, persistent: false }, listener)

/** `project/job-id/events.jsonl` → that job's log; anything else ISC does not read is dropped. */
export function classify(filename: string | Buffer | null): RootEvent | null {
  if (filename === null) return { job: null, file: "unknown" } // the platform did not say which file
  const parts = String(filename).split(/[\\/]+/).filter(Boolean)
  if (parts.length === 0 || parts[0]!.startsWith(".")) return null
  if (parts.length === 1) return { job: null, file: "folder" } // a project folder
  if (parts[1] === "_archive") return null // archive pass: the job folder's own event follows
  const job = `${parts[0]}/${parts[1]}`
  if (parts.length === 2) return { job, file: "folder" }
  if (parts.length === 3 && parts[2] === "events.jsonl") return { job, file: "events" }
  if (parts.length === 3 && parts[2] === "plan.md") return { job, file: "plan" }
  return null
}

type Subscriber = { onEvent: (e: RootEvent) => void; onFail: () => void }

export class RootWatch {
  private watcher: FSWatcher | undefined
  private subscribers = new Set<Subscriber>()
  private failed = false

  /** `root` is null while the window has no ISC root: subscribers are then on their fallback. */
  constructor(private root: string | null, private readonly open: WatchOpen = defaultOpen) {}

  /** True once the watch could not start or has failed; subscribers are on their fallback. */
  get broken(): boolean { return this.failed }

  /** Follows a new root: the old watch is closed, and current subscribers are watched on the new one. */
  setRoot(root: string | null) {
    if (root === this.root) return
    try { this.watcher?.close() } catch { /* already closed */ }
    this.watcher = undefined; this.root = root; this.failed = false
    if (this.subscribers.size) this.start()
  }

  subscribe(onEvent: (e: RootEvent) => void, onFail: () => void): () => void {
    const sub: Subscriber = { onEvent, onFail }
    this.subscribers.add(sub)
    if (this.failed) queueMicrotask(() => this.subscribers.has(sub) && onFail())
    else if (!this.watcher) this.start()
    return () => {
      this.subscribers.delete(sub)
      if (this.subscribers.size === 0) this.close()
    }
  }

  private start() {
    if (this.root === null) return this.fail()
    try {
      this.watcher = this.open(this.root, (_event, filename) => {
        const e = classify(filename)
        if (e) for (const s of [...this.subscribers]) { try { s.onEvent(e) } catch { /* a subscriber's own failure */ } }
      })
      this.watcher.on("error", () => this.fail())
    } catch {
      this.fail()
    }
  }

  private fail() {
    if (this.failed) return
    this.failed = true
    try { this.watcher?.close() } catch { /* already closed */ }
    this.watcher = undefined
    for (const s of [...this.subscribers]) queueMicrotask(() => this.subscribers.has(s) && s.onFail())
  }

  /** Closes the OS watch. The next subscriber opens a new one, retrying after a failure. */
  close() {
    try { this.watcher?.close() } catch { /* already closed */ }
    this.watcher = undefined
    if (this.subscribers.size === 0) this.failed = false
  }
}
