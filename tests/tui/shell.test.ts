import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { DESKTOP, openInDefaultApp } from "../../src/tui/core/shell.ts"

// Open a plan in its default app: what the console's own wrapper asks of the system, and what it reports. The child
// is a stand-in, so these show the request and the reading of its answer; that a desktop actually opens the file is a
// walk on that desktop.

type Spawned = { program: string; args: string[]; options: any; kills: number }
/** A child that answers `code` (or errors, or never answers), recording what it was asked. */
function spawner(answer: { code?: number | null; error?: string; never?: true }) {
  const seen: Spawned[] = []
  const spawn = ((program: string, args: string[], options: any) => {
    const c: any = new EventEmitter(), s: Spawned = { program, args, options, kills: 0 }; seen.push(s)
    c.stdout = new EventEmitter(); c.kill = () => { s.kills++ }
    queueMicrotask(() => { if (answer.never) return; if (answer.error) c.emit("error", new Error(answer.error)); else { if (answer.code !== 0) c.stdout.emit("data", Buffer.from("it said no\n")); c.emit("close", answer.code ?? 0) } })
    return c
  }) as any
  return { spawn, seen }
}
const PATH = "/home/fixture/plans/a b/it's; $(x) & %y%/plan.md"
const ENV = { HOME: "/home/fixture", PATH: "/usr/bin", DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus", XDG_RUNTIME_DIR: "/run/user/1",
  OPENCODE_SESSION_ID: "ses_x1", ISC_SESSION: "ses_x1", ICM_SESSION_ID: "ses_x1", OPENCODE_SERVICE_FILE: "/s.json", ISC_HOST_PID: "9", XDG_STATE_HOME: "/h/state", OPENCODE_PASSWORD: "secret", OPENCODE_INTERLINK_V2_STATE_ROOT: "/r" }
const IDENTITY = ["OPENCODE_SESSION_ID", "ISC_SESSION", "ICM_SESSION_ID", "OPENCODE_SERVICE_FILE", "ISC_HOST_PID", "OPENCODE_PASSWORD"]

describe("Linux: xdg-open with the path as its one argument, in a desktop-scoped environment", () => {
  const linux = (answer: Parameters<typeof spawner>[0], found: string | null = "/usr/bin/xdg-open") => { const s = spawner(answer); return { s, run: openInDefaultApp(PATH, { platform: "linux", env: ENV, spawner: s.spawn, which: () => found, waitMs: 30 }) } }
  test("answered 0: opened, with the exact absolute program, the path whole and unquoted, no shell, and only the desktop's variables", async () => {
    const { s, run } = linux({ code: 0 }); expect(await run).toEqual({ ok: true })
    expect(s.seen).toHaveLength(1); const [c] = s.seen
    expect(c!.program).toBe("/usr/bin/xdg-open"); expect(c!.args).toEqual([PATH]); expect(c!.options.shell).toBe(false)
    expect(Object.keys(c!.options.env).every((k) => (DESKTOP as readonly string[]).includes(k))).toBe(true)
    // What the desktop needs does reach it, with the values given: the display, the session bus and the runtime folder.
    expect(c!.options.env).toMatchObject({ DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus", XDG_RUNTIME_DIR: "/run/user/1", HOME: "/home/fixture", PATH: "/usr/bin" })
    for (const name of [...IDENTITY, "XDG_STATE_HOME", "OPENCODE_INTERLINK_V2_STATE_ROOT"]) expect(c!.options.env[name]).toBeUndefined()
  })
  test("three distinct failures: not found (nothing started), answered nonzero, and no answer by the deadline (never killed: it may still open)", async () => {
    const missing = linux({ code: 0 }, null); expect(await missing.run).toEqual({ ok: false, reason: "xdg-open was not found" }); expect(missing.s.seen).toHaveLength(0)
    const no = linux({ code: 4 }); expect(await no.run).toEqual({ ok: false, reason: "xdg-open answered 4" })
    const late = linux({ never: true }); expect(await late.run).toEqual({ ok: false, reason: "no answer yet: it may still open" }); expect(late.s.seen[0]!.kills).toBe(0)
    const broken = linux({ error: "EACCES" }); expect(await broken.run).toEqual({ ok: false, reason: "EACCES" })
  })
})

describe("Windows: PowerShell's Start-Process from a hidden child, the path a single-quoted literal", () => {
  test("the program, the fixed arguments and the encoded command; no identity variables; PowerShell's own refusal reported", async () => {
    const s = spawner({ code: 0 })
    expect(await openInDefaultApp("C:\\plans\\a b\\it's & %y%\\plan.md", { platform: "win32", env: { ...ENV, SystemRoot: "C:\\Windows" }, spawner: s.spawn, waitMs: 30 })).toEqual({ ok: true })
    const [c] = s.seen
    expect(c!.program).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/)
    expect(c!.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]); expect(c!.args).toHaveLength(4) // the user's execution policy is not set aside
    expect(Buffer.from(c!.args[3]!, "base64").toString("utf16le")).toContain("Start-Process -FilePath 'C:\\plans\\a b\\it''s & %y%\\plan.md' -ErrorAction Stop")
    expect(c!.options).toMatchObject({ shell: false, windowsHide: true })
    for (const name of IDENTITY) expect(c!.options.env[name]).toBeUndefined()
    const refused = spawner({ code: 1 }); expect(await openInDefaultApp("C:\\x", { platform: "win32", env: ENV, spawner: refused.spawn, waitMs: 30 })).toEqual({ ok: false, reason: "it said no" })
  })
  test.if(process.platform === "win32")("the same encoded-command form finds Start-Process under a Restricted or AllSigned policy, as under Bypass (real Windows PowerShell, hidden, opens nothing)", () => {
    const encoded = Buffer.from("$ProgressPreference = 'SilentlyContinue'; (Get-Command Start-Process -ErrorAction Stop).Source", "utf16le").toString("base64")
    for (const policy of ["Restricted", "AllSigned", "Bypass"]) {
      const r = Bun.spawnSync([`${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { env: { ...process.env, PSExecutionPolicyPreference: policy }, windowsHide: true, stdout: "pipe", stderr: "pipe" })
      expect({ policy, code: r.exitCode, out: r.stdout.toString().trim() }).toEqual({ policy, code: 0, out: "Microsoft.PowerShell.Management" })
    }
  })
  test("another system: unsupported, nothing started", async () => {
    const s = spawner({ code: 0 }); expect(await openInDefaultApp(PATH, { platform: "darwin", env: ENV, spawner: s.spawn })).toEqual({ ok: false, reason: "unsupported: darwin" }); expect(s.seen).toHaveLength(0)
  })
})
