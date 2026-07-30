/**
 * Skill installation — SPEC-ISC v0.5 §13.1, AC31, mirroring the established SAMS
 * pattern (`sams/src/plugin/installer.ts`).
 *
 * The behaviour under test is the one that matters operationally: a registered plugin
 * deploys a current skill by itself. ISC registers zero tools, so a plugin whose skill
 * was never deployed is unusable — that is exactly the defect the independent audit
 * found, and these tests exist so it cannot recur silently.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTemplates, resolveOpenCodeConfigDir, syncFile } from "../../src/plugin/installer.js";

const SKILL_REL = join("skills", "sub-intersession-coordination", "SKILL.md");

let config: string;
const dirs: string[] = [];
beforeEach(async () => {
  config = await mkdtemp(join(tmpdir(), "isc-install-"));
  dirs.push(config);
});
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("currency is decided by content (§13.1)", () => {
  test("missing installs, identical skips, different updates", async () => {
    const target = join(config, "x.md");
    expect(syncFile("v1", target)).toBe("installed");
    expect(await readFile(target, "utf8")).toBe("v1");

    expect(syncFile("v1", target)).toBe("skipped");

    expect(syncFile("v2", target)).toBe("updated");
    expect(await readFile(target, "utf8")).toBe("v2");
  });

  test("an outdated deployed skill is replaced, not merged", async () => {
    await installTemplates(config);
    const target = join(config, SKILL_REL);
    const shipped = await readFile(target, "utf8");

    // Simulate a stale deployment from an earlier ISC version.
    await writeFile(target, "# stale skill from an older version\n", "utf8");
    expect(installTemplates(config)[0]!.action).toBe("updated");
    expect(await readFile(target, "utf8")).toBe(shipped);
  });
});

describe("installTemplates", () => {
  test("deploys the skill byte-identically to the package template", async () => {
    const results = installTemplates(config);
    expect(results).toHaveLength(1);
    expect(results[0]!.action).toBe("installed");

    const deployed = await readFile(join(config, SKILL_REL), "utf8");
    const template = await readFile(
      join(import.meta.dir, "..", "..", "src", "templates", SKILL_REL.split(/[/\\]/).join("/")),
      "utf8",
    );
    expect(deployed).toBe(template);
    expect(deployed.split("\n").length - 1).toBeLessThanOrEqual(200); // §11
  });

  test("is idempotent across repeated initializations", async () => {
    expect(installTemplates(config)[0]!.action).toBe("installed");
    expect(installTemplates(config)[0]!.action).toBe("skipped");
    expect(installTemplates(config)[0]!.action).toBe("skipped");
  });

  test("reports rather than throws when the source template is unreadable", () => {
    const r = installTemplates(config, join(config, "no-such-templates"));
    expect(r[0]!.action).toBe("failed");
    expect(r[0]!.error).toBeTruthy();
  });
});

describe("config directory resolution", () => {
  test("honours XDG_CONFIG_HOME, matching SAMS so both deploy to the same place", () => {
    expect(resolveOpenCodeConfigDir({ XDG_CONFIG_HOME: "C:\\cfg" } as NodeJS.ProcessEnv)).toBe(join("C:\\cfg", "opencode"));
  });

  test("falls back per platform when XDG_CONFIG_HOME is absent", () => {
    const env = (process.platform === "win32"
      ? { APPDATA: "C:\\Roaming" }
      : { HOME: "/home/u" }) as NodeJS.ProcessEnv;
    const expected = process.platform === "win32" ? join("C:\\Roaming", "opencode") : join("/home/u", ".config", "opencode");
    expect(resolveOpenCodeConfigDir(env)).toBe(expected);
  });
});

describe("the plugin installs the skill at initialization", () => {
  test("a freshly loaded plugin deploys the skill with no manual step", async () => {
    const xdg = await mkdtemp(join(tmpdir(), "isc-install-xdg-"));
    dirs.push(xdg);
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      const { iscPlugin } = await import("../../src/plugin/index.js");
      await iscPlugin({ directory: xdg });
      expect(await readFile(join(xdg, "opencode", SKILL_REL), "utf8")).toContain("sub-intersession-coordination");
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
  });

  test("INVALID configuration still installs the skill", async () => {
    const xdg = await mkdtemp(join(tmpdir(), "isc-install-badcfg-"));
    dirs.push(xdg);
    await installTemplates(join(xdg, "opencode"), join(import.meta.dir, "..", "..", "src", "templates"));
    await rm(join(xdg, "opencode", SKILL_REL), { force: true });
    await writeFile(join(xdg, "opencode", "isc.jsonc"), '{ "root": "relative/not/absolute" }', "utf8");

    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      const { iscPlugin } = await import("../../src/plugin/index.js");
      await iscPlugin({ directory: xdg });
      // §9.2 fail-closed suppresses scan/notice/archive/env — but the skill is ISC's
      // entire agent-facing surface and must not depend on configuration validity.
      expect(await readFile(join(xdg, "opencode", SKILL_REL), "utf8")).toContain("sub-intersession-coordination");
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
  });
});
