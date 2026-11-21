/** The Open sessions load line (core/load.ts): sampled only while the page is mounted. */
import { availableParallelism, hostname } from "node:os"
import { createSignal, onCleanup, onMount } from "solid-js"
import { between, loadLine, openSampler, type Sampler, type Snapshot } from "../core/load.ts"
import { fire, type Console } from "./shared.tsx"

/** Every 5 s: 40% less CPU per second than 3 s, for a line that is a nice-to-have. */
export const LOAD_EVERY_MS = 5_000

/**
 * The line, or null while it cannot be read. The root is this window's server, from its own answer, and only when that server
 * reports this machine's host name: another machine's process ID means nothing here. Each lookup has a generation, so a late
 * answer to an older lookup (a reconnect raced it) never replaces a newer one. The root is then fixed by its birth: if a later
 * sample finds another process holding its ID, the line clears and the server is asked again; an empty sample keeps that fence.
 */
export function useLoad(c: Console) {
  const [line, setLine] = createSignal<string | null>(null)
  let sampler: Sampler | null = null, root: { pid: number; start: number | null } | null = null, last: Snapshot | null = null, closed = false, epoch = 0
  const find = async () => {
    const mine = ++epoch
    last = null; root = null; setLine(null)
    let pid: number | null = null
    try { const s = await c.api.client.server.info({ signal: AbortSignal.timeout(5_000) }); if (s.hostname === hostname() && Number.isSafeInteger(s.pid) && s.pid > 0) pid = s.pid } catch { /* no line */ }
    if (mine === epoch && !closed && pid !== null) root = { pid, start: null }
  }
  const tick = () => {
    if (!sampler || !root) return
    const now = sampler.sample(root.pid), top = [...now.procs].find(([key]) => key.startsWith(`${root!.pid}@`))?.[1]
    if (!top || !Number.isFinite(now.at)) { last = null; setLine(null); return }
    if (root.start === null) root.start = top.start
    else if (top.start !== root.start) { last = null; root = null; setLine(null); fire(find); return }
    const load = last && between(last, now, availableParallelism())
    last = now
    if (load) setLine(loadLine(load, sampler.io))
  }
  onMount(() => fire(async () => {
    const s = await openSampler()
    if (closed) { s?.close(); return }
    sampler = s; await find(); tick()
  }))
  const timer = setInterval(tick, LOAD_EVERY_MS)
  onCleanup(c.api.data.on("server.connected", () => fire(find)))
  onCleanup(() => { closed = true; epoch++; clearInterval(timer); sampler?.close(); sampler = null })
  return line
}
