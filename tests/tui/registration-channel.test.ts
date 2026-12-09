import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { realFiles, reportedRegistration, type Files } from "../../src/tui/core/binding.ts"
import { FULL_PATH } from "../../src/core/service-location.ts"
import type { Launcher } from "../../src/tui/core/new-window.ts"
import { bindHome, freshBinding, type HomeBinding, type Refused } from "../../src/tui/v2/binding.ts"
import { launchWindow, type WindowEffects } from "../../src/tui/v2/window.ts"

// Which registration the console binds when a home holds two build channels' files side by side: the source run's
// `service-local.json` and a compiled ACF build's `service-acf.json`, each naming its own service. A server that
// reports its own file (`experimental.paths.registration`) is bound through that file alone, and the other channel's
// file is never touched; a server too old to report one is looked for under the source-run name, as before.

const tmp = mkdtempSync(join(tmpdir(), "isc-registration-channel-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const URL_LOCAL = "http://127.0.0.1:28920", URL_ACF = "http://127.0.0.1:28921"
const PID_LOCAL = 1111, PID_ACF = 2222
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"

/** A home whose state folder holds both channels' registrations, and whose config folder both channels' service settings. */
function home() {
  const h = join(tmp, `h${n++}`), state = join(h, "state", "opencode"), config = join(h, "config", "opencode")
  const local = write(join(state, "service-local.json"), JSON.stringify({ pid: PID_LOCAL, id: "native_local", url: URL_LOCAL, password: "fixture-local" }))
  const acf = write(join(state, "service-acf.json"), JSON.stringify({ pid: PID_ACF, id: "native_acf", url: URL_ACF, password: "fixture-acf" }))
  write(join(config, "isc.jsonc"), JSON.stringify({ console: { launcher: [PWSH, "-NoProfile", "-File", join(h, "launch", "open.ps1"), "-Project", "{folder}", "-OpenSession", "{session}"] } }))
  return { h, state, config, local, acf, localConfig: join(config, "service-local.json"), acfConfig: join(config, "service-acf.json") }
}
type Home = ReturnType<typeof home>

/** Real files, with every path any check touches recorded. */
function spied() {
  const touched: string[] = []
  const t = <A extends unknown[], R>(f: (p: string, ...a: A) => R) => (p: string, ...a: A) => { touched.push(resolve(p)); return f(p, ...a) }
  const files: Files = { kind: t(realFiles.kind), link: t(realFiles.link), absent: t(realFiles.absent!), real: t(realFiles.real), read: t(realFiles.read) }
  return { files, touched, saw: (path: string) => touched.some((p) => p.toLowerCase() === resolve(path).toLowerCase()) }
}
/** The server info a window's client returns: a PID and the service's own paths, with or without its registration. */
const api = (pid: number, paths: Record<string, unknown>) => ({ client: { server: { info: async () => ({ pid, experimental: { paths } }) } } })
const paths = (x: Home, registration?: unknown) => ({ config: x.config, state: x.state, configDirs: [x.config], ...(registration === undefined ? {} : { registration }) })
const DEFAULT_ARGV = ["bun", "i.ts"]
const bind = (x: Home, pid: number, p: Record<string, unknown>, files: Files, argv = DEFAULT_ARGV) =>
  bindHome(api(pid, p), undefined, { files, env: { XDG_STATE_HOME: join(x.h, "state") }, argv, main: join(x.h, "no-checkout", "index.ts") })

describe("a server that reports its registration", () => {
  test("the compiled build's service binds through service-acf.json, and service-local.json is never touched", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_ACF, paths(x, x.acf), spy.files) as HomeBinding
    expect(b.registration).toMatchObject({ file: x.acf, pid: PID_ACF, nativeID: "native_acf", url: URL_ACF, base: join(x.h, "state"), home: x.h, source: "state" })
    expect(spy.saw(x.acf)).toBe(true)
    expect(spy.saw(x.local)).toBe(false)
    // A fresh proof before an effect reads the bound file again, and still not the other one.
    expect(await freshBinding({ api: api(PID_ACF, paths(x, x.acf)), home: () => ({ ...b, rev: 1 }) }, undefined, spy.files)).toEqual({ stateHome: join(x.h, "state"), file: x.acf, pid: PID_ACF, nativeID: "native_acf", url: URL_ACF })
    expect(spy.saw(x.local)).toBe(false)
  })
  test("the source run's service binds through service-local.json, and service-acf.json is never touched", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_LOCAL, paths(x, x.local), spy.files) as HomeBinding
    expect(b.registration).toMatchObject({ file: x.local, pid: PID_LOCAL, nativeID: "native_local" })
    expect(spy.saw(x.acf)).toBe(false)
  })
  test("an attach-only window takes the reported file when it names the window's exact endpoint", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_ACF, paths(x, x.acf), spy.files, ["bun", "i.ts", "--server", URL_ACF]) as HomeBinding
    expect(b.registration).toMatchObject({ file: x.acf, url: URL_ACF })
    expect(spy.saw(x.local)).toBe(false)
    const other = spied(), r = await bind(x, PID_ACF, paths(x, x.acf), other.files, ["bun", "i.ts", "--server", URL_LOCAL]) as Refused
    expect(r.refused).toContain("names another endpoint")
    expect(other.saw(x.local)).toBe(false)
  })
  test("the reported file must name the server's PID: a report naming the other channel's file is refused, not followed to the right one", async () => {
    const x = home(), spy = spied()
    const r = await bind(x, PID_ACF, paths(x, x.local), spy.files) as Refused
    expect(r.refused).toContain(`${x.local} names another service`)
    expect(spy.saw(x.acf)).toBe(false)
  })
  test("a report that is not a full path, is outside the reported state folder or is in none of the window's state folders binds nothing and reads no registration", async () => {
    const x = home(), elsewhere = join(tmp, `elsewhere${n++}`, "state", "opencode")
    write(join(elsewhere, "service-acf.json"), JSON.stringify({ pid: PID_ACF, id: "native_acf", url: URL_ACF }))
    const cases: [Record<string, unknown>, string][] = [
      [paths(x, "service-acf.json"), `reports a registration that is not ${FULL_PATH}`],
      [paths(x, 7), `reports a registration that is not ${FULL_PATH}`],
      [paths(x, join(x.h, "other", "service-acf.json")), "outside the state folder it reports"],
      [{ ...paths(x, join(elsewhere, "service-acf.json")), state: elsewhere }, "which is in none of this window's state folders"],
    ]
    for (const [p, why] of cases) {
      const spy = spied(), r = await bind(x, PID_ACF, p, spy.files) as Refused
      expect(r.refused).toContain(why)
      expect([spy.saw(x.acf), spy.saw(x.local), spy.saw(join(elsewhere, "service-acf.json"))]).toEqual([false, false, false])
    }
  })
  test("reportedRegistration: none without a report, the file with one, a refusal for a malformed one", () => {
    const x = home()
    for (const none of [undefined, null, "x", {}, { config: x.config, state: x.state }, paths(x, null)]) expect(reportedRegistration(none)).toBeNull()
    expect(reportedRegistration(paths(x, x.acf))).toBe(x.acf)
    expect(reportedRegistration({ registration: x.acf })).toEqual({ refused: expect.stringContaining("outside the state folder it reports") })
  })
})

