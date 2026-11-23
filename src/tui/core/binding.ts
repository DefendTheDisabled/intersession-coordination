/**
 * Which service this window is on, and which home's settings it reads. A window part loaded from the service's
 * plugin list gets no options, so every input is found and proved by an observable fact: a registration that names
 * the endpoint this window connects to and the PID its server reports, a regular file that is not redirected, a real
 * path. Nothing here runs a program; the Interlink classification that some candidates also need is the adapter's
 * (v2/binding.ts).
 *
 * The endpoint comes from how OpenCode chose it, since the plugin interface does not expose the client's URL: an
 * attach-only window (`--server <url>`) connects to exactly that URL, and a default-mode window connects through
 * its own state folder's registration. A registration's URL means what it means in this process's network
 * namespace, as it does for OpenCode itself.
 *
 * Supported layout: a home keeps `<home>/config` and `<home>/state` side by side. The host tells a window neither
 * where its service's settings are nor which ISC root the service uses, so the settings beside the proved state
 * folder are the only ones it can show are this service's: another layout shows no jobs, and says why.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { stripJsonc } from "../../core/config.ts"
import { loopbackHost } from "../../core/service-location.ts"

/** The three reads binding needs, injectable for tests. `real` and `read` answer null when the path is missing or unreadable. */
export type Files = {
  /**
   * `"file"` for a regular file, `"other"` for anything else (a link, a folder), `"unreadable"` when it cannot be
   * examined (no permission, for example), null only when it does not exist. Not followed.
   */
  kind(path: string): "file" | "other" | "unreadable" | null
  real(path: string): string | null
  read(path: string): string | null
}
const missing = (e: unknown) => { const code = (e as { code?: unknown } | null)?.code; return code === "ENOENT" || code === "ENOTDIR" }
export const realFiles: Files = {
  kind: (path) => { try { const s = lstatSync(path); return s.isFile() && !s.isSymbolicLink() ? "file" : "other" } catch (e) { return missing(e) ? null : "unreadable" } },
  real: (path) => { try { return realpathSync.native(path) } catch { return null } },
  read: (path) => { try { return readFileSync(path, "utf8") } catch { return null } },
}

const norm = (p: string, platform = process.platform) => { const r = resolve(p).replace(/[\\/]+$/, ""); return platform === "win32" ? r.toLowerCase() : r }
export const samePath = (a: string, b: string, platform = process.platform) => norm(a, platform) === norm(b, platform)
/** True when `p` is `dir` or inside it. */
export const within = (p: string, dir: string, platform = process.platform) => {
  const rel = relative(norm(dir, platform), norm(p, platform))
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel))
}

/** A regular file that is not a link and whose real path is its own: no redirected folder on the way either. */
export function regularFile(path: string, files: Files): string | null {
  const kind = files.kind(path)
  if (kind === null) return `${path} was not found`
  if (kind === "unreadable") return `${path} could not be examined`
  if (kind !== "file") return `${path} is not a regular file`
  const real = files.real(path)
  if (real === null || !samePath(real, path)) return `${path} is redirected`
  return null
}

/**
 * A regular file that is the file of that name in its own folder, not a link to another file. The folders above it may
 * be links (a home kept on another disk, for example): the service writes its registration and this window reads it
 * through the same path, so both see the same file. A link in the registration's own place was put there by someone
 * else, since the service renames each new registration into place, and can name another home's service.
 */
export function ownFile(path: string, files: Files): string | null {
  const kind = files.kind(path)
  if (kind === null) return `${path} was not found`
  if (kind === "unreadable") return `${path} could not be examined`
  if (kind !== "file") return `${path} is not a regular file`
  const real = files.real(path), folder = files.real(dirname(path))
  if (real === null || folder === null || !samePath(real, join(folder, basename(path)))) return `${path} is redirected`
  return null
}

/**
 * Why a home's settings file is not read, or null: it must be a regular file inside the home by real path, whether it
 * is the file itself or a link to another file in the same home. Settings choose a program the console runs and the
 * jobs it shows, so a file outside the home, which could be another home's, is never read.
 */
function homeFileRefusal(file: string, home: string, files: Files): string | null {
  if (files.kind(file) === "unreadable") return `${file} could not be examined`
  const real = files.real(file), realHome = files.real(home)
  if (real === null) return `${file} could not be resolved`
  const kind = files.kind(real)
  if (kind === "unreadable") return `${file} could not be examined`
  if (kind !== "file") return `${file} is not a regular file`
  if (realHome === null || !within(real, realHome)) return `${file} is not inside the home`
  return null
}

