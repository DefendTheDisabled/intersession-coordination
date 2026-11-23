import "./clock-24h.ts"
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { childEnvironment, cleanEnvironment, IDENTITY_VARIABLES, INTERLINK_ROOTS, run, STOP_REASON, template, type RunConfig } from "../../src/tui/core/run.ts"

const FAKE = join(import.meta.dir, "fixtures", "fake-cli.ts")
const ROOT = process.platform === "win32" ? "C:\\fake" : "/fake"
const at = (...p: string[]) => join(ROOT, ...p)
const config = (root = at("echo"), over: Partial<RunConfig> = {}): RunConfig => ({ bun: process.execPath, iscCli: FAKE, iscRoot: root, interlinkV2: FAKE, interlinkV2Config: at("bunfig.toml"), ...over })
const args = (r: unknown, c = config(at("root"))) => { const t = template(r, c); if (!t.ok) throw new Error(t.reason); return t.template }

describe("argument-template allowlist", () => {
  test("builds exactly the ISC and Interlink templates", () => {
    const R = at("root"), D = at("project"), F = at("state", "opencode", "service-local.json"), H = at("home")
    expect(args({ tool: "isc", op: "status" }).args).toEqual(["--root", R, "status", "--json"])
    expect(args({ tool: "isc", op: "status-archived" }).args).toEqual(["--root", R, "status", "--archived", "--json"])
    expect(args({ tool: "isc", op: "view", job: "demo/coord" }).args).toEqual(["--root", R, "view", "--job", "demo/coord", "--json"])
    expect(args({ tool: "isc", op: "view", job: "global/host-queue-1", archive: true }).args).toEqual(["--root", R, "view", "--job", "global/host-queue-1", "--json", "--archive"])
    expect(args({ tool: "isc", op: "queue" }).args).toEqual(["--root", R, "queue", "--json"])
    expect(args({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }).args).toEqual(["instance-address", "--directory", D, "--json", "--service-file", F])
    expect(args({ tool: "interlink-v2", op: "home-address", home: H, directory: D }).args).toEqual(["instance-address", "--directory", D, "--json", "--home", H])
    expect(args({ tool: "interlink-v2", op: "interrupt", serviceFile: F, session: "ses_abc" }).args).toEqual(["interrupt", "--service-file", F, "--session", "ses_abc", "--json"])
    expect(args({ tool: "interlink-v2", op: "retire", home: H, directory: D, instance: "inst_a", generation: "gen_b", accepted: { dependencies: ["v"], active: ["s"], incomplete: [] } }).args)
      .toEqual(["retire-instance", "--directory", D, "--json", "--home", H, "--instance", "inst_a", "--generation", "gen_b", "--reason", STOP_REASON, "--accept", "v", "--accept-active", "s"])
  })

  test("the recorded Stop server reason is the user's, never a name", () => {
    expect(STOP_REASON).toBe("user-approved: the user confirmed Stop server in the console")
    expect(STOP_REASON).toMatch(/^(user-approved|user-unavailable):\s*\S/)
  })

  test.each([
    [{ tool: "isc", op: "view", job: "p/j", out: "C:\\x.md" }, "field 'out'"],
    [{ tool: "isc", op: "write", job: "p/j" }, "the message is empty"],
    [{ tool: "isc", op: "join" }, "not an allowed read"],
    [{ tool: "isc", op: "list", job: "p/j" }, "not an allowed read"],
    [{ tool: "isc", op: "status", job: "p/j" }, "field 'job'"],
    [{ tool: "isc", op: "status", uuid: "a@b:c" }, "field 'uuid'"],
    [{ tool: "isc", op: "view", job: "p/j --out x" }, "canonical"],
    [{ tool: "isc", op: "view", job: "C:\\root\\p\\j" }, "canonical"],
    [{ tool: "isc", op: "view", job: "p/j", archive: "yes" }, "boolean"],
    [{ tool: "interlink-v1", op: "instances" }, "not an allowed read"],
    [{ tool: "interlink-v2", op: "send", session: "ses_a" }, "not an allowed read"],
    [{ tool: "interlink-v2", op: "retire-instance", home: at("h") }, "not an allowed read"],
    [{ tool: "interlink-v2", op: "interrupt", serviceFile: at("f"), session: "msg_a" }, "session ID"],
    [{ tool: "interlink-v2", op: "interrupt", serviceFile: at("f"), session: "ses_a\0b" }, "session ID"],
    [{ tool: "interlink-v2", op: "address", serviceFile: at("f"), directory: "relative" }, "directory"],
    [{ tool: "interlink-v2", op: "address", serviceFile: at("f"), directory: at("a\0b") }, "directory"],
    [{ tool: "interlink-v2", op: "retire", home: at("h"), directory: at("d"), instance: "i", generation: "g", accepted: { dependencies: [], active: [], incomplete: [], extra: [] } }, "exact acceptance"],
    [["isc", "status"], "not an object"],
    [null, "not an object"],
  ])("refuses %j", (request, reason) => {
    const t = template(request, config())
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.reason).toContain(reason)
  })

  test("a refused request starts no process", async () => {
    let spawned = 0
    const result = await run({ tool: "isc", op: "view", job: "p/j", out: "C:\\x" }, config(), { spawner: ((...a: Parameters<typeof spawn>) => { spawned++; return spawn(...a) }) as typeof spawn })
    expect(spawned).toBe(0)
    expect(result).toMatchObject({ ok: false, code: null })
    expect(result.error).toStartWith("refused:")
  })

  test("relative tool paths are refused", () => {
    expect(template({ tool: "isc", op: "status" }, { ...config(), iscCli: "isc.ts" }).ok).toBe(false)
    expect(template({ tool: "isc", op: "status" }, { ...config(), bun: "bun" }).ok).toBe(false)
    expect(template({ tool: "interlink-v2", op: "home-address", home: at("h"), directory: at("d") }, { ...config(), interlinkV2: "oc.ts" }).ok).toBe(false)
  })

  test("a host-issued session ID is the host's: any ID starting with ses is one argument to Interrupt session", () => {
    const F = at("state", "opencode", "service-local.json")
    for (const session of ["ses_abc", "ses_review-2", "ses_a --json"])
      expect(args({ tool: "interlink-v2", op: "interrupt", serviceFile: F, session }).args).toEqual(["interrupt", "--service-file", F, "--session", session, "--json"])
  })
})

