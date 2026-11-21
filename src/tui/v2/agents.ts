/**
 * Each top-level Open sessions row's agent colour, from the host's own resolver: `ctx.ui.agent.color`, which is acf-opencode's native
 * `local.agent.color` with its theme, deduplicated palette, new-designs step and hidden-agent filter. The console keeps no copy of that rule.
 *
 * Each row is coloured by the agent list of the session's own location, which is the list the TUI colours that session's conversation by
 * (routes/session/index.tsx sets the location to the session's). A row in this window's current location omits the list, so the host uses
 * its own. Another location's raw list comes from the host's data cache when this window has it. Otherwise it is asked for once per page
 * visit with the host's no-load mode (`x-opencode-no-load: 1`, honoured for `agent.list` only), so a project the service has not
 * loaded is never loaded to colour a row: the service answers "unloaded" and that row's agent stays plain bold. The answers are kept here,
 * by the exact location asked for, not written into the host's cache.
 *
 * On an older acf-opencode without the accessor every row stays plain bold, as before a list arrives, and nothing is asked. There is
 * no fallback copy of the rule to drift.
 */
import type { RGBA } from "@opentui/core"
import { createEffect, createSignal } from "solid-js"
import type { NativeRow } from "../core/session-v2.ts"
import type { Context } from "./host.ts"
import { fire, type Console } from "./shared.tsx"

type Ref = NonNullable<Parameters<Context["data"]["location"]["agent"]["list"]>[0]>
type Agents = Awaited<ReturnType<Context["client"]["agent"]["list"]>>["data"]
type Agent = NonNullable<Agents>[number]
/** The host's `ctx.ui.agent.color`. Typed here: older hosts lack it, and it is detected where used. */
type AgentColour = (id: string, agents?: readonly Agent[]) => RGBA
export const NO_LOAD = { "x-opencode-no-load": "1" } as const
const refOf = (row: NativeRow): Ref | null => row.prefix || !row.node.session?.agent || !row.node.session.location ? null : row.node.session.location as Ref
export const accessorOf = (api: Context): AgentColour | null => {
  const color = (api.ui as { agent?: { color?: unknown } }).agent?.color
  return typeof color === "function" ? color as AgentColour : null
}
/** This window's current location, as the host resolved it: the one place the host's own list may be used by omitting it. */
const current = (api: Context, ref: Ref) => {
  const here = (api as { location?: { directory?: string; workspaceID?: string } }).location
  return !!here?.directory && here.directory === ref.directory && (here.workspaceID ?? undefined) === (ref.workspaceID ?? undefined)
}

export function useAgentColours(c: Console, rows: () => readonly NativeRow[]) {
  const [answers, setAnswers] = createSignal<ReadonlyMap<string, Agents | null>>(new Map())
  const asked = new Set<string>()
  createEffect(() => {
    if (!accessorOf(c.api)) return
    for (const row of rows()) {
      const ref = refOf(row), key = ref && JSON.stringify(ref)
      if (!ref || !key || asked.has(key) || current(c.api, ref) || c.api.data.location.agent.list(ref)) continue
      asked.add(key)
      fire(async () => {
        let agents: Agents | null = null
        try { agents = (await c.api.client.agent.list({ location: ref }, { headers: NO_LOAD, signal: AbortSignal.timeout(5_000) })).data } catch { /* unloaded on the service, or unreadable */ }
        setAnswers((m) => new Map(m).set(key, agents))
      })
    }
  })
  return (row: NativeRow): RGBA | null => {
    const color = accessorOf(c.api), ref = refOf(row)
    if (!color || !ref) return null
    const agent = row.node.session!.agent!
    if (current(c.api, ref)) return color(agent)
    const list = c.api.data.location.agent.list(ref) ?? answers().get(JSON.stringify(ref)) ?? undefined
    return list ? color(agent, list) : null
  }
}
