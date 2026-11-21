import { afterAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { bundledClient, candidates, matchRegistration, ownedClientRefusal, readHomeSettings, realFiles, regularFile, settingsClient, type Files } from "../../src/tui/core/binding.ts"
import { bindHome, configOf, freshBinding, type HomeBinding } from "../../src/tui/v2/binding.ts"

// Binding: which service this window is on, which home's settings it reads, and which Interlink client runs its
// controls; in the order the rules require, against files written here (a fake Files for what real files cannot show).

const tmp = mkdtempSync(join(tmpdir(), "isc-tui-binding-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let n = 0
const dir = (...parts: string[]) => { const d = join(tmp, `t${n++}`, ...parts); mkdirSync(d, { recursive: true }); return d }
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const register = (base: string, pid: number, id = "native_a") => write(join(base, "opencode", "service-local.json"), JSON.stringify({ pid, id, password: "private-fixture-secret", url: "http://127.0.0.1:1" }))
/** Real files, with every read recorded. */
const spied = () => { const reads: string[] = []; const f: Files = { kind: realFiles.kind, real: realFiles.real, read: (p) => { reads.push(resolve(p)); return realFiles.read(p) } }; return { f, reads } }
/** A fake home layout: paths map to file text; `links` names paths that are not regular files; `moved` maps a path to another real path. */
const fake = (given: Record<string, string>, opts: { other?: string[]; moved?: Record<string, string> } = {}): Files => {
  const r = (p: string) => resolve(p), texts = Object.fromEntries(Object.entries(given).map(([k, v]) => [r(k), v])), other = (opts.other ?? []).map(r), moved = Object.fromEntries(Object.entries(opts.moved ?? {}).map(([k, v]) => [r(k), r(v)]))
  const folder = (p: string) => Object.keys(texts).some((k) => k.startsWith(`${r(p)}${sep}`))
  return { kind: (p) => other.includes(r(p)) ? "other" : r(p) in texts ? "file" : folder(p) ? "other" : null,
    real: (p) => moved[r(p)] ?? (r(p) in texts || folder(p) ? r(p) : null), read: (p) => texts[r(p)] ?? null }
}

describe("where the window's service may have registered", () => {
  test("XDG_STATE_HOME (or ~/.local/state), then the config folder's sibling state, then Interlink's viewer hint; duplicates once", () => {
    const st = resolve("/h/state"), viewer = resolve("/v/state")
    expect(candidates({ XDG_STATE_HOME: st, XDG_CONFIG_HOME: resolve("/h/config"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: viewer }, "/u")).toEqual({ list: [{ base: st, source: "state" }, { base: viewer, source: "viewer" }], problems: [] })
    expect(candidates({}, resolve("/u")).list).toEqual([{ base: resolve("/u/.local/state"), source: "state" }])
    expect(candidates({ XDG_CONFIG_HOME: resolve("/h/config") }, resolve("/u")).list.map((c) => c.source)).toEqual(["state", "config"])
  })
  test("a relative XDG_STATE_HOME or viewer hint is a problem, never a candidate", () => {
    expect(candidates({ XDG_STATE_HOME: "rel", OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: "rel/v" }, resolve("/u"))).toEqual({ list: [], problems: ["XDG_STATE_HOME is not an absolute path", "Interlink's viewer state home is not an absolute path"] })
  })
})

describe("the registration that names this window's server", () => {
  test("a wrong PID is skipped for the next candidate; only pid and id are read, never the password", () => {
    const a = dir("a", "state"), b = dir("b", "state"); register(a, 1111); register(b, 4242, "native_b")
    const r = matchRegistration([{ base: a, source: "state" }, { base: b, source: "config" }], 4242, realFiles)
    expect(r).toEqual({ file: join(b, "opencode", "service-local.json"), pid: 4242, nativeID: "native_b", base: b, home: dirname(b), source: "config" })
    expect(JSON.stringify(r)).not.toContain("private-fixture-secret")
  })
  test("no match: each candidate's reason, the password never among them; a PID the server did not report refuses", () => {
    const a = dir("a", "state"), missing = dir("m", "state"); register(a, 1111); write(join(dir("u", "state"), "opencode", "service-local.json"), "{")
    const r = matchRegistration([{ base: a, source: "state" }, { base: missing, source: "config" }], 4242, realFiles) as { refused: string }
    expect(r.refused).toContain("names another service"); expect(r.refused).toContain("was not found"); expect(r.refused).not.toContain("private-fixture-secret")
    expect(matchRegistration([{ base: a, source: "state" }], 0, realFiles)).toEqual({ refused: "this window's server did not report its PID" })
  })
  test("a registration that is not a regular file, or is redirected, is not taken", () => {
    const f = "/h/state/opencode/service-local.json", text = JSON.stringify({ pid: 7, id: "n" })
    expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, fake({ [f]: text }, { other: [f] })) as any).refused).toContain("is not a regular file")
    expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, fake({ [f]: text }, { moved: { [f]: "/elsewhere/service-local.json" } })) as any).refused).toContain("is redirected")
    expect(regularFile(f, fake({ [f]: text }))).toBeNull()
  })
})

