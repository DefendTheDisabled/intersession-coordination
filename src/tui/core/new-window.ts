/**
 * Open in new window, host-neutral part. A new window is opened by the HOME's own launcher, as the user's windows are, never copied
 * from the window the console runs in: that may be an agent's watch window, whose program has no protected start flags and whose
 * environment is isolated (moved profile folders, dead proxies, the service password). The home's `console.launcher` setting is the
 * launcher's argument list, with `{folder}` and `{session}` each standing for one whole argument, as acf-opencode's launcher prints it,
 * and optionally `{window}`, the name the console gives the window it opens (CP-int-022 §3.8).
 * Windows Terminal starts a fresh tab (`--reloadEnvironment`, a new copy of the user's environment) whose whole program is that list.
 * The launcher sets the home's roots, picks the current build, starts OpenCode in its protected form, joins the home's registered
 * service and shows the session. Like any OpenCode window, the new one follows OpenCode's service rules: a registered service that
 * fails three health checks is replaced. The console starts one only just after proving its own server is the service registered in
 * its state home and that the home's service settings do not choose a private server.
 */
import { win32 } from "node:path"

/**
 * The home launcher a new window is opened through: its argument list (placeholders kept), its home (the folder holding the console's state
 * home), the two files a window it opens reads first, and whether it runs under cmd.exe, whose characters its folder must then avoid.
 * The list is a trusted launcher contract written by the install: the checks below catch a value copied from elsewhere or one Windows Terminal
 * would not pass intact, not a list that deliberately names this home while opening another.
 */
export type Launcher = { argv: readonly string[]; home: string; registration: string; serviceConfig: string; cmd: boolean }
export const FOLDER = "{folder}", SESSION = "{session}", WINDOW = "{window}"

