import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

// The import boundary, both ways: the window part reaches only its own package and what the TUI host provides; the
// server part and the CLI never reach the window part.

const ROOT = resolve(import.meta.dir, "..", "..")
/** What the TUI host's plugin runtime provides to a window part, and Bun's and Node's built-ins. */
const HOST_MODULES = /^(?:@opentui\/core(?:\/.*)?|@opentui\/solid(?:\/.*)?|solid-js|solid-js\/store|@opencode\/plugin\/tui|effect(?:\/.*)?|node:.+|bun:.+)$/
const scan = (file: string) => new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" }).scan(readFileSync(file, "utf8")).imports.map((i) => i.path)
function closure(entry: string) {
  const files = new Set<string>(), external = new Set<string>()
  const visit = (file: string) => {
    if (files.has(file)) return
    files.add(file)
    for (const spec of scan(file)) {
      if (!spec.startsWith(".")) { external.add(spec); continue }
      // ISC's own sources name their TypeScript siblings `.js`, as Node's module resolution expects.
      const named = resolve(dirname(file), spec), target = [named, named.replace(/\.js$/, ".ts"), named.replace(/\.js$/, ".tsx")].find((p) => existsSync(p))
      if (!target) throw new Error(`${relative(ROOT, file)} imports a missing ${spec}`)
      if (/\.[cm]?[jt]sx?$/.test(target)) visit(target)
    }
  }
  visit(join(ROOT, entry))
  return { files: [...files].map((f) => relative(ROOT, f).replaceAll("\\", "/")).sort(), external: [...external].sort() }
}

describe("the window part (./tui)", () => {
  const c = closure("src/tui/v2/tui.tsx")
  test("imports only the TUI host's modules and built-ins from outside the package", () => {
    expect(c.external.filter((s) => !HOST_MODULES.test(s))).toEqual([])
  })
  test("stays in the package: its own files, ISC's settings reader, its loopback rule and the vendored fuzzysort", () => {
    const outside = c.files.filter((f) => !f.startsWith("src/tui/"))
    // The JSONC reader ISC itself uses for isc.jsonc, the absence check it uses for that file, and its error type; and the one loopback rule the CLI's service client also uses
    // (service-location.ts imports only node:os and node:path).
    expect(outside).toEqual(["src/core/config.ts", "src/core/entry.ts", "src/core/errors.ts", "src/core/service-location.ts"])
    expect(c.files).toContain("src/tui/vendor/node_modules/fuzzysort/fuzzysort.js")
    expect(c.files.some((f) => /interlink|v1\//.test(f))).toBe(false)
  })
  test("the confusable case: a package import the host does not provide is caught", () => {
    expect(HOST_MODULES.test("fuzzysort")).toBe(false); expect(HOST_MODULES.test("@opencode/plugin")).toBe(false); expect(HOST_MODULES.test("solid-js/web")).toBe(false)
    expect(HOST_MODULES.test("@opentui/core")).toBe(true); expect(HOST_MODULES.test("solid-js/store")).toBe(true)
  })
})

describe("the server part and the CLI", () => {
  for (const entry of ["src/v2/plugin-entry.ts", "src/cli/isc.ts"]) test(`${entry} never reaches the window part or the TUI host's modules`, () => {
    const c = closure(entry)
    expect(c.files.filter((f) => f.startsWith("src/tui/"))).toEqual([])
    expect(c.external.filter((s) => /^(?:@opentui|solid-js)/.test(s))).toEqual([])
  })
})
