/**
 * Open in new window: the Windows Terminal hand-off through the home's launcher. The console waits only for wt.exe's
 * own answer, never for the window, and kills nothing; what the launcher then does shows in the new tab.
 */
import { lstatSync, readFileSync } from "node:fs"
import { choosesPrivateServer, folderRefusal, launchEnvironment, sessionRefusal, launcherPaths, terminalAlias, terminalCommand, volatileLocalAppData, type Launcher } from "../core/new-window.ts"

export type Handoff = { kind: "handed-off" } | { kind: "failed"; reason: string } | { kind: "unknown"; reason: string }
export type WindowEffects = {
  exists: (path: string) => boolean
  /** The text of a file, or null when it is missing or unreadable. */
  read: (path: string) => string | null
  /** `reg.exe query "HKCU\Volatile Environment"` output, or null when it could not be read. */
  registry: () => Promise<string | null>
  spawn: (command: string[], options: { env: Record<string, string>; cwd: string }) => { exited: Promise<number> }
  env: Readonly<Record<string, string | undefined>>
  timeoutMs: number
}
const reg = async (): Promise<string | null> => {
  try {
    const child = Bun.spawn([`${process.env.SystemRoot || "C:\\Windows"}\\System32\\reg.exe`, "query", "HKCU\\Volatile Environment"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true })
    const timer = setTimeout(() => child.kill(), 5_000)
    try { const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]); return code === 0 ? text : null } finally { clearTimeout(timer) }
  } catch { return null }
}
/**
 * Present: the entry exists, read without following it. Windows Terminal's WindowsApps alias is an app execution link that cannot be stat'ed
 * (EACCES), and Bun's existsSync answers differently for it by version (true on 1.4.2, false on 1.3.14); lstat sees it on both.
 */
export const present = (path: string) => { try { lstatSync(path); return true } catch { return false } }
const real: WindowEffects = {
  exists: present,
  read: (path) => { try { return readFileSync(path, "utf8") } catch { return null } },
  registry: reg,
  // A plain argument list to the absolute alias path, as N2 qualified: no cmd.exe between the console and wt.exe (a launcher list may itself run
  // under cmd.exe in the new tab, CMD_META), and no hidden-window flag, which Windows Terminal could apply to its window.
  spawn: (command, options) => { const child = Bun.spawn(command, { ...options, stdin: "ignore", stdout: "ignore", stderr: "ignore" }); child.unref(); return child },
  env: process.env,
  timeoutMs: 15_000,
}

export async function launchWindow(launcher: Launcher, sessionID: string, directory: string, effects: WindowEffects = real): Promise<Handoff> {
  const refusal = sessionRefusal(sessionID, launcher) ?? folderRefusal(directory, launcher)
  if (refusal) return { kind: "failed", reason: refusal }
  if (!effects.exists(directory)) return { kind: "failed", reason: `the session's directory does not exist: ${directory}` }
  // The launcher list's own paths (its program, script or home); a bare program name is left to Windows Terminal.
  for (const p of launcherPaths(launcher)) if (!effects.exists(p)) return { kind: "failed", reason: `the home's launcher was not found: ${p}` }
  // Read just before the launch: settings that now choose a private server would give the new window its own server instead of the home's.
  if (choosesPrivateServer(effects.read(launcher.serviceConfig))) return { kind: "failed", reason: "not opened: the home's service settings choose a private server (disabled), so a new window would not join this window's server" }
  const local = volatileLocalAppData(await effects.registry())
  if (!local) return { kind: "failed", reason: "Windows did not report this user's LOCALAPPDATA, so Windows Terminal could not be found" }
  const wt = terminalAlias(local)
  if (!effects.exists(wt)) return { kind: "failed", reason: `Windows Terminal (wt.exe) was not found: ${wt}` }
  let command: string[]
  try { command = terminalCommand(wt, launcher, { sessionID, directory }) } catch (e) { return { kind: "failed", reason: e instanceof Error ? e.message : String(e) } }
  let child
  try { child = effects.spawn(command, { env: launchEnvironment(effects.env), cwd: directory }) }
  catch (e) { return { kind: "failed", reason: `Windows Terminal could not be started: ${e instanceof Error ? e.message : String(e)}` } }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), effects.timeoutMs) })
  try {
    const code = await Promise.race([child.exited, late])
    if (code === "late") return { kind: "unknown", reason: `Windows Terminal did not answer within ${Math.round(effects.timeoutMs / 1000)} s; a window may still open` }
    return code === 0 ? { kind: "handed-off" } : { kind: "failed", reason: `Windows Terminal answered ${code}` }
  } finally { clearTimeout(timer) }
}