/**
 * Folder names are data. Every child starts without a shell, so punctuation a shell would act on reaches it literally;
 * only a relative path (its meaning depends on the working directory) and NUL (no argument can carry it) refuse.
 */
describe("legal folder names reach the real child literally", () => {
  const NAME = process.platform === "win32" ? "R&D café;rates%PATH%^!(x),=[y] 'q'" : `R&D café;rates%PATH%^!(x),=[y] 'q' "d" $HOME`
  test("an absolute punctuated, Unicode root, config home, Interlink folder and service file round-trip through the child; relative and NUL refuse before a start", async () => {
    const top = mkdtempSync(join(tmpdir(), "isc-run-literal-")), dir = join(top, NAME)
    try {
      mkdirSync(dir, { recursive: true })
      const cli = join(dir, "fake-cli.ts"), bunfig = join(dir, "bunfig.toml")
      copyFileSync(FAKE, cli); copyFileSync(join(import.meta.dir, "fixtures", "bunfig.toml"), bunfig)
      const root = join(dir, "root & ü"), configHome = join(dir, "config %x%"), folder = join(dir, "project & co"), file = join(dir, "state ;", "service-local.json")
      const base: RunConfig = { bun: process.execPath, iscCli: cli, iscRoot: root, iscConfigHome: configHome, interlinkV2: cli, interlinkV2Config: bunfig }
      const isc = await run({ tool: "isc", op: "status" }, base)
      expect(isc.ok).toBe(true)
      const got = JSON.parse(isc.stdout)
      expect(got.argv).toEqual(["--root", root, "status", "--json"])
      expect(got.cwd.toLowerCase()).toBe(dir.toLowerCase())
      expect(got.vars.XDG_CONFIG_HOME).toBe(configHome)
      const il = await run({ tool: "interlink-v2", op: "address", serviceFile: file, directory: folder }, base)
      expect(il.ok).toBe(true)
      expect(JSON.parse(il.stdout).argv).toEqual(["instance-address", "--directory", folder, "--json", "--service-file", file])
      // The same shapes, relative or with NUL, refuse with nothing started.
      for (const [request, over] of [[{ tool: "isc", op: "status" }, { iscRoot: "root & ü" }], [{ tool: "isc", op: "status" }, { iscRoot: `${root}\0x` }],
        [{ tool: "isc", op: "status" }, { iscConfigHome: "config %x%" }], [{ tool: "interlink-v2", op: "address", serviceFile: file, directory: "project & co" }, {}],
        [{ tool: "interlink-v2", op: "address", serviceFile: file, directory: `${folder}\0` }, {}]] as const) {
        let spawned = 0
        const r = await run(request, { ...base, ...over }, { spawner: ((...a: Parameters<typeof spawn>) => { spawned++; return spawn(...a) }) as typeof spawn })
        expect(r.error).toStartWith("refused:"); expect(spawned).toBe(0)
      }
    } finally { rmSync(top, { recursive: true, force: true }) }
  })

  test("Bun under another file name runs the child: the runner never looks at the executable's name", async () => {
    const top = mkdtempSync(join(tmpdir(), "isc-run-bun-name-")), renamed = join(top, process.platform === "win32" ? "bun-1.4.4.exe" : "bun-1.4.4")
    try {
      try { linkSync(process.execPath, renamed) } catch { copyFileSync(process.execPath, renamed); chmodSync(renamed, 0o755) }
      const r = await run({ tool: "isc", op: "status" }, config(at("echo"), { bun: renamed }))
      expect(r.ok).toBe(true); expect(JSON.parse(r.stdout).argv).toEqual(["--root", at("echo"), "status", "--json"])
    } finally { rmSync(top, { recursive: true, force: true }) }
  })
})

