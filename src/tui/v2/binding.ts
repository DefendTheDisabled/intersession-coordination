/**
 * The window's home binding: which service it is on (a registration that names this window's endpoint and its
 * server's PID), which home's settings it reads, and which Interlink client runs its controls. Nothing is read from
 * a home's settings until that home is proved, and no program named in an unproved home is run (core/binding.ts
 * holds the rules).
 *
 * It is read once per binding: at setup, and again on `server.connected` or another rebind. Each completed bind
 * gets a revision (`rev`); work started under one revision is discarded or refused once another is current. The
 * binding is a sampled check, not an incarnation fence: each effect first takes a fresh proof (freshBinding), and
 * ISC's and Interlink's own checks remain the effect boundary.
 */
import { join } from "node:path"
import { bundledClient, candidates, matchRegistration, ownedClientRefusal, readHomeSettings, readRegistration, realFiles, registrationFile, sameRegistration, selectClient, windowEndpoint,
  type Client, type Files, type HomeSettings, type Registration, type WindowEndpoint } from "../core/binding.ts"
import type { Runner } from "../core/isc.ts"
import { launcherOf, type Launcher } from "../core/new-window.ts"
import { run, type RunConfig } from "../core/run.ts"
import { selectedService, type OwnedService, type WindowBinding } from "../core/service-v2.ts"
/** The one host read binding needs: the connected server's PID. Structural, so these rules need no host types. */
export type ServerInfoApi = { client: { server: { info: (input?: { signal?: AbortSignal }) => Promise<{ pid: number }> } } }

export type HomeBinding = {
  /** The registration's file, PID, native ID and endpoint: a different one is a different registration. */
  key: string
  /** This binding's revision: every completed bind has a new one. */
  rev: number
  endpoint: WindowEndpoint
  registration: Registration
  settings: HomeSettings
  /** The client the controls use, or why there is none (Stop server and Interrupt are then hidden). */
  client: Client | null; clientMissing: string | null
  /** The owned service a viewer-hint binding was proved against; the controls reclassify on their own. */
  viewerOwned?: OwnedService
  launcher: Launcher | string
}
export type Refused = { refused: string; rev?: number }
export type Bound = HomeBinding | Refused
export type Bindable = { api: ServerInfoApi; home: () => Bound | null }
/** The current binding's revision, or null when the window is unbound. */
export const revOf = (h: Bound | null) => h?.rev ?? null

/** The run settings for the current binding. An unbound window runs no ISC request, and no Interlink request without a client. */
export function configOf(home: Bound | null, base: Pick<RunConfig, "bun" | "iscCli">): RunConfig {
  if (!home) return { ...base, iscRootMissing: "this window is not bound to its service's home yet" }
  if ("refused" in home) return { ...base, iscRootMissing: home.refused }
  const client = home.client
  return {
    ...base, iscConfigHome: join(home.registration.home, "config"),
    ...(home.settings.root ? { iscRoot: home.settings.root } : { iscRootMissing: home.settings.rootMissing ?? "ISC has no root" }),
    ...(client ? { interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) } : {}),
  }
}

export const keyOf = (r: Pick<Registration, "file" | "pid" | "nativeID" | "url">) => `${r.file}\n${r.pid}\n${r.nativeID}\n${r.url}`
/** A runner for one client only, before the binding exists: the viewer hint's classification uses the bundled client and nothing else. */
const clientRunner = (client: Client, bun: string): Runner => (request, signal) =>
  run(request, { bun, iscCli: bun, interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) }, { signal })

export type BindInputs = { files?: Files; env?: Readonly<Record<string, string | undefined>>; argv?: readonly string[]; main?: string; classify?: typeof selectedService }
/**
 * Binds the window, in the order the rules require: find the endpoint; match the registration; for the viewer hint,
 * prove the owned classification with the bundled client and re-read the same registration before any settings are
 * read; read the home's settings; pick the client. The caller sets `rev`.
 */
export async function bindHome(api: ServerInfoApi, signal?: AbortSignal, inputs: BindInputs = {}): Promise<Omit<HomeBinding, "rev"> | Refused> {
  const files = inputs.files ?? realFiles, env = inputs.env ?? process.env, argv = inputs.argv ?? process.argv, main = inputs.main ?? Bun.main, classify = inputs.classify ?? selectedService
  const endpoint = windowEndpoint(argv, env)
  if ("refused" in endpoint) return endpoint
  const server = await api.client.server.info({ signal })
  const { list, problems } = candidates(env)
  const registration = matchRegistration(list, server.pid, files, endpoint)
  if ("refused" in registration) return { refused: [registration.refused, ...problems].join("; ") }
  const bundled = bundledClient(main, files)
  let viewerOwned: OwnedService | undefined
  if (registration.source === "viewer") {
    if ("missing" in bundled) return { refused: `the viewer hint cannot be proved: ${bundled.missing}` }
    const s = await classify(clientRunner(bundled, process.execPath), registration, process.cwd(), signal)
    if (s.kind !== "owned") return { refused: `the viewer hint does not name a service Interlink owns (${s.kind === "unknown" ? s.reason : "shared"})` }
    // The registration must still be the one classified: a service replaced during the classification is refused, before any settings are read.
    const again = readRegistration(registration.file, files)
    if ("problem" in again || !sameRegistration({ ...again, file: registration.file }, registration)) return { refused: "the viewer hint's registration changed while it was being classified" }
    viewerOwned = s
  }
  const settings = readHomeSettings(registration.home, files)
  const chosen = selectClient(settings, bundled, files)
  let client: Client | null = "missing" in chosen ? null : chosen, clientMissing: string | null = "missing" in chosen ? chosen.missing : null
  if (client && viewerOwned) { const refusal = ownedClientRefusal(client, viewerOwned.driver, files); if (refusal) { client = null; clientMissing = refusal } }
  return { key: keyOf(registration), endpoint, registration, settings, client, clientMissing, ...(viewerOwned ? { viewerOwned } : {}), launcher: launcherOf(settings.launcher, registration.base, process.platform) }
}

/**
 * A fresh proof before an effect: the bound registration file still records this window's server and endpoint,
 * unchanged. A replacement with a different PID fails it; a successor with the same PID is not distinguished here.
 */
export async function freshBinding(c: Bindable, signal?: AbortSignal, files: Files = realFiles): Promise<WindowBinding> {
  const h = c.home()
  if (!h) throw new Error("this window is not bound to its service's home yet")
  if ("refused" in h) throw new Error(h.refused)
  const file = registrationFile(h.registration.base)
  const server = await c.api.client.server.info({ signal })
  const r = readRegistration(file, files)
  if ("problem" in r) throw new Error(r.problem)
  if (r.pid !== server.pid || !sameRegistration({ ...r, file }, h.registration)) throw new Error("this window's server is no longer the service it was bound to")
  return { stateHome: h.registration.base, file, pid: h.registration.pid, nativeID: h.registration.nativeID, url: h.registration.url }
}