const absolute = (p: string) => /^[A-Za-z]:[\\/]/.test(p)
/** A session ID as the host defines one (it starts with `ses`); what Windows Terminal can pass on is checked separately (passable). */
const nativeSession = (id: string) => id.startsWith("ses")
const safe = (s: string) => !/["\r\n\0]/.test(s)
/**
 * One argument Windows Terminal passes on intact: it splits its command line at `;` (its command separator), re-quotes an argument with a
 * space without escaping a final backslash, which then swallows the next argument, and expands `%NAME%` across the whole child command line
 * before starting it (WT 1.25.3131.0 ConptyConnection.cpp:55), with no escape. So `%` is refused too: a folder or launcher argument holding
 * it could become another after the console's checks. It quotes only an argument holding an ASCII space (AppCommandlineArgs.cpp:674–692), so a
 * tab would split one argument into two: refused. `&` and `^` are ordinary data unless the launcher runs under cmd.exe (CMD_META).
 */
export const passable = (s: string) => safe(s) && !/[;%\t]/.test(s) && !(/\s/.test(s) && /\\$/.test(s))
/** A directory as one passable argument: no trailing separator, except a drive root, which keeps its own (and has no space to need quotes). */
export const directoryArg = (p: string) => { const t = p.replace(/[\\/]+$/, ""); return /^[A-Za-z]:$/.test(t) ? `${t}\\` : t }
const norm = (p: string) => win32.resolve(p).replace(/[\\/]+$/, "").toLowerCase()

/**
 * Characters cmd.exe acts on: outside quotes `& | < > ^` (a folder without a space is not quoted, so `C:\a&b` would start `b`),
 * and `!` anywhere when delayed expansion is on (`/v:on`, or the user's registry setting), which can change the folder, or which home's script
 * runs, after these checks.
 */
const CMD_META = /[&|<>^"!]/
const isCmd = (program: string) => /^cmd(?:\.exe)?$/i.test(win32.basename(program))
/**
 * What cmd /c cannot take in its command's path: a space (a quoted command survives only in some forms) or a character cmd splits a command at,
 * `( ) , = ;` (`…\home(x)\acf.cmd` runs `…\home`). Only the command: commas and `=` in a forwarded folder pass through `%*`.
 */
const CMD_COMMAND = /[\s(),=;]/
const placeholder = (a: string) => a === FOLDER || a === SESSION || a === WINDOW
const inside = (p: string, home: string) => { const d = norm(p), h = norm(home); return d === h || d.startsWith(`${h}\\`) }

/**
 * The home's `console.launcher` setting as an argument list, or why it is not one (host-neutral). It must be a list of non-empty strings that starts with its
 * program and holds `{folder}` and `{session}` exactly once each, and `{window}` at most once, each as a whole argument: a placeholder inside a longer
 * argument would be spliced into a string, which is how a value stops being one argument.
 */
export function templateOf(option: unknown): string[] | string {
  if (option === undefined) return "no home launcher is set (console.launcher in the home's isc.jsonc)"
  if (!Array.isArray(option) || !option.length || !option.every((a) => typeof a === "string" && a.length > 0)) return "the home's console.launcher setting is not a list of arguments"
  const argv = option as string[]
  for (const p of [FOLDER, SESSION]) if (argv.filter((a) => a === p).length !== 1) return `the home's console.launcher setting must hold ${p} exactly once`
  if (argv.filter((a) => a === WINDOW).length > 1) return `the home's console.launcher setting may hold ${WINDOW} only once`
  if (argv.some((a) => !placeholder(a) && (a.includes(FOLDER) || a.includes(SESSION) || a.includes(WINDOW)))) return "the home's console.launcher setting puts a placeholder inside a longer argument; each must be a whole argument"
  if (placeholder(argv[0]!)) return "the home's console.launcher setting must start with its program"
  return argv
}

/**
 * The launcher the home's `console.launcher` setting describes, or why there is none. Its home is the folder holding the bound state home
 * (every v2 home keeps `<home>\state` and `<home>\config\opencode`), and the list must name that home or something in it, so a value copied
 * from another home's settings opens nothing here. Under cmd.exe its fixed arguments may hold none of cmd's characters, it must run its command
 * with /c or /k, and that command's path may hold neither a space nor one of `( ) , = ;` (CMD_COMMAND), so such a home uses the launcher's
 * Bun-direct value instead. No option, no new window:
 * there is no default and no copy of this window.
 *
 * `registration` is the registration this console is bound to, which its server reported (or, on an acf-opencode too
 * old to report one, the source-run file found in its state folder). The new window must join that service, so its
 * name, which follows the build's channel, is taken from there rather than assumed: the launch checks that file again,
 * and the home's service settings it reads are the file of the same name in `<home>\config\opencode`, as the service
 * names its settings after its registration. It must be in the bound state home's `opencode` folder. This assumes the
 * home's launcher starts a build of the running service's channel, as a home's launcher and service do; a launcher of
 * another channel would look for its own channel's service instead, which no check here sees.
 */
export function launcherOf(option: unknown, stateHome: string | undefined, platform: string, registration?: string): Launcher | string {
  if (platform !== "win32") return `new windows need Windows Terminal; this is ${platform}`
  const argv = templateOf(option)
  if (typeof argv === "string") return argv
  const fixed = argv.filter((a) => !placeholder(a))
  if (!fixed.every(passable)) return "the home's console.launcher setting holds an argument Windows Terminal cannot pass on intact"
  if (!stateHome || !absolute(stateHome) || win32.basename(win32.resolve(stateHome)).toLowerCase() !== "state") return "the bound state home is not a home's state folder"
  const home = win32.dirname(win32.resolve(stateHome))
  if (!fixed.some((a) => absolute(a) && inside(a, home))) return "the home's console.launcher setting names nothing in this console's home, so it could open another home's window"
  const cmd = isCmd(argv[0]!)
  if (cmd) {
    if (fixed.slice(1).some((a) => CMD_META.test(a))) return "the home's console.launcher setting runs cmd.exe with an argument holding a character cmd acts on (& | < > ^ !)"
    const c = argv.findIndex((a, i) => i > 0 && /^\/[ck]$/i.test(a)), command = argv[c + 1]
    if (c < 0 || command === undefined || placeholder(command)) return "the home's console.launcher setting runs cmd.exe without a command after /c"
    if (CMD_COMMAND.test(command)) return "the home's console.launcher setting runs cmd.exe on a command whose path has a space or one of ( ) , = ;, which cmd /c does not keep whole; use the launcher's Bun-direct value"
  }
  // Without one, the source-run name (core/service-location.ts SOURCE_RUN_REGISTRATION; this module imports only node:path).
  const file = registration ?? win32.join(home, "state", "opencode", "service-local.json")
  if (!absolute(file) || norm(win32.dirname(file)) !== norm(win32.join(home, "state", "opencode"))) return "this console's registration is not in its home's state folder, so a new window's service cannot be checked"
  return { argv, home, registration: file, serviceConfig: win32.join(home, "config", "opencode", win32.basename(file)), cmd }
}
/** The launcher list's fixed absolute paths (its program, script, home), each of which must exist before a launch. */
export const launcherPaths = (l: Pick<Launcher, "argv">) => l.argv.filter((a) => !placeholder(a) && absolute(a))

/**
 * Why the launcher cannot open this session's folder, or null: the folder must pass through Windows Terminal (and cmd.exe, when the
 * launcher runs under it) intact. Which folders a launcher accepts is the launcher's own rule, applied when it runs.
 */
export function folderRefusal(directory: string, launcher: Pick<Launcher, "cmd">): string | null {
  const d = directoryArg(directory)
  if (!absolute(directory) || !passable(d)) return "the session's folder cannot be passed on intact"
  return launcher.cmd && CMD_META.test(d) ? "the session's folder holds a character cmd.exe would act on (& | < > ^ !)" : null
}

/**
 * Why the launcher cannot take this session's ID as one argument, or null. Any ID the host issues (it starts with `ses`) is read and
 * offered, but the ID is substituted into the launcher's list after the list's own checks, so it must also pass through Windows Terminal
 * intact (passable) and, when the launcher runs under cmd.exe, hold none of the characters cmd acts on (CMD_META), as the folder must.
 */
export function sessionRefusal(sessionID: string, launcher: Pick<Launcher, "cmd">): string | null {
  if (!nativeSession(sessionID) || !passable(sessionID)) return "the session's ID cannot be passed on intact"
  return launcher.cmd && CMD_META.test(sessionID) ? "the session's ID holds a character cmd.exe would act on (& | < > ^ !)" : null
}

/**
 * True when the home's service settings choose a private server (`disabled: true`), which a default-mode window starts before it looks for
 * the registered service (server-connection.ts:47–48). The file also holds the service password: only this one field is read, and nothing
 * of it is reported. Like Core, missing or unreadable settings are none.
 */
export function choosesPrivateServer(text: string | null): boolean {
  if (text === null) return false
  try { const v = JSON.parse(text); return !!v && typeof v === "object" && !Array.isArray(v) && v.disabled === true } catch { return false }
}

/**
 * The signed-in user's LOCALAPPDATA as Windows records it (HKCU\Volatile Environment), from `reg.exe query` output. A watch window's own
 * LOCALAPPDATA and PATH point into its private folder, so Windows Terminal's alias is found from this instead.
 */
export function volatileLocalAppData(text: string | null): string | null {
  for (const line of (text ?? "").split(/\r?\n/)) {
    const m = /^\s+LOCALAPPDATA\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/i.exec(line)
    if (m) return absolute(m[1]!) && safe(m[1]!) ? m[1]! : null
  }
  return null
}
/**
 * Windows Terminal's WindowsApps alias. Never the package's own wt.exe, which PATH finds in a terminal tab: started from an isolated
 * environment it fails with EPERM even with the profile values restored, where the alias starts either way.
 */
export const terminalAlias = (localAppData: string) => win32.join(localAppData, "Microsoft", "WindowsApps", "wt.exe")

/**
 * Never handed on: the service password and every OpenCode setting, Bun options, and per-window or per-agent identities, including the window's
 * own name and watch-viewer mark (ACF_WT_WINDOW, ACF_WATCH_VIEWER), which a new window must never take from the one the console runs in.
 */
const DROPPED = /^(?:OPENCODE_.*|ICM_.*|BUN_.*|ISC_SESSION|ISC_HOST_PID|WT_SESSION|WT_PROFILE_ID|ACF_CONSOLE_OPEN|OC_WT_WINDOW|ACF_WT_WINDOW|ACF_WATCH_VIEWER)$/i
/**
 * The environment wt.exe is started with: this process's, minus DROPPED. The profile values are NOT restored: the alias starts without them,
 * and a tab that inherited a watch window's environment keeps its moved USERPROFILE, which the launcher's guard refuses.
 */
export function launchEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !DROPPED.test(k)) out[k] = v
  return out
}