describe("split path validation", () => {
  const D = at("project"), F = at("state", "opencode", "service-local.json")
  test("no ISC root: every ISC request refuses with the reason; Interlink requests still build", () => {
    const c = config(undefined, { iscRoot: undefined, iscRootMissing: `ISC has no root in ${at("home", "config", "opencode", "isc.jsonc")}` })
    for (const r of [{ tool: "isc", op: "status" }, { tool: "isc", op: "write", job: "p/j", body: "b" }]) {
      const t = template(r, c); expect(t.ok).toBe(false); if (!t.ok) expect(t.reason).toBe(`ISC has no root in ${at("home", "config", "opencode", "isc.jsonc")}`)
    }
    expect(template({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }, c).ok).toBe(true)
  })
  test("no Interlink client: Interlink requests refuse; ISC requests still build", () => {
    const c = config(at("root"), { interlinkV2: undefined, interlinkV2Config: undefined })
    expect(template({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }, c).ok).toBe(false)
    expect(template({ tool: "isc", op: "status" }, c).ok).toBe(true)
  })
})

describe("Interlink invocation", () => {
  const D = at("project"), F = at("state", "opencode", "service-local.json")
  test("bundled: one --config=<path> argument, then --no-env-file --no-install, before the driver", async () => {
    let seen: readonly string[] = []
    const spy = ((command: string, a: readonly string[], options: Record<string, unknown>) => { seen = a; return spawn(command, a as string[], options) }) as unknown as typeof spawn
    const cfg = join(import.meta.dir, "fixtures", "bunfig.toml")
    const r = await run({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }, config(at("root"), { interlinkV2Config: cfg }), { spawner: spy })
    expect(seen.slice(0, 4)).toEqual([`--config=${cfg}`, "--no-env-file", "--no-install", FAKE])
    expect(seen.some((a) => a === "--config")).toBe(false)
    expect(r.ok).toBe(true)
  })
  test("the legacy form only when interlinkV2Legacy is set, and never for a missing bunfig.toml", () => {
    expect(args({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }, config(at("root"), { interlinkV2Config: undefined, interlinkV2Legacy: true })).runtime).toEqual(["--no-env-file"])
    const missing = template({ tool: "interlink-v2", op: "address", serviceFile: F, directory: D }, config(at("root"), { interlinkV2Config: undefined }))
    expect(missing.ok).toBe(false)
    expect(args({ tool: "isc", op: "status" }).runtime).toEqual(["--no-env-file"])
  })
})

