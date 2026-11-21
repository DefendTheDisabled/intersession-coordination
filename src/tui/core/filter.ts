/** OpenCode's own DialogSelect fuzzy matching and ranking (acf-opencode tui/src/ui/dialog-select.tsx), with the same fuzzysort. */
import { fuzzysort } from "./fuzzysort.ts"

export function selectOptions<T extends { title: string; category?: string; searchText?: string; disabled?: boolean }>(options: T[], query: string): T[] {
  const enabled = options.filter((o) => o.disabled !== true), needle = query.toLowerCase()
  const ranked = !needle ? enabled : fuzzysort.go(needle, enabled, {
    keys: ["title", "category", "searchText"],
    scoreFn: (r) => r[0].score * 2 + r[1].score + r[2].score,
  }).map((r) => r.obj)
  // Like native DialogSelect, keep each category together, in first-match order, with fuzzy order within it.
  const groups = new Map<string, T[]>()
  for (const row of ranked) { const key = row.category ?? ""; if (!groups.has(key)) groups.set(key, []); groups.get(key)!.push(row) }
  return [...groups.values()].flat()
}
