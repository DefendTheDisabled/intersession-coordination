/**
 * The console's owning-tool process boundary. Interlink's retirement is a separately guarded selected-home action.
 *
 * Why a child and not an import: ISC's replay is synchronous and `isc.ts` calls
 * `process.exit`. Either inside the window's render thread would freeze or end the window.
 *
 * What this module guarantees, and the tests check:
 * - only the argument templates below can be built; anything else is refused before
 *   a process starts (no `view --out`, no join or cursor command). The only lifecycle template is
 *   exact-home retirement with the reason supplied by the user's click, never a creator token. The one ISC
 *   write is the user's post, `write --job J --as-user [--to A,…] [--wake A,…] -- <body>`, its body one
 *   argument after `--`, never through a shell, and never retried;
 * - every child gets `--no-env-file`, an explicit working directory, ignored stdin and
 *   an allowlisted environment that never carries an agent's session identity;
 * - reads have cancellation/deadlines. A dispatched Interlink effect is never killed: no timer,
 *   abort or output cap reaches it; excess output is drained and discarded.
 *   Its owning tool supplies operation bounds. No descendant sweep is performed.
 */
import { spawn } from "node:child_process"
import { dirname, isAbsolute } from "node:path"
import { realFiles, settingsForChild, type Files, type ProvedSettings } from "./binding.ts"

export type RunConfig = {
  /** Absolute Bun executable. Never `bun x`. */
  bun: string
  /** Absolute path to ISC's `src/cli/isc.ts`: this package's own. */
  iscCli: string
  /** Absolute ISC root from the bound home's `isc.jsonc`, passed as `--root`. Absent: every ISC request refuses with `iscRootMissing`. */
  iscRoot?: string
  /** Why there is no ISC root (`ISC has no root in <file>`, or why the window is not bound to a home). */
  iscRootMissing?: string
  /** The bound home's `config` folder: an ISC child's `XDG_CONFIG_HOME`, so it reads the service's own `isc.jsonc`. */
  iscConfigHome?: string
  /**
   * The settings file the root came from, as the window read it. Each ISC child is started only after it is checked
   * again (binding.ts settingsForChild), and is then given that check's `XDG_CONFIG_HOME` instead of `iscConfigHome`.
   */
  iscSettings?: ProvedSettings
  /** Interlink's command-line client, for the selected-service reads, Interrupt and owned-home retirement. */
  interlinkV2?: string
  /** The client's `bunfig.toml`, passed as ONE `--config=<path>` argument (split, Bun 1.4.4 exits 0 without running). */
  interlinkV2Config?: string
  /** An explicitly selected older client with no `bunfig.toml`: run as `<bun> --no-env-file <driver>`. Never a fallback. */
  interlinkV2Legacy?: boolean
}

export type ReadRequest =
  | { tool: "isc"; op: "status" }
  | { tool: "isc"; op: "status-archived" }
  | { tool: "isc"; op: "view"; job: string; archive?: boolean }
  | { tool: "isc"; op: "queue" }
  /** The console's one write: the user's post, as `user`. */
  | { tool: "isc"; op: "write"; job: string; body: string; to?: string[]; wake?: string[] }
  | { tool: "interlink-v2"; op: "address"; serviceFile: string; directory: string }
  | { tool: "interlink-v2"; op: "home-address"; home: string; directory: string }
  | { tool: "interlink-v2"; op: "retire"; home: string; directory: string; instance: string; generation: string; accepted: { dependencies: string[]; active: string[]; incomplete: string[] } }
  | { tool: "interlink-v2"; op: "interrupt"; serviceFile: string; session: string; instance?: string; generation?: string }

export type RunResult = {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  error: string | null
  elapsedMs: number
}

/** `runtime` is Bun's own flags, given before the script. */
export type Template = { script: string; args: string[]; timeoutMs: number; runtime: string[] }

export const LIMITS = { stdoutBytes: 64 * 1024 * 1024, stderrBytes: 1024 * 1024 } as const

