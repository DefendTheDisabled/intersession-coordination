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
 * Which file: the server's own report (`experimental.paths.registration`), from the same answer as its PID, since the
 * file's name depends on the build's channel (`service-local.json` for a source run, `service-acf.json` for a compiled
 * ACF build). Where the server reports none (an older acf-opencode, or one without an absolute managed registration),
 * the source-run name is looked for, as before.
 *
 * Settings: acf-opencode's server info reports the service's own config folder (`experimental.paths.config`), so the
 * window reads ISC's settings there, wherever that folder is, from the server it has proved. An older acf-opencode
 * reports none; then the settings beside the registration's state folder are read (`<home>/config` beside
 * `<home>/state`), only when no link on the registration's path could put them in another home. Each ISC command the
 * console runs checks the settings file again first (settingsForChild).
 *
 * Root: the settings' `root`, else ISC's default root, `isc` in the service's own state folder, as its plugin uses:
 * the state folder the server reports (`experimental.paths.state`), else the folder its registration is in.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path"
import { stripJsonc } from "../../core/config.ts"
import { absentSync } from "../../core/entry.ts"
import { FULL_PATH, fullPathRefusal, fullyQualified, loopbackHost, SOURCE_RUN_REGISTRATION } from "../../core/service-location.ts"

/** The reads binding needs, injectable for tests. `real` and `read` answer null when the path is missing or unreadable. */
export type Files = {
  /**
   * `"file"` for a regular file, `"other"` for anything else (a link, a folder), `"unreadable"` when it cannot be
   * examined (no permission, for example), null only when it does not exist. Not followed.
   */
  kind(path: string): "file" | "other" | "unreadable" | null
  /** Whether the path itself is a symbolic link or, on Windows, a junction; `"unreadable"` or null as for `kind`. Not followed. */
  link(path: string): boolean | "unreadable" | null
  /**
   * Whether the path is absent as ISC's command line reads absence: nothing there (ENOENT). A part of the path that is
   * a file, not a folder (ENOTDIR on Linux), is not absence: the command line refuses such settings, so the window must
   * not take them as none. Without it, `kind` null stands for absence.
   */
  absent?(path: string): boolean
  real(path: string): string | null
  read(path: string): string | null
}
const missing = (e: unknown) => { const code = (e as { code?: unknown } | null)?.code; return code === "ENOENT" || code === "ENOTDIR" }
export const realFiles: Files = {
  kind: (path) => { try { const s = lstatSync(path); return s.isFile() && !s.isSymbolicLink() ? "file" : "other" } catch (e) { return missing(e) ? null : "unreadable" } },
  link: (path) => { try { return lstatSync(path).isSymbolicLink() } catch (e) { return missing(e) ? null : "unreadable" } },
  absent: (path) => absentSync(path),
  real: (path) => { try { return realpathSync.native(path) } catch { return null } },
  // Strict UTF-8, as ISC's command line reads its settings: bytes that are not UTF-8 are unreadable, not U+FFFD.
  read: (path) => { try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) } catch { return null } },
}

// Two kinds of comparison. samePath compares paths as given (by settings, the environment or a registration), where
// Windows folds case as its default folders do. sameReal and within compare real paths, as the filesystem resolved
// them, exactly: a real path carries the spelling on disk, and in a Windows folder that tells case apart, two names
// differing only in case are two files. Neither uses path.relative, which ignores case on Windows.
// resolve() already drops a trailing separator; on POSIX a backslash is part of a name, never a separator.
const norm = (p: string, platform = process.platform) => { const r = resolve(p); return platform === "win32" ? r.toLowerCase() : r }
export const samePath = (a: string, b: string, platform = process.platform) => norm(a, platform) === norm(b, platform)
export const sameReal = (a: string, b: string) => resolve(a) === resolve(b)
/** Two folders, by real path when both resolve; as spelled (samePath) only when either does not. */
const sameFolder = (a: string, b: string, files: Files) => { const ra = files.real(a), rb = files.real(b); return ra !== null && rb !== null ? sameReal(ra, rb) : samePath(a, b) }
const components = (p: string) => resolve(p).split(sep).filter((part, i) => part !== "" || i === 0)
/** True when real path `p` is real path `dir` or inside it, by whole components: `<dir>/..settings` is inside, `<dir>/../x` is not. */
export const within = (p: string, dir: string) => {
  const inner = components(p), outer = components(dir)
  return outer.length <= inner.length && outer.every((part, i) => part === inner[i])
}