describe("the home's ISC settings", () => {
  const home = "/h"
  test("missing file or no root: no root, with the file named; a relative root is refused", () => {
    expect(readHomeSettings(home, fake({ "/h/state/x": "" }))).toMatchObject({ root: null, rootMissing: `ISC has no root in ${join(home, "config", "opencode", "isc.jsonc")}`, problems: [] })
    const f = join(home, "config", "opencode", "isc.jsonc")
    expect(readHomeSettings(home, fake({ [f]: "{ // no root\n}" }))).toMatchObject({ root: null, rootMissing: `ISC has no root in ${f}` })
    expect(readHomeSettings(home, fake({ [f]: '{ "root": "rel" }' })).rootMissing).toBe(`ISC's root in ${f} is not an absolute path`)
    expect(readHomeSettings(home, fake({ [f]: "{" })).rootMissing).toBe(`ISC's settings in ${f} are unreadable`)
  })
  test("a redirected file, or one whose real path is another home's, is not read", () => {
    const f = join(home, "config", "opencode", "isc.jsonc"), planted = JSON.stringify({ root: resolve("/other/isc"), console: { interlinkV2: resolve("/other/driver.ts") } })
    const redirected = readHomeSettings(home, fake({ [f]: planted }, { moved: { [f]: join("/other", "config", "opencode", "isc.jsonc") } }))
    expect(redirected.root).toBeNull(); expect(redirected.interlinkV2).toBeNull(); expect(redirected.rootMissing).toContain("is redirected")
    const outside = readHomeSettings(home, { ...fake({ [f]: planted }), real: (p) => p === f ? f : p === home ? resolve("/elsewhere") : null })
    expect(outside.root).toBeNull(); expect(outside.rootMissing).toContain("is not inside the home")
  })
  test("root and the console key: each invalid console value hides only its own feature", () => {
    const f = join(home, "config", "opencode", "isc.jsonc"), drv = resolve("/i/oc-interlink-v2.ts")
    const ok = readHomeSettings(home, fake({ [f]: JSON.stringify({ root: resolve("/isc"), console: { launcher: ["a", "{folder}", "{session}"], interlinkV2: drv } }) }))
    expect(ok).toMatchObject({ root: resolve("/isc"), rootMissing: null, launcher: ["a", "{folder}", "{session}"], interlinkV2: drv, interlinkV2Legacy: false, problems: [] })
    const bad = readHomeSettings(home, fake({ [f]: JSON.stringify({ root: resolve("/isc"), console: { interlinkV2: "rel.ts", interlinkV2Legacy: "yes" } }) }))
    expect(bad.root).toBe(resolve("/isc")); expect(bad.problems).toEqual([`'console.interlinkV2' in ${f} is not an absolute path`, `'console.interlinkV2Legacy' in ${f} is not true or false`])
    expect(readHomeSettings(home, fake({ [f]: JSON.stringify({ root: resolve("/isc"), console: { interlinkV2Legacy: true } }) })).problems).toEqual([`'console.interlinkV2Legacy' in ${f} needs 'console.interlinkV2'`])
    expect(readHomeSettings(home, fake({ [f]: JSON.stringify({ root: resolve("/isc"), console: [] }) })).problems).toEqual([`'console' in ${f} is not an object`])
  })
})