/** Time limits for reads. */
export const TIMEOUTS_MS = {
  status: 15_000,
  "status-archived": 15_000,
  view: 30_000,
  queue: 10_000,
  write: 15_000,
  /**
   * A wake runs on after `wrote seq`: ISC finds the service (5 s, once), then
   * each woken addressee's chain (10 s) and delivery (45 s per distinct target; at most one per addressee).
   */
  wakeImport: 5_000,
  wakeEach: 55_000,
  address: 45_000,
  "home-address": 45_000,
  retire: 0, // Owning-tool effects have no console cancellation/deadline.
  interrupt: 0,
} as const

// Grammars. The ISC ones are byte-identical to ISC's model.ts (RE_PROJECT, RE_JOB_ID).
const RE_JOB = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
/** A native session ID: what the host issues and accepts starts with `ses` (its own rule); nothing else is assumed. */
const nativeSession = (id: unknown): id is string => typeof id === "string" && id.startsWith("ses") && !id.includes("\0")
const RE_HANDLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
// ISC's addressee grammars (isc src/core/model.ts RE_UUID, RE_SESSION): a full identity or a session.
const RE_UUID = /^[A-Za-z][A-Za-z0-9._-]{0,63}@[A-Za-z0-9_][A-Za-z0-9._-]{0,127}:[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/
const RE_SESSION_ISC = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,255}$/
/** ISC's addressee limit; and a sanity cap on the body far above ISC's own limit, which ISC enforces. */
export const POST = { maxTo: 16, maxBodyChars: 64 * 1024 } as const

const KEYS: Record<string, readonly string[]> = {
  "isc:status": [],
  "isc:status-archived": [],
  "isc:view": ["job", "archive"],
  "isc:queue": [],
  "isc:write": ["job", "body", "to", "wake"],
  "interlink-v2:address": ["serviceFile", "directory"],
  "interlink-v2:home-address": ["home", "directory"],
  "interlink-v2:retire": ["home", "directory", "instance", "generation", "accepted"],
  "interlink-v2:interrupt": ["serviceFile", "session", "instance", "generation"],
}

/**
 * A path a child receives: absolute, so it means one place whatever the working directory, and without NUL, which no
 * argument or environment value can carry. Every child is started without a shell (`shell: false`), its arguments
 * passed as a list, so `&`, `;`, `%`, `^`, `!`, quotes or spaces in a folder name are data, never commands.
 */
const absolute = (value: unknown): value is string =>
  typeof value === "string" && isAbsolute(value) && !value.includes("\0")

/** The reason recorded with a Stop server the user confirmed. Built here only, for the confirmed menu path. */
export const STOP_REASON = "user-approved: the user confirmed Stop server in the console"

/**
 * Builds the argument list for one allowed read, or refuses. Takes `unknown` on
 * purpose: route parameters and selections reach it untyped, so the check is here,
 * not in the type system. ISC requests check ISC's paths and Interlink requests
 * Interlink's, so a home without an ISC root still has its Open sessions controls.
 */
