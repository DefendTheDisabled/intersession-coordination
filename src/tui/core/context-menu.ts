import { cells } from "./model.ts"

export type MenuPoint = { x: number; y: number }
export type MenuItem = { id: string; title: string }

/** v2 TabContextMenu's fit-and-clamp rule, with two border cells as well as its two padding cells. */
// Adapted from OpenCode's packages/tui/src/component/session-tabs.tsx; see THIRD_PARTY_NOTICES.
export function menuBounds(at: MenuPoint, items: MenuItem[], window: { width: number; height: number }) {
  const width = Math.min(window.width, Math.max(20, ...items.map((i) => Math.min(50, cells(i.title) + 4))))
  const height = Math.min(window.height, items.length + 2)
  return { width, height, left: Math.max(0, Math.min(at.x, window.width - width)), top: Math.max(0, Math.min(at.y + 1, window.height - height)) }
}
