/**
 * CP-int-022: the console reads acf-opencode's client presence through its own structural types (src/tui/v2/host.ts
 * Presence, src/tui/core/live-windows.ts LiveClient), so it imports nothing from acf-opencode's packages. This file is
 * checked by `bun run typecheck:host` against the host's own plugin types: where client presence exists, the check fails
 * when the surface or a listed client stops fitting what the console reads. It runs nothing.
 */
import type { Plugin } from "@opencode/plugin/tui"
import type { LiveClient } from "../../../src/tui/core/live-windows.ts"
import type { Presence } from "../../../src/tui/v2/host.ts"

type HostExperimental = NonNullable<Plugin.Context["data"]["experimental"]>
// Index by never when the host has no presence key: there is no surface or client to check.
type HostPresence = NonNullable<HostExperimental[keyof HostExperimental & "presence"]>
type HostClient = Awaited<ReturnType<HostPresence["list"]>>[number]
type Fits<Expected, Actual extends Expected> = Actual
/** The host's surface is one the console's detection accepts and reads. */
export type SurfaceFits = Fits<Presence, HostPresence>
/** Each listed client carries every field the console reads, with the same types. */
export type ClientFits = Fits<LiveClient, HostClient>
