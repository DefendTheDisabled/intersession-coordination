/**
 * Writes tsconfig.host.json (git-ignored) from ACF_SRC, an acf-opencode checkout with its dependencies installed.
 * The window part imports modules the TUI host provides at run time (its plugin interface, OpenTUI, Solid); for the
 * typecheck and the host-coupled tests they are read from that checkout, never installed into ISC.
 */
import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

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
  const src = process.env.ACF_SRC;
  if (!src || !isAbsolute(src) || !existsSync(join(src, "packages", "plugin", "src", "tui", "index.ts")) || !existsSync(join(src, "packages", "tui", "node_modules"))) {
    console.error("ACF_SRC must name an acf-opencode checkout with its dependencies installed (packages/plugin/src/tui/index.ts, packages/tui/node_modules)");
    process.exit(2);
  }
  writeFileSync(join(import.meta.dir, "..", "tsconfig.host.json"), JSON.stringify(hostConfig(src), null, 2) + "\n");
  console.log(`tsconfig.host.json written for ${src}`);
}
