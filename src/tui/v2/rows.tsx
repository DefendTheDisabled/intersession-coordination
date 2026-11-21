/** @jsxImportSource @opentui/solid */
/**
 * One drawn line of an Open sessions row: a top-level row's agent and model are bold, in the colour the TUI gives
 * that agent in its composer and conversation (`agent`, from v2/agents.ts), or ordinary text where that colour
 * cannot be known; its other text is ordinary. Subagent rows are muted. Unknown rows keep the warning colour, the agent too, and a
 * selected row keeps the selection colours. Layout (fitRow) is unchanged: nothing is cut, and the identity stays whole.
 */
import type { RGBA } from "@opentui/core"
import { For, Show } from "solid-js"
import { rowParts, type NativeRow, type RowLine } from "../core/session-v2.ts"

type Colour = RGBA | string
export type RowColours = { text: Colour; textMuted: Colour; warning: Colour; selected: Colour }

export function SessionLine(props: { row: NativeRow; line: RowLine; first: boolean; selected: boolean; theme: RowColours; agent?: Colour | null }) {
  const tone = () => props.selected ? props.theme.selected : props.row.node.state.label === "Unknown" ? props.theme.warning : props.row.prefix ? props.theme.textMuted : props.theme.text
  return <box flexDirection="row" justifyContent="space-between" gap={1}>
    <text fg={tone()}>{`${props.first && props.row.node.current ? "●" : " "} `}<For each={rowParts(props.line.text, props.row)}>{(p) => p.strong
      ? <b style={{ fg: props.selected ? props.theme.selected : props.row.node.state.label === "Unknown" ? props.theme.warning : props.agent ?? props.theme.text }}>{p.text}</b> : p.text}</For></text>
    <Show when={props.line.place}><text fg={props.selected ? props.theme.selected : props.theme.textMuted} wrapMode="none">{props.line.place}</text></Show>
  </box>
}