export function template(request: unknown, config: RunConfig): { ok: true; template: Template } | { ok: false; reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason })
  if (!request || typeof request !== "object" || Array.isArray(request)) return refuse("request is not an object")
  const r = request as Record<string, unknown>
  const key = `${r.tool}:${r.op}`
  const allowed = KEYS[key]
  if (!allowed) return refuse(`not an allowed read: ${key}`)
  for (const name of Object.keys(r)) {
    if (name !== "tool" && name !== "op" && !allowed.includes(name)) return refuse(`field '${name}' is not part of ${key}`)
  }
  if (!absolute(config.bun)) return refuse("bun must be an absolute path")
  if (r.tool === "interlink-v2") {
    if (!absolute(config.interlinkV2)) return refuse("Interlink's command-line client must be an absolute path")
    if (!config.interlinkV2Legacy && !absolute(config.interlinkV2Config)) return refuse("Interlink's bunfig.toml must be an absolute path")
    const runtime = config.interlinkV2Legacy ? ["--no-env-file"] : [`--config=${config.interlinkV2Config}`, "--no-env-file", "--no-install"]
    const il = (args: string[], timeoutMs: number) => ({ ok: true as const, template: { script: config.interlinkV2!, args, timeoutMs, runtime } })
    if (r.op === "interrupt") {
      if (!absolute(r.serviceFile) || !nativeSession(r.session)) return refuse("interrupt needs an absolute service file and a session ID")
      const args = ["interrupt", "--service-file", r.serviceFile, "--session", r.session, "--json"]
      if (r.instance !== undefined || r.generation !== undefined) {
        if (typeof r.instance !== "string" || !RE_HANDLE.test(r.instance) || typeof r.generation !== "string" || !RE_HANDLE.test(r.generation)) return refuse("an owned interrupt needs both exact handles")
        args.push("--instance", r.instance, "--generation", r.generation)
      }
      return il(args, TIMEOUTS_MS.interrupt)
    }
    if (!absolute(r.directory)) return refuse("the directory must be an absolute path")
    const args = ["instance-address", "--directory", r.directory, "--json"]
    if (r.op === "address") { if (!absolute(r.serviceFile)) return refuse("the service file must be absolute"); args.push("--service-file", r.serviceFile) }
    else {
      if (!absolute(r.home)) return refuse("the home must be absolute")
      args.push("--home", r.home)
      if (r.op === "retire") {
        if (typeof r.instance !== "string" || !RE_HANDLE.test(r.instance) || typeof r.generation !== "string" || !RE_HANDLE.test(r.generation)) return refuse("exact instance and generation required")
        const accepted = r.accepted as Record<string, unknown> | undefined
        if (!accepted || Array.isArray(accepted) || Object.keys(accepted).some((k) => !["dependencies", "active", "incomplete"].includes(k))) return refuse("exact acceptance required")
        args[0] = "retire-instance"; args.push("--instance", r.instance, "--generation", r.generation, "--reason", STOP_REASON)
        for (const [kind, flag] of [["dependencies", "--accept"], ["active", "--accept-active"], ["incomplete", "--accept-incomplete"]]) {
          const list = accepted[kind]
          if (!Array.isArray(list) || list.some((s) => typeof s !== "string" || !s || /[\0\r\n]/.test(s)) || new Set(list).size !== list.length) return refuse("exact acceptance is unreadable")
          for (const value of list) args.push(flag, value)
        }
      }
    }
    return il(args, TIMEOUTS_MS[r.op as "address" | "home-address" | "retire"])
  }
  if (config.iscRoot === undefined) return refuse(config.iscRootMissing ?? "ISC has no root")
  for (const [label, value] of Object.entries({ iscCli: config.iscCli, iscRoot: config.iscRoot })) {
    if (!absolute(value)) return refuse(`${label} must be an absolute path`)
  }
  if (config.iscConfigHome !== undefined && !absolute(config.iscConfigHome)) return refuse("the home's config folder must be an absolute path")
  const isc = (args: string[], op: keyof typeof TIMEOUTS_MS) =>
    ({ ok: true as const, template: { script: config.iscCli, args: ["--root", config.iscRoot!, ...args], timeoutMs: TIMEOUTS_MS[op], runtime: ["--no-env-file"] } })
  switch (key) {
    case "isc:status": return isc(["status", "--json"], "status")
    case "isc:status-archived": return isc(["status", "--archived", "--json"], "status-archived")
    case "isc:queue": return isc(["queue", "--json"], "queue")
    case "isc:view": {
      if (typeof r.job !== "string" || !RE_JOB.test(r.job)) return refuse("job must be a canonical <project>/<id>")
      if (r.archive !== undefined && typeof r.archive !== "boolean") return refuse("archive must be a boolean")
      return isc(["view", "--job", r.job, "--json", ...(r.archive ? ["--archive"] : [])], "view")
    }
    case "isc:write": {
      if (typeof r.job !== "string" || !RE_JOB.test(r.job)) return refuse("job must be a canonical <project>/<id>")
      if (typeof r.body !== "string" || !r.body.trim()) return refuse("the message is empty")
      if (r.body.length > POST.maxBodyChars || r.body.includes("\0")) return refuse("the message is too long or holds a NUL character")
      const to = r.to ?? []
      if (!Array.isArray(to) || to.length > POST.maxTo || !to.every((a) => typeof a === "string" && (RE_UUID.test(a) || RE_SESSION_ISC.test(a))))
        return refuse(`addressees must be up to ${POST.maxTo} ISC identities or sessions`)
      // The user's `--wake` after a mention: only addressees, each also in --to (ISC refuses otherwise, before writing).
      const wake = r.wake ?? []
      if (!Array.isArray(wake) || !wake.every((a) => typeof a === "string" && to.includes(a))) return refuse("every woken addressee must also be addressed")
      // Every option before "--", the body after it as one argument: text starting with "-" or
      // "--help" can never become a flag. A CLI without --as-user rejects the form, so nothing is posted there.
      const built = isc(["write", "--job", r.job, "--as-user", ...(to.length ? ["--to", to.join(",")] : []), ...(wake.length ? ["--wake", wake.join(",")] : []), "--", r.body], "write")
      if (wake.length) built.template.timeoutMs += TIMEOUTS_MS.wakeImport + wake.length * TIMEOUTS_MS.wakeEach
      return built
    }
  }
  return refuse(`not an allowed read: ${key}`)
}