describe("the Interlink client", () => {
  const checkout = (withClient = true) => {
    const root = dir("checkout"), main = write(join(root, "packages", "cli", "src", "index.ts"), "")
    if (withClient) { write(join(root, "acf", "skills", "sub-instance-interlink", "oc-interlink-v2.ts"), ""); write(join(root, "acf", "skills", "sub-instance-interlink", "bunfig.toml"), "") }
    return { root, main }
  }
  test("the bundled client comes from the acf-opencode checkout Bun.main runs from; anything else is missing, with no fallback", () => {
    const { root, main } = checkout()
    expect(bundledClient(main, realFiles)).toEqual({ driver: join(root, "acf", "skills", "sub-instance-interlink", "oc-interlink-v2.ts"), config: join(root, "acf", "skills", "sub-instance-interlink", "bunfig.toml"), legacy: false, origin: "bundled" })
    expect(bundledClient(write(join(dir("x"), "index.ts"), ""), realFiles)).toEqual({ missing: "this window does not run from an acf-opencode checkout, so Interlink's bundled client is not available" })
    expect((bundledClient(checkout(false).main, realFiles) as { missing: string }).missing).toContain("Interlink's command-line client was not found at")
    expect("missing" in bundledClient(undefined, realFiles)).toBe(true)
  })
  test("a settings client needs its bunfig.toml beside it unless it is the explicitly selected legacy client", () => {
    const d = dir("client"), drv = write(join(d, "oc-interlink-v2.ts"), "")
    const settings = (over: object) => ({ file: "f", root: null, rootMissing: null, launcher: undefined, interlinkV2: drv, interlinkV2Legacy: false, problems: [], ...over })
    expect((settingsClient(settings({}), realFiles) as { missing: string }).missing).toBe(`Interlink's bunfig.toml was not found beside ${drv}`)
    expect(settingsClient(settings({ interlinkV2Legacy: true }), realFiles)).toEqual({ driver: drv, config: null, legacy: true, origin: "settings" })
    write(join(d, "bunfig.toml"), ""); expect(settingsClient(settings({}), realFiles)).toEqual({ driver: drv, config: join(d, "bunfig.toml"), legacy: false, origin: "settings" })
    expect(settingsClient(settings({ interlinkV2: null }), realFiles)).toBeNull()
  })
  test("an owned home's settings client must be the driver that created it, by real path; a legacy client never may; the bundled client is Interlink's to check", () => {
    const d = dir("client"), drv = write(join(d, "oc-interlink-v2.ts"), ""), other = write(join(dir("other"), "oc-interlink-v2.ts"), "")
    const client = { driver: drv, config: join(d, "bunfig.toml"), legacy: false, origin: "settings" as const }
    expect(ownedClientRefusal(client, drv, realFiles)).toBeNull()
    expect(ownedClientRefusal(client, other, realFiles)).toBe("'console.interlinkV2' is not the Interlink driver that created this test service")
    expect(ownedClientRefusal(client, undefined, realFiles)).toBe("'console.interlinkV2' is not the Interlink driver that created this test service")
    expect(ownedClientRefusal({ ...client, legacy: true, config: null }, drv, realFiles)).toBe("an older Interlink client is accepted only for a home Interlink does not own")
    expect(ownedClientRefusal({ ...client, origin: "bundled" }, other, realFiles)).toBeNull()
  })
})

