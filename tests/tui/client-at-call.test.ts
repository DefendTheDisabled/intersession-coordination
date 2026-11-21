import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

/**
 * The window part reads the plugin's client (`api.client`) at each call and never keeps its own copy, so a host
 * whose client follows a reconnect is used as it is at that moment. A kept copy would still address the old service.
 */
const SRC = join(import.meta.dir, "..", "..", "src", "tui")
const HOST = String.raw`(?:api|ctx|context|c\.api|props\.api|props\.c\.api)`
/** `<host>.client` used as a value rather than followed by a member read, or `client` destructured from the host context. */
const KEPT = [new RegExp(String.raw`\b${HOST}\.client\b(?!\s*\??\.)`), new RegExp(String.raw`\{[^{}]*\bclient\b[^{}]*\}\s*=\s*${HOST}\b`)]
const kept = (line: string) => KEPT.some((r) => r.test(line))

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.name === "vendor" ? [] : e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [])
}

describe("the plugin's client is read at each call", () => {
  test("the check tells a kept copy from a read at the call", () => {
    for (const line of ["const client = api.client", "const { client } = api", "const { client, data } = c.api", "return { client: c.api.client, x }", "this.client = ctx.client;", "use(props.api.client)"]) expect(kept(line)).toBe(true)
    for (const line of ["await api.client.server.info({ signal })", "c.api.client.session.get({ sessionID: id })", "c.api.client?.agent.list()", "const client = home.client", "out.client = { kind: \"absent\" }", "settings.client", "const { client } = settings"]) expect(kept(line)).toBe(false)
  })
  test("no file under src/tui keeps a copy of the plugin's client", () => {
    const found = files(SRC).flatMap((f) => readFileSync(f, "utf8").split("\n").flatMap((line, i) => kept(line) ? [`${relative(SRC, f)}:${i + 1}: ${line.trim()}`] : []))
    expect(found).toEqual([])
    expect(files(SRC).length).toBeGreaterThan(20) // the walk found the window part's files
  })
})
