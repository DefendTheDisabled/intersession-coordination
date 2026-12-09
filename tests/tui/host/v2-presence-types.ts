/**
 * CP-int-022: the console reads acf-opencode's client presence through its own structural types (src/tui/v2/host.ts
 * Presence, src/tui/core/live-windows.ts LiveClient), so it imports nothing from acf-opencode's packages. This file is
 * checked by `bun run typecheck:host` against the host's own plugin types: it fails to compile when the host's surface or
 * listed client stops fitting what the console reads. It runs nothing.
 */
import type { Plugin } from "@opencode/plugin/tui"
import type { LiveClient } from "../../../src/tui/core/live-windows.ts"
import type { Presence } from "../../../src/tui/v2/host.ts"

type HostPresence = NonNullable<NonNullable<Plugin.Context["data"]["experimental"]>["presence"]>
type HostClient = Awaited<ReturnType<HostPresence["list"]>>[number]
/** The host's surface is one the console's detection accepts and reads. */
export const surfaceFits = (p: HostPresence): Presence => p
/** Each listed client carries every field the console reads, with the same types. */
export const clientFits = (c: HostClient): LiveClient => c
