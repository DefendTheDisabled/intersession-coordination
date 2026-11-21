// A stand-in for isc.ts and Interlink's oc-interlink-v2.ts in runner tests. Its behaviour is chosen by the last
// segment of the --root value (ISC templates) or of the --service-file or --home value (Interlink templates), since
// the runner allows nothing else to reach it.
const argv = process.argv.slice(2)
const value = (flag: string) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] ?? "" : ""
const mode = (value("--root") || value("--service-file") || value("--home")).split(/[\\/]/).at(-1)
const NAMED = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "OPENCODE_SERVICE_FILE", "ISC_HOST_PID", "OPENCODE_INTERLINK_V2_STATE_ROOT", "OPENCODE_INTERLINK_V2_SCRATCH_ROOT", "OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME"]
const vars = Object.fromEntries(NAMED.filter((n) => process.env[n] !== undefined).map((n) => [n, process.env[n]]))
const echo = () => process.stdout.write(JSON.stringify({ argv, cwd: process.cwd(), env: Object.keys(process.env), vars, stdin: process.stdin.isTTY ?? null }))

switch (mode) {
  case "sleep":
    process.stdout.write(`${process.pid}\n`)
    setTimeout(() => {}, 60_000)
    break
  case "exit3":
    process.stderr.write('{"ok":false,"error":{"code":"NOT_FOUND","message":"no live job at X"}}\n')
    process.exit(3)
  case "warn":
    process.stderr.write("isc: excluding C:\\root\\p\\bad: invalid log\n")
    echo()
    break
  case "flood":
    process.stdout.write("x".repeat(2 * 1024 * 1024))
    process.stderr.write("y".repeat(1024 * 1024 + 10))
    break
  default:
    echo()
}
