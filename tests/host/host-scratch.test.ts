import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostEnv, hostScratch } from "../helpers/host-scratch.js";

test("host roots are owned before use; an existing run is never overwritten", async () => {
  const parent = await mkdtemp(join(tmpdir(), "isc-host-roots-"));
  try {
    const roots = hostScratch(join(parent, "run"), "ses_e797c49aaffeiFv6WU6epImDp0", "host-root unit fixture");
    const marker = JSON.parse(await readFile(join(roots.out, "owner.json"), "utf8"));
    expect(marker.owner_session).toBe("ses_e797c49aaffeiFv6WU6epImDp0");
    expect(marker.phase).toBe("preparing");
    expect(marker.roots.xdg).toEqual(roots.xdg);
    expect(() => hostScratch(roots.out, "other", "overwrite")).toThrow("already exists");
    expect(JSON.parse(await readFile(join(roots.out, "owner.json"), "utf8"))).toEqual(marker);
    roots.mark("finished-stopped");
    expect(roots.marker.phase).toBe("finished-stopped");
    expect(JSON.parse(await readFile(join(roots.out, "owner.json"), "utf8"))).toHaveProperty("phase", "finished-stopped");
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("host environment preserves process essentials, drops ambient credentials and cannot override scratch roots", () => {
  const roots = { out: "owned", home: "owned/h", project: "owned/p", iscRoot: "owned/i", tmp: "owned/t",
    xdg: { config: "owned/c", data: "owned/d", state: "owned/s", cache: "owned/k" } } as ReturnType<typeof hostScratch>;
  const env = hostEnv(roots, { OPENCODE_AUTH_CONTENT: "{}", HOME: "outside", XDG_STATE_HOME: "outside" },
    { Path: "tools", SystemRoot: "system", OPENAI_API_KEY: "fake-secret-canary", ANTHROPIC_API_KEY: "fake-secret-canary",
      OPENCODE_CONFIG_CONTENT: "ambient-config", ISC_ROOT: "outside", OPENCODE_INTERLINK_STATE_ROOT: "outside" });
  expect(env.Path).toBe("tools"); expect(env.SystemRoot).toBe("system");
  expect(env).not.toHaveProperty("OPENAI_API_KEY"); expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  expect(env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT"); expect(env).not.toHaveProperty("ISC_ROOT");
  expect(env).not.toHaveProperty("OPENCODE_INTERLINK_STATE_ROOT"); expect(env.OPENCODE_AUTH_CONTENT).toBe("{}");
  for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "BUN_TMPDIR", "BUN_INSTALL_CACHE_DIR",
    "OPENCODE_TEST_HOME", "OPENCODE_CONFIG_DIR", "OPENCODE_DB", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) expect(env[k]!).toStartWith("owned");
});