export type CandidateSource = "state" | "config" | "viewer"
export type Candidate = { base: string; source: CandidateSource }

/** Where this window's service may have registered, in order. Problems are reasons a candidate was not taken. */
export function candidates(env: Readonly<Record<string, string | undefined>>, home = homedir()): { list: Candidate[]; problems: string[] } {
  const list: Candidate[] = [], problems: string[] = []
  const add = (base: string, source: CandidateSource) => { if (!list.some((c) => samePath(c.base, base))) list.push({ base: resolve(base), source }) }
  const state = env.XDG_STATE_HOME
  if (state && !isAbsolute(state)) problems.push("XDG_STATE_HOME is not an absolute path")
  else add(state || join(home, ".local", "state"), "state")
  const config = env.XDG_CONFIG_HOME
  if (config && isAbsolute(config)) add(join(dirname(resolve(config)), "state"), "config")
  const hint = env.OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME
  if (hint !== undefined) { if (hint && isAbsolute(hint)) add(hint, "viewer"); else problems.push("Interlink's viewer state home is not an absolute path") }
  return { list, problems }
}

export type Registration = { file: string; pid: number; nativeID: string; url: string; base: string; home: string; source: CandidateSource }
export const registrationFile = (base: string) => join(base, "opencode", "service-local.json")

/**
 * A local service endpoint as its origin (`http://127.0.0.1:28920`), or null. The rule ISC's own service client
 * applies to a registration: plain HTTP on a loopback address (any in 127.0.0.0/8, `[::1]` or `localhost`), with no
 * credentials, path, query or fragment.
 */
export function loopbackOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null
  let url: URL
  try { url = new URL(value) } catch { return null }
  return url.protocol === "http:" && loopbackHost(url.hostname) && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
    ? url.origin : null
}

/**
 * How this window reached its server, from OpenCode's own choice: `--server <url>` (or `--server=<url>`) before any
 * `--`, or else the registration in its own state folder, which a default-mode window connects through.
 */
export type WindowEndpoint = { mode: "attach"; url: string } | { mode: "default"; file: string }
export function windowEndpoint(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, home = homedir()): WindowEndpoint | { refused: string } {
  const end = argv.indexOf("--"), args = end < 0 ? argv : argv.slice(0, end), values: (string | undefined)[] = []
  args.forEach((a, i) => { if (a === "--server") values.push(args[i + 1]); else if (a.startsWith("--server=")) values.push(a.slice("--server=".length)) })
  if (values.length > 1) return { refused: "this window was started with more than one --server, so which service it is on is unclear" }
  if (values.length === 1) {
    const url = loopbackOrigin(values[0])
    return url ? { mode: "attach", url } : { refused: "this window is attached to a server that is not a local loopback address, so it is bound to no home" }
  }
  if (args.includes("--standalone")) return { refused: "this window runs a private server, which no home registers" }
  const state = env.XDG_STATE_HOME
  if (state && !isAbsolute(state)) return { refused: "XDG_STATE_HOME is not an absolute path" }
  return { mode: "default", file: registrationFile(state || join(home, ".local", "state")) }
}

/** A registration's `pid`, `id` and `url`, or why they are unusable. The service password beside them is neither kept nor reported. */
export function readRegistration(file: string, files: Files): { pid: number; nativeID: string; url: string } | { problem: string } {
  const irregular = ownFile(file, files)
  if (irregular) return { problem: irregular }
  let v: unknown
  try { v = JSON.parse(files.read(file) ?? "") } catch { return { problem: `${file} is unreadable` } }
  const r = v as { pid?: unknown; id?: unknown; url?: unknown } | null
  const url = r && typeof r === "object" ? loopbackOrigin(r.url) : null
  if (!r || typeof r !== "object" || !Number.isSafeInteger(r.pid) || (r.pid as number) <= 0 || typeof r.id !== "string" || !r.id || !url) return { problem: `${file} is unreadable` }
  return { pid: r.pid as number, nativeID: r.id, url }
}

/**
 * The first candidate whose registration names this window's endpoint and the PID its server reports. An attach-only
 * window takes a registration with its exact URL; a default-mode window takes only the registration it connects
 * through. A PID match at another endpoint is another service, however the numbers coincide.
 */
