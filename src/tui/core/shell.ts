/**
 * Open a file in its default app: the console's one effect outside ISC and Interlink besides copying, which uses
 * OpenTUI's clipboard (core/clipboard.ts). On Windows it copies `open` 10.1.2's PowerShell `Start` (sindresorhus/open
 * index.js; see THIRD_PARTY_NOTICES), from a
 * hidden child: the path is a PowerShell single-quoted literal inside an encoded command, so spaces, `'`, `&` and `%`
 * are inert. On Linux it runs `xdg-open <path>` as a plain argument list, in a desktop-scoped environment. Other
 * platforms answer `unsupported: <platform>`. Nothing is ever killed: an open request may still act after the
 * display deadline.
 */
import { spawn } from "node:child_process"
import { cleanEnvironment, type Spawner } from "./run.ts"

export type ShellResult = { ok: true } | { ok: false; reason: string }
type Options = { spawner?: Spawner; env?: Record<string, string | undefined>; platform?: string; waitMs?: number; which?: (name: string) => string | null }

const POWERSHELL = () => `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
export const psLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`

/** What `xdg-open` may need to reach the user's desktop, and nothing of OpenCode's or the service's. */
export const DESKTOP = ["HOME", "PATH", "LANG", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_CURRENT_DESKTOP", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"] as const
export function desktopEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of DESKTOP) { const v = source[name]; if (v !== undefined) env[name] = v }
  return env
}

function child(program: string, args: string[], env: Record<string, string>, o: Options, explain: (code: number | null, out: string) => string): Promise<ShellResult> {
  return new Promise((resolve) => {
    let out = "", done = false
    const end = (r: ShellResult) => { if (!done) { done = true; resolve(r) } }
    try {
      const c = (o.spawner ?? spawn)(program, args, { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: false })
      c.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8") })
      c.on("error", (e: Error) => end({ ok: false, reason: e.message }))
      c.on("close", (code: number | null) => end(code === 0 ? { ok: true } : { ok: false, reason: explain(code, out.trim()) }))
      // Never killed: an open request may still act after this display deadline.
      setTimeout(() => end({ ok: false, reason: "no answer yet: it may still open" }), o.waitMs ?? 15_000).unref?.()
    } catch (e) { end({ ok: false, reason: String(e) }) }
  })
}

/** Opens `path` with its default app, from a hidden child (no console window). */
export function openInDefaultApp(path: string, o: Options = {}): Promise<ShellResult> {
  const platform = o.platform ?? process.platform, env = o.env ?? process.env
  if (platform === "win32") {
    const script = `try { Start-Process -FilePath ${psLiteral(path)} -ErrorAction Stop } catch { $_.Exception.Message; exit 1 }`
    const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'; ${script}`, "utf16le").toString("base64")
    // No -ExecutionPolicy: the policy governs script files, and an encoded command runs under the user's own policy.
    return child(POWERSHELL(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], cleanEnvironment(env), o, (code, out) => out || `exit ${code}`)
  }
  if (platform === "linux") {
    const desktop = desktopEnvironment(env)
    const found = (o.which ?? ((name) => Bun.which(name, { PATH: desktop.PATH ?? "" })))("xdg-open")
    if (!found) return Promise.resolve({ ok: false, reason: "xdg-open was not found" })
    return child(found, [path], desktop, o, (code) => `xdg-open answered ${code}`)
  }
  return Promise.resolve({ ok: false, reason: `unsupported: ${platform}` })
}