describe("the reported file's folder is matched by real path", () => {
  // A Windows folder that tells case apart (fsutil's per-folder flag), or null where none can be made here.
  const caseSensitive = (() => {
    if (process.platform !== "win32") return null
    const d = join(tmp, "case-sensitive"); mkdirSync(d)
    const r = Bun.spawnSync(["fsutil", "file", "setCaseSensitiveInfo", d, "enable"], { stdout: "ignore", stderr: "ignore", windowsHide: true })
    return r.exitCode === 0 ? d : null
  })()
  test.skipIf(!caseSensitive)("in a folder that tells case apart, HOME's reported file is not taken as home's: the window is refused, and neither home's settings are read", async () => {
    const parent = join(caseSensitive!, `p${n++}`), lower = join(parent, "home"), upper = join(parent, "HOME")
    write(join(lower, "state", "opencode", "service-acf.json"), JSON.stringify({ pid: 3333, id: "native_lower", url: URL_ACF }))
    const upperFile = write(join(upper, "state", "opencode", "service-acf.json"), JSON.stringify({ pid: PID_ACF, id: "native_upper", url: URL_ACF }))
    write(join(lower, "config", "opencode", "isc.jsonc"), "{}"); write(join(upper, "config", "opencode", "isc.jsonc"), "{}")
    const spy = spied()
    // The viewer hint names HOME's state folder; candidates fold it into home's, as they always have, so HOME's file has no candidate.
    const r = await bindHome(api(PID_ACF, { config: join(upper, "config", "opencode"), state: join(upper, "state", "opencode"), configDirs: [], registration: upperFile }), undefined,
      { files: spy.files, env: { XDG_STATE_HOME: join(lower, "state"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: join(upper, "state") }, argv: ["bun", "i.ts", "--server", URL_ACF], main: join(parent, "none.ts") }) as Refused
    expect(r.refused).toContain("which is in none of this window's state folders")
    expect([spy.saw(join(lower, "config", "opencode", "isc.jsonc")), spy.saw(join(upper, "config", "opencode", "isc.jsonc")), spy.saw(join(lower, "state", "opencode", "service-acf.json"))]).toEqual([false, false, false])
  })
  test("a state folder reached through a link binds when the server reports the real folder, and the file is named through the window's own spelling", async () => {
    const x = home(), alias = join(tmp, `alias${n++}`), linkedState = join(alias, "state")
    mkdirSync(alias); symlinkSync(join(x.h, "state"), linkedState, process.platform === "win32" ? "junction" : "dir")
    const spy = spied()
    const b = await bindHome(api(PID_ACF, paths(x, x.acf)), undefined, { files: spy.files, env: { XDG_STATE_HOME: linkedState }, argv: DEFAULT_ARGV, main: join(x.h, "none.ts") }) as HomeBinding
    expect(b.registration).toMatchObject({ file: join(linkedState, "opencode", "service-acf.json"), pid: PID_ACF, base: linkedState, home: alias, source: "state" })
    expect(spy.saw(join(linkedState, "opencode", "service-local.json")) || spy.saw(x.local)).toBe(false)
  })
})

describe("a server too old to report its registration (control)", () => {
  test("the source run's service still binds through service-local.json, as in 1.0.1", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_LOCAL, paths(x), spy.files) as HomeBinding
    expect(b.registration).toMatchObject({ file: x.local, pid: PID_LOCAL })
    expect(spy.saw(x.acf)).toBe(false)
  })
  test("the compiled build's service is not found: only the source-run name is looked for, and the reported field is what finds it", async () => {
    const x = home(), spy = spied()
    const r = await bind(x, PID_ACF, paths(x), spy.files) as Refused
    expect(r.refused).toContain(`${x.local} names another service`)
    expect(spy.saw(x.acf)).toBe(false)
  })
})