export function matchRegistration(list: readonly Candidate[], pid: number, files: Files, endpoint: WindowEndpoint): Registration | { refused: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { refused: "this window's server did not report its PID" }
  const misses: string[] = []
  for (const c of list) {
    const file = registrationFile(c.base)
    if (endpoint.mode === "default" && !samePath(file, endpoint.file)) { misses.push(`${file} is not the registration this window connects through`); continue }
    const r = readRegistration(file, files)
    if ("problem" in r) { misses.push(r.problem); continue }
    if (endpoint.mode === "attach" && r.url !== endpoint.url) { misses.push(`${file} names another endpoint`); continue }
    if (r.pid !== pid) { misses.push(`${file} names another service`); continue }
    return { file, pid, nativeID: r.nativeID, url: r.url, base: c.base, home: dirname(c.base), source: c.source }
  }
  return { refused: `no registration names this window's server (${misses.join("; ") || "no candidate"})` }
}
export const sameRegistration = (a: Pick<Registration, "file" | "pid" | "nativeID" | "url">, b: Pick<Registration, "file" | "pid" | "nativeID" | "url">) =>
  a.pid === b.pid && a.nativeID === b.nativeID && a.url === b.url && samePath(a.file, b.file)

/**
 * Which Interlink client the home's settings select: none (`absent`, so the bundled client), a named one, an
 * invalid selection, or `unknown` when the settings file exists but cannot be read as a settings document. Only a
 * settings file that does not exist, or one with no `console.interlinkV2`, is absent: not being able to read the
 * selection does not show there is none. Invalid and unknown never fall back to the bundle: they hide Stop server and
 * Interrupt session with their reason, and nothing else.
 */
export type ClientSetting = { kind: "absent" } | { kind: "named"; driver: string; legacy: boolean } | { kind: "invalid"; reason: string } | { kind: "unknown"; reason: string }
export type HomeSettings = {
  file: string
  /** The ISC root, or why there is none (`ISC has no root in <file>`). */
  root: string | null; rootMissing: string | null
  /** `console.launcher` as written: validated where it is used (new-window.ts launcherOf). */
  launcher: unknown
  client: ClientSetting
  /** One reason per invalid `console` value; each hides only its own feature. */
  problems: string[]
}
export const settingsFile = (home: string) => join(home, "config", "opencode", "isc.jsonc")

/** The home's `isc.jsonc`: `root` and the optional `console` key. The window part never writes it. */
export function readHomeSettings(home: string, files: Files): HomeSettings {
  const file = settingsFile(home)
  const out: HomeSettings = { file, root: null, rootMissing: `ISC has no root in ${file}`, launcher: undefined, client: { kind: "absent" }, problems: [] }
  // No settings file: nothing is selected. The window looks only in this home's config folder, beside the state folder
  // the service registers in: the one place it can show belongs to this service.
  if (files.kind(file) === null) return { ...out, rootMissing: `no ISC settings at ${file}, the config folder beside this service's state folder; a home whose config and state are not side by side shows no jobs` }
  const unread = (reason: string) => { out.rootMissing = reason; out.client = { kind: "unknown", reason }; return out }
  const refused = homeFileRefusal(file, home, files)
  if (refused) return unread(`ISC's settings are not read: ${refused}`)
  const text = files.read(file)
  if (text === null) return unread(`ISC's settings in ${file} could not be read`)
  let v: unknown
  try { v = JSON.parse(stripJsonc(text)) } catch { return unread(`ISC's settings in ${file} are unreadable`) }
  if (!v || typeof v !== "object" || Array.isArray(v)) return unread(`ISC's settings in ${file} are unreadable`)
  const s = v as Record<string, unknown>
  if ("root" in s) {
    if (typeof s.root === "string" && s.root && isAbsolute(s.root)) { out.root = resolve(s.root); out.rootMissing = null }
    else out.rootMissing = `ISC's root in ${file} is not an absolute path`
  }
  const c = s.console
  if (c === undefined) return out
  if (!c || typeof c !== "object" || Array.isArray(c)) {
    // An unreadable 'console' leaves every console setting unknown: the client selection too, so no control falls back to the bundle.
    const reason = `'console' in ${file} is not an object`
    out.problems.push(reason); out.client = { kind: "invalid", reason }; return out
  }
  const k = c as Record<string, unknown>
  out.launcher = k.launcher
  const invalid: string[] = []
  let driver: string | null = null, legacy = false
  if (k.interlinkV2 !== undefined) {
    if (typeof k.interlinkV2 === "string" && isAbsolute(k.interlinkV2)) driver = resolve(k.interlinkV2)
    else invalid.push(`'console.interlinkV2' in ${file} is not an absolute path`)
  }
  if (k.interlinkV2Legacy !== undefined) {
    if (typeof k.interlinkV2Legacy === "boolean") legacy = k.interlinkV2Legacy
    else invalid.push(`'console.interlinkV2Legacy' in ${file} is not true or false`)
  }
  if (legacy && k.interlinkV2 === undefined) invalid.push(`'console.interlinkV2Legacy' in ${file} needs 'console.interlinkV2'`)
  out.problems.push(...invalid)
  out.client = invalid.length ? { kind: "invalid", reason: invalid.join("; ") } : driver ? { kind: "named", driver, legacy } : { kind: "absent" }
  return out
}

