/** Host-coupled tests check the console against the acf-opencode source it runs in: its Solid build, its own files and
 * its transforms. They run when ACF_SRC names an installed acf-opencode checkout, by the same check `bun run
 * typecheck:host` makes (scripts/host-tsconfig.ts). Without ACF_SRC they are skipped; with an ACF_SRC that fails the
 * check, they are skipped too, and host-gate.test.ts fails, so a qualification run cannot mistake it for omission. */
import { test } from "bun:test"
import { join } from "node:path"
import { hostCheckout } from "../../../scripts/host-tsconfig.ts"

export const GIVEN = process.env.ACF_SRC
export const CHECKED = hostCheckout(GIVEN)
export const HOST: string | undefined = CHECKED.ok ? CHECKED.path.replaceAll("\\", "/") : undefined
if (!HOST) console.log(`host-coupled tests skipped: ${GIVEN ? CHECKED.ok ? "" : CHECKED.reason : "set ACF_SRC to an installed acf-opencode checkout to run them"}`)

/** A test that needs the host; skipped without it. */
export const hostTest = test.skipIf(!HOST)
/** A file of the host checkout, by its path from the checkout's root. */
export const hostPath = (path: string) => `${HOST}/${path}`
/** The host's browser Solid build, which the console's components run under in these probes. */
export const solid: any = HOST ? await import(hostPath("packages/tui/node_modules/solid-js/dist/solid.js")) : undefined
/** The console's own source. */
export const SRC = join(import.meta.dir, "..", "..", "..", "src", "tui")
