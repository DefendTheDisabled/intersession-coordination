/** @jsxImportSource @opentui/solid */
/** Native TabContextMenu pattern: terminal coordinates through a root Portal, never sidebar-clipped. */
// Adapted from OpenCode's TabContextMenu, packages/tui/src/component/session-tabs.tsx; see THIRD_PARTY_NOTICES.
import { BoxRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { Portal, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { menuBounds, type MenuItem, type MenuPoint } from "../core/context-menu.ts"
import { colors, Guard, type Console } from "./shared.tsx"
type Menu = { at: MenuPoint; items: MenuItem[]; pick: (id: string) => void }
const states = new WeakMap<Console, ReturnType<typeof menuState>>()
function menuState() { const [current, set] = createSignal<Menu>(); return { current, set } }
function stateOf(c: Console) {
  let s = states.get(c)
  if (!s) { s = menuState(); states.set(c, s); c.closeMenu = () => s!.set(undefined) }
  return s
}
export function showCursorMenu(c: Console, at: MenuPoint, items: MenuItem[], pick: Menu["pick"]) {
  c.api.renderer.clearSelection(); stateOf(c).set({ at, items, pick })
}
export function CursorMenuHost(props: { c: Console }) {
  const s = stateOf(props.c), close = () => s.set(undefined)
  createEffect(() => { const r = props.c.api.ui.router.current(); r.type; if (r.type === "plugin") r.name; close() })
  onCleanup(() => { close(); states.delete(props.c) })
  return <box position="absolute" width={0} height={0}><Show when={s.current()} keyed>{(menu) => <Guard api={props.c.api} label="Cursor menu"><CursorMenu c={props.c} menu={menu} close={close} /></Guard>}</Show></box>
}
function CursorMenu(props: { c: Console; menu: Menu; close: () => void }) {
  const api = props.c.api, theme = () => colors(api, "dialog"), dims = useTerminalDimensions()
  const bounds = () => menuBounds(props.menu.at, props.menu.items, dims()), [selected, setSelected] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined, focus: BoxRenderable | undefined
  const pick = () => { const r = props.menu.items[selected()]; if (r) { props.close(); props.menu.pick(r.id) } }
  const move = (n: number) => {
    const length = props.menu.items.length; if (!length) return
    const i = (selected() + n + length) % length; setSelected(i)
    if (scroll) { if (i < scroll.scrollTop) scroll.scrollTo(i); else if (i >= scroll.scrollTop + scroll.height) scroll.scrollTo(i - scroll.height + 1) }
  }
  // Native TabContextMenu owns the window's menu mode, not a focused-renderable target scope.
  // A Portal's focus target did not make its keys reachable when walked against the acf-opencode host.
  onCleanup(api.keymap.mode.push("menu"))
  api.keymap.layer(() => ({ mode: "menu", commands: [
    { id: "dialog.select.prev", title: "Previous action", run: () => move(-1) },
    { id: "dialog.select.next", title: "Next action", run: () => move(1) },
    { id: "dialog.select.submit", title: "Choose action", run: pick },
    { bind: "escape,ctrl+c", title: "Close menu", run: props.close },
  ] }))
  createEffect(() => { if (api.keymap.mode.current() !== "menu") props.close() })
  onMount(() => {
    const previous = api.renderer.currentFocusedRenderable
    previous?.blur(); focus?.focus()
    onCleanup(() => { if (previous && !previous.isDestroyed && api.keymap.mode.current() !== "modal") previous.focus() })
  })
  const claim = (e: { preventDefault(): void; stopPropagation(): void }) => { e.preventDefault(); e.stopPropagation() }
  return <Portal ref={(r) => { if (r instanceof BoxRenderable) { r.position = "absolute"; r.left = 0; r.top = 0; r.zIndex = 2500 } }}>
    <box ref={(r: BoxRenderable) => { focus = r }} focusable position="absolute" left={0} top={0} width={dims().width} height={dims().height} zIndex={2500}
      onMouseDown={claim} onMouseUp={(e) => { claim(e); props.close() }}>
      <box position="absolute" left={bounds().left} top={bounds().top} width={bounds().width} height={bounds().height}
        border borderColor={theme().border} backgroundColor={theme().backgroundPanel} onMouseDown={claim} onMouseUp={claim}>
        <scrollbox ref={(r: ScrollBoxRenderable) => { scroll = r }} scrollX={false} flexGrow={1} scrollbarOptions={{ visible: false }}>
          <For each={props.menu.items}>{(item, i) => <box height={1} flexShrink={0} paddingLeft={1} paddingRight={1}
            backgroundColor={selected() === i() ? theme().selection : undefined} onMouseMove={() => setSelected(i())}
            onMouseUp={(e) => { claim(e); if (e.button === 0) { setSelected(i()); pick() } }}>
            <text fg={selected() === i() ? theme().selected : theme().text} selectable={false} truncate>{item.title}</text>
          </box>}</For>
        </scrollbox>
      </box>
    </box>
  </Portal>
}
export function claimRight(c: Console) { return (e: { button?: number; preventDefault(): void; stopPropagation(): void }) => { if (e.button === 2 && !c.api.renderer.getSelection()?.getSelectedText()) { e.preventDefault(); e.stopPropagation() } } }
export function onRightClick(c: Console, act: (at: MenuPoint) => void) {
  return (e: { button?: number; x: number; y: number; preventDefault(): void; stopPropagation(): void }) => {
    if (e.button !== 2 || c.api.renderer.getSelection()?.getSelectedText()) return
    e.preventDefault(); e.stopPropagation(); act({ x: e.x, y: e.y })
  }
}