describe("child environment", () => {
  test("clean environment: allowlist only, agent identities never passed", () => {
    const env = cleanEnvironment({ PATH: "p", SystemRoot: "s", ISC_SESSION: "ses_a", OPENCODE_SESSION_ID: "ses_b", ICM_SESSION_ID: "ses_c", ISC_HOST_PID: "1", OPENCODE_SERVICE_FILE: "f", OPENCODE_INTERLINK_V2_STATE_ROOT: "x", SECRET_TOKEN: "t", isc_session: "ses_d" })
    expect(env).toEqual({ PATH: "p", SystemRoot: "s" })
  })

  test("an ISC child reads the bound home's settings: XDG_CONFIG_HOME is the home's, the window's spelling dropped", () => {
    const home = at("home", "config")
    const env = childEnvironment({ tool: "isc", op: "status" }, config(at("root"), { iscConfigHome: home }), { PATH: "p", xdg_config_home: at("window") })
    expect(env).toEqual({ PATH: "p", XDG_CONFIG_HOME: home })
  })

  test("Interlink's two roots reach an Interlink child only; the viewer hint never does", () => {
    const source = { PATH: "p", OPENCODE_INTERLINK_V2_STATE_ROOT: at("s"), OPENCODE_INTERLINK_V2_SCRATCH_ROOT: at("t"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: at("v") }
    expect(childEnvironment({ tool: "interlink-v2", op: "home-address", home: at("h"), directory: at("d") }, config(), source))
      .toEqual({ PATH: "p", OPENCODE_INTERLINK_V2_STATE_ROOT: at("s"), OPENCODE_INTERLINK_V2_SCRATCH_ROOT: at("t") })
    expect(childEnvironment({ tool: "isc", op: "status" }, config(), source)).toEqual({ PATH: "p" })
    expect(INTERLINK_ROOTS).not.toContain("OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME" as never)
  })

  test("the wake pair: file and PID set together for write only, from the console; inherited values dropped", async () => {
    const source = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENCODE_SERVICE_FILE: at("agent", "inherited.json"), ISC_HOST_PID: "999" }
    const wake = { serviceFile: at("state", "opencode", "service-local.json"), hostPid: 4321 }
    const write = { tool: "isc", op: "write", job: "p/j", body: "b", to: ["a@p:ses_1"], wake: ["a@p:ses_1"] } as const
    const r = await run(write, config(), { env: source, wake })
    expect(JSON.parse(r.stdout).vars).toMatchObject({ OPENCODE_SERVICE_FILE: wake.serviceFile, ISC_HOST_PID: "4321" })
    // Inherited values never reach a child: not a write without the console's pair, not a read.
    expect(JSON.parse((await run({ ...write, wake: undefined, to: undefined }, config(), { env: source })).stdout).vars).toEqual({})
    expect(JSON.parse((await run({ tool: "isc", op: "status" }, config(), { env: source, wake })).stdout).vars).toEqual({})
    expect(JSON.parse((await run({ tool: "interlink-v2", op: "home-address", home: at("h"), directory: at("d") }, config(at("root"), { interlinkV2Config: join(import.meta.dir, "fixtures", "bunfig.toml") }), { env: source, wake })).stdout).vars).toEqual({})
    expect(Object.keys(JSON.parse(r.stdout).vars)).not.toContain("XDG_STATE_HOME")
    expect((await run(write, config(), { env: source, wake: { serviceFile: "relative.json", hostPid: 1 } })).error).toStartWith("refused:")
  })

  test("the real child gets --no-env-file, its tool's directory as cwd, ignored stdin and no identity", async () => {
    let seen: { command: string; args: readonly string[]; options: Record<string, unknown> } | undefined
    const spy = ((command: string, a: readonly string[], options: Record<string, unknown>) => { seen = { command, args: a, options }; return spawn(command, a as string[], options) }) as unknown as typeof spawn
    const env = { ...process.env, ISC_SESSION: "ses_a", OPENCODE_SESSION_ID: "ses_b", ICM_SESSION_ID: "ses_c", ISC_HOST_PID: "42" }
    const result = await run({ tool: "isc", op: "status" }, config(), { env, spawner: spy })
    expect(result.ok).toBe(true)
    expect(seen!.args.slice(0, 2)).toEqual(["--no-env-file", FAKE])
    expect(seen!.options).toMatchObject({ cwd: join(import.meta.dir, "fixtures"), shell: false, stdio: ["ignore", "pipe", "pipe"] })
    const child = JSON.parse(result.stdout)
    expect(child.cwd.toLowerCase()).toBe(join(import.meta.dir, "fixtures").toLowerCase())
    for (const name of IDENTITY_VARIABLES) expect(child.env.map((k: string) => k.toUpperCase())).not.toContain(name)
    expect(child.argv).toEqual(["--root", at("echo"), "status", "--json"])
  })
})

