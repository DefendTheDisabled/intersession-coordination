/**
 * Each top-level Open sessions row's agent colour, from the same inputs the TUI's own `local.agent.color` uses (the rule in
 * core/session-v2.ts agentColour): the theme's categorical palette, and the agent list of the session's own location, which is the
 * list the TUI colours that session's conversation by (routes/session/index.tsx:215-217 sets the location to the session's).
 *
 * The list comes from the host's data cache when this window has it. Otherwise it is asked for once per page visit with Core's
 * no-load mode (`x-opencode-no-load: 1`, honoured for `agent.list` only), so a project the service has not loaded is
 * never loaded to colour a row: the service answers "unloaded" and that row's agent stays ordinary text. The answers are kept here,
 * by the exact location asked for, not written into the host's cache.
 */
import { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal } from "solid-js"
import { agentColour, type NativeRow } from "../core/session-v2.ts"
import type { Context } from "./host.ts"
import { fire, type Console } from "./shared.tsx"

type Ref = NonNullable<Parameters<Context["data"]["location"]["agent"]["list"]>[0]>
type Agents = Awaited<ReturnType<Context["client"]["agent"]["list"]>>["data"]
export const NO_LOAD = { "x-opencode-no-load": "1" } as const
/** Core's palette step (local.tsx:97-104). Its "new-designs" experiment uses 400 instead; plugins cannot read that setting. */
const STEP = 200
const refOf = (row: NativeRow): Ref | null => row.prefix || !row.node.session?.agent || !row.node.session.location ? null : row.node.session.location as Ref

export function useAgentColours(c: Console, rows: () => readonly NativeRow[]) {
  const palette = createMemo(() => c.api.theme.categorical.map((scale) => scale[STEP]).filter((x, i, all) => all.findIndex((y) => y.equals(x)) === i))
  const [answers, setAnswers] = createSignal<ReadonlyMap<string, Agents | null>>(new Map())
  const asked = new Set<string>()
  createEffect(() => {
    for (const row of rows()) {
      const ref = refOf(row), key = ref && JSON.stringify(ref)
      if (!ref || !key || asked.has(key) || c.api.data.location.agent.list(ref)) continue
      asked.add(key)
      fire(async () => {
        let agents: Agents | null = null
        try { agents = (await c.api.client.agent.list({ location: ref }, { headers: NO_LOAD, signal: AbortSignal.timeout(5_000) })).data } catch { /* unloaded on the service, or unreadable */ }
        setAnswers((m) => new Map(m).set(key, agents))
      })
    }
  })
  return (row: NativeRow): RGBA | null => {
    const ref = refOf(row)
    return ref ? agentColour(row.node.session!.agent, c.api.data.location.agent.list(ref) ?? answers().get(JSON.stringify(ref)) ?? undefined, palette(), RGBA.fromHex) : null
  }
}