/** Inherited names a Bun child needs on Windows (and POSIX for tests). Everything else is dropped. */
export const INHERITED = [
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "TMPDIR",
  "USERPROFILE", "USERNAME", "HOME", "LOCALAPPDATA", "APPDATA", "ProgramData", "ProgramFiles",
  "ProgramFiles(x86)", "HOMEDRIVE", "HOMEPATH", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG",
  // An Interlink child reads its own settings where the window's agents read them; an ISC child is given the bound home's instead (run below).
  "XDG_CONFIG_HOME",
] as const

/** Interlink's two namespace roots: passed to an Interlink child only, and only when the window has them. Never the viewer hint. */
export const INTERLINK_ROOTS = ["OPENCODE_INTERLINK_V2_STATE_ROOT", "OPENCODE_INTERLINK_V2_SCRATCH_ROOT"] as const

/**
 * Never inherited, whatever the allowlist says: they would let a child act as an agent. `ISC_HOST_PID` and
 * `OPENCODE_SERVICE_FILE` are not inherited either; the console sets both together itself, for a wake only (run's `wake`).
 */
export const IDENTITY_VARIABLES = ["ISC_SESSION", "OPENCODE_SESSION_ID", "ICM_SESSION_ID", "ISC_HOST_PID"] as const

export function cleanEnvironment(source: Record<string, string | undefined>, extra: readonly string[] = []): Record<string, string> {
  const wanted = new Map([...INHERITED, ...extra].map((name) => [name.toUpperCase(), name]))
  const banned = new Set<string>(IDENTITY_VARIABLES.map((name) => name.toUpperCase()))
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    const upper = name.toUpperCase()
    if (value === undefined || banned.has(upper) || !wanted.has(upper)) continue
    env[name] = value
  }
  return env
}

/** A wake's service: the registration file the window was bound to and the PID it matched, set together for `write` only. */
export type WakeService = { serviceFile: string; hostPid: number }

/** The child's environment for one request: the allowlist, plus what that request's tool needs. */
export function childEnvironment(request: ReadRequest, config: RunConfig, source: Record<string, string | undefined>, wake?: WakeService): Record<string, string> {
  if (request.tool === "interlink-v2") return cleanEnvironment(source, INTERLINK_ROOTS)
  const env = cleanEnvironment(source)
  if (config.iscConfigHome) {
    // Case-insensitive on Windows: drop the inherited spelling before setting the home's.
    for (const name of Object.keys(env)) if (name.toUpperCase() === "XDG_CONFIG_HOME") delete env[name]
    env.XDG_CONFIG_HOME = config.iscConfigHome
  }
  if (request.op === "write" && wake) { env.OPENCODE_SERVICE_FILE = wake.serviceFile; env.ISC_HOST_PID = String(wake.hostPid) }
  return env
}

