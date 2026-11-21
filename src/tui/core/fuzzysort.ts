/**
 * The vendored fuzzysort 3.1.0 (src/tui/vendor/README.md), imported by relative path so no other copy can be
 * resolved, and typed by its own declaration. It sits under a `node_modules` path so the TUI host loads it as
 * CommonJS, unchanged.
 */
/// <reference path="../vendor/node_modules/fuzzysort/index.d.ts" />
// @ts-ignore -- the vendored UMD file has no declaration beside the `.js` name; its type is index.d.ts above.
import * as vendored from "../vendor/node_modules/fuzzysort/fuzzysort.js"

const loaded = vendored as unknown as Fuzzysort.Fuzzysort & { default?: Fuzzysort.Fuzzysort }
/** The module's own object, whichever interop shape the loader gives a CommonJS file. */
export const fuzzysort: Fuzzysort.Fuzzysort = typeof loaded.go === "function" ? loaded : loaded.default!
