import { afterAll, describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { bundledClient, candidates, loopbackOrigin, matchRegistration, ownedClientRefusal, ownFile, readHomeSettings, realFiles, regularFile, runtimeRefusal, samePath, selectClient, settingsForChild, settingsLocation, windowEndpoint, within, type Files, type HomeSettings } from "../../src/tui/core/binding.ts"
import { run } from "../../src/tui/core/run.ts"
import { bindHome, configOf, freshBinding, RECONNECTED, serviceTechnical, UNLISTED, type HomeBinding, type Refused } from "../../src/tui/v2/binding.ts"
import { INTERLINK_REFUSED } from "../../src/tui/core/service-v2.ts"
import { FULL_PATH, fullPathRefusal } from "../../src/core/service-location.ts"
import { loadConfig } from "../../src/core/config.ts"

test("the console reads settings as strict UTF-8: bytes that are not UTF-8 are unreadable, and a BOM is kept for the JSONC reader", () => {
  const d = mkdtempSync(join(tmpdir(), "isc-binding-utf8-"))
  try {
    writeFileSync(join(d, "ansi.jsonc"), Buffer.from([0x7b, 0x22, 0x72, 0x22, 0x3a, 0x22, 0xe9, 0x22, 0x7d]))
    expect(realFiles.read(join(d, "ansi.jsonc"))).toBeNull()
    writeFileSync(join(d, "bom.jsonc"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"r":"é"}', "utf8")]))
    expect(realFiles.read(join(d, "bom.jsonc"))).toBe('\ufeff{"r":"é"}')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

// Binding: which service this window is on, which home's settings it reads, and which Interlink client runs its
// controls; in the order the rules require, against files written here (a fake Files for what real files cannot show).

const tmp = mkdtempSync(join(tmpdir(), "isc-tui-binding-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
/** A Windows folder that tells case apart (fsutil's per-folder flag), or null where none can be made here. */
const caseSensitiveFolder = (() => {
  if (process.platform !== "win32") return null
  const d = join(tmp, "case-sensitive"); mkdirSync(d)
  const r = spawnSync("fsutil", ["file", "setCaseSensitiveInfo", d, "enable"], { encoding: "utf8", windowsHide: true })
  return r.status === 0 ? d : null
})()
let n = 0
const dir = (...parts: string[]) => { const d = join(tmp, `t${n++}`, ...parts); mkdirSync(d, { recursive: true }); return d }
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const URL_A = "http://127.0.0.1:28920", URL_B = "http://127.0.0.1:28921"
const registration = (pid: number, id = "native_a", url = URL_A) => JSON.stringify({ pid, id, password: "private-fixture-secret", url })
const register = (base: string, pid: number, id = "native_a", url = URL_A) => write(join(base, "opencode", "service-local.json"), registration(pid, id, url))
const DEFAULT = (base: string) => ({ mode: "default" as const, file: join(base, "opencode", "service-local.json") })
const ATTACH = (url = URL_A) => ({ mode: "attach" as const, url })
/** Real files, with every read recorded. */
const spied = () => { const reads: string[] = []; const f: Files = { kind: realFiles.kind, link: realFiles.link, real: realFiles.real, read: (p) => { reads.push(resolve(p)); return realFiles.read(p) } }; return { f, reads } }
/** A fake home layout: paths map to file text; `other` names paths that are not regular files; `moved` maps a path to another real path, as a link there would. */
const fake = (given: Record<string, string>, opts: { other?: string[]; moved?: Record<string, string> } = {}): Files => {
  const r = (p: string) => resolve(p), texts = Object.fromEntries(Object.entries(given).map(([k, v]) => [r(k), v])), other = (opts.other ?? []).map(r), moved = Object.fromEntries(Object.entries(opts.moved ?? {}).map(([k, v]) => [r(k), r(v)]))
  const folder = (p: string) => Object.keys(texts).some((k) => k.startsWith(`${r(p)}${sep}`))
  return { kind: (p) => other.includes(r(p)) ? "other" : r(p) in texts ? "file" : folder(p) ? "other" : null,
    link: (p) => r(p) in moved ? true : other.includes(r(p)) || r(p) in texts || folder(p) ? false : null,
    real: (p) => moved[r(p)] ?? (r(p) in texts || folder(p) ? r(p) : null), read: (p) => texts[r(p)] ?? null }
}

describe("where the window's service may have registered", () => {
  test("XDG_STATE_HOME (or ~/.local/state), then the config folder's sibling state, then Interlink's viewer hint; duplicates once", () => {
    const st = resolve("/h/state"), viewer = resolve("/v/state")
    expect(candidates({ XDG_STATE_HOME: st, XDG_CONFIG_HOME: resolve("/h/config"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: viewer }, "/u")).toEqual({ list: [{ base: st, source: "state" }, { base: viewer, source: "viewer" }], problems: [] })
    expect(candidates({}, resolve("/u")).list).toEqual([{ base: resolve("/u/.local/state"), source: "state" }])
    if (process.platform === "win32") expect(candidates({}, "\\Users\\u")).toEqual({ list: [], problems: [`the home folder is not ${FULL_PATH}, so its state folder is unknown; set XDG_STATE_HOME`] })
    expect(candidates({ XDG_CONFIG_HOME: resolve("/h/config") }, resolve("/u")).list.map((c) => c.source)).toEqual(["state", "config"])
  })
  test("a relative XDG_STATE_HOME or viewer hint is a problem, never a candidate", () => {
    expect(candidates({ XDG_STATE_HOME: "rel", OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: "rel/v" }, resolve("/u"))).toEqual({ list: [], problems: [fullPathRefusal("XDG_STATE_HOME", "rel"), fullPathRefusal("Interlink's viewer state home", "rel/v")] })
  })
})

describe("the window's own runtime", () => {
  test("Bun running source files may start the children, whatever its executable is named; a compiled program may not", () => {
    // The executable's file name is not consulted at all: only where the window's entry lies.
    for (const main of ["C:\\acf\\packages\\cli\\src\\index.ts", "/home/u/acf/packages/cli/src/index.ts", Bun.main, undefined]) expect(runtimeRefusal(main)).toBeNull()
    // Bun's embedded file system, as a compiled program reports its entry on Windows (observed with Bun 1.4.4) and on POSIX.
    for (const main of ["B:/~BUN/root/opencode.exe", "B:\\~BUN\\root\\opencode.exe", "/$bunfs/root/opencode"]) expect(runtimeRefusal(main)).toContain("compiled program")
  })
})

describe("the endpoint this window connects to", () => {
  test("a local endpoint is plain HTTP on a loopback address, as its origin; anything else is none", () => {
    expect(loopbackOrigin("http://127.0.0.1:28920/")).toBe(URL_A); expect(loopbackOrigin("http://localhost:4096")).toBe("http://localhost:4096"); expect(loopbackOrigin("http://[::1]:4096")).toBe("http://[::1]:4096")
    // Any address in 127.0.0.0/8 is loopback, as is IPv6 ::1 however it is written: a service configured for one is local.
    expect(loopbackOrigin("http://127.0.0.2:4096")).toBe("http://127.0.0.2:4096"); expect(loopbackOrigin("http://127.255.255.254:1")).toBe("http://127.255.255.254:1")
    expect(loopbackOrigin("http://[0:0:0:0:0:0:0:1]:4096")).toBe("http://[::1]:4096")
    for (const bad of ["https://127.0.0.1:1", "http://10.0.0.2:1", "http://128.0.0.1:1", "http://126.255.255.255:1", "http://127.0.0.1.example.com:1", "http://[::2]:1", "http://0.0.0.0:1",
      "http://u:p@127.0.0.1:1", "http://u:p@127.0.0.2:1", "http://127.0.0.1:1/api", "http://127.0.0.1:1/?q", "not a url", 7, undefined]) expect(loopbackOrigin(bad)).toBeNull()
  })
  test("attach-only: the one --server value before any --, in either spelling; two, or a remote one, refuse", () => {
    const env = { XDG_STATE_HOME: resolve("/h/state") }
    expect(windowEndpoint(["bun", "i.ts", "--server", `${URL_A}/`], env)).toEqual(ATTACH())
    expect(windowEndpoint(["bun", "i.ts", `--server=${URL_A}`], env)).toEqual(ATTACH())
    expect(windowEndpoint(["bun", "i.ts", "run", "--", "--server", URL_B], env)).toEqual(DEFAULT(resolve("/h/state"))) // after --, an argument of another program
    expect(windowEndpoint(["bun", "i.ts", "--server", URL_A, "--server", URL_B], env)).toEqual({ refused: "this window was started with more than one --server, so which service it is on is unclear" })
    expect((windowEndpoint(["bun", "i.ts", "--server", "http://10.0.0.2:4096"], env) as any).refused).toContain("not a local loopback address")
    expect((windowEndpoint(["bun", "i.ts", "--server"], env) as any).refused).toContain("not a local loopback address")
  })
  test("default mode: the registration in its own state folder; standalone or a relative XDG_STATE_HOME refuses", () => {
    expect(windowEndpoint(["bun", "i.ts"], {}, resolve("/u"))).toEqual(DEFAULT(resolve("/u/.local/state")))
    // The home folder stands in for an unset XDG_STATE_HOME, so it is held to the same rule.
    if (process.platform === "win32") expect(windowEndpoint(["bun", "i.ts"], {}, "\\Users\\u")).toEqual({ refused: `the home folder is not ${FULL_PATH}, so its state folder is unknown; set XDG_STATE_HOME` })
    expect((windowEndpoint(["bun", "i.ts", "--standalone"], {}) as any).refused).toContain("private server")
    expect(windowEndpoint(["bun", "i.ts"], { XDG_STATE_HOME: "rel" })).toEqual({ refused: fullPathRefusal("XDG_STATE_HOME", "rel") })
    if (process.platform === "win32") {
      // A drive-less state home would be another folder for a window started on another drive.
      expect(windowEndpoint(["bun", "i.ts"], { XDG_STATE_HOME: "\\fixture-state" })).toEqual({ refused: fullPathRefusal("XDG_STATE_HOME", "\\fixture-state") })
      expect(candidates({ XDG_STATE_HOME: "\\fixture-state" }, "C:\\u").problems).toEqual([fullPathRefusal("XDG_STATE_HOME", "\\fixture-state")])
      expect(windowEndpoint(["bun", "i.ts"], { XDG_STATE_HOME: "C:\\fixture-state" })).toEqual({ mode: "default", file: "C:\\fixture-state\\opencode\\service-local.json" })
    }
  })
})

describe("the registration that names this window's server", () => {
  test("default mode: only the registration it connects through, even when another candidate records the same PID", () => {
    const a = dir("a", "state"), b = dir("b", "state"); register(a, 4242); register(b, 4242, "native_b")
    const r = matchRegistration([{ base: a, source: "state" }, { base: b, source: "config" }], 4242, realFiles, DEFAULT(a))
    expect(r).toEqual({ file: join(a, "opencode", "service-local.json"), pid: 4242, nativeID: "native_a", url: URL_A, base: a, home: dirname(a), source: "state" })
    expect(JSON.stringify(r)).not.toContain("private-fixture-secret")
    expect((matchRegistration([{ base: b, source: "config" }], 4242, realFiles, DEFAULT(a)) as any).refused).toContain("is not the registration this window connects through")
  })
  test("attach-only: the registration with this exact URL; the same PID at another endpoint is another service", () => {
    const a = dir("a", "state"), b = dir("b", "state"); register(a, 4242, "native_a", URL_B); register(b, 4242, "native_b", URL_A)
    expect(matchRegistration([{ base: a, source: "state" }, { base: b, source: "config" }], 4242, realFiles, ATTACH())).toMatchObject({ base: b, nativeID: "native_b", url: URL_A })
    const r = matchRegistration([{ base: a, source: "state" }], 4242, realFiles, ATTACH()) as { refused: string }
    expect(r.refused).toContain("names another endpoint")
  })
  test("no match: each candidate's reason, the password never among them; a PID the server did not report refuses", () => {
    const a = dir("a", "state"), missing = dir("m", "state"); register(a, 1111)
    const r = matchRegistration([{ base: a, source: "state" }, { base: missing, source: "config" }], 4242, realFiles, ATTACH()) as { refused: string }
    expect(r.refused).toContain("names another service"); expect(r.refused).toContain("was not found"); expect(r.refused).not.toContain("private-fixture-secret")
    expect(matchRegistration([{ base: a, source: "state" }], 0, realFiles, ATTACH())).toEqual({ refused: "this window's server did not report its PID" })
  })
  test("a malformed registration is unreadable: no ID, no or a remote URL, a bad PID", () => {
    const f = "/h/state/opencode/service-local.json"
    for (const text of ["{", JSON.stringify({ pid: 7, url: URL_A }), JSON.stringify({ pid: 7, id: "n" }), JSON.stringify({ pid: 7, id: "n", url: "http://10.0.0.2:1" }), JSON.stringify({ pid: 0, id: "n", url: URL_A })])
      expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, fake({ [f]: text }), ATTACH()) as any).refused).toContain("is unreadable")
  })
  test("a registration that is not a regular file, or is redirected, is not taken", () => {
    const f = "/h/state/opencode/service-local.json", text = registration(7, "n")
    expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, fake({ [f]: text }, { other: [f] }), ATTACH()) as any).refused).toContain("is not a regular file")
    expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, fake({ [f]: text }, { moved: { [f]: "/elsewhere/service-local.json" } }), ATTACH()) as any).refused).toContain("is redirected")
    expect(regularFile(f, fake({ [f]: text }))).toBeNull()
  })
  test("a state home kept through a folder link is taken; a registration that is itself a link to another file is not", () => {
    const f = "/h/state/opencode/service-local.json", text = registration(7, "n")
    // The folders above it resolve elsewhere (a state home on another disk): the same file by its own name there.
    const linkedHome = fake({ [f]: text }, { moved: { [f]: "/data/state/opencode/service-local.json", "/h/state/opencode": "/data/state/opencode" } })
    expect(matchRegistration([{ base: "/h/state", source: "state" }], 7, linkedHome, ATTACH())).toMatchObject({ base: "/h/state", nativeID: "n" })
    expect(ownFile(f, linkedHome)).toBeNull()
    // The folder is where it says, but the file resolves to another file: a link someone put in the registration's place.
    const linkedFile = fake({ [f]: text }, { moved: { [f]: "/other/state/opencode/service-local.json" } })
    expect((matchRegistration([{ base: "/h/state", source: "state" }], 7, linkedFile, ATTACH()) as any).refused).toContain("is redirected")
    // On disk: a junction (Windows) or directory link to the real state folder binds; the default mode reads through it.
    const physical = dir("physical", "state"), alias = join(dir("alias"), "state"); register(physical, 4242)
    symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir")
    expect(matchRegistration([{ base: alias, source: "state" }], 4242, realFiles, DEFAULT(alias))).toMatchObject({ base: alias, home: dirname(alias), nativeID: "native_a" })
  })
})