/**
 * Linux has no supported terminal to open a window in, so there is no menu item: Details shows the launcher's list with this session
 * substituted, as one POSIX-quoted shell line the user can run in another terminal. The console starts nothing. Null without a valid list.
 */
export function launcherLine(option: unknown, input: { sessionID: string; directory: string }): string | null {
  const argv = templateOf(option)
  // Single quotes carry any character but NUL; a control character would act on the terminal it is shown in, so such an ID or folder gets no line.
  // A window name means nothing without Windows Terminal, so a template asking for one gives no line either.
  if (typeof argv === "string" || argv.includes(WINDOW) || !nativeSession(input.sessionID) || [input.sessionID, input.directory].some((s) => /[\u0000-\u001f\u007f-\u009f]/.test(s))) return null
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  return `To open this session in another terminal: ${argv.map((a) => quote(a === FOLDER ? input.directory : a === SESSION ? input.sessionID : a)).join(" ")}`
}

/**
 * The name of one window the console opens: the launchers' own form, `oc-YYYYMMDD-HHMMSS-` and 16 lowercase hexadecimal digits from 64
 * random bits (CP-ocp-131 §18.3). Minted for each window, never stored or reused. It starts with `oc-`, so it is never one of Windows Terminal's
 * reserved values (`new`, `-1`, `0`, `last`), and holds only letters, digits and hyphens, so never `;`, `%`, a space or a quote.
 */