/** An Interlink command-line client: its driver, and its `bunfig.toml` unless it is an explicitly selected legacy client. */
export type Client = { driver: string; config: string | null; legacy: boolean; origin: "bundled" | "settings" }

/**
 * The client bundled with this window's own build: the acf-opencode checkout `Bun.main` runs from
 * (`<checkout>/packages/cli/src/index.ts`) ships it at `acf/skills/sub-instance-interlink/`. Both files must be
 * regular and inside that checkout by real path; anything else is a damaged bundle, and nothing falls back.
 */
export function bundledClient(main: string | undefined, files: Files): Client | { missing: string } {
  const real = main ? files.real(main) : null
  const parts = real ? resolve(real).split(/[\\/]+/) : []
  const tail = parts.slice(-4).map((p) => process.platform === "win32" ? p.toLowerCase() : p).join("/")
  if (!real || tail !== "packages/cli/src/index.ts") return { missing: "this window does not run from an acf-opencode checkout, so Interlink's bundled client is not available" }
  const checkout = dirname(dirname(dirname(dirname(resolve(real)))))
  const dir = join(checkout, "acf", "skills", "sub-instance-interlink"), driver = join(dir, "oc-interlink-v2.ts"), config = join(dir, "bunfig.toml")
  for (const f of [driver, config]) {
    const irregular = regularFile(f, files), r = files.real(f)
    if (irregular || !r || !within(r, checkout)) return { missing: `Interlink's command-line client was not found at ${f}` }
  }
  return { driver, config, legacy: false, origin: "bundled" }
}

/**
 * The client the settings select: the bundled one only when none is named; a named one with its `bunfig.toml`, or
 * as the explicitly selected legacy client; an invalid selection is refused with its reason, never replaced.
 */
export function selectClient(settings: HomeSettings, bundled: Client | { missing: string }, files: Files): Client | { missing: string } {
  const s = settings.client
  if (s.kind === "absent") return bundled
  if (s.kind === "invalid") return { missing: `Interlink's client setting is invalid: ${s.reason}` }
  if (s.kind === "unknown") return { missing: `Interlink's client setting could not be read: ${s.reason}` }
  // The named file, or the file a link there leads to: the console runs it by its real path, with the bunfig.toml
  // installed beside that file. Whether it may drive an owned home is ownedClientRefusal's check, by real path.
  const isFile = (p: string | null): p is string => p !== null && files.kind(p) === "file"
  const driver = files.real(s.driver)
  if (!isFile(driver)) return { missing: `Interlink's command-line client was not found at ${s.driver}` }
  if (s.legacy) return { driver, config: null, legacy: true, origin: "settings" }
  const config = join(dirname(driver), "bunfig.toml")
  if (!isFile(files.real(config))) return { missing: `Interlink's bunfig.toml was not found beside ${driver}` }
  return { driver, config, legacy: false, origin: "settings" }
}

/**
 * Whether the selected client may drive an owned home: a settings client must be the driver that created the
 * service, by real path (`driver` in Interlink's receipt), and a legacy client never may. A bundled client is
 * Interlink's own to check.
 */
export function ownedClientRefusal(client: Client, creatingDriver: string | undefined, files: Files): string | null {
  if (client.origin !== "settings") return null
  if (client.legacy) return "an older Interlink client is accepted only for a home Interlink does not own"
  const a = files.real(client.driver), b = creatingDriver ? files.real(creatingDriver) : null
  return a && b && samePath(a, b) ? null : "'console.interlinkV2' is not the Interlink driver that created this test service"
}

/** This package's own ISC command line, from this module's folder (`src/tui/core`). Always the same ISC version as the window part. */
export const ownIscCli = (here: string) => join(here, "..", "..", "cli", "isc.ts")

/**
 * Why this window's own runtime cannot start ISC's command line or Interlink's client, or null. The console starts
 * them with the executable running the window (`process.execPath`), whatever its file is named. That works when the
 * window runs Bun on source files. A program built with `bun build --compile`, whose entry (`main`, Bun.main) lies in
 * Bun's embedded file system, would start its own program again instead. Which Bun version runs is not checked here.
 */
export function runtimeRefusal(main: string | undefined): string | null {
  return main && /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(main)
    ? "this window runs a compiled program, not Bun on source files, so it cannot start ISC's or Interlink's command line" : null
}