describe("the home's ISC settings", () => {
  const home = "/h", f = join(home, "config", "opencode", "isc.jsonc"), drv = resolve("/i/oc-interlink-v2.ts")
  const read = (value: object) => readHomeSettings(home, fake({ [f]: JSON.stringify({ root: resolve("/isc"), ...value }) }))
  test("missing file beside the state folder: no root, with the file named; no root key: the default root in the state folder; a relative root is refused", () => {
    expect(readHomeSettings(home, fake({ "/h/state/x": "" }))).toMatchObject({ root: null, rootMissing: `no ISC settings at ${f}, the config folder beside this service's state folder; a home whose config and state are not side by side shows no jobs with this acf-opencode`, client: { kind: "absent" }, problems: [] })
    expect(readHomeSettings(home, fake({ [f]: "{ // no root\n}" }))).toMatchObject({ root: join(home, "state", "opencode", "isc"), rootMissing: null })
    expect(readHomeSettings(home, fake({ [f]: '{ "root": "rel" }' })).rootMissing).toBe(fullPathRefusal(`ISC's root in ${f}`, "rel"))
    expect(readHomeSettings(home, fake({ [f]: "{" })).rootMissing).toBe(`ISC's settings in ${f} are unreadable`)
    // A byte-order mark before the settings (Notepad's UTF-8) is read like ISC itself reads it; malformed text after one is still unreadable.
    expect(readHomeSettings(home, fake({ [f]: `\uFEFF${JSON.stringify({ root: resolve("/isc") })}` })).root).toBe(resolve("/isc"))
    expect(readHomeSettings(home, fake({ [f]: "\uFEFF{" })).rootMissing).toBe(`ISC's settings in ${f} are unreadable`)
  })
  test("a file whose real path is another home's is not read; a link to another file in the same home is", () => {
    const planted = JSON.stringify({ root: resolve("/other/isc"), console: { interlinkV2: resolve("/other/driver.ts") } })
    const other = join("/other", "config", "opencode", "isc.jsonc")
    const redirected = readHomeSettings(home, { ...fake({ [f]: planted, [other]: planted }, { moved: { [f]: other } }) })
    expect(redirected.root).toBeNull(); expect(redirected.client).toMatchObject({ kind: "unknown" }); expect(redirected.rootMissing).toContain("is not inside the home")
    // The same settings kept elsewhere in this home, reached through a link at isc.jsonc: read as the home's own.
    const kept = join(home, "settings", "isc.jsonc"), own = JSON.stringify({ root: resolve("/isc"), console: { interlinkV2: drv } })
    const alias = readHomeSettings(home, fake({ [f]: own, [kept]: own }, { moved: { [f]: kept } }))
    expect(alias).toMatchObject({ root: resolve("/isc"), rootMissing: null, client: { kind: "named", driver: drv, legacy: false } })
    // A link that leads nowhere, or to a folder, is not absent: the selection stays unknown.
    const dangling = readHomeSettings(home, { ...fake({ [f]: own }), real: (p) => resolve(p) === resolve(f) ? null : resolve(p) })
    expect(dangling.client.kind).toBe("unknown"); expect(dangling.rootMissing).toContain("could not be resolved")
    const folder = readHomeSettings(home, fake({ [f]: own, [join(home, "settings", "x")]: "" }, { moved: { [f]: join(home, "settings") } }))
    expect(folder.client.kind).toBe("unknown"); expect(folder.rootMissing).toContain("is not a regular file")
    const outside = readHomeSettings(home, { ...fake({ [f]: planted }), real: (p) => p === f ? f : p === home ? resolve("/elsewhere") : null })
    expect(outside.root).toBeNull(); expect(outside.rootMissing).toContain("is not inside the home")
  })
  test("the client setting is absent, named or invalid; invalid never reads as absent", () => {
    expect(read({}).client).toEqual({ kind: "absent" })
    expect(read({ console: { launcher: ["a", "{folder}", "{session}"] } })).toMatchObject({ launcher: ["a", "{folder}", "{session}"], client: { kind: "absent" }, problems: [] })
    expect(read({ console: { interlinkV2: drv } }).client).toEqual({ kind: "named", driver: drv, legacy: false })
    expect(read({ console: { interlinkV2: drv, interlinkV2Legacy: true } }).client).toEqual({ kind: "named", driver: drv, legacy: true })
    const cases: [object, string][] = [
      [{ interlinkV2: "rel.ts" }, fullPathRefusal(`'console.interlinkV2' in ${f}`, "rel.ts")],
      [{ interlinkV2: drv, interlinkV2Legacy: "yes" }, `'console.interlinkV2Legacy' in ${f} is not true or false`],
      [{ interlinkV2Legacy: true }, `'console.interlinkV2Legacy' in ${f} needs 'console.interlinkV2'`],
    ]
    for (const [value, reason] of cases) { const s = read({ console: value }); expect(s.client).toEqual({ kind: "invalid", reason }); expect(s.problems).toEqual([reason]); expect(s.root).toBe(resolve("/isc")) }
    expect(read({ console: [] })).toMatchObject({ client: { kind: "invalid", reason: `'console' in ${f} is not an object` }, problems: [`'console' in ${f} is not an object`] })
  })
  test("only a settings file that does not exist is absent; one that exists but cannot be read leaves the selection unknown, never absent", () => {
    expect(readHomeSettings(home, fake({ "/h/state/x": "" })).client).toEqual({ kind: "absent" }) // no file at all
    const unknown = (files: Files) => readHomeSettings(home, files).client.kind
    expect(unknown(fake({ [f]: "{" }))).toBe("unknown") // malformed JSONC
    expect(unknown(fake({ [f]: "[]" }))).toBe("unknown") // not an object
    expect(unknown(fake({ [f]: "{}" }, { moved: { [f]: "/elsewhere/isc.jsonc" } }))).toBe("unknown") // redirected
    expect(unknown({ ...fake({ [f]: "{}" }), kind: (p) => resolve(p) === resolve(f) ? "unreadable" : null })).toBe("unknown") // cannot be examined
    expect(unknown({ ...fake({ [f]: "{}" }), read: () => null })).toBe("unknown") // exists, cannot be read
    expect(unknown(fake({ [f]: "{}" }))).toBe("absent") // control: readable, with no client named
  })
  test("the settings read are the verified target's, never the name read again after the check", () => {
    // A rename between the check and the read could make the name lead elsewhere; reading the real path closes that.
    const kept = join(home, "settings", "isc.jsonc"), own = JSON.stringify({ root: resolve("/isc") }), swapped = JSON.stringify({ root: resolve("/other/isc") })
    const files: Files = { ...fake({ [f]: own, [kept]: own }, { moved: { [f]: kept } }), read: (p) => resolve(p) === resolve(f) ? swapped : resolve(p) === resolve(kept) ? own : null }
    expect(readHomeSettings(home, files).root).toBe(resolve("/isc"))
  })
  test("containment is by whole path components: an in-home folder named ..settings is inside, a step out is not; on POSIX a trailing backslash is part of a name", () => {
    const h = resolve("/h")
    expect(within(join(h, "..settings", "isc.jsonc"), h)).toBe(true)
    expect(within(join(h, "..", "x", "isc.jsonc"), h)).toBe(false)
    expect(within(h, h)).toBe(true)
    const kept = join(h, "..settings", "isc.jsonc"), own = JSON.stringify({ root: resolve("/isc") })
    expect(readHomeSettings(home, fake({ [f]: own, [kept]: own }, { moved: { [f]: kept } })).root).toBe(resolve("/isc"))
    if (process.platform !== "win32") {
      expect(samePath("/x/h\\", "/x/h")).toBe(false)
      expect(within("/x/h\\/isc.jsonc", "/x/h")).toBe(false)
    }
  })
  test("with the folders the server reports, a settings link may stay inside the home that holds its config and state side by side, when the matched registration is in that state folder; otherwise inside the config folder's parent", () => {
    const H = resolve("/sh"), config = join(H, "config", "opencode"), state = join(H, "state", "opencode"), regFile = join(state, "service-local.json")
    const F = join(config, "isc.jsonc"), kept = join(H, "settings", "isc.jsonc"), outside = resolve("/o/isc.jsonc"), own = JSON.stringify({ root: resolve("/isc") })
    const read = (files: Files, registration = { file: regFile, home: dirname(dirname(state)) }) => {
      const where = settingsLocation(registration, { config, state, configDirs: [] }, files)
      if ("refused" in where) throw new Error(where.refused)
      return readHomeSettings(registration.home, files, where)
    }
    expect(read(fake({ [regFile]: "{}", [F]: own })).root).toBe(resolve("/isc")) // the file itself
    expect(read(fake({ [regFile]: "{}", [F]: own, [kept]: own }, { moved: { [F]: kept } })).root).toBe(resolve("/isc")) // a link inside that home
    const out = read(fake({ [regFile]: "{}", [F]: own, [outside]: own }, { moved: { [F]: outside } }))
    expect(out.root).toBeNull(); expect(out.rootMissing).toContain("is not inside the home") // a link out of it
    // The window's registration reached through a link: a link to this home's state folder keeps that home; one to elsewhere does not.
    const viaLink = { file: resolve("/w/state/opencode/service-local.json"), home: resolve("/w") }
    expect(read(fake({ [regFile]: "{}", [F]: own, [kept]: own }, { moved: { [F]: kept, [dirname(viaLink.file)]: state } }), viaLink).root).toBe(resolve("/isc"))
    const elsewhere = read(fake({ [regFile]: "{}", [F]: own, [kept]: own, [resolve("/x/state/opencode/r")]: "" }, { moved: { [F]: kept, [dirname(viaLink.file)]: resolve("/x/state/opencode") } }), viaLink)
    expect(elsewhere.root).toBeNull(); expect(elsewhere.rootMissing).toContain("is not inside the home")
    // Default XDG folders are not side by side: a link stays inside ~/.config.
    const U = resolve("/u"), uConfig = join(U, ".config", "opencode"), uState = join(U, ".local", "state", "opencode"), uReg = join(uState, "service-local.json"), uF = join(uConfig, "isc.jsonc")
    const user = (target: string) => { const files = fake({ [uReg]: "{}", [uF]: own, [target]: own }, { moved: { [uF]: target } }); const where = settingsLocation({ file: uReg, home: join(U, ".local") }, { config: uConfig, state: uState }, files); return readHomeSettings(U, files, where as never) }
    expect(user(join(U, ".config", "isc-settings", "isc.jsonc")).root).toBe(resolve("/isc"))
    expect(user(join(U, "settings", "isc.jsonc")).rootMissing).toContain("is not inside the home")
  })
  test("a server that reports its folders without a usable config folder is refused, never guessed beside the state folder; without the report, the old rule", () => {
    const regFile = resolve("/r/state/opencode/service-local.json"), files = fake({ [regFile]: "{}" }), registration = { file: regFile, home: resolve("/r") }
    for (const reported of [null, {}, { config: "relative/opencode" }, { config: 7 }, [resolve("/r/config/opencode")]])
      expect(settingsLocation(registration, reported, files)).toEqual({ refused: `this service reports its folders, but its config folder is not ${FULL_PATH}, so where its settings are is unknown` })
    expect(settingsLocation(registration, { config: resolve("/r/cfg") }, files)).toEqual({ refused: `this service reports its config folder as ${resolve("/r/cfg")}, which is not an opencode folder, so ISC's command line could not be given it` })
    expect(settingsLocation(registration, undefined, files)).toMatchObject({ file: join(resolve("/r"), "config", "opencode", "isc.jsonc"), scope: resolve("/r") })
    expect(settingsLocation(registration, { config: resolve("/r/config/opencode") }, files)).toMatchObject({ file: join(resolve("/r"), "config", "opencode", "isc.jsonc"), scope: join(resolve("/r"), "config") })
  })
  test("each ISC command's settings check: the same real file runs, through its physical folder or the in-home link just checked; a link now leading to another file, or out of the home, does not", () => {
    const H = resolve(home), F = join(H, "config", "opencode", "isc.jsonc"), kept = join(H, "settings", "isc.jsonc"), other = join(H, "settings2", "isc.jsonc"), own = "{}"
    expect(settingsForChild({ file: F, real: F, scope: H }, fake({ [F]: own }))).toEqual({ configHome: join(H, "config") })
    expect(settingsForChild({ file: F, real: kept, scope: H }, fake({ [F]: own, [kept]: own }, { moved: { [F]: kept } }))).toEqual({ configHome: join(H, "config") })
    expect(settingsForChild({ file: F, real: kept, scope: H }, fake({ [F]: own, [other]: own }, { moved: { [F]: other } }))).toEqual({ refused: `${F} now leads to another file than the one this window read; the console reads its settings again when this window next binds` })
    expect((settingsForChild({ file: F, real: F, scope: H }, fake({ [F]: own, "/o/isc.jsonc": own }, { moved: { [F]: "/o/isc.jsonc" } })) as { refused: string }).refused).toContain("is not inside the home")
    expect(settingsForChild({ file: join(H, "config", "other", "isc.jsonc"), real: F, scope: H }, fake({ [F]: own }))).toEqual({ refused: `ISC's command line cannot be given ${join(H, "config", "other", "isc.jsonc")}` })
  })
  test("with no root in the settings, the root is isc in the service's own state folder: the one the server reports, else the registration's; no settings file where the server reports them is the defaults, while a missing file beside the state folder still shows no jobs", () => {
    const H = resolve("/dr"), regFile = join(H, "state", "opencode", "service-local.json"), registration = { file: regFile, home: H }
    const config = join(H, "config", "opencode"), state = join(H, "state", "opencode"), F = join(config, "isc.jsonc"), reported = { config, state }
    const at = (files: Files, report: unknown) => { const where = settingsLocation(registration, report, files); if ("refused" in where) throw new Error(where.refused); return readHomeSettings(H, files, where) }
    // No file where the proved server's settings are: the defaults, with the default root, as a proof each command checks again.
    expect(at(fake({ [regFile]: "{}" }), reported)).toMatchObject({ file: F, root: join(state, "isc"), rootMissing: null, absent: true, client: { kind: "absent" } })
    // A file without root: the same root, read as a file.
    expect(at(fake({ [regFile]: "{}", [F]: "{}" }), reported)).toMatchObject({ root: join(state, "isc"), real: F })
    expect(at(fake({ [regFile]: "{}", [F]: "{}" }), reported).absent).toBeUndefined()
    // A root the settings name wins; a state folder reported elsewhere is the one used.
    expect(at(fake({ [regFile]: "{}", [F]: JSON.stringify({ root: resolve("/chosen") }) }), reported).root).toBe(resolve("/chosen"))
    expect(at(fake({ [regFile]: "{}" }), { config, state: resolve("/elsewhere/opencode") }).root).toBe(join(resolve("/elsewhere/opencode"), "isc"))
    // A report with no usable state folder: the folder the matched registration is in, never a relative one resolved here.
    for (const bad of [undefined, "relative/opencode", 7]) expect(at(fake({ [regFile]: "{}" }), { config, state: bad }).root).toBe(join(dirname(regFile), "isc"))
    // Without the report: settings beside the state folder with no root take the registration's folder; a missing file there is no proof.
    expect(at(fake({ [regFile]: "{}", [F]: "{}" }), undefined).root).toBe(join(state, "isc"))
    const beside = at(fake({ [regFile]: "{}" }), undefined)
    expect(beside).toMatchObject({ root: null }); expect(beside.rootMissing).toStartWith(`no ISC settings at ${F}`); expect(beside.absent).toBeUndefined()
  })
  test("settings that were not there: each ISC command runs while there is still no file, and refuses once one has appeared, a link that leads nowhere included", () => {
    const H = resolve("/da"), F = join(H, "config", "opencode", "isc.jsonc")
    expect(settingsForChild({ file: F, absent: true }, fake({}))).toEqual({ configHome: join(H, "config") })
    const appeared = `ISC settings appeared at ${F} after this window found none; the console reads them when this window next binds`
    expect(settingsForChild({ file: F, absent: true }, fake({ [F]: "{}" }))).toEqual({ refused: appeared })
    expect(settingsForChild({ file: F, absent: true }, fake({}, { other: [F] }))).toEqual({ refused: appeared })
    expect(settingsForChild({ file: join(H, "config", "other", "isc.jsonc"), absent: true }, fake({}))).toEqual({ refused: `ISC's command line cannot be given ${join(H, "config", "other", "isc.jsonc")}` })
  })
  test("no settings file is read as ISC's command line reads it: a missing file in a folder is none, and a path under a file is none only where the command line also takes it so", async () => {
    const d = realpathSync.native(mkdtempSync(join(tmpdir(), "isc-not-folder-")))
    try {
      writeFileSync(join(d, "cfgfile"), "x")
      mkdirSync(join(d, "cfg", "opencode"), { recursive: true })
      const none = join(d, "cfg", "opencode", "isc.jsonc"), under = join(d, "cfgfile", "opencode", "isc.jsonc")
      const where = (file: string) => ({ file, scope: d, configHome: dirname(dirname(file)), root: join(d, "state", "isc"), missing: null })
      const cli = (file: string) => loadConfig(() => {}, file).then((c) => c.present ? "present" : "none", () => "refused")
      // A missing file in an existing folder: none for both, so the defaults, checked again before each command.
      expect(await cli(none)).toBe("none")
      expect(readHomeSettings(d, realFiles, where(none))).toMatchObject({ absent: true, root: join(d, "state", "isc") })
      expect(settingsForChild({ file: none, absent: true }, realFiles)).toEqual({ configHome: join(d, "cfg") })
      // Under a file: Linux reports that a part of the path is not a folder (ENOTDIR), which the command line refuses,
      // so the window shows no jobs and runs no command; Windows reports nothing there, which both take as none.
      const window = readHomeSettings(d, realFiles, where(under)), child = settingsForChild({ file: under, absent: true }, realFiles)
      if (await cli(under) === "refused") {
        expect(process.platform).not.toBe("win32")
        expect(window).toMatchObject({ root: null, absent: undefined }); expect(window.unread).toContain("a part of that path is not a folder")
        expect("refused" in child).toBe(true)
      } else {
        expect(await cli(under)).toBe("none")
        expect(window).toMatchObject({ absent: true }); expect(child).toEqual({ configHome: join(d, "cfgfile") })
      }
      if (process.platform === "linux") expect(await cli(under)).toBe("refused")
    } finally { rmSync(d, { recursive: true, force: true }) }
  })
  test("identity and containment compare real paths exactly: names differing only in case are two folders; a path given in another spelling resolves to the one on disk and is inside", () => {
    // Containment, by whole components and exact names (path.relative would ignore case on Windows).
    expect(within(resolve("/x/home/f"), resolve("/x/home"))).toBe(true)
    expect(within(resolve("/x/Home/f"), resolve("/x/home"))).toBe(false)
    // The scope given in another spelling of a folder that ignores case: its real path is the one on disk, and the settings inside it are read.
    const F = resolve("/x/home/config/opencode/isc.jsonc"), onDisk = resolve("/x/Home/config/opencode/isc.jsonc"), own = JSON.stringify({ root: resolve("/isc") })
    const folding: Files = { kind: (p) => resolve(p) === F || resolve(p) === onDisk ? "file" : null, link: () => false, real: (p) => resolve(p).replace(resolve("/x/home"), resolve("/x/Home")), read: (p) => resolve(p) === onDisk ? own : null }
    expect(readHomeSettings(resolve("/x/home"), folding, { file: F, scope: resolve("/x/home"), configHome: dirname(dirname(F)), root: resolve("/default"), missing: "none" }).root).toBe(resolve("/isc"))
    // A link out to a sibling folder whose name differs only in case: outside the home.
    const sibling = resolve("/x/HOME/isc.jsonc"), apart = fake({ [F]: own, [sibling]: own }, { moved: { [F]: sibling } })
    expect(readHomeSettings(resolve("/x/home"), apart, { file: F, scope: resolve("/x/home"), configHome: dirname(dirname(F)), root: resolve("/default"), missing: "none" }).rootMissing).toContain("is not inside the home")
  })
  test("without the server's folder report, the settings beside the registration are read only when no folder on its path is a link: another spelling of a folder that ignores case is none; a link to a folder whose name differs only in case is one", () => {
    const own = JSON.stringify({ root: resolve("/isc") }), alias = { file: resolve("/x/home/state/opencode/service-local.json"), home: resolve("/x/home") }
    // Another spelling: /x/home is /x/Home on disk, and nothing on the way is a link.
    const onDisk = (p: string) => resolve(p).replace(resolve("/x/home"), resolve("/x/Home"))
    const spelled = [resolve("/x/Home/state/opencode/service-local.json"), resolve("/x/Home/config/opencode/isc.jsonc")]
    const ignoring: Files = { kind: (p) => spelled.includes(onDisk(p)) ? "file" : null, link: () => false, real: onDisk, read: (p) => onDisk(p) === spelled[1] ? own : null }
    const where = settingsLocation(alias, undefined, ignoring)
    if ("refused" in where) throw new Error(where.refused)
    expect(readHomeSettings(alias.home, ignoring, where).root).toBe(resolve("/isc"))
    // /x/home/state is a link to /x/HOME/state, another home whose name differs only in case: the service there is
    // HOME's, so /x/home's own regular settings beside the link are not read, and the reason names the link.
    const linkAt = resolve("/x/home/state"), through = (p: string) => resolve(p).replace(linkAt, resolve("/x/HOME/state"))
    const present = [resolve("/x/HOME/state/opencode/service-local.json"), resolve("/x/home/config/opencode/isc.jsonc")]
    const junction: Files = { kind: (p) => present.includes(through(p)) ? "file" : null, link: (p) => resolve(p) === linkAt, real: through, read: (p) => through(p) === present[1] ? JSON.stringify({ root: resolve("/wrong") }) : null }
    expect(settingsLocation(alias, undefined, junction)).toEqual({ refused: `${alias.file} is redirected: ${linkAt} is a link, and this acf-opencode does not report where its service's settings are, so the settings beside it cannot be shown to be this service's` })
    // A component that cannot be examined is not taken as no link.
    expect(regularFile(alias.file, { ...ignoring, link: (p) => resolve(p) === resolve("/x/home/state") ? "unreadable" : false })).toBe(`${alias.file} could not be examined at ${resolve("/x/home/state")}`)
  })
  test.skipIf(!caseSensitiveFolder)("on a real Windows folder that tells case apart, a junction from home's state folder to HOME's is a link, so home's settings beside it are not read; the plain folder binds its own", () => {
    const parent = join(caseSensitiveFolder!, `p${n++}`), lower = join(parent, "home"), upper = join(parent, "HOME")
    register(join(upper, "state"), 4242); write(join(lower, "config", "opencode", "isc.jsonc"), JSON.stringify({ root: resolve(tmp, "wrong") }))
    symlinkSync(join(upper, "state"), join(lower, "state"), "junction")
    const file = join(lower, "state", "opencode", "service-local.json")
    expect((settingsLocation({ file, home: lower }, undefined, realFiles) as { refused: string }).refused).toStartWith(`${file} is redirected: ${join(lower, "state")} is a link`)
    expect(settingsLocation({ file: join(upper, "state", "opencode", "service-local.json"), home: upper }, undefined, realFiles)).toMatchObject({ scope: upper })
  })
  test("each ISC command is given the real file's own folder only when the exact name it opens there resolves to that same file: an ordinary case alias does; a case-distinct pair falls back to the name checked", () => {
    const H = resolve("/sh"), F = join(H, "config", "opencode", "isc.jsonc"), target = join(H, "alt", "OpenCode", "isc.jsonc"), lower = join(H, "alt", "opencode", "isc.jsonc")
    const proved = { file: F, real: target, scope: H }
    // A folder that ignores case: <alt>/opencode/isc.jsonc is the same file on disk.
    expect(settingsForChild(proved, fake({ [F]: "{}", [target]: "{}", [lower]: "{}" }, { moved: { [F]: target, [lower]: target } }))).toEqual({ configHome: join(H, "alt") })
    // A folder that tells case apart: <alt>/opencode/isc.jsonc is another file, so the command is given the name checked.
    expect(settingsForChild(proved, fake({ [F]: "{}", [target]: "{}", [lower]: "{}" }, { moved: { [F]: target } }))).toEqual({ configHome: join(H, "config") })
    // A real file under another name (settings.jsonc): nothing there to open, so the name checked.
    const other = join(H, "alt", "opencode", "settings.jsonc")
    expect(settingsForChild({ ...proved, real: other }, fake({ [F]: "{}", [other]: "{}" }, { moved: { [F]: other } }))).toEqual({ configHome: join(H, "config") })
  })
  test.skipIf(!caseSensitiveFolder)("on a real Windows folder that tells case apart, the command is given the name checked, and opening it reads the proved file; a folder that ignores case gives the physical folder", () => {
    const run = (root: string) => {
      const home = join(root, `h${n++}`), alt = join(home, "alt"); mkdirSync(join(alt, "OpenCode"), { recursive: true })
      write(join(alt, "OpenCode", "isc.jsonc"), '{"root":"/proved"}')
      let distinct = false
      try { mkdirSync(join(alt, "opencode")); write(join(alt, "opencode", "isc.jsonc"), '{"root":"/other"}'); distinct = true } catch { /* the same folder where case is ignored */ }
      mkdirSync(join(home, "config")); symlinkSync(join(alt, "OpenCode"), join(home, "config", "opencode"), "junction")
      const F = join(home, "config", "opencode", "isc.jsonc"), checked = settingsForChild({ file: F, real: realpathSync.native(F), scope: home }, realFiles)
      if ("refused" in checked) throw new Error(checked.refused)
      return { distinct, checked, opens: readFileSync(join(checked.configHome, "opencode", "isc.jsonc"), "utf8"), home }
    }
    const sensitive = run(caseSensitiveFolder!), ignoring = run(dir("case-ignoring"))
    expect(sensitive.distinct).toBe(true); expect(sensitive.checked.configHome).toBe(join(sensitive.home, "config")); expect(sensitive.opens).toBe('{"root":"/proved"}')
    expect(ignoring.distinct).toBe(false); expect(ignoring.checked.configHome).toBe(realpathSync.native(join(ignoring.home, "alt"))); expect(ignoring.opens).toBe('{"root":"/proved"}')
  })
  test("realFiles: only a path that does not exist is missing", () => {
    const d = dir("kinds"), file = write(join(d, "f.txt"), "x")
    expect(realFiles.kind(join(d, "none.txt"))).toBeNull(); expect(realFiles.kind(join(file, "below"))).toBeNull() // ENOENT, ENOTDIR
    expect(realFiles.kind(file)).toBe("file"); expect(realFiles.kind(d)).toBe("other")
    expect(regularFile(file, { ...realFiles, kind: () => "unreadable" })).toBe(`${file} could not be examined`)
  })
})