export const WINDOW_NAME = /^oc-\d{8}-\d{6}-[0-9a-f]{16}$/
export function mintWindowName(now = new Date(), random = (n: number) => crypto.getRandomValues(new Uint8Array(n))): string {
  const two = (v: number) => String(v).padStart(2, "0")
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`, time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  return `oc-${day}-${time}-${[...random(8)].map((x) => x.toString(16).padStart(2, "0")).join("")}`
}

/**
 * The exact argument list: one fresh tab whose whole program is the launcher's list, each placeholder replaced by one whole argument, in a new
 * window: unnamed (`-w new`), or, when the launcher's list holds `{window}`, named with one freshly minted name used for both Windows Terminal's
 * window and `{window}`. A name not in the launchers' form is refused before anything starts. Nothing is joined into a string, encoded or given
 * to a shell by the console.
 */
export function terminalCommand(wt: string, launcher: Launcher, input: { sessionID: string; directory: string }, mint: () => string = mintWindowName): string[] {
  const refusal = sessionRefusal(input.sessionID, launcher) ?? folderRefusal(input.directory, launcher)
  if (refusal) throw new Error(refusal)
  const directory = directoryArg(input.directory)
  const name = launcher.argv.includes(WINDOW) ? mint() : null
  if (name !== null && (!WINDOW_NAME.test(name) || !passable(name))) throw new Error(`the window name '${name}' is not one the launcher makes`)
  const args = [wt, "-w", name ?? "new", "new-tab", "--reloadEnvironment", "--", ...launcher.argv.map((a) => a === FOLDER ? directory : a === SESSION ? input.sessionID : a === WINDOW ? name! : a)]
  if (!args.every(passable)) throw new Error("an argument cannot be passed on intact")
  return args
}
