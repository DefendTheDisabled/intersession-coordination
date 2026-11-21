import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fuzzysort } from "../../src/tui/core/fuzzysort.ts"
import { hostPath, hostTest } from "./host/host.ts"

// The vendored fuzzysort (src/tui/vendor/README.md): byte-exact, the four files only, loaded through the adapter, and
// placed where the TUI host's Solid transform does not reach it.

const ROOT = resolve(import.meta.dir, "..", "..")
const VENDOR = join(ROOT, "src", "tui", "vendor", "node_modules", "fuzzysort")
/** The recorded digests; the README's table says the same. Replace whole to update: all four files, this table and the README. */
const FILES: Record<string, { bytes: number; sha256: string }> = {
  "fuzzysort.js": { bytes: 27_921, sha256: "4e5aab04118211060ff3619cdc41b95d7ee3025fed8ecaee4b0ae0fd1372d821" },
  "index.d.ts": { bytes: 2_662, sha256: "b056c32ce23232bca5c444eb08bcab35335c9a8a1c9352629d6a102dc4546180" },
  LICENSE: { bytes: 1_093, sha256: "626c3f57d6c312eb777f144bf8e255ece53a9bd081daf75fb12584584f75791c" },
  "package.json": { bytes: 774, sha256: "bf40b7bf4b6e59ca1b113ccaf87f3724527e7fc1ab683c6b713ca0e189eaf633" },
}
const INTEGRITY = "sha512-sR9BNCjBg6LNgwvxlBd0sBABvQitkLzoVY9MYYROQVX/FvfJ4Mai9LsGhDgd8qYdds0bY77VzYd5iuB+v5rwQQ=="

describe("the vendored copy", () => {
  test("exactly the four files, each byte-exact by size and SHA-256", () => {
    expect(readdirSync(VENDOR).sort()).toEqual(Object.keys(FILES).sort())
    for (const [name, want] of Object.entries(FILES)) {
      const bytes = readFileSync(join(VENDOR, name))
      expect([name, bytes.length, createHash("sha256").update(bytes).digest("hex")]).toEqual([name, want.bytes, want.sha256])
    }
  })
  test("version 3.1.0, as its own package.json says; the README records the same source and digests", () => {
    expect(JSON.parse(readFileSync(join(VENDOR, "package.json"), "utf8"))).toMatchObject({ name: "fuzzysort", version: "3.1.0", main: "fuzzysort.js" })
    const readme = readFileSync(join(ROOT, "src", "tui", "vendor", "README.md"), "utf8")
    expect(readme).toContain("fuzzysort@3.1.0"); expect(readme).toContain(INTEGRITY); expect(readme).toContain("97a6c74ab4f1625de19ba2252a61969a629001bd")
    expect(readme).toContain("Byte-exact; do not edit; replace whole to update.")
    for (const { sha256 } of Object.values(FILES)) expect(readme).toContain(sha256)
  })
  test("the licence is kept beside it and carried into THIRD_PARTY_NOTICES", () => {
    const license = readFileSync(join(VENDOR, "LICENSE"), "utf8"), notices = readFileSync(join(ROOT, "THIRD_PARTY_NOTICES"), "utf8")
    expect(license).toContain("MIT License"); expect(notices).toContain("fuzzysort 3.1.0"); expect(notices).toContain(license.trim())
  })
  test("loaded through the adapter: the module's own object, with go(), ranking as fuzzysort does", () => {
    expect(typeof fuzzysort.go).toBe("function")
    const r = fuzzysort.go("bcrd", ["demo/big-coord", "demo/else"])
    expect(r.length).toBe(1); expect(r[0]!.target).toBe("demo/big-coord")
  })
  test("only the adapter imports it, and by relative path: no source names the package", () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.name === "node_modules" ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
    const users = walk(join(ROOT, "src")).filter((f) => /\.[cm]?[jt]sx?$/.test(f) && /vendor\/node_modules\/fuzzysort|from ["']fuzzysort["']/.test(readFileSync(f, "utf8")))
    expect(users.map((f) => f.slice(ROOT.length + 1).replaceAll("\\", "/"))).toEqual(["src/tui/core/fuzzysort.ts"])
  })
})

describe("against the host", () => {
  hostTest("the TUI host's Solid transform skips the vendored file and takes the console's own", () => {
    const plugin = readFileSync(hostPath("packages/tui/node_modules/@opentui/solid/scripts/solid-plugin.js"), "utf8")
    const literal = /const sourceFilter = input\.resolvePath\s*\?\s*(\/.*\/)\s*:/.exec(plugin)?.[1]
    expect(literal).toBeDefined()
    const filter = new Function(`return ${literal}`)() as RegExp // the filter a plugin load runs under (resolvePath is set by the runtime's plugin support)
    expect(filter.test(join(VENDOR, "fuzzysort.js"))).toBe(false)
    expect(filter.test(join(ROOT, "src", "tui", "core", "fuzzysort.ts"))).toBe(true)
    expect(filter.test(join(ROOT, "src", "tui", "vendor", "fuzzysort", "fuzzysort.js"))).toBe(true) // the confusable copy outside node_modules would be transformed
  })
  hostTest("the host's own fuzzysort is the same version", () => {
    expect(JSON.parse(readFileSync(hostPath("packages/tui/node_modules/fuzzysort/package.json"), "utf8")).version).toBe("3.1.0")
  })
})
