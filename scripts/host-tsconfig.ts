/**
 * Writes tsconfig.host.json (git-ignored) from ACF_SRC, an acf-opencode checkout with its dependencies installed.
 * The window part imports modules the TUI host provides at run time (its plugin interface, OpenTUI, Solid); for the
 * typecheck and the host-coupled tests they are read from that checkout, never installed into ISC.
 */
import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** What an installed acf-opencode checkout holds that the typecheck and the host-coupled tests both read. */
export const HOST_MARKERS = [["packages", "plugin", "src", "tui", "index.ts"], ["packages", "tui", "node_modules", "solid-js", "dist", "solid.js"]] as const;

/**
 * Whether `src` names an installed acf-opencode checkout: an absolute path holding every marker. One check for both
 * users, so a checkout the typecheck refuses is never taken by the tests, nor the other way round.
 */
export function hostCheckout(src: string | undefined, exists: (path: string) => boolean = existsSync): { ok: true; path: string } | { ok: false; reason: string } {
  if (!src) return { ok: false, reason: "ACF_SRC is not set" };
  if (!isAbsolute(src)) return { ok: false, reason: `ACF_SRC (${src}) is not an absolute path` };
  const missing = HOST_MARKERS.map((m) => join(src, ...m)).filter((p) => !exists(p));
  return missing.length ? { ok: false, reason: `ACF_SRC (${src}) is not an installed acf-opencode checkout: ${missing.join(", ")} not found` } : { ok: true, path: src };
}

export function hostConfig(src: string): object {
  const p = (...parts: string[]) => join(src, ...parts).replaceAll("\\", "/");
  return {
    compilerOptions: {
      paths: {
        "@opencode/plugin/tui": [p("packages", "plugin", "src", "tui", "index.ts")],
        "@opencode/*": [p("packages", "*", "src", "index.ts")],
        "*": [p("packages", "tui", "node_modules", "*"), p("node_modules", "*")],
      },
    },
  };
}

if (import.meta.main) {
  const host = hostCheckout(process.env.ACF_SRC);
  if (!host.ok) {
    console.error(`ACF_SRC must name an acf-opencode checkout with its dependencies installed: ${host.reason}`);
    process.exit(2);
  }
  writeFileSync(join(import.meta.dir, "..", "tsconfig.host.json"), JSON.stringify(hostConfig(host.path), null, 2) + "\n");
  console.log(`tsconfig.host.json written for ${host.path}`);
}