describe("the Interlink client", () => {
  const checkout = (withClient = true) => {
    const root = dir("checkout"), main = write(join(root, "packages", "cli", "src", "index.ts"), "")
    if (withClient) { write(join(root, "acf", "skills", "sub-instance-interlink", "oc-interlink-v2.ts"), ""); write(join(root, "acf", "skills", "sub-instance-interlink", "bunfig.toml"), "") }
    return { root, main }
  }
  const settings = (client: HomeSettings["client"]): HomeSettings => ({ file: "f", root: null, rootMissing: null, launcher: undefined, client, problems: [] })
  test("the bundled client comes from the acf-opencode checkout Bun.main runs from; anything else is missing, with no fallback", () => {
    const { root, main } = checkout()
    expect(bundledClient(main, realFiles)).toEqual({ driver: join(root, "acf", "skills", "sub-instance-interlink", "oc-interlink-v2.ts"), config: join(root, "acf", "skills", "sub-instance-interlink", "bunfig.toml"), legacy: false, origin: "bundled" })
    expect(bundledClient(write(join(dir("x"), "index.ts"), ""), realFiles)).toEqual({ missing: "this window does not run from an acf-opencode checkout, so Interlink's bundled client is not available" })
    expect((bundledClient(checkout(false).main, realFiles) as { missing: string }).missing).toContain("Interlink's command-line client was not found at")
    expect("missing" in bundledClient(undefined, realFiles)).toBe(true)
  })
  test("only an absent setting selects the bundled client; an invalid one is refused even with a bundle present", () => {
    const bundle = bundledClient(checkout().main, realFiles)
    expect(selectClient(settings({ kind: "absent" }), bundle, realFiles)).toBe(bundle)
    expect(selectClient(settings({ kind: "invalid", reason: "R" }), bundle, realFiles)).toEqual({ missing: "Interlink's client setting is invalid: R" })
    expect(selectClient(settings({ kind: "unknown", reason: "U" }), bundle, realFiles)).toEqual({ missing: "Interlink's client setting could not be read: U" })
  })
  test("a named client needs its bunfig.toml beside it unless it is the explicitly selected legacy client", () => {
    const d = dir("client"), drv = write(join(d, "oc-interlink-v2.ts"), ""), bundle = bundledClient(checkout().main, realFiles)
    expect((selectClient(settings({ kind: "named", driver: drv, legacy: false }), bundle, realFiles) as { missing: string }).missing).toBe(`Interlink's bunfig.toml was not found beside ${drv}`)
    expect(selectClient(settings({ kind: "named", driver: drv, legacy: true }), bundle, realFiles)).toEqual({ driver: drv, config: null, legacy: true, origin: "settings" })
    write(join(d, "bunfig.toml"), ""); expect(selectClient(settings({ kind: "named", driver: drv, legacy: false }), bundle, realFiles)).toEqual({ driver: drv, config: join(d, "bunfig.toml"), legacy: false, origin: "settings" })
    expect((selectClient(settings({ kind: "named", driver: join(d, "missing.ts"), legacy: false }), bundle, realFiles) as { missing: string }).missing).toContain("was not found at")
  })
  test("a named client reached through a link runs by its real path, with the bunfig.toml beside that file; a link that leads nowhere or to a folder is missing", () => {
    const named = resolve("/tools/il.ts"), real = resolve("/acf/skills/sub-instance-interlink/oc-interlink-v2.ts"), bunfig = resolve("/acf/skills/sub-instance-interlink/bunfig.toml")
    const bundle = { missing: "none" }
    const files = fake({ [real]: "", [bunfig]: "", [named]: "" }, { moved: { [named]: real } })
    expect(selectClient(settings({ kind: "named", driver: named, legacy: false }), bundle, files)).toEqual({ driver: real, config: bunfig, legacy: false, origin: "settings" })
    expect(selectClient(settings({ kind: "named", driver: named, legacy: true }), bundle, files)).toEqual({ driver: real, config: null, legacy: true, origin: "settings" })
    // The creating driver's alias is the same driver, by real path; another file is not.
    expect(ownedClientRefusal({ driver: real, config: bunfig, legacy: false, origin: "settings" }, named, files)).toBeNull()
    const dangling = { ...files, real: (p: string) => resolve(p) === named ? null : files.real(p) }
    expect((selectClient(settings({ kind: "named", driver: named, legacy: false }), bundle, dangling) as { missing: string }).missing).toBe(`Interlink's command-line client was not found at ${named}`)
    // bunfig.toml chooses what Bun loads first: it must be the regular file beside the driver's real path, not a link.
    const linkedConfig = fake({ [real]: "", [bunfig]: "", [named]: "", [resolve("/elsewhere/bunfig.toml")]: "" }, { moved: { [named]: real, [bunfig]: resolve("/elsewhere/bunfig.toml") } })
    expect((selectClient(settings({ kind: "named", driver: named, legacy: false }), bundle, linkedConfig) as { missing: string }).missing).toBe(`Interlink's bunfig.toml was not found beside ${real}`)
    expect((selectClient(settings({ kind: "named", driver: named, legacy: false }), bundle, fake({ [real]: "", [bunfig]: "", [named]: "" }, { moved: { [named]: real }, other: [bunfig] })) as { missing: string }).missing).toContain("bunfig.toml was not found")
    const toFolder = fake({ [join(real, "x")]: "", [named]: "" }, { moved: { [named]: real } })
    expect((selectClient(settings({ kind: "named", driver: named, legacy: false }), bundle, toFolder) as { missing: string }).missing).toBe(`Interlink's command-line client was not found at ${named}`)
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
  const api = (pid: number, ids?: string[]) => ({ client: { server: { info: async () => ({ pid, ...(ids ? { experimental: { eventStreamClients: ids.length, eventStreamIDs: ids } } : {}) }) } } }) as any
  const PLAIN = ["bun", "index.ts"], ATTACHED = (url = URL_A) => ["bun", "index.ts", "--server", url]
  /** A home with its registration, settings and, when asked, a checkout whose bundled client is the fake Interlink. */
  function home(opts: { pid?: number; url?: string; settings?: object; viewer?: boolean; answer?: object; bundle?: boolean; registration?: string } = {}) {
    const h = dir("home"), base = join(h, "state"), file = join(base, "opencode", "service-local.json")
    if (opts.registration !== undefined) write(file, opts.registration); else register(base, opts.pid ?? 4242, "native_a", opts.url ?? URL_A)
    if (opts.settings) write(join(h, "config", "opencode", "isc.jsonc"), JSON.stringify(opts.settings))
    let main: string | undefined
    if (opts.bundle) {
      const root = dir("checkout"); main = write(join(root, "packages", "cli", "src", "index.ts"), "")
      const skill = join(root, "acf", "skills", "sub-instance-interlink"); mkdirSync(skill, { recursive: true })
      copyFileSync(join(import.meta.dir, "fixtures", "fake-interlink.ts"), join(skill, "oc-interlink-v2.ts")); write(join(skill, "bunfig.toml"), "")
      write(join(skill, "answer.json"), JSON.stringify({ registrationFile: file, home: h, pid: opts.pid ?? 4242, ...opts.answer }))
    }
    const env = opts.viewer ? { XDG_STATE_HOME: join(dir("own"), "state"), OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME: base } : { XDG_STATE_HOME: base }
    return { h, base, file, env, main, settingsFile: resolve(join(h, "config", "opencode", "isc.jsonc")) }
  }
  type Home = ReturnType<typeof home>
  const bind = (x: Home, files: Files, argv: string[], pid = 4242, stream?: { own: () => string | undefined; ids?: string[] }) =>
    bindHome(api(pid, stream?.ids), undefined, { files, env: x.env, argv, main: x.main, ...(stream ? { ownID: stream.own } : {}) })
  /** Zero settings reads and no binding: what every unproved case must give. */
  const refusedUnread = async (x: Home, argv: string[], expected: string, pid = 4242, stream?: { own: () => string | undefined; ids?: string[] }) => {
    const { f, reads } = spied(), r = await bind(x, f, argv, pid, stream)
    expect("refused" in r && r.refused).toContain(expected); expect(reads).not.toContain(x.settingsFile)
  }
  const EVS_A = `evs_${"a".repeat(32)}`, EVS_A2 = `evs_${"b".repeat(32)}`, EVS_B = `evs_${"c".repeat(32)}`
  /** A server reporting its own config folder (acf-opencode's experimental paths), as one info answer with its PID. */
  const reporting = (pid: number, config: string, ids?: string[]) => ({ client: { server: { info: async () => ({ pid, experimental: { paths: { config, state: "x", configDirs: [] },
    ...(ids ? { eventStreamClients: ids.length, eventStreamIDs: ids } : {}) } }) } } }) as any
  test("a state folder reached through a link binds, but without the service's reported config folder the settings beside the link are not read; with it, that folder's settings are", async () => {
    // Home A holds the service; home B holds a junction (or directory link) to A's state folder and its own settings.
    const a = home({ settings: { root: resolve(tmp, "a-root") } }), b = dir("homeB"), alias = join(b, "state")
    symlinkSync(a.base, alias, process.platform === "win32" ? "junction" : "dir")
    const bSettings = write(join(b, "config", "opencode", "isc.jsonc"), JSON.stringify({ root: resolve(tmp, "b-root") }))
    const older = spied(), r = await bindHome(api(4242), undefined, { files: older.f, env: { XDG_STATE_HOME: alias }, argv: PLAIN }) as HomeBinding
    expect(r.registration).toMatchObject({ base: alias, pid: 4242 })
    expect(r.settings.root).toBeNull(); expect(r.settings.rootMissing).toContain(`is redirected: ${alias} is a link, and this acf-opencode does not report where its service's settings are`)
    expect(r.settings.client.kind).toBe("unknown"); expect(older.reads).not.toContain(resolve(bSettings))
    const newer = spied(), n = await bindHome(reporting(4242, join(a.h, "config", "opencode")), undefined, { files: newer.f, env: { XDG_STATE_HOME: alias }, argv: PLAIN }) as HomeBinding
    expect(n.settings.root).toBe(resolve(tmp, "a-root")); expect(newer.reads).not.toContain(resolve(bSettings))
    expect(configOf({ ...n, rev: 1 }, { bun: "B", iscCli: "I" }).iscConfigHome).toBe(resolve(join(a.h, "config")))
  })
  test("default XDG folders (~/.config beside ~/.local/state, not side by side): the reported config folder shows jobs; without it, the diagnosis; a folder from a server not proved to be this window's is never read", async () => {
    const user = dir("user"), state = join(user, ".local", "state"), config = join(user, ".config", "opencode")
    register(state, 4242); const own = write(join(config, "isc.jsonc"), JSON.stringify({ root: resolve(tmp, "user-root") }))
    const env = { XDG_STATE_HOME: state }
    const shown = await bindHome(reporting(4242, config), undefined, { files: realFiles, env, argv: PLAIN }) as HomeBinding
    expect(shown.settings).toMatchObject({ root: resolve(tmp, "user-root"), rootMissing: null })
    const older = await bindHome(api(4242), undefined, { files: realFiles, env, argv: PLAIN }) as HomeBinding
    expect(older.settings.root).toBeNull(); expect(older.settings.rootMissing).toContain("the config folder beside this service's state folder")
    // The same PID and reported folder from a window with its own-stream read: its own stream listed binds and reads them;
    // another service's stream list refuses, unread. Only the list differs.
    const ownStream = spied(), mine = await bindHome(reporting(4242, config, [EVS_A]), undefined, { files: ownStream.f, env, argv: PLAIN, ownID: () => EVS_A }) as HomeBinding
    expect(mine.settings.root).toBe(resolve(tmp, "user-root")); expect(ownStream.reads).toContain(resolve(own))
    const spy = spied(), r = await bindHome(reporting(4242, config, [EVS_B]), undefined, { files: spy.f, env, argv: PLAIN, ownID: () => EVS_A })
    expect("refused" in r && r.refused).toContain("this window reconnected to a different service"); expect(spy.reads).not.toContain(resolve(own))
  })
  test("each ISC command checks the bound settings first: the same file edited in place runs, given its physical config folder; the settings folder swapped for another home's starts nothing", async () => {
    const x = home({ settings: { root: resolve(tmp, "isc-root") } }), b = await bind(x, realFiles, PLAIN) as HomeBinding
    const config = configOf({ ...b, rev: 1 }, { bun: process.execPath, iscCli: resolve(tmp, "isc.ts") })
    expect(config.iscSettings).toMatchObject({ file: x.settingsFile, scope: x.h })
    const started: any[] = [], spawner = ((...args: any[]) => { started.push(args); throw new Error("not started in this test") }) as any
    write(x.settingsFile, JSON.stringify({ root: resolve(tmp, "isc-root"), message: { maxBodyChars: 10 } })) // edited in place
    expect((await run({ tool: "isc", op: "status" }, config, { spawner })).error).toStartWith("spawn failed")
    expect(started).toHaveLength(1); expect(started[0][2].env.XDG_CONFIG_HOME).toBe(realpathSync.native(join(x.h, "config")))
    // The opencode folder replaced by a link to another home's: the same name now leads to that home's settings.
    const other = dir("otherHome"); write(join(other, "config", "opencode", "isc.jsonc"), JSON.stringify({ root: resolve(tmp, "other-root"), message: { maxBodyChars: 1 } }))
    rmSync(join(x.h, "config", "opencode"), { recursive: true }); symlinkSync(join(other, "config", "opencode"), join(x.h, "config", "opencode"), process.platform === "win32" ? "junction" : "dir")
    const swapped = await run({ tool: "isc", op: "status" }, config, { spawner })
    expect(swapped.error).toStartWith("refused: ISC's settings are not read: "); expect(swapped.error).toContain("is not inside the home"); expect(started).toHaveLength(1)
    // A home whose config folder is a link inside it: the command is given the physical folder, not the link.
    const y = home({ settings: { root: resolve(tmp, "isc-root") } }), physical = join(y.h, "real-config")
    renameSync(join(y.h, "config"), physical); symlinkSync(physical, join(y.h, "config"), process.platform === "win32" ? "junction" : "dir")
    const yb = await bind(y, realFiles, PLAIN, 4242) as HomeBinding
    expect(yb.settings.root).toBe(resolve(tmp, "isc-root"))
    await run({ tool: "isc", op: "status" }, configOf({ ...yb, rev: 1 }, { bun: process.execPath, iscCli: resolve(tmp, "isc.ts") }), { spawner })
    expect(started).toHaveLength(2); expect(started[1][2].env.XDG_CONFIG_HOME).toBe(realpathSync.native(physical))
  })
  test("the plugin's client must reach the service this window's stream is on: same service binds; one that lists another service's streams refuses and asks to reopen; zero settings reads", async () => {
    const settings = { root: resolve(tmp, "isc-root") }
    // The same service after a reconnect (same endpoint): its list holds this window's stream.
    expect(await bind(home({ settings }), realFiles, PLAIN, 4242, { own: () => EVS_A, ids: [EVS_B, EVS_A] })).toMatchObject({ registration: { pid: 4242 } })
    expect(await bind(home({ settings }), realFiles, ATTACHED(), 4242, { own: () => EVS_A, ids: [EVS_A] })).toMatchObject({ endpoint: ATTACH() }) // attach-only
    // A managed reconnect moved the window elsewhere: the plugin's client still reads the old address, whose list does not hold this stream.
    await refusedUnread(home({ settings }), PLAIN, "this window reconnected to a different service than the one its console can reach; reopen this window", 4242, { own: () => EVS_A, ids: [EVS_B] })
    await refusedUnread(home({ settings }), PLAIN, "this window reconnected to a different service", 4242, { own: () => EVS_A, ids: [] })
    // A private server (no service configured): it lists this stream, but no registration names it.
    await refusedUnread(home({ settings }), PLAIN, "names another service", 9999, { own: () => EVS_A, ids: [EVS_A] })
    // Not connected right now, or the connection changed while it was read: refused, and bound again on the next connection.
    await refusedUnread(home({ settings }), PLAIN, "this window's event stream is not connected right now", 4242, { own: () => undefined, ids: [EVS_A] })
    let n = 0; await refusedUnread(home({ settings }), PLAIN, "this window's connection changed while it was being checked", 4242, { own: () => n++ ? EVS_A2 : EVS_A, ids: [EVS_A, EVS_A2] })
  })
  test("an older window (no own-ID read) binds on the PID with the registration's endpoint checks; a window with the read and a missing or malformed list is unverified: zero settings reads, and the fresh proof refuses", async () => {
    const settings = { root: resolve(tmp, "isc-root") }
    // No own-ID read: the PID, then the registration's PID and this window's endpoint, as before the read existed.
    expect(await bind(home({ settings }), realFiles, PLAIN, 4242, undefined)).toMatchObject({ registration: { pid: 4242 } })
    expect(await bind(home({ settings }), realFiles, ATTACHED(), 4242, undefined)).toMatchObject({ endpoint: ATTACH() })
    await refusedUnread(home({ settings }), PLAIN, "names another service", 9999, undefined)
    await refusedUnread(home({ url: URL_B, settings }), ATTACHED(), "names another endpoint", 4242, undefined)
    // The read is there, the PID is the same, but the list is missing or malformed: not proof of an older host.
    const replying = (reply: object) => ({ client: { server: { info: async () => reply } } }) as any
    const unlisted = [{ pid: 4242 }, { pid: 4242, experimental: null }, { pid: 4242, experimental: { eventStreamClients: 1 } },
      { pid: 4242, experimental: { eventStreamIDs: EVS_A } }, { pid: 4242, experimental: { eventStreamIDs: [EVS_A, 7] } }, { pid: 4242, experimental: { eventStreamIDs: { 0: EVS_A } } }]
    for (const reply of unlisted) {
      const x = home({ settings }), { f, reads } = spied()
      const r = await bindHome(replying(reply), undefined, { files: f, env: x.env, argv: PLAIN, main: x.main, ownID: () => EVS_A })
      expect(r).toEqual({ refused: UNLISTED }); expect(reads).not.toContain(x.settingsFile)
    }
    // The same reply with the list holding this window's stream binds: only the list differs.
    const x = home({ settings })
    expect(await bindHome(replying({ pid: 4242, experimental: { eventStreamIDs: [EVS_A] } }), undefined, { files: realFiles, env: x.env, argv: PLAIN, main: x.main, ownID: () => EVS_A })).toMatchObject({ registration: { pid: 4242 } })
    // The fresh proof before an effect refuses the same way.
    const b = await bind(x, realFiles, PLAIN, 4242, { own: () => EVS_A, ids: [EVS_A] }) as HomeBinding
    for (const reply of unlisted) await expect(freshBinding({ api: replying(reply), home: () => b, ownStreamID: () => EVS_A })).rejects.toThrow(UNLISTED)
    expect(await freshBinding({ api: replying({ pid: 4242 }), home: () => b })).toMatchObject({ pid: 4242 }) // an older window: the PID and registration
  })
  test("the plugin's client is read at each call, never kept: a client that changes after setup is the one each later proof uses", async () => {
    const x = home({ settings: { root: resolve(tmp, "isc-root") } })
    const calls: string[] = []
    const tracked = (label: string, ids: string[]) => ({ server: { info: async () => { calls.push(label); return { pid: 4242, experimental: { eventStreamIDs: ids } } } } })
    let current = tracked("old", [EVS_A])
    const api = { get client() { return current } } as any
    const b = await bindHome(api, undefined, { files: realFiles, env: x.env, argv: PLAIN, main: x.main, ownID: () => EVS_A }) as HomeBinding
    expect(calls).toEqual(["old"])
    current = tracked("new", [EVS_B]) // the host's client now follows a reconnect to a service that does not hold this stream
    await expect(freshBinding({ api, home: () => b, ownStreamID: () => EVS_A })).rejects.toThrow(RECONNECTED)
    current = tracked("again", [EVS_A])
    expect(await freshBinding({ api, home: () => b, ownStreamID: () => EVS_A })).toMatchObject({ pid: 4242 })
    expect(calls).toEqual(["old", "new", "again"])
  })
  test("an unreadable settings file with a viable bundle present: no client, its reason shown, and no control child can start; a missing file selects the bundle", async () => {
    const launchable = async (x: Home, files: Files) => {
      const b = await bind(x, files, PLAIN) as HomeBinding, config = configOf({ ...b, rev: 1 }, { bun: process.execPath, iscCli: "I" }); let spawned = 0
      const r = await run({ tool: "interlink-v2", op: "interrupt", serviceFile: b.registration.file, session: "ses_a" }, config, { spawner: (() => { spawned++; throw new Error("no") }) as any })
      return { b, spawned, error: r.error }
    }
    const absent = home({ bundle: true }); expect((await bind(absent, realFiles, PLAIN) as HomeBinding).client).toMatchObject({ origin: "bundled" })
    const malformed = home({ bundle: true }); write(malformed.settingsFile, "{ \"root\": ")
    const same = (x: Home) => (p: string) => resolve(p) === x.settingsFile
    const redirected = home({ bundle: true, settings: { root: resolve(tmp, "r") } }), denied = home({ bundle: true, settings: { root: resolve(tmp, "r") } }), unread = home({ bundle: true, settings: { root: resolve(tmp, "r") } })
    for (const [x, files] of [[malformed, realFiles], [redirected, { ...realFiles, real: (p: string) => same(redirected)(p) ? resolve(tmp, "elsewhere.jsonc") : realFiles.real(p) }],
      [denied, { ...realFiles, kind: (p: string) => same(denied)(p) ? "unreadable" as const : realFiles.kind(p) }], [unread, { ...realFiles, read: (p: string) => same(unread)(p) ? null : realFiles.read(p) }]] as [Home, Files][]) {
      const { b, spawned, error } = await launchable(x, files)
      expect(b.client).toBeNull(); expect(b.clientMissing).toStartWith("Interlink's client setting could not be read: "); expect(spawned).toBe(0); expect(error).toStartWith("refused:")
    }
  }, 60_000)
  test("this window's own state, default mode: the registration, then the home's settings, then the client; configOf gives the root and config home", async () => {
    const x = home({ settings: { root: resolve(tmp, "isc-root") } }), { f, reads } = spied()
    const b = await bind(x, f, PLAIN) as HomeBinding
    expect(b.endpoint).toEqual(DEFAULT(x.base)); expect(b.registration).toMatchObject({ pid: 4242, nativeID: "native_a", url: URL_A, home: x.h, source: "state" }); expect(reads).toContain(x.settingsFile)
    expect(b.client).toBeNull(); expect(b.clientMissing).toContain("does not run from an acf-opencode checkout")
    expect(configOf({ ...b, rev: 1 }, { bun: "B", iscCli: "I" })).toEqual({ bun: "B", iscCli: "I", iscConfigHome: join(x.h, "config"), iscRoot: resolve(tmp, "isc-root"),
      iscSettings: { file: x.settingsFile, real: realpathSync.native(x.settingsFile), scope: x.h } })
    expect(configOf({ refused: "why" }, { bun: "B", iscCli: "I" })).toEqual({ bun: "B", iscCli: "I", iscRootMissing: "why" })
    // A root without the proof of the settings it came from (missing or unread this bind) gives no ISC command a root.
    const { real: _r, scope: _s, ...unproved } = b.settings
    expect(configOf({ ...b, settings: unproved, rev: 1 }, { bun: "B", iscCli: "I" })).toMatchObject({ iscRootMissing: `ISC's settings in ${b.settings.file} were not read for this binding, so no ISC command runs` })
    expect(configOf({ ...b, settings: unproved, rev: 1 }, { bun: "B", iscCli: "I" }).iscRoot).toBeUndefined()
    // The same home from an attach-only window on its URL.
    expect(await bind(x, realFiles, ATTACHED())).toMatchObject({ endpoint: ATTACH(), registration: { url: URL_A } })
  })
  test("unproved: no registration names the server, the same PID at another endpoint, a malformed registration; zero settings reads", async () => {
    await refusedUnread(home({ pid: 1111, settings: { root: resolve(tmp, "planted") } }), PLAIN, "names another service")
    await refusedUnread(home({ url: URL_B, settings: { root: resolve(tmp, "planted") } }), ATTACHED(), "names another endpoint")
    await refusedUnread(home({ registration: JSON.stringify({ pid: 4242, id: "native_a" }), settings: { root: resolve(tmp, "planted") } }), PLAIN, "is unreadable")
    await refusedUnread(home({ settings: { root: resolve(tmp, "planted") } }), ATTACHED("http://10.0.0.2:28920"), "not a local loopback address")
  })
  test("the viewer hint without the bundled client, or in a default-mode window: refused before any settings are read", async () => {
    await refusedUnread(home({ viewer: true, settings: { root: resolve(tmp, "planted") } }), ATTACHED(), "the viewer hint cannot be proved")
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task" }, settings: { root: resolve(tmp, "planted") } }), PLAIN, "is not the registration this window connects through")
  }, 30_000)
  test("the viewer hint whose classification does not describe the bound registration: refused before any settings are read", async () => {
    const planted = { root: resolve(tmp, "planted") }
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "shared" }, settings: planted }), ATTACHED(), "the viewer hint does not name a service Interlink owns (shared)")
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task", nativeID: "native_other" }, settings: planted }), ATTACHED(), "names another service than the one this window is bound to")
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task", url: URL_B }, settings: planted }), ATTACHED(), "names another service than the one this window is bound to")
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task", addressClass: "agent-task" }, settings: planted }), ATTACHED(), "Interlink selected-service response is unreadable")
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task", pid: 9999 }, settings: planted }), ATTACHED(), "owned service does not match")
    // Replaced while it was classified: the native ID changed between the match and the settings read.
    await refusedUnread(home({ viewer: true, bundle: true, answer: { class: "agent-task", swap: registration(4242, "native_new") }, settings: planted }), ATTACHED(), "the viewer hint's registration changed while it was being classified")
  }, 60_000)
  test("Interlink refusing the viewer hint: a fixed reason on the general screens, and its text, which can name a path, only on the technical Details line; a reply with more than the error is not that refusal", async () => {
    const where = resolve(tmp, "creator checkout", "acf", "skills", "sub-instance-interlink"), planted = { root: resolve(tmp, "planted") }, said = `recorded control root differs: ${where}`
    const x = home({ viewer: true, bundle: true, answer: { refuse: { error: said } }, settings: planted }), { f, reads } = spied()
    const r = await bind(x, f, ATTACHED()) as Refused
    expect(r.refused).toBe(`the viewer hint does not name a service Interlink owns (${INTERLINK_REFUSED})`); expect(r.detail).toBe(`Interlink refused: ${said}`)
    expect(reads).not.toContain(x.settingsFile)
    // The general screens (the Jobs sidebar and every no-root line) read the binding's reason through configOf: no path.
    const general = configOf({ ...r, rev: 1 }, { bun: "B", iscCli: "I" }).iscRootMissing!
    expect(general).toContain(INTERLINK_REFUSED); expect(general).not.toContain(where)
    // The technical Details line: the same reason and Interlink's own text, path included.
    const technical = serviceTechnical({ kind: "unknown", reason: "not read" }, { ...r, rev: 1 }).filter(Boolean).join(" · ")
    expect(technical).toContain(r.refused); expect(technical).toContain(where)
    expect(serviceTechnical({ kind: "unknown", reason: INTERLINK_REFUSED, detail: `Interlink refused: ${said}` }, null).join(" ")).toContain(where)
    expect(serviceTechnical({ kind: "unknown", reason: INTERLINK_REFUSED }, null).join(" ")).not.toContain(where)
    // More than the error: not Interlink's bare refusal, so the run's own error and no detail.
    const y = await bind(home({ viewer: true, bundle: true, answer: { refuse: { error: said, held: ["x"] } }, settings: planted }), realFiles, ATTACHED()) as Refused
    expect(y.refused).toBe("the viewer hint does not name a service Interlink owns (exit code 1)"); expect(y.detail).toBeUndefined()
  }, 60_000)
  test("the viewer hint for an owned home: classified first, then its settings; a settings client that is not the creating driver is refused", async () => {
    const drv = write(join(dir("named"), "oc-interlink-v2.ts"), ""); write(join(dirname(drv), "bunfig.toml"), "")
    const x = home({ viewer: true, bundle: true, answer: { class: "agent-task", driver: resolve(tmp, "creator", "oc-interlink-v2.ts") }, settings: { root: resolve(tmp, "isc-root"), console: { interlinkV2: drv } } })
    const b = await bind(x, realFiles, ATTACHED()) as HomeBinding
    expect(b.registration.source).toBe("viewer"); expect(b.viewerOwned).toMatchObject({ kind: "owned", instance: "inst_a", generation: "gen_a" })
    expect(b.settings.root).toBe(resolve(tmp, "isc-root")); expect(b.client).toBeNull()
    expect(b.clientMissing).toBe("'console.interlinkV2' is not the Interlink driver that created this test service")
    // An owned home with no settings client: the bundled client, which Interlink itself checks against its receipt.
    const y = home({ viewer: true, bundle: true, answer: { class: "agent-task" }, settings: { root: resolve(tmp, "isc-root") } })
    const own = await bind(y, realFiles, ATTACHED()) as HomeBinding
    expect(own.client).toMatchObject({ origin: "bundled", legacy: false }); expect(own.clientMissing).toBeNull()
  }, 30_000)
  test("an invalid client setting hides the controls with its reason, never selects the bundle, and cannot start a control child; Jobs and the launcher keep theirs", async () => {
    const drv = write(join(dir("named"), "oc-interlink-v2.ts"), ""); write(join(dirname(drv), "bunfig.toml"), "")
    const launcher = ["C:/pwsh.exe", "{folder}", "{session}"]
    const bindWith = async (consoleValue?: object) => bind(home({ bundle: true, settings: { root: resolve(tmp, "isc-root"), ...(consoleValue ? { console: { launcher, ...consoleValue } } : {}) } }), realFiles, PLAIN) as Promise<HomeBinding>
    const absent = await bindWith()
    expect(absent.client).toMatchObject({ origin: "bundled" })
    for (const bad of [{ interlinkV2: "rel.ts" }, { interlinkV2: drv, interlinkV2Legacy: "yes" }, { interlinkV2Legacy: true }]) {
      const b = await bindWith(bad)
      expect(b.client).toBeNull(); expect(b.clientMissing).toStartWith("Interlink's client setting is invalid: ")
      expect(b.settings.root).toBe(resolve(tmp, "isc-root")); expect(b.settings.launcher).toEqual(launcher)
      const config = configOf({ ...b, rev: 1 }, { bun: process.execPath, iscCli: "I" }); let spawned = 0
      const r = await run({ tool: "interlink-v2", op: "interrupt", serviceFile: b.registration.file, session: "ses_a" }, config, { spawner: (() => { spawned++; throw new Error("no") }) as any })
      expect(spawned).toBe(0); expect(r.error).toStartWith("refused:")
    }
  }, 60_000)
  test("a fresh proof: the bound registration still names this window's server and endpoint; a replacement with another PID, ID or URL fails it", async () => {
    const x = home({ settings: { root: resolve(tmp, "r") } }), b = await bind(x, realFiles, PLAIN) as HomeBinding
    const c = (pid: number, h: any = b) => ({ api: api(pid), home: () => h })
    expect(await freshBinding(c(4242))).toEqual({ stateHome: x.base, file: x.file, pid: 4242, nativeID: "native_a", url: URL_A })
    await expect(freshBinding(c(5555))).rejects.toThrow("this window's server is no longer the service it was bound to")
    register(x.base, 4242, "native_a", URL_B); await expect(freshBinding(c(4242))).rejects.toThrow("this window's server is no longer the service it was bound to")
    register(x.base, 4242, "native_new"); await expect(freshBinding(c(4242))).rejects.toThrow("this window's server is no longer the service it was bound to")
    await expect(freshBinding(c(4242, null))).rejects.toThrow("this window is not bound to its service's home yet")
    await expect(freshBinding(c(4242, { refused: "why" }))).rejects.toThrow("why")
    // Where the host reports the window's own stream: the plugin's client must list it, as at binding.
    register(x.base, 4242, "native_a")
    const streamed = (ids: string[]) => ({ api: api(4242, ids), home: () => b, ownStreamID: () => EVS_A })
    expect(await freshBinding(streamed([EVS_A]))).toMatchObject({ pid: 4242 })
    await expect(freshBinding(streamed([EVS_B]))).rejects.toThrow("this window reconnected to a different service")
  })
})