/**
 * A regular file reached through no link: neither it nor any folder on its path is a symbolic link or junction.
 * Each component is examined itself, never by comparing the path's spelling with its real path: another spelling of
 * a folder whose names ignore case is no link, while a link to a folder whose name differs only in case is one.
 */
export function regularFile(path: string, files: Files): string | null {
  const kind = files.kind(path)
  if (kind === null) return `${path} was not found`
  if (kind === "unreadable") return `${path} could not be examined`
  if (kind !== "file") return `${path} is not a regular file`
  // From below the root (a drive, `/`, or a `\\server\share` share) down to the file itself.
  const full = resolve(path), root = parse(full).root, names = full.slice(root.length).split(sep).filter(Boolean)
  for (let i = 1; i <= names.length; i++) {
    const step = join(root, ...names.slice(0, i))
    const linked = files.link(step)
    if (linked === true) return `${path} is redirected: ${step} is a link`
    if (linked !== false) return `${path} could not be examined at ${step}`
  }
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
 * The settings file's real path, or why it is not read: it must be a regular file inside `scope` by real path, whether
 * it is the file itself or a link to another file in the same place. Settings choose a program the console runs and
 * the jobs it shows, so a file outside, which could be another home's, is never read. The caller reads the real path
 * returned, never the original name again, which a rename could point elsewhere meanwhile.
 */
export function settingsTarget(file: string, scope: string, files: Files): { real: string } | { refused: string } {
  if (files.kind(file) === "unreadable") return { refused: `${file} could not be examined` }
  const real = files.real(file), realScope = files.real(scope)
  if (real === null) return { refused: `${file} could not be resolved` }
  const kind = files.kind(real)
  if (kind === "unreadable") return { refused: `${file} could not be examined` }
  if (kind !== "file") return { refused: `${file} is not a regular file` }
  if (realScope === null || !within(real, realScope)) return { refused: `${file} is not inside the home` }
  return { real }
}

export type CandidateSource = "state" | "config" | "viewer"
export type Candidate = { base: string; source: CandidateSource }

/** Where this window's service may have registered, in order. Problems are reasons a candidate was not taken. */
export function candidates(env: Readonly<Record<string, string | undefined>>, home = homedir()): { list: Candidate[]; problems: string[] } {
  const list: Candidate[] = [], problems: string[] = []
  const add = (base: string, source: CandidateSource) => { if (!list.some((c) => samePath(c.base, base))) list.push({ base: resolve(base), source }) }
  const state = env.XDG_STATE_HOME
  if (state && !fullyQualified(state)) problems.push(fullPathRefusal("XDG_STATE_HOME", state))
  else if (!state && !fullyQualified(home)) problems.push(`the home folder is not ${FULL_PATH}, so its state folder is unknown; set XDG_STATE_HOME`)
  else add(state || join(home, ".local", "state"), "state")
  const config = env.XDG_CONFIG_HOME
  if (config && fullyQualified(config)) add(join(dirname(resolve(config)), "state"), "config")
  const hint = env.OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME
  if (hint !== undefined) { if (fullyQualified(hint)) add(hint, "viewer"); else problems.push(fullPathRefusal("Interlink's viewer state home", hint)) }
  return { list, problems }
}

export type Registration = { file: string; pid: number; nativeID: string; url: string; base: string; home: string; source: CandidateSource }
/** A state base's source-run registration: looked for only when the server reports none (reportedRegistration). */
export const registrationFile = (base: string) => join(base, "opencode", SOURCE_RUN_REGISTRATION)

/**
 * The registration file the server reports as its own (`experimental.paths.registration`), null when it reports none,
 * or why its report is unusable. An acf-opencode that reports one names its build channel's file. An older one reports
 * none, and so does a newer one with no absolute managed registration: the two cannot be told apart, so the source-run
 * name is then looked for, as before, and the PID and endpoint checks decide (a file that names neither binds nothing).
 * A reported file must be a full path in the state folder the same answer reports.
 */
export function reportedRegistration(paths: unknown): string | null | { refused: string } {
  if (!paths || typeof paths !== "object") return null
  const p = paths as { registration?: unknown; state?: unknown }
  if (p.registration === undefined || p.registration === null) return null
  if (typeof p.registration !== "string" || !fullyQualified(p.registration)) return { refused: `this window's server reports a registration that is not ${FULL_PATH}` }
  if (typeof p.state !== "string" || !samePath(dirname(p.registration), p.state)) return { refused: `this window's server reports a registration, ${p.registration}, outside the state folder it reports` }
  return p.registration
}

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
 * `--`, or else the registration in its own state folder (`folder`, `<state>/opencode`), which a default-mode window
 * connects through. Which file there is its build channel's, which the server reports (reportedRegistration).
 */
export type WindowEndpoint = { mode: "attach"; url: string } | { mode: "default"; folder: string }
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
  if (state && !fullyQualified(state)) return { refused: fullPathRefusal("XDG_STATE_HOME", state) }
  if (!state && !fullyQualified(home)) return { refused: `the home folder is not ${FULL_PATH}, so its state folder is unknown; set XDG_STATE_HOME` }
  return { mode: "default", folder: join(state || join(home, ".local", "state"), "opencode") }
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
 * through. A PID match at another endpoint is another service, however the numbers coincide. With the file the server
 * reports (`reported`), only a candidate whose `opencode` folder is physically the folder holding it is tried, and the
 * file is named through that candidate, so its home, source and file agree; without, each candidate's source-run
 * registration. Folders are compared by real path, exactly: a spelling that folds alike can name another folder in a
 * Windows folder that tells case apart, and a junction can name the same one.
 */
export function matchRegistration(list: readonly Candidate[], pid: number, files: Files, endpoint: WindowEndpoint, reported: string | null = null): Registration | { refused: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { refused: "this window's server did not report its PID" }
  const realFolder = reported === null ? null : files.real(dirname(reported))
  if (reported !== null && realFolder === null) return { refused: `this window's server registers at ${reported}, whose folder could not be resolved` }
  const tried = realFolder === null ? list : list.filter((c) => { const r = files.real(join(c.base, "opencode")); return r !== null && sameReal(r, realFolder) })
  if (!tried.length && reported !== null) return { refused: `this window's server registers at ${reported}, which is in none of this window's state folders` }
  const misses: string[] = []
  for (const c of tried) {
    const file = reported === null ? registrationFile(c.base) : join(c.base, "opencode", basename(reported))
    if (endpoint.mode === "default" && !sameFolder(dirname(file), endpoint.folder, files)) { misses.push(`${file} is not the registration this window connects through`); continue }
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
  /** The ISC root (the settings' `root`, else the default root in the service's state folder), or why there is none. */
  root: string | null; rootMissing: string | null
  /** `console.launcher` as written: validated where it is used (new-window.ts launcherOf). */
  launcher: unknown
  client: ClientSetting
  /** One reason per invalid `console` value; each hides only its own feature. */
  problems: string[]
  /** The file read, by real path, and the folder it had to be inside: what each ISC command checks again (settingsForChild). */
  real?: string; scope?: string
  /** Why the settings were not read (changed, unreadable, or not shown to be this service's). Absent when read or missing. */
  unread?: string
  /** No settings file where the proved server's settings are: the defaults apply, and each ISC command checks again that there is still none. */
  absent?: true
}
export const settingsFile = (home: string) => join(home, "config", "opencode", "isc.jsonc")

/**
 * Where the settings are read: the file, the folder a link there must stay inside, the `XDG_CONFIG_HOME` ISC's command
 * line is given, the root when the settings name none, and what to say when the file does not exist (null: no file
 * there is no settings, so the defaults apply); or why no settings can be shown to be this service's.
 */
export type SettingsLocation = { file: string; scope: string; configHome: string; root: string; missing: string | null }
/**
 * The settings beside the registration's state folder, for an acf-opencode that does not report its config folder.
 * A missing file there shows no jobs: such a home's settings, and the root they choose, may be elsewhere.
 */
export const siblingSettings = (home: string, stateFolder = join(home, "state", "opencode")): SettingsLocation => ({ file: settingsFile(home), scope: home, configHome: join(home, "config"),
  root: join(stateFolder, "isc"),
  missing: `no ISC settings at ${settingsFile(home)}, the config folder beside this service's state folder; a home whose config and state are not side by side shows no jobs with this acf-opencode` })

// The exact name ISC's command line appends (src/core/config.ts): where a folder tells case apart, another spelling is another file.
const named = (path: string, name: string) => basename(path) === name

/**
 * Where this service's settings are. The config folder the proved server reports (`opencode` under the service's
 * `XDG_CONFIG_HOME`), when it reports its folders; otherwise the folder beside the registration's state folder, but only
 * when the registration's path has no link on it: through a link, the folder beside it can be another home's. A report
 * without a usable config folder refuses rather than falling back to that guess.
 *
 * A link at the settings file may lead to another file inside the folder the settings are bounded by: the home holding
 * the reported config and state folders side by side, when the registration this window matched is in that state
 * folder; otherwise the reported config folder's parent. Only the proved server's report decides that, never where a
 * link to its state folder sits.
 */
export function settingsLocation(registration: Pick<Registration, "file" | "home">, reported: unknown, files: Files): SettingsLocation | { refused: string } {
  if (reported !== undefined) {
    const paths = reported && typeof reported === "object" && !Array.isArray(reported) ? reported as { config?: unknown; state?: unknown } : null
    const config = paths?.config
    if (typeof config !== "string" || !fullyQualified(config)) return { refused: `this service reports its folders, but its config folder is not ${FULL_PATH}, so where its settings are is unknown` }
    // ISC's command line finds its settings as <XDG_CONFIG_HOME>/opencode/isc.jsonc, so another folder name could not be given to it.
    if (!named(config, "opencode")) return { refused: `this service reports its config folder as ${config}, which is not an opencode folder, so ISC's command line could not be given it` }
    const folder = resolve(config), file = join(folder, "isc.jsonc"), configHome = dirname(folder)
    // The plugin's default root is in the service's own state folder: the one reported, else the one its registration is in.
    const state = typeof paths!.state === "string" && fullyQualified(paths!.state) ? resolve(paths!.state) : dirname(registration.file)
    return { file, scope: sharedHome(folder, paths!.state, registration, files) ?? configHome, configHome, root: join(state, "isc"), missing: null }
  }
  const linked = regularFile(registration.file, files)
  if (linked) return { refused: `${linked}, and this acf-opencode does not report where its service's settings are, so the settings beside it cannot be shown to be this service's` }
  return siblingSettings(registration.home, dirname(registration.file))
}

/**
 * The home holding the config and state folders the service reports side by side (`<home>/config/opencode` and
 * `<home>/state/opencode`), when the registration this window matched is physically in that state folder; else null.
 */
function sharedHome(config: string, state: unknown, registration: Pick<Registration, "file">, files: Files): string | null {
  if (typeof state !== "string" || !fullyQualified(state)) return null
  const home = dirname(dirname(config))
  const realHome = files.real(home), stateHome = files.real(dirname(dirname(resolve(state))))
  if (realHome === null || stateHome === null || !sameReal(realHome, stateHome)) return null
  const reported = files.real(state), registered = files.real(dirname(registration.file))
  return reported !== null && registered !== null && sameReal(reported, registered) ? home : null
}

/** Settings that were not read, with the reason: no root, and a client selection that is unknown, never absent. */
export const unreadSettings = (file: string, reason: string): HomeSettings => ({ file, root: null, rootMissing: reason, launcher: undefined, client: { kind: "unknown", reason }, problems: [], unread: reason })

/**
 * The settings an ISC command is given: the file the window read, its real path then, and the folder it had to be
 * inside; or, where the proved server's settings are, the file that was not there.
 */
export type ProvedSettings = { file: string; real: string; scope: string } | { file: string; absent: true }
/**
 * Checks the window's settings again just before an ISC command runs, and gives the `XDG_CONFIG_HOME` it reads them
 * through. The command opens `<XDG_CONFIG_HOME>/opencode/isc.jsonc` itself, so the file must still lead, inside its
 * folder, to the same real file the window read: a file edited in place still does; one now leading to another file
 * refuses until the console reads its settings again. The command is given the real file's own folder only when
 * `<that folder>/opencode/isc.jsonc`, spelled exactly as the command opens it, is a regular file resolving to that same
 * real file, so no link on the way is followed again; otherwise it is given the name the window checked, followed
 * through the link just checked. Settings that were not there must still not be there: a file that has appeared since
 * is read only once the window binds again, through the same checks. A change between this check and the command's
 * own read is not detected.
 */
export function settingsForChild(proved: ProvedSettings, files: Files): { configHome: string } | { refused: string } {
  const configHome = dirname(dirname(proved.file))
  if (!named(proved.file, "isc.jsonc") || !named(dirname(proved.file), "opencode")) return { refused: `ISC's command line cannot be given ${proved.file}` }
  if ("absent" in proved) return noSettings(proved.file, files) ? { configHome }
    : { refused: `ISC settings appeared at ${proved.file} after this window found none; the console reads them when this window next binds` }
  const now = settingsTarget(proved.file, proved.scope, files)
  if ("refused" in now) return { refused: `ISC's settings are not read: ${now.refused}` }
  if (!sameReal(now.real, proved.real)) return { refused: `${proved.file} now leads to another file than the one this window read; the console reads its settings again when this window next binds` }
  const physical = dirname(dirname(now.real)), opened = join(physical, "opencode", "isc.jsonc"), openedReal = files.kind(opened) === "file" ? files.real(opened) : null
  return openedReal !== null && sameReal(openedReal, now.real) ? { configHome: physical } : { configHome }
}

/** No settings file, as ISC's command line decides it (`absent`), so the defaults apply. */
const noSettings = (file: string, files: Files) => files.kind(file) === null && (files.absent?.(file) ?? true)

/** The home's `isc.jsonc`: `root` and the optional `console` key. The window part never writes it. */
export function readHomeSettings(home: string, files: Files, where: SettingsLocation = siblingSettings(home)): HomeSettings {
  const file = where.file
  const out: HomeSettings = { file, root: where.root, rootMissing: null, launcher: undefined, client: { kind: "absent" }, problems: [] }
  // No settings file: nothing is selected, and the default root applies where the proved server's settings are.
  const unread = (reason: string) => { out.root = null; out.rootMissing = reason; out.client = { kind: "unknown", reason }; out.unread = reason; return out }
  if (files.kind(file) === null) {
    if (!noSettings(file, files)) return unread(`ISC's settings at ${file} could not be examined: a part of that path is not a folder, or the file appeared while it was checked`)
    return where.missing === null ? { ...out, absent: true } : { ...out, root: null, rootMissing: where.missing }
  }
  const target = settingsTarget(file, where.scope, files)
  if ("refused" in target) return unread(`ISC's settings are not read: ${target.refused}`)
  const text = files.read(target.real)
  if (text === null) return unread(`ISC's settings in ${file} could not be read`)
  let v: unknown
  try { v = JSON.parse(stripJsonc(text)) } catch { return unread(`ISC's settings in ${file} are unreadable`) }
  if (!v || typeof v !== "object" || Array.isArray(v)) return unread(`ISC's settings in ${file} are unreadable`)
  out.real = target.real; out.scope = where.scope
  const s = v as Record<string, unknown>
  if ("root" in s) {
    if (typeof s.root === "string" && s.root && fullyQualified(s.root)) out.root = resolve(s.root)
    else { out.root = null; out.rootMissing = typeof s.root === "string" && s.root ? fullPathRefusal(`ISC's root in ${file}`, s.root) : `ISC's root in ${file} is not ${FULL_PATH}` }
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
    if (typeof k.interlinkV2 === "string" && fullyQualified(k.interlinkV2)) driver = resolve(k.interlinkV2)
    else invalid.push(typeof k.interlinkV2 === "string" && k.interlinkV2 ? fullPathRefusal(`'console.interlinkV2' in ${file}`, k.interlinkV2) : `'console.interlinkV2' in ${file} is not ${FULL_PATH}`)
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
  // Its bunfig.toml must be the regular file beside that real path, not a link: it chooses what Bun loads first.
  const config = join(dirname(driver), "bunfig.toml")
  if (regularFile(config, files)) return { missing: `Interlink's bunfig.toml was not found beside ${driver}` }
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
  return a && b && sameReal(a, b) ? null : "'console.interlinkV2' is not the Interlink driver that created this test service"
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