export type Spawner = typeof spawn

/**
 * Runs one allowed read. Never throws: a refusal, spawn failure, timeout, cap or
 * abort all come back as `ok: false` with the cause in `error`.
 */
export function run(
  request: unknown,
  config: RunConfig,
  options: { signal?: AbortSignal; env?: Record<string, string | undefined>; spawner?: Spawner; timeoutMs?: number; onStdout?: (soFar: string) => void; wake?: WakeService; files?: Files } = {},
): Promise<RunResult> {
  const started = Date.now()
  const fail = (error: string, extra: Partial<RunResult> = {}): RunResult =>
    ({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, aborted: false, error, elapsedMs: Date.now() - started, ...extra })
  const built = template(request, config)
  if (!built.ok) return Promise.resolve(fail(`refused: ${built.reason}`))
  if (options.wake !== undefined && (!absolute(options.wake.serviceFile) || !Number.isSafeInteger(options.wake.hostPid) || options.wake.hostPid <= 0)) return Promise.resolve(fail("refused: invalid wake service"))
  if (options.signal?.aborted) return Promise.resolve(fail("aborted before start", { aborted: true }))
  // An ISC child reads its settings itself: only after the file the root came from still checks out, through the folder that check names.
  let effective = config
  if ((request as ReadRequest).tool === "isc" && config.iscSettings) {
    const checked = settingsForChild(config.iscSettings, options.files ?? realFiles)
    if ("refused" in checked) return Promise.resolve(fail(`refused: ${checked.refused}`))
    effective = { ...config, iscConfigHome: checked.configHome }
  }
  const { script, args, timeoutMs, runtime } = built.template
  const effect = (request as ReadRequest).tool === "interlink-v2" && ["retire", "interrupt"].includes((request as ReadRequest).op)
  return new Promise((resolve) => {
    let child: ReturnType<Spawner>
    try {
      child = (options.spawner ?? spawn)(config.bun, [...runtime, script, ...args], {
        cwd: dirname(script),
        env: childEnvironment(request as ReadRequest, effective, options.env ?? process.env, options.wake),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      resolve(fail(`spawn failed: ${String(error)}`))
      return
    }
    const out: Buffer[] = [], err: Buffer[] = []
    let outBytes = 0, errBytes = 0, settled = false
    let cause: { timedOut?: boolean; aborted?: boolean; error?: string } = {}
    const stop = (why: typeof cause) => {
      if (settled || cause.error || cause.timedOut || cause.aborted) return
      cause = why
      if (!effect) try { child.kill() } catch { /* already gone */ }
    }
    const timer = effect ? undefined : setTimeout(() => stop({ timedOut: true, error: `timed out after ${timeoutMs} ms` }), options.timeoutMs ?? timeoutMs)
    const onAbort = () => stop({ aborted: true, error: "aborted" })
    if (!effect) options.signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > LIMITS.stdoutBytes) return stop({ error: `stdout exceeded ${LIMITS.stdoutBytes} bytes` })
      out.push(chunk)
      if (options.onStdout) try { options.onStdout(Buffer.concat(out).toString("utf8")) } catch { /* a listener's error is not the child's */ }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      errBytes += chunk.length
      if (errBytes > LIMITS.stderrBytes) return stop({ error: `stderr exceeded ${LIMITS.stderrBytes} bytes` })
      err.push(chunk)
    })
    const finish = (code: number | null, spawnError?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      const error = cause.error ?? (spawnError ? `${effect && typeof child.pid === "number" ? "action process failed after start" : "spawn failed"}: ${spawnError.message}` : code === 0 ? null : `exit code ${code}`)
      resolve({
        ok: !cause.error && !spawnError && code === 0,
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut: cause.timedOut === true,
        aborted: cause.aborted === true,
        error,
        elapsedMs: Date.now() - started,
      })
    }
    child.on("error", (error) => finish(null, error))
    child.on("close", (code) => finish(code))
  })
}
