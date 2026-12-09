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
import { bundledClient, candidates, matchRegistration, ownedClientRefusal, readHomeSettings, readRegistration, realFiles, reportedRegistration, sameRegistration, selectClient, settingsFile, settingsLocation,
  unreadSettings, windowEndpoint, type Client, type Files, type HomeSettings, type Registration, type WindowEndpoint } from "../core/binding.ts"
import type { Runner } from "../core/isc.ts"
import { launcherOf, type Launcher } from "../core/new-window.ts"
import { run, type RunConfig } from "../core/run.ts"
import { selectedService, type OwnedService, type SelectedService, type WindowBinding } from "../core/service-v2.ts"
/** The one host read binding needs: the connected server's PID, and the streams it lists. Structural, so these rules need no host types. */
export type ServerInfoApi = { client: { server: { info: (input?: { signal?: AbortSignal }) => Promise<{ pid: number; experimental?: unknown }> } } }

export const RECONNECTED = "this window reconnected to a different service than the one its console can reach; reopen this window"
export const UNLISTED = "the service this window's console reaches did not list its event streams, so it cannot be shown to be this window's service"
/**
 * The connected server's PID, read through the plugin's client, and proof that this client reaches the service the
 * window's event stream is on. A managed reconnect can move the window's own connection to a service at another
 * endpoint, and a plugin client that does not follow it still addresses the old one. Stream IDs are random per
 * subscription, so another service's list does not hold this window's ID: then the window is refused and asked to
 * reopen, never bound to a guess.
 *
 * The window's own-ID read and the server's stream list arrive together in acf-opencode. So a window that has the
 * read must also get a list holding its ID: a missing or malformed list proves nothing and refuses. Only a window
 * without the read (an older acf-opencode) is bound on the PID alone; the registration then checks that PID and
 * this window's endpoint, and Linux Stop server is never offered there.
 */
export async function serverProof(api: ServerInfoApi, ownID: (() => string | undefined) | undefined, signal?: AbortSignal): Promise<{ pid: unknown; paths?: unknown } | { refused: string }> {
  // The plugin's client is read here, at each call, so a host whose client follows a reconnect is used as it is now.
  const info = () => api.client.server.info({ signal })
  // The service's own folders come from the same answer as its PID, so they are the proved server's.
  const paths = (server: { experimental?: unknown }) => { const x = server.experimental as { paths?: unknown } | null | undefined; return x && typeof x === "object" ? x.paths : undefined }
  if (typeof ownID !== "function") { const server = await info(); return { pid: server.pid, paths: paths(server) } }
  const before = ownID()
  if (typeof before !== "string" || !before) return { refused: "this window's event stream is not connected right now" }
  const server = await info()
  if (ownID() !== before) return { refused: "this window's connection changed while it was being checked" }
  const x = server.experimental as { eventStreamIDs?: unknown } | null | undefined, ids = x && typeof x === "object" ? x.eventStreamIDs : undefined
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return { refused: UNLISTED }
  if (!ids.includes(before)) return { refused: RECONNECTED }
  return { pid: server.pid, paths: paths(server) }
}

export type HomeBinding = {
  /** The registration's file, PID, native ID and endpoint: a different one is a different registration. */
  key: string
  /** This binding's revision: every completed bind has a new one. */
  rev: number
  endpoint: WindowEndpoint
  registration: Registration
  settings: HomeSettings
  /** The `XDG_CONFIG_HOME` ISC's command line is given: the folder holding the settings read. */
  configHome: string
  /** The client the controls use, or why there is none (Stop server and Interrupt are then hidden). */
  client: Client | null; clientMissing: string | null
  /** The owned service a viewer-hint binding was proved against; the controls reclassify on their own. */
  viewerOwned?: OwnedService
  launcher: Launcher | string
}
/** `detail`, where present, is Interlink's own bounded refusal: technical Details only, never the general screens. */
export type Refused = { refused: string; rev?: number; detail?: string }
export type Bound = HomeBinding | Refused
export type Bindable = { api: ServerInfoApi; home: () => Bound | null; ownStreamID?: () => string | undefined }
/** The current binding's revision, or null when the window is unbound. */
export const revOf = (h: Bound | null) => h?.rev ?? null
/**
 * The service's and binding's parts of the technical Details line: the general reasons, which any screen may show,
 * and Interlink's own bounded refusals, which only this line shows.
 */
export const serviceTechnical = (service: SelectedService, h: Bound | null): (string | null | undefined)[] => [
  service.kind === "unknown" ? service.reason : null, service.kind === "unknown" ? service.detail : null,
  h && "refused" in h ? h.refused : h?.clientMissing, h && "refused" in h ? h.detail : null, ...(h && !("refused" in h) ? h.settings.problems : [])]

/** The run settings for the current binding. An unbound window runs no ISC request, and no Interlink request without a client. */
export function configOf(home: Bound | null, base: Pick<RunConfig, "bun" | "iscCli">): RunConfig {
  if (!home) return { ...base, iscRootMissing: "this window is not bound to its service's home yet" }
  if ("refused" in home) return { ...base, iscRootMissing: home.refused }
  const client = home.client
  const s = home.settings
  return {
    ...base, iscConfigHome: home.configHome,
    // The root only with the settings it came from, which each ISC command checks again before it runs: the file read,
    // or no file where the proved server's settings are. A root without that proof (settings unread, or missing where
    // they may be elsewhere) runs no ISC command.
    ...(s.root && s.real && s.scope ? { iscRoot: s.root, iscSettings: { file: s.file, real: s.real, scope: s.scope } }
      : s.root && s.absent ? { iscRoot: s.root, iscSettings: { file: s.file, absent: true as const } }
      : { iscRootMissing: s.root ? `ISC's settings in ${s.file} were not read for this binding, so no ISC command runs` : s.rootMissing ?? "ISC has no root" }),
    ...(client ? { interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) } : {}),
  }
}