describe("outcomes", () => {
  test("nonzero exit keeps stderr and the code", async () => {
    const result = await run({ tool: "isc", op: "status" }, config(at("exit3")))
    expect(result).toMatchObject({ ok: false, code: 3, timedOut: false, error: "exit code 3" })
    expect(result.stderr).toContain("NOT_FOUND")
  })

  test("success with warnings keeps them", async () => {
    const result = await run({ tool: "isc", op: "status" }, config(at("warn")))
    expect(result.ok).toBe(true)
    expect(result.stderr).toContain("excluding")
  })

  test("timeout kills the child", async () => {
    let pid = 0
    const spy = ((...a: Parameters<typeof spawn>) => { const c = spawn(...a); pid = c.pid!; return c }) as typeof spawn
    const result = await run({ tool: "isc", op: "status" }, config(at("sleep")), { timeoutMs: 1500, spawner: spy })
    expect(result).toMatchObject({ ok: false, timedOut: true })
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("abort (unmount) kills a read's child", async () => {
    let pid = 0
    const spy = ((...a: Parameters<typeof spawn>) => { const c = spawn(...a); pid = c.pid!; return c }) as typeof spawn
    const controller = new AbortController()
    const pending = run({ tool: "interlink-v2", op: "address", serviceFile: at("sleep"), directory: at("d") }, config(at("root"), { interlinkV2Config: join(import.meta.dir, "fixtures", "bunfig.toml") }), { signal: controller.signal, spawner: spy })
    await Bun.sleep(800)
    expect(() => process.kill(pid, 0)).not.toThrow()
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ ok: false, aborted: true, timedOut: false })
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test("a dispatched Interlink effect is never killed by an abort", async () => {
    let pid = 0
    const spy = ((...a: Parameters<typeof spawn>) => { const c = spawn(...a); pid = c.pid!; return c }) as typeof spawn
    const controller = new AbortController()
    const pending = run({ tool: "interlink-v2", op: "interrupt", serviceFile: at("sleep"), session: "ses_a" }, config(at("root"), { interlinkV2Config: join(import.meta.dir, "fixtures", "bunfig.toml") }), { signal: controller.signal, spawner: spy })
    await Bun.sleep(800)
    controller.abort()
    await Bun.sleep(300)
    expect(() => process.kill(pid, 0)).not.toThrow()
    process.kill(pid)
    expect((await pending).aborted).toBe(false)
  })

  test("output caps stop the child", async () => {
    const result = await run({ tool: "isc", op: "status" }, config(at("flood")))
    expect(result.ok).toBe(false)
    expect(result.error).toContain("stderr exceeded")
  })

  test("a missing executable is a failure, not a throw", async () => {
    const result = await run({ tool: "isc", op: "status" }, { ...config(), bun: process.platform === "win32" ? "C:\\nowhere\\bun.exe" : "/nowhere/bun" })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("spawn failed")
  })
})

describe("the one write: the user's post", () => {
  test("--root R write --job J --as-user [--to A,…] -- <body>: options first, the body one argument after --, 15 s", () => {
    const R = at("root")
    expect(args({ tool: "isc", op: "write", job: "p/j", body: "A short note." })).toEqual({ script: FAKE, timeoutMs: 15_000, runtime: ["--no-env-file"],
      args: ["--root", R, "write", "--job", "p/j", "--as-user", "--", "A short note."] })
    expect(args({ tool: "isc", op: "write", job: "p/j", body: "b", to: ["builder@demo:ses_xture0002", "ses_xture0003"] }).args)
      .toEqual(["--root", R, "write", "--job", "p/j", "--as-user", "--to", "builder@demo:ses_xture0002,ses_xture0003", "--", "b"])
    expect(args({ tool: "isc", op: "write", job: "p/j", body: "b", to: [] }).args).not.toContain("--to")
  })
  test("a body that starts with -- or -, or is --help, is still the body: it follows the separator", () => {
    for (const body of ["--wake everyone", "--help", "-x", "--", "--uuid user@human:user"])
      expect(args({ tool: "isc", op: "write", job: "p/j", body }).args.slice(-2)).toEqual(["--", body])
  })
  test.each([
    [{ body: "" }, "empty"], [{ body: "  \n\t " }, "empty"], [{}, "empty"],
    [{ body: "a\0b" }, "NUL"], [{ body: "x".repeat(64 * 1024 + 1) }, "too long"],
    [{ body: "b", to: ["a@p:s,b@p:s"] }, "addressees"], [{ body: "b", to: ["--uuid"] }, "addressees"], [{ body: "b", to: Array.from({ length: 17 }, (_, i) => `ses_${i}`) }, "addressees"],
    [{ body: "b", uuid: "user@human:user" }, "field 'uuid'"], [{ body: "b", tag: "USER" }, "field 'tag'"], [{ body: "b", wake: true }, "woken addressee"], [{ body: "b", to: ["a@p:s"], wake: ["b@p:s"] }, "woken addressee"],
    [{ body: "b", job: "p/j --as-user" }, "canonical"],
  ])("refuses %j", (over, reason) => {
    const t = template({ tool: "isc", op: "write", job: "p/j", ...over }, config())
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.reason).toContain(reason)
  })
  test("a real child receives the body byte-exact: quotes, backslashes, newlines, tabs, Unicode, a trailing backslash", async () => {
    const body = 'He said "hold" — C:\\path\\ and \\"x\\"\n  line two\twith tab\n🧭 ünïcødé \\'
    const r = await run({ tool: "isc", op: "write", job: "p/j", body, to: ["a@p:ses_1"] }, config(), { env: { ...process.env, ISC_SESSION: "ses_agent", OPENCODE_SESSION_ID: "ses_x", ICM_SESSION_ID: "ses_y" } })
    expect(r.ok).toBe(true)
    const got = JSON.parse(r.stdout) as { argv: string[]; env: string[] }
    expect(got.argv.at(-1)).toBe(body)
    expect(got.argv.slice(-5, -1)).toEqual(["--as-user", "--to", "a@p:ses_1", "--"])
    // ISC refuses --as-user when an agent session is present: the console's child never carries one
    for (const name of ["ISC_SESSION", "OPENCODE_SESSION_ID", "ICM_SESSION_ID"]) expect(got.env.map((k) => k.toUpperCase())).not.toContain(name)
  })
})