describe("binding, in order", () => {
  const api = (pid: number) => ({ client: { server: { info: async () => ({ pid }) } } }) as any
  /** A home with its registration, settings and, when asked, a checkout whose bundled client is the fake Interlink. */
  function home(opts: { pid?: number; settings?: object; viewer?: boolean; answer?: object; bundle?: boolean } = {}) {
    const h = dir("home"), base = join(h, "state"); register(base, opts.pid ?? 4242)
    if (opts.settings) write(join(h, "config", "opencode", "isc.jsonc"), JSON.stringify(opts.settings))
    let main: string | undefined
    if (opts.bundle) {
      const root = dir("checkout"); main = write(join(root, "packages", "cli", "src", "index.ts"), "")
      const skill = join(root, "acf", "skills", "sub-instance-interlink"); mkdirSync(skill, { recursive: true })
      copyFileSync(join(import.meta.dir, "fixtures", "fake-interlink.ts"), join(skill, "oc-interlink-v2.ts")); write(join(skill, "bunfig.toml"), "")
      write(join(skill, "answer.json"), JSON.stringify({ registrationFile: join(base, "opencode", "service-local.json"), home: h, pid: opts.pid ?? 4242, ...opts.answer }))
    }
    const env = opts.viewer ? { XDG_STATE_HOME: join(dir("own"), "state"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: base } : { XDG_STATE_HOME: base }
    return { h, base, env, main, settingsFile: resolve(join(h, "config", "opencode", "isc.jsonc")) }
  }
  test("this window's own state: the registration, then the home's settings, then the client; configOf gives the root and config home", async () => {
    const x = home({ settings: { root: resolve(tmp, "isc-root") } }), { f, reads } = spied()
    const b = await bindHome(api(4242), undefined, f, x.env, undefined) as HomeBinding
    expect(b.registration).toMatchObject({ pid: 4242, nativeID: "native_a", home: x.h, source: "state" }); expect(reads).toContain(x.settingsFile)
    expect(b.client).toBeNull(); expect(b.clientMissing).toContain("does not run from an acf-opencode checkout")
    expect(configOf(b, { bun: "B", iscCli: "I" })).toEqual({ bun: "B", iscCli: "I", iscConfigHome: join(x.h, "config"), iscRoot: resolve(tmp, "isc-root") })
    expect(configOf({ refused: "why" }, { bun: "B", iscCli: "I" })).toEqual({ bun: "B", iscCli: "I", iscRootMissing: "why" })
  })
  test("no registration names the server: refused, and no home's settings are read", async () => {
    const x = home({ pid: 1111, settings: { root: resolve(tmp, "planted") } }), { f, reads } = spied()
    const r = await bindHome(api(4242), undefined, f, x.env, undefined)
    expect("refused" in r && r.refused).toContain("names another service"); expect(reads).not.toContain(x.settingsFile)
  })
  test("the viewer hint without the bundled client: refused before any settings are read", async () => {
    const x = home({ viewer: true, settings: { root: resolve(tmp, "planted") } }), { f, reads } = spied()
    const r = await bindHome(api(4242), undefined, f, x.env, undefined)
    expect("refused" in r && r.refused).toContain("the viewer hint cannot be proved"); expect(reads).not.toContain(x.settingsFile)
  })
  test("the viewer hint for a home Interlink does not own: refused before any settings are read", async () => {
    const x = home({ viewer: true, bundle: true, answer: { class: "shared" }, settings: { root: resolve(tmp, "planted") } }), { f, reads } = spied()
    const r = await bindHome(api(4242), undefined, f, x.env, x.main)
    expect("refused" in r && r.refused).toBe("the viewer hint does not name a service Interlink owns (shared)"); expect(reads).not.toContain(x.settingsFile)
  }, 30_000)
  test("the viewer hint for an owned home: classified first, then its settings; a settings client that is not the creating driver is refused", async () => {
    const drv = write(join(dir("named"), "oc-interlink-v2.ts"), ""); write(join(dirname(drv), "bunfig.toml"), "")
    const x = home({ viewer: true, bundle: true, answer: { class: "agent-task", driver: resolve(tmp, "creator", "oc-interlink-v2.ts") }, settings: { root: resolve(tmp, "isc-root"), console: { interlinkV2: drv } } })
    const b = await bindHome(api(4242), undefined, realFiles, x.env, x.main) as HomeBinding
    expect(b.registration.source).toBe("viewer"); expect(b.viewerOwned).toMatchObject({ kind: "owned", instance: "inst_a", generation: "gen_a" })
    expect(b.settings.root).toBe(resolve(tmp, "isc-root")); expect(b.client).toBeNull()
    expect(b.clientMissing).toBe("'console.interlinkV2' is not the Interlink driver that created this test service")
    // An owned home with no settings client: the bundled client, which Interlink itself checks against its receipt.
    const y = home({ viewer: true, bundle: true, answer: { class: "agent-task" }, settings: { root: resolve(tmp, "isc-root") } })
    const own = await bindHome(api(4242), undefined, realFiles, y.env, y.main) as HomeBinding
    expect(own.client).toMatchObject({ origin: "bundled", legacy: false }); expect(own.clientMissing).toBeNull()
  }, 30_000)
  test("a fresh proof: the bound registration still names this window's server; a replacement with another PID or ID fails it", async () => {
    const x = home({ settings: { root: resolve(tmp, "r") } }), b = await bindHome(api(4242), undefined, realFiles, x.env, undefined) as HomeBinding
    const c = (pid: number, h: any = b) => ({ api: api(pid), home: () => h })
    expect(await freshBinding(c(4242))).toEqual({ stateHome: x.base, file: join(x.base, "opencode", "service-local.json"), pid: 4242, nativeID: "native_a" })
    await expect(freshBinding(c(5555))).rejects.toThrow("this window's server is no longer the service it was bound to")
    register(x.base, 4242, "native_new"); await expect(freshBinding(c(4242))).rejects.toThrow("this window's server is no longer the service it was bound to")
    await expect(freshBinding(c(4242, null))).rejects.toThrow("this window is not bound to its service's home yet")
    await expect(freshBinding(c(4242, { refused: "why" }))).rejects.toThrow("why")
  })
})
