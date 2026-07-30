/**
 * Skill installation — SPEC-ISC v0.5 §13.1, AC31.
 *
 * "ISC follows the SAMS pattern: its own plugin package owns its runtime and stores
 * only the agent-facing markdown skill as an installation template." That pattern is
 * established in `sams/src/plugin/installer.ts`, and this mirrors it: the plugin
 * deploys its template to the OpenCode config directory during initialization, so a
 * registered plugin always carries a current skill without any manual step.
 *
 * ISC registers ZERO tools (§8), so the skill is the entire agent-facing surface. A
 * registered plugin whose skill was never deployed is effectively unusable, which is
 * why this runs unconditionally — it deliberately does NOT depend on configuration or
 * root resolution, so a malformed `isc.jsonc` cannot leave the skill uninstalled.
 *
 * Currency is decided by CONTENT, not a version field: missing installs, identical
 * skips, different overwrites. The deployed copy is an installation output, never a
 * third authoring surface (§13.1), so it is always replaced from the template rather
 * than merged.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type InstallAction = "installed" | "updated" | "skipped" | "failed";

export interface InstallResult {
  action: InstallAction;
  target: string;
  error?: string;
}

/** Path relative to `src/templates/`, and the matching path under the config dir. */
const TEMPLATE_MANIFEST: readonly { source: string; target: string }[] = [
  {
    source: "skills/sub-intersession-coordination/SKILL.md",
    target: "skills/sub-intersession-coordination/SKILL.md",
  },
];

/** Templates live at `src/templates/`, a sibling of `src/plugin/`. */
function templatesDir(): string {
  return fileURLToPath(new URL("../templates", import.meta.url));
}

/**
 * Resolve the OpenCode configuration directory by XDG convention, matching SAMS so
 * both plugins deploy to the same place under every launcher.
 */
export function resolveOpenCodeConfigDir(environment: NodeJS.ProcessEnv = process.env): string {
  const xdg =
    environment.XDG_CONFIG_HOME ||
    (process.platform === "win32"
      ? environment.APPDATA ?? join(environment.HOME ?? environment.USERPROFILE ?? "", "AppData", "Roaming")
      : join(environment.HOME ?? "", ".config"));
  return join(xdg, "opencode");
}

/** Compare one template against its deployed file and sync only when they differ. */
export function syncFile(sourceContent: string, targetPath: string): InstallAction {
  if (!existsSync(targetPath)) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, sourceContent, "utf-8");
    return "installed";
  }
  if (readFileSync(targetPath, "utf-8") === sourceContent) return "skipped";
  writeFileSync(targetPath, sourceContent, "utf-8");
  return "updated";
}

/**
 * Deploy every ISC template. Never throws: a failed installation is reported and
 * logged, because it must not prevent the plugin from loading or disturb the session.
 */
export function installTemplates(configDir?: string, sourceDir?: string): InstallResult[] {
  const config = configDir ?? resolveOpenCodeConfigDir();
  const src = sourceDir ?? templatesDir();
  return TEMPLATE_MANIFEST.map(({ source, target }) => {
    const targetPath = join(config, target);
    try {
      return { action: syncFile(readFileSync(join(src, source), "utf-8"), targetPath), target: targetPath };
    } catch (err) {
      return { action: "failed" as const, target: targetPath, error: (err as Error).message };
    }
  });
}
