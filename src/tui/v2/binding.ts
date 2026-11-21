/**
 * The window's home binding: which service it is on (a registration whose PID is the connected server's), which
 * home's settings it reads, and which Interlink client runs its controls. Nothing is read from a home's settings
 * until that home is proved, and no program named in an unproved home is run (core/binding.ts holds the rules).
 *
 * It is read once per binding: at setup, and again on `server.connected` or another rebind. The binding is a
 * sampled check, not an incarnation fence: each effect first takes a fresh proof (freshBinding), and ISC's and
 * Interlink's own checks remain the effect boundary.
 */
import { join } from "node:path"
import { bundledClient, candidates, matchRegistration, ownedClientRefusal, readHomeSettings, realFiles, registrationFile, regularFile, sameRegistration, settingsClient,
  type Client, type Files, type HomeSettings, type Registration } from "../core/binding.ts"
import type { Runner } from "../core/isc.ts"
import { launcherOf, type Launcher } from "../core/new-window.ts"
import { run, type RunConfig } from "../core/run.ts"
import { selectedService, type OwnedService, type WindowBinding } from "../core/service-v2.ts"
/** The one host read binding needs: the connected server's PID. Structural, so these rules need no host types. */
export type ServerInfoApi = { client: { server: { info: (input?: { signal?: AbortSignal }) => Promise<{ pid: number }> } } }

export type HomeBinding = {
  /** The registration's file, PID and native ID: a different one is a different binding. */
  key: string
  registration: Registration
  settings: HomeSettings
  /** The client the controls use, or why there is none (Stop server and Interrupt are then hidden). */
  client: Client | null; clientMissing: string | null
  /** The owned service a viewer-hint binding was proved against; the controls reclassify on their own. */
  viewerOwned?: OwnedService
  launcher: Launcher | string
}
export type Bindable = { api: ServerInfoApi; home: () => HomeBinding | { refused: string } | null }

/** The run settings for the current binding. An unbound window runs no ISC request, and no Interlink request without a client. */
export function configOf(home: HomeBinding | { refused: string } | null, base: Pick<RunConfig, "bun" | "iscCli">): RunConfig {
  if (!home) return { ...base, iscRootMissing: "this window is not bound to its service's home yet" }
  if ("refused" in home) return { ...base, iscRootMissing: home.refused }
  const client = home.client
  return {
    ...base, iscConfigHome: join(home.registration.home, "config"),
    ...(home.settings.root ? { iscRoot: home.settings.root } : { iscRootMissing: home.settings.rootMissing ?? "ISC has no root" }),
    ...(client ? { interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) } : {}),
  }
}

const keyOf = (r: Pick<Registration, "file" | "pid" | "nativeID">) => `${r.file}\n${r.pid}\n${r.nativeID}`
/** A runner for one client only, before the binding exists: the viewer hint's classification uses the bundled client and nothing else. */
const clientRunner = (client: Client, bun: string): Runner => (request, signal) =>
  run(request, { bun, iscCli: bun, interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) }, { signal })

/**
 * Binds the window, in the order the rules require: match the registration; for the viewer hint, prove the owned
 * classification with the bundled client before any settings are read; read the home's settings; pick the client.
 */
export async function bindHome(api: ServerInfoApi, signal?: AbortSignal, files: Files = realFiles, env: Readonly<Record<string, string | undefined>> = process.env, main = Bun.main): Promise<HomeBinding | { refused: string }> {
  const server = await api.client.server.info({ signal })
  const { list, problems } = candidates(env)
  const registration = matchRegistration(list, server.pid, files)
  if ("refused" in registration) return { refused: [registration.refused, ...problems].join("; ") }
  const bundled = bundledClient(main, files)
  let viewerOwned: OwnedService | undefined
  if (registration.source === "viewer") {
    if ("missing" in bundled) return { refused: `the viewer hint cannot be proved: ${bundled.missing}` }
    const s = await selectedService(clientRunner(bundled, process.execPath), registration.file, process.cwd(), registration.pid, signal)
    if (s.kind !== "owned") return { refused: `the viewer hint does not name a service Interlink owns (${s.kind === "unknown" ? s.reason : "shared"})` }
    viewerOwned = s
  }
  const settings = readHomeSettings(registration.home, files)
  const named = settingsClient(settings, files)
  let client: Client | null = null, clientMissing: string | null = null
  if (named && "missing" in named) clientMissing = named.missing
  else if (named) client = named
  else if ("missing" in bundled) clientMissing = bundled.missing
  else client = bundled
  if (client && viewerOwned) { const refusal = ownedClientRefusal(client, viewerOwned.driver, files); if (refusal) { client = null; clientMissing = refusal } }
  return { key: keyOf(registration), registration, settings, client, clientMissing, ...(viewerOwned ? { viewerOwned } : {}), launcher: launcherOf(settings.launcher, registration.base, process.platform) }
}

/**
 * A fresh proof before an effect: the bound registration file still records this window's server, unchanged. A
 * replacement with a different PID fails it; a successor with the same PID is not distinguished here.
 */
export async function freshBinding(c: Bindable, signal?: AbortSignal, files: Files = realFiles): Promise<WindowBinding> {
  const h = c.home()
  if (!h) throw new Error("this window is not bound to its service's home yet")
  if ("refused" in h) throw new Error(h.refused)
  const file = registrationFile(h.registration.base), irregular = regularFile(file, files)
  if (irregular) throw new Error(irregular)
  const server = await c.api.client.server.info({ signal })
  let v: { pid?: unknown; id?: unknown } | null
  try { v = JSON.parse(files.read(file) ?? "") } catch { throw new Error("the service's registration is unreadable") }
  if (!v || v.pid !== server.pid || typeof v.id !== "string" || !sameRegistration({ file, pid: v.pid as number, nativeID: v.id }, h.registration))
    throw new Error("this window's server is no longer the service it was bound to")
  return { stateHome: h.registration.base, file, pid: h.registration.pid, nativeID: h.registration.nativeID }
}
