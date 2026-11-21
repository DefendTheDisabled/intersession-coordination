/**
 * The message box's `@` mentions and `--wake`, host-neutral. The view copies OpenCode's `@agent` completion (tui component/prompt/
 * autocomplete.tsx at 9d75c7495e); this module holds the text rules it needs:
 *
 * - where an `@` trigger is (OpenCode's prompt/display.ts mentionTriggerIndex, copied:
 *   textarea offsets count display cells, a newline as one);
 * - which participants a query lists (OpenCode ranks with fuzzysort; the console has no
 *   dependencies, so a small case-insensitive match stands in: prefix, then word start,
 *   then substring; scattered letters, which fuzzysort's 0.5 threshold mostly drops, do not match);
 * - what a finished message addresses and wakes: every mention is an addressee (`--to`);
 *   one followed by spaces and `--wake` is also woken (`--wake`). No mention: everyone.
 */

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** A textarea offset's width of `value`: display cells, a newline counting one (display.ts promptOffsetWidth). */
export function offsetWidth(value: string): number {
  let width = 0
  for (const part of graphemes.segment(value)) width += part.segment === "\n" ? 1 : Bun.stringWidth(part.segment)
  return width
}

/** The string index at a textarea offset (display.ts displayOffsetIndex). */
export function indexAt(value: string, offset: number): number {
  if (offset <= 0) return 0
  let width = 0
  for (const part of graphemes.segment(value)) {
    const next = width + offsetWidth(part.segment)
    if (next > offset) return part.index
    width = next
  }
  return value.length
}

/** The character at a textarea offset (display.ts displayCharAt). */
export function charAt(value: string, offset: number): string | undefined {
  let width = 0
  for (const part of graphemes.segment(value)) {
    const next = width + offsetWidth(part.segment)
    if (offset === width || offset < next) return part.segment
    width = next
  }
}

/** The offset of the `@` that starts a mention being typed before `offset`, if any (display.ts mentionTriggerIndex). */
export function mentionTrigger(value: string, offset = offsetWidth(value)): number | undefined {
  const text = value.slice(0, indexAt(value, offset))
  const index = text.lastIndexOf("@")
  if (index === -1) return
  const before = index === 0 ? undefined : text[index - 1]
  const query = text.slice(index)
  if ((before === undefined || /\s/.test(before)) && !/\s/.test(query)) return offsetWidth(text.slice(0, index))
}

/** A job participant the user can mention: ISC's stored full identity. */
export type Candidate = { identity: string }

/** At most 10 (OpenCode's limit), best first; an empty query lists them in the order given. */
export function matchMentions(query: string, candidates: Candidate[], limit = 10): Candidate[] {
  const q = query.toLowerCase()
  if (!q) return candidates.slice(0, limit)
  const score = (s: string) => {
    const t = s.toLowerCase()
    if (t.startsWith(q)) return 4
    if (new RegExp(`(^|[^a-z0-9])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t)) return 3
    return t.includes(q) ? 2 : 0
  }
  return candidates.map((c, i) => ({ c, i, s: score(c.identity) })).filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i).slice(0, limit).map((x) => x.c)
}

/** A mention in the box: its textarea offsets and the full identity it names. */
export type Mention = { start: number; end: number; identity: string }

const WAKE = /^( +)--wake(?=\s|$)/

/**
 * What a message addresses and wakes. `wakes` are the offsets of each `--wake` that
 * joins a mention (spaces only between them), for its highlight. Addressees keep their
 * first mention's order, each once.
 */
export function addressing(text: string, mentions: Mention[]): { to: string[]; wake: string[]; wakes: Array<{ start: number; end: number }> } {
  const to: string[] = [], wake: string[] = [], wakes: Array<{ start: number; end: number }> = []
  for (const m of [...mentions].sort((a, b) => a.start - b.start)) {
    if (!to.includes(m.identity)) to.push(m.identity)
    const after = text.slice(indexAt(text, m.end))
    const hit = WAKE.exec(after)
    if (!hit) continue
    if (!wake.includes(m.identity)) wake.push(m.identity)
    wakes.push({ start: m.end, end: m.end + offsetWidth(hit[0]) })
  }
  return { to, wake, wakes }
}
