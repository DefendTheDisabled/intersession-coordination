/** The host's public plugin interface only: no private config, session census or emulated older host. */
import type { Plugin } from "@opencode/plugin/tui"
export type Context = Plugin.Context
export type Route = ReturnType<Context["ui"]["router"]["current"]>
export const ID = "acf.coordination-console"
export const ROUTES = { job: "acf.console.job", plan: "acf.console.plan", participants: "acf.console.participants", open: "acf.console.open", session: "acf.console.session" } as const
/** The optional `Page.layout`, intersected in so older plugin types, which lack it, accept it. An older host's register() keeps the page and reads only `render`, so it shows the same full-screen page; a host with the field gives a page opened from a session the native frame (sidebar and its keys), and full-screen from home. */
export type SessionPage = Parameters<Context["ui"]["router"]["register"]>[0] & { readonly layout: "session" }
/** The two newer tab methods, typed here and optional: older plugin types lack both and an older host has neither, so the console sets no API minimum and detects each method where it is used. */
export type PluginDestination = { readonly type: "plugin"; readonly name: string; readonly title?: string; readonly data?: Record<string, unknown> }
export type SavedScopes = { readonly global: readonly string[]; readonly cwd: Readonly<Record<string, readonly string[]>> }
export type TabsApi = Context["ui"]["tabs"] & { readonly openRoute?: (destination: PluginDestination) => boolean; readonly scopes?: () => SavedScopes }

/**
 * This window's own event-stream subscription ID, from its connection state: `data.experimental.eventStream.id()`,
 * experimental and detected where it is used. Undefined on a host without it, which then never offers Linux Stop server.
 */
type Experimental = { experimental?: { eventStream?: { id?: () => string | undefined } } }
export function ownStream(api: Context): (() => string | undefined) | undefined {
  const stream = (api.data as unknown as Experimental).experimental?.eventStream
  return typeof stream?.id === "function" ? () => stream.id!() : undefined
}

/**
 * acf-opencode's client presence, version 1 (`data.experimental.presence`, CP-ocp-131): the service's live clients and
 * this window's one bring-forward request. Experimental and detected where it is used, by its version and its five
 * members, with the console's own structural type: no acf-opencode package is imported. Undefined on any other host,
 * which then reads no list and offers no Go to its window.
 */
export type Presence = {
  readonly version: 1
  available(): boolean
  self(): string | undefined
  optedIn(): boolean
  list(): Promise<readonly unknown[]>
  goTo(input: { readonly client?: string; readonly sessionID: string; readonly request: string }): Promise<unknown>
}
type WithPresence = { experimental?: { presence?: Partial<Record<keyof Presence, unknown>> } }
export function presenceOf(api: Context): Presence | undefined {
  const p = (api.data as unknown as WithPresence).experimental?.presence
  return p && p.version === 1 && (["available", "self", "optedIn", "list", "goTo"] as const).every((k) => typeof p[k] === "function") ? p as unknown as Presence : undefined
}

/** The command that opens acf-opencode's own User Tasks list in the window it runs in. */
export const USER_TASKS = "session.user_tasks"
/** The command that opens acf-opencode's own User Activity view, which its session view registers (so only in a session). */
export const USER_ACTIVITY = "session.user_activity"
/**
 * Whether this window offers a command: it is among the keymap's currently reachable commands and is enabled.
 * Reactive when read in a Solid computation. A host whose plugin interface has no `keymap.commands`, or whose Core has
 * no such command, offers none, so the console shows no link there.
 */
export function commandOffered(api: Context, id: string): boolean {
  if (typeof (api.keymap as Partial<Context["keymap"]>).commands !== "function") return false
  const command = api.keymap.commands().find((c) => c.id === id)
  if (!command) return false
  return typeof command.enabled === "function" ? command.enabled() === true : command.enabled !== false
}
export const userTasksOffered = (api: Context) => commandOffered(api, USER_TASKS)
export const userActivityOffered = (api: Context) => commandOffered(api, USER_ACTIVITY)

/** Raw, read-only preference. Called by shared formatting INSIDE Solid computations, never snapshotted at setup. */
export const clockSetting = (context: Context): Context["clock"] => context.clock

/** The host router returns a mutable Solid store. Snapshot BEFORE navigating, including another plugin's ID/data. */
export const copyRoute = (route: Route): Route => route.type === "plugin"
  ? { ...route, ...(route.data ? { data: { ...route.data } } : {}) } : { ...route }
export function outerRoute(api: Context): Route {
  const r = copyRoute(api.ui.router.current())
  return r.type === "plugin" && r.id === ID && Object.values(ROUTES).includes(r.name as never)
    ? copyRoute(r.data?.returnRoute ?? { type: "home" }) : r
}
// Each destination owns its title. Core supplies `OC | `; /jobs remains a native modal over its backdrop's title.
const destination = (name: string, data?: Record<string, unknown>) => ({ type: "plugin" as const, name, title: name === ROUTES.open ? "Open sessions" : name === ROUTES.session ? "Session details" : typeof data?.job === "string" ? data.job : "ISC jobs", data })
/** Local navigation: this plugin's pages swap in place, and a plugin tab that shows one follows it, so Plan, Participants and the breadcrumbs never open a tab. The host copies the data into the tab, so it must stay JSON-compatible. */
export const navigate = (api: Context, name: string, data?: Record<string, unknown>) => api.ui.router.navigate(destination(name, data))
/** An explicit OPEN of a job: its own native tab where the host offers one, else the old in-place page, never both. `true` means the tab is open and shown, so navigating as well would only repeat it. The destination carries no `id`: both entry points then default to this plugin's. */
export function openInTab(api: Context, name: string, data?: Record<string, unknown>) {
  const place = destination(name, data)
  if ((api.ui.tabs as TabsApi).openRoute?.(place) === true) return
  api.ui.router.navigate(place)
}
export function goBack(api: Context, data?: Record<string, unknown>) {
  api.ui.dialog.clear()
  api.ui.router.navigate(copyRoute((data?.returnRoute as Route | undefined) ?? { type: "home" }))
}

/** View-role mapping only: the host's own theme tokens and surfaces. Reactive on every read. */
export function colors(api: Context, surface?: "dialog") {
  const t = surface ? api.theme.surface(surface) : api.theme
  return {
    text: t.text.base, textMuted: t.text.muted, primary: t.hue.interactive[200], secondary: t.hue.accent[200],
    accent: t.hue.accent[200], info: t.text.feedback.info.base, warning: t.text.feedback.warning.base,
    error: t.text.feedback.error.base, border: t.border.base, background: t.background.base,
    backgroundPanel: t.background.raised.base, backgroundElement: t.background.raised.high,
    backgroundMenu: t.background.raised.base, selected: t.text.action.primary.focused,
    selection: t.background.action.primary.focused,
  }
}
export const keyText = (api: Context, id: string, fallback: string) => api.keymap.shortcuts(id)[0] ?? fallback
export const baseMode = (api: Context) => api.keymap.mode.current() === "base"
