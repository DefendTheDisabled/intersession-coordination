/**
 * Which service this window is on, and which home's settings it reads. A window part loaded from the service's
 * plugin list gets no options, so every input is found and proved by an observable fact: a registration whose PID
 * is the connected server's, a regular file that is not redirected, a real path. Nothing here runs a program;
 * the Interlink classification that some candidates also need is the adapter's (v2/binding.ts).
 *
 * Supported layout: a home keeps `<home>/config` and `<home>/state` side by side. A registration PID proves which
 * service the window is on, not the layout, so another layout is unsupported and not detected.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { stripJsonc } from "../../core/config.ts"

/** The three reads binding needs, injectable for tests. Each answers null when the path is missing or unreadable. */
export type Files = {
  /** `"file"` for a regular file, `"other"` for anything else (a link, a folder), null when missing. Not followed. */
  kind(path: string): "file" | "other" | null
  real(path: string): string | null
  read(path: string): string | null
}
export const realFiles: Files = {
  kind: (path) => { try { const s = lstatSync(path); return s.isFile() && !s.isSymbolicLink() ? "file" : "other" } catch { return null } },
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
  if (kind !== "file") return `${path} is not a regular file`
  const real = files.real(path)
  if (real === null || !samePath(real, path)) return `${path} is redirected`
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

export type Registration = { file: string; pid: number; nativeID: string; base: string; home: string; source: CandidateSource }
export const registrationFile = (base: string) => join(base, "opencode", "service-local.json")

/**
 * The first candidate whose registration records the connected server's PID. Only `pid` and `id` are read:
 * the file also holds the service password, which is neither kept nor reported.
 */
export function matchRegistration(list: readonly Candidate[], pid: number, files: Files): Registration | { refused: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { refused: "this window's server did not report its PID" }
  const misses: string[] = []
  for (const c of list) {
    const file = registrationFile(c.base), irregular = regularFile(file, files)
    if (irregular) { misses.push(irregular); continue }
    let v: unknown
    try { v = JSON.parse(files.read(file) ?? "") } catch { misses.push(`${file} is unreadable`); continue }
    const r = v as { pid?: unknown; id?: unknown } | null
    if (!r || typeof r !== "object" || !Number.isSafeInteger(r.pid) || (r.pid as number) <= 0 || typeof r.id !== "string" || !r.id) { misses.push(`${file} is unreadable`); continue }
    if (r.pid !== pid) { misses.push(`${file} names another service`); continue }
    return { file, pid, nativeID: r.id, base: c.base, home: dirname(c.base), source: c.source }
  }
  return { refused: `no registration names this window's server (${misses.join("; ") || "no candidate"})` }
}
export const sameRegistration = (a: Pick<Registration, "file" | "pid" | "nativeID">, b: Pick<Registration, "file" | "pid" | "nativeID">) =>
  a.pid === b.pid && a.nativeID === b.nativeID && samePath(a.file, b.file)

export type HomeSettings = {
  file: string
  /** The ISC root, or why there is none (`ISC has no root in <file>`). */
  root: string | null; rootMissing: string | null
  /** `console.launcher` as written: validated where it is used (new-window.ts launcherOf). */
  launcher: unknown
  interlinkV2: string | null; interlinkV2Legacy: boolean
  /** One reason per invalid `console` value; each hides only its own feature. */
  problems: string[]
}
export const settingsFile = (home: string) => join(home, "config", "opencode", "isc.jsonc")

/** The home's `isc.jsonc`: `root` and the optional `console` key. The window part never writes it. */
export function readHomeSettings(home: string, files: Files): HomeSettings {
  const file = settingsFile(home)
  const out: HomeSettings = { file, root: null, rootMissing: `ISC has no root in ${file}`, launcher: undefined, interlinkV2: null, interlinkV2Legacy: false, problems: [] }
  if (files.kind(file) === null) return out
  const irregular = regularFile(file, files), realHome = files.real(home)
  if (irregular || !realHome || !within(files.real(file) ?? file, realHome)) { out.rootMissing = `ISC's settings are not read: ${irregular ?? `${file} is not inside the home`}`; return out }
  let v: unknown
  try { v = JSON.parse(stripJsonc(files.read(file) ?? "")) } catch { out.rootMissing = `ISC's settings in ${file} are unreadable`; return out }
  if (!v || typeof v !== "object" || Array.isArray(v)) { out.rootMissing = `ISC's settings in ${file} are unreadable`; return out }
  const s = v as Record<string, unknown>
  if ("root" in s) {
    if (typeof s.root === "string" && s.root && isAbsolute(s.root)) { out.root = resolve(s.root); out.rootMissing = null }
    else out.rootMissing = `ISC's root in ${file} is not an absolute path`
  }
  const c = s.console
  if (c === undefined) return out
  if (!c || typeof c !== "object" || Array.isArray(c)) { out.problems.push(`'console' in ${file} is not an object`); return out }
  const k = c as Record<string, unknown>
  out.launcher = k.launcher
  if (k.interlinkV2 !== undefined) {
    if (typeof k.interlinkV2 === "string" && isAbsolute(k.interlinkV2)) out.interlinkV2 = resolve(k.interlinkV2)
    else out.problems.push(`'console.interlinkV2' in ${file} is not an absolute path`)
  }
  if (k.interlinkV2Legacy !== undefined) {
    if (typeof k.interlinkV2Legacy === "boolean") out.interlinkV2Legacy = k.interlinkV2Legacy
    else out.problems.push(`'console.interlinkV2Legacy' in ${file} is not true or false`)
  }
  if (out.interlinkV2Legacy && !out.interlinkV2) { out.interlinkV2Legacy = false; out.problems.push(`'console.interlinkV2Legacy' in ${file} needs 'console.interlinkV2'`) }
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

/** The client `console.interlinkV2` names: with its `bunfig.toml`, or as the explicitly selected legacy client. */
export function settingsClient(settings: HomeSettings, files: Files): Client | { missing: string } | null {
  if (!settings.interlinkV2) return null
  const driver = settings.interlinkV2, irregular = regularFile(driver, files)
  if (irregular) return { missing: `Interlink's command-line client was not found at ${driver}` }
  if (settings.interlinkV2Legacy) return { driver, config: null, legacy: true, origin: "settings" }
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
  return a && b && samePath(a, b) ? null : "'console.interlinkV2' is not the Interlink driver that created this test service"
}

/** This package's own ISC command line, from this module's folder (`src/tui/core`). Always the same ISC version as the window part. */
export const ownIscCli = (here: string) => join(here, "..", "..", "cli", "isc.ts")

/** Bun itself: the runtime this window runs on, by its basename. */
export const bunOk = (exe: string) => /^bun(\.exe)?$/i.test(basename(exe))