export const keyOf = (r: Pick<Registration, "file" | "pid" | "nativeID" | "url">) => `${r.file}\n${r.pid}\n${r.nativeID}\n${r.url}`
/** A runner for one client only, before the binding exists: the viewer hint's classification uses the bundled client and nothing else. */
const clientRunner = (client: Client, bun: string): Runner => (request, signal) =>
  run(request, { bun, iscCli: bun, interlinkV2: client.driver, ...(client.config ? { interlinkV2Config: client.config } : {}), ...(client.legacy ? { interlinkV2Legacy: true } : {}) }, { signal })

export type BindInputs = { files?: Files; env?: Readonly<Record<string, string | undefined>>; argv?: readonly string[]; main?: string; classify?: typeof selectedService; ownID?: () => string | undefined }
/**
 * Binds the window, in the order the rules require: find the endpoint; read the server through a client proved to
 * reach the window's own connection; match the registration; for the viewer hint, prove the owned classification
 * with the bundled client and re-read the same registration before any settings are read; read the home's settings;
 * pick the client. The caller sets `rev`.
 */
export async function bindHome(api: ServerInfoApi, signal?: AbortSignal, inputs: BindInputs = {}): Promise<Omit<HomeBinding, "rev"> | Refused> {
  const files = inputs.files ?? realFiles, env = inputs.env ?? process.env, argv = inputs.argv ?? process.argv, main = inputs.main ?? Bun.main, classify = inputs.classify ?? selectedService
  const endpoint = windowEndpoint(argv, env)
  if ("refused" in endpoint) return endpoint
  const server = await serverProof(api, inputs.ownID, signal)
  if ("refused" in server) return server
  // The registration file the server reports, from the same answer as its PID; none from an older acf-opencode.
  const reported = reportedRegistration(server.paths)
  if (reported !== null && typeof reported === "object") return reported
  const { list, problems } = candidates(env)
  const registration = matchRegistration(list, server.pid as number, files, endpoint, reported)
  if ("refused" in registration) return { refused: [registration.refused, ...problems].join("; ") }
  const bundled = bundledClient(main, files)
  let viewerOwned: OwnedService | undefined
  if (registration.source === "viewer") {
    if ("missing" in bundled) return { refused: `the viewer hint cannot be proved: ${bundled.missing}` }
    const s = await classify(clientRunner(bundled, process.execPath), registration, process.cwd(), signal)
    if (s.kind !== "owned") return { refused: `the viewer hint does not name a service Interlink owns (${s.kind === "unknown" ? s.reason : "shared"})`, ...(s.kind === "unknown" && s.detail ? { detail: s.detail } : {}) }
    // The registration must still be the one classified: a service replaced during the classification is refused, before any settings are read.
    const again = readRegistration(registration.file, files)
    if ("problem" in again || !sameRegistration({ ...again, file: registration.file }, registration)) return { refused: "the viewer hint's registration changed while it was being classified" }
    viewerOwned = s
  }
  // The proved server's own config folder when it reports one; otherwise, only without links, the one beside its state.
  const where = settingsLocation(registration, server.paths, files)
  const settings = "refused" in where ? unreadSettings(settingsFile(registration.home), where.refused) : readHomeSettings(registration.home, files, where)
  const configHome = "refused" in where ? join(registration.home, "config") : where.configHome
  const chosen = selectClient(settings, bundled, files)
  let client: Client | null = "missing" in chosen ? null : chosen, clientMissing: string | null = "missing" in chosen ? chosen.missing : null
  if (client && viewerOwned) { const refusal = ownedClientRefusal(client, viewerOwned.driver, files); if (refusal) { client = null; clientMissing = refusal } }
  return { key: keyOf(registration), endpoint, registration, settings, configHome, client, clientMissing, ...(viewerOwned ? { viewerOwned } : {}), launcher: launcherOf(settings.launcher, registration.base, process.platform, registration.file) }
}

/**
 * A fresh proof before an effect: the bound registration file still records this window's server and endpoint,
 * unchanged. A replacement with a different PID fails it; a successor with the same PID is not distinguished here.
 */
export async function freshBinding(c: Bindable, signal?: AbortSignal, files: Files = realFiles): Promise<WindowBinding> {
  const h = c.home()
  if (!h) throw new Error("this window is not bound to its service's home yet")
  if ("refused" in h) throw new Error(h.refused)
  const file = h.registration.file
  const server = await serverProof(c.api, c.ownStreamID, signal)
  if ("refused" in server) throw new Error(server.refused)
  const r = readRegistration(file, files)
  if ("problem" in r) throw new Error(r.problem)
  if (r.pid !== server.pid || !sameRegistration({ ...r, file }, h.registration)) throw new Error("this window's server is no longer the service it was bound to")
  return { stateHome: h.registration.base, file, pid: h.registration.pid, nativeID: h.registration.nativeID, url: h.registration.url }
}