describe.skipIf(process.platform !== "win32")("Open in new window joins the bound channel's service", () => {
  const effects = (reads: string[]): WindowEffects => ({
    exists: () => true, read: (p) => { reads.push(p); return realFiles.read(p) },
    registry: async () => "    LOCALAPPDATA    REG_SZ    C:\\Profiles\\fixture\\AppData\\Local\r\n",
    spawn: () => ({ exited: Promise.resolve(0) }), env: {}, timeoutMs: 50 })
  test("the launcher checks the bound registration and reads that channel's service settings; the other channel's are never read", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_ACF, paths(x, x.acf), spy.files) as HomeBinding
    const launcher = b.launcher as Launcher
    expect(typeof launcher).toBe("object")
    expect([launcher.registration, launcher.serviceConfig]).toEqual([x.acf, x.acfConfig])
    // The other channel's settings choose a private server; the bound channel's do not. Only the bound channel's are read.
    write(x.localConfig, JSON.stringify({ disabled: true })); write(x.acfConfig, JSON.stringify({ port: 4096 }))
    const reads: string[] = []
    expect(await launchWindow(launcher, "ses_a", x.h, effects(reads))).toEqual({ kind: "handed-off" })
    expect(reads).toEqual([x.acfConfig])
    // Control: the bound channel's own settings choosing a private server refuse the launch.
    write(x.acfConfig, JSON.stringify({ disabled: true }))
    expect((await launchWindow(launcher, "ses_a", x.h, effects([]))).kind).toBe("failed")
  })
  test("with {window} in the launcher, the compiled build's window is named once, the same name in both places, and only its channel's settings are read (CP-int-022 with the reported registration)", async () => {
    const x = home(), spy = spied()
    write(join(x.config, "isc.jsonc"), JSON.stringify({ console: { launcher: [PWSH, "-NoProfile", "-File", join(x.h, "launch", "open.ps1"), "-Project", "{folder}", "-OpenSession", "{session}", "-WindowName", "{window}"] } }))
    const b = await bind(x, PID_ACF, paths(x, x.acf), spy.files) as HomeBinding
    const launcher = b.launcher as Launcher
    expect([launcher.registration, launcher.serviceConfig]).toEqual([x.acf, x.acfConfig])
    write(x.localConfig, JSON.stringify({ disabled: true })); write(x.acfConfig, JSON.stringify({ port: 4096 }))
    const reads: string[] = [], spawned: string[][] = []
    const fx = { ...effects(reads), spawn: (command: string[]) => { spawned.push(command); return { exited: Promise.resolve(0) } } }
    expect(await launchWindow(launcher, "ses_a", x.h, fx)).toEqual({ kind: "handed-off" })
    expect(reads).toEqual([x.acfConfig])
    const argv = spawned[0]!, named = argv[argv.indexOf("-w") + 1]!, last = argv.at(-1)!
    expect(named).toMatch(/^oc-\d{8}-\d{6}-[0-9a-f]{16}$/)
    expect([argv[argv.indexOf("-WindowName") + 1], last]).toEqual([named, named])
    expect(argv).not.toContain("{window}")
  })
  test("the source run's binding keeps 1.0.1's files, and a registration outside the home's state folder offers no new window", async () => {
    const x = home(), spy = spied()
    const b = await bind(x, PID_LOCAL, paths(x), spy.files) as HomeBinding
    expect([(b.launcher as Launcher).registration, (b.launcher as Launcher).serviceConfig]).toEqual([x.local, x.localConfig])
    const { launcherOf } = await import("../../src/tui/core/new-window.ts")
    const option = [PWSH, "-NoProfile", "-File", join(x.h, "launch", "open.ps1"), "-Project", "{folder}", "-OpenSession", "{session}"]
    expect(launcherOf(option, join(x.h, "state"), "win32", join(x.h, "elsewhere", "service-acf.json"))).toBe("this console's registration is not in its home's state folder, so a new window's service cannot be checked")
  })
})
