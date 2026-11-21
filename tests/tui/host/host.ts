/** Host-coupled tests check the console against the acf-opencode source it runs in: its Solid build, its own files and
 * its transforms. They run when ACF_SRC names an acf-opencode checkout with its packages installed, and are skipped
 * otherwise; `bun run typecheck:host` uses the same variable. */
import { test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

const given = process.env.ACF_SRC
export const HOST: string | undefined = given && existsSync(join(given, "packages", "tui", "node_modules", "solid-js")) ? given.replaceAll("\\", "/") : undefined
if (!HOST) console.log(`host-coupled tests skipped: ${given ? `ACF_SRC (${given}) is not an installed acf-opencode checkout` : "set ACF_SRC to an installed acf-opencode checkout to run them"}`)

/** A test that needs the host; skipped without it. */
export const hostTest = test.skipIf(!HOST)
/** A file of the host checkout, by its path from the checkout's root. */
export const hostPath = (path: string) => `${HOST}/${path}`
/** The host's browser Solid build, which the console's components run under in these probes. */
export const solid: any = HOST ? await import(hostPath("packages/tui/node_modules/solid-js/dist/solid.js")) : undefined
/** The console's own source. */
export const SRC = join(import.meta.dir, "..", "..", "..", "src", "tui")
