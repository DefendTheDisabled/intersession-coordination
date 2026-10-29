/** Owned, credential-free runtime roots shared by the manual v1 host walks. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nowTs } from "../../src/core/model.js";

export function hostScratch(out: string, owner: string, purpose: string) {
  out = resolve(out);
  if (existsSync(out)) throw new Error(`host run root already exists; never overwrite it: ${out}`);
  mkdirSync(out, { recursive: true });
  const roots = { out, home: join(out, "h"), project: join(out, "p"), iscRoot: join(out, "i"), tmp: join(out, "t"),
    xdg: { config: join(out, "c"), data: join(out, "d"), state: join(out, "s"), cache: join(out, "k") } };
  const marker = { owner_session: owner, purpose, created_at: nowTs(), supervisor_pid: process.pid, roots,
    runtime: process.execPath, bun: Bun.version, phase: "preparing", hosts: [] as Record<string, unknown>[] };
  const mark = (phase: string) => { marker.phase = phase; writeFileSync(join(out, "owner.json"), JSON.stringify({ ...marker, updated_at: nowTs() }, null, 2)); };
  mark("preparing"); // Bind ownership before creating data or launching a child.
  for (const d of [roots.home, roots.project, roots.iscRoot, roots.tmp, ...Object.values(roots.xdg),
    join(roots.xdg.config, "opencode"), join(out, "a"), join(out, "l"), join(out, "b"), join(out, "n")]) mkdirSync(d, { recursive: true });
  return { ...roots, marker, mark };
}

export function hostEnv(roots: ReturnType<typeof hostScratch>, extra: Record<string, string> = {}, ambient: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const k of Object.keys(ambient)) if (/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|TERM|COLORTERM)$/i.test(k)) {
    const v = ambient[k]; if (v !== undefined) safe[k] = v;
  }
  return { ...safe, ...extra, HOME: roots.home, USERPROFILE: roots.home,
    ...(process.platform === "win32" ? { HOMEDRIVE: roots.home.slice(0, 2), HOMEPATH: roots.home.slice(2) } : {}),
    APPDATA: join(roots.out, "a"), LOCALAPPDATA: join(roots.out, "l"), TEMP: roots.tmp, TMP: roots.tmp, TMPDIR: roots.tmp,
    BUN_TMPDIR: roots.tmp, BUN_INSTALL: join(roots.home, ".bun"), BUN_INSTALL_CACHE_DIR: join(roots.out, "b"), npm_config_cache: join(roots.out, "n"),
    OPENCODE_TEST_HOME: roots.home, OPENCODE_CONFIG_DIR: join(roots.xdg.config, "opencode"), OPENCODE_DB: join(roots.xdg.data, "opencode", "opencode.db"),
    XDG_CONFIG_HOME: roots.xdg.config, XDG_DATA_HOME: roots.xdg.data, XDG_STATE_HOME: roots.xdg.state, XDG_CACHE_HOME: roots.xdg.cache };
}
