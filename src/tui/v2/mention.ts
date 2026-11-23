/** OpenTUI 0.8 editor offsets use the renderer's negotiated width method, not Bun's process-global width. */
// Adapted from OpenCode's packages/tui/src/prompt/display.ts (offsets and mentionTriggerIndex); see THIRD_PARTY_NOTICES.
import { measureEditText } from "@opentui/core"
import type { Mention } from "../core/mention.ts"
export function offsets(widthMethod: Parameters<typeof measureEditText>[1]["widthMethod"]) {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" })
  const offsetWidth = (text: string) => measureEditText(text, { widthMethod })
  const indexAt = (text: string, offset: number) => {
    if (offset <= 0) return 0
    let width = 0
    for (const p of segments.segment(text)) { const next = width + offsetWidth(p.segment); if (next > offset) return p.index; width = next }
    return text.length
  }
  const charAt = (text: string, offset: number) => {
    const at = indexAt(text, offset); return segments.segment(text.slice(at))[Symbol.iterator]().next().value?.segment
  }
  const mentionTrigger = (text: string, offset: number): number | undefined => {
    const beforeCursor = text.slice(0, indexAt(text, offset)), i = beforeCursor.lastIndexOf("@")
    if (i < 0 || (i > 0 && !/\s/.test(beforeCursor[i - 1])) || /\s/.test(beforeCursor.slice(i))) return
    return offsetWidth(beforeCursor.slice(0, i))
  }
  const addressing = (text: string, mentions: Mention[]) => {
    const to: string[] = [], wake: string[] = [], wakes: Array<{ start: number; end: number }> = []
    for (const m of [...mentions].sort((a, b) => a.start - b.start)) {
      if (!to.includes(m.identity)) to.push(m.identity)
      const hit = /^( +)--wake(?=\s|$)/.exec(text.slice(indexAt(text, m.end)))
      if (!hit) continue
      if (!wake.includes(m.identity)) wake.push(m.identity)
      wakes.push({ start: m.end, end: m.end + offsetWidth(hit[0]) })
    }
    return { to, wake, wakes }
  }
  return { offsetWidth, indexAt, charAt, mentionTrigger, addressing }
}
