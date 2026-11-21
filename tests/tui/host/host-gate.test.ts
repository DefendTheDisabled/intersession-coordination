import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { HOST_MARKERS, hostCheckout } from "../../../scripts/host-tsconfig.ts"
import { CHECKED, GIVEN } from "./host.ts"

// The host-coupled tests' gate: omission skips them; a named checkout that is not installed fails here, by the same
// check the host typecheck makes, so a qualification run cannot read a broken host as a deliberate skip.

const tmp = mkdtempSync(join(tmpdir(), "isc-tui-host-gate-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const checkout = (markers: readonly (readonly string[])[]) => {
  const root = mkdtempSync(join(tmp, "co-"))
  for (const m of markers) { const p = join(root, ...m); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "") }
  return root
}

test("ACF_SRC, when it is set, names an installed acf-opencode checkout", () => {
  if (GIVEN === undefined) return // omitted on purpose: the host-coupled tests skip
  expect(CHECKED).toEqual({ ok: true, path: GIVEN })
})
test("the check: absent, a relative path, a partial checkout and a complete one", () => {
  expect(hostCheckout(undefined)).toEqual({ ok: false, reason: "ACF_SRC is not set" })
  expect(hostCheckout("relative/checkout")).toEqual({ ok: false, reason: "ACF_SRC (relative/checkout) is not an absolute path" })
  const solidOnly = checkout([HOST_MARKERS[1]]), r = hostCheckout(solidOnly)
  expect(r.ok).toBe(false); expect(!r.ok && r.reason).toContain(join(solidOnly, ...HOST_MARKERS[0])) // Solid alone, as the old gate took, is not enough
  const pluginOnly = checkout([HOST_MARKERS[0]]); expect(hostCheckout(pluginOnly).ok).toBe(false)
  const full = checkout(HOST_MARKERS); expect(hostCheckout(full)).toEqual({ ok: true, path: full })
})
