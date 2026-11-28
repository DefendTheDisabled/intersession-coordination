/**
 * Configuration — specification §9. Covers the AC18 loader portion and AC11's
 * configuration boundaries.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configPath, DEFAULT_VALUES, loadConfig, mergeConfig, stripJsonc } from "../../src/core/config.js";
import type { IscError } from "../../src/core/errors.js";
import { defaultRoot } from "../../src/core/paths.js";
import { declaredRegistration, FULL_PATH, fullPathRefusal, fullyQualified } from "../../src/core/service-location.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function withFile(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "isc-cfg-"));
  dirs.push(dir);
  const p = join(dir, "isc.jsonc");
  await writeFile(p, text, "utf8");
  return p;
}

const noop = () => {};
const codeOf = async (text: string): Promise<string> => {
  try {
    await loadConfig(noop, await withFile(text));
    return "SUCCESS";
  } catch (err) {
    return (err as IscError).code;
  }
};

describe("JSONC stripping (§9.2)", () => {
  test("removes line and block comments and trailing commas", () => {
    const src = `{
      // leading comment
      "a": 1, /* inline */
      "b": [1, 2, ],
    }`;
    expect(JSON.parse(stripJsonc(src))).toEqual({ a: 1, b: [1, 2] });
  });

  test("never touches comment-like or comma-like text inside string values", () => {
    const src = '{"a":"// not a comment","b":"/* also not */","c":"trailing, ","d":"x,"}';
    expect(JSON.parse(stripJsonc(src))).toEqual({
      a: "// not a comment", b: "/* also not */", c: "trailing, ", d: "x,",
    });
  });

  test("handles escaped quotes and backslashes inside strings", () => {
    const src = '{"a":"say \\"hi\\" // x","b":"back\\\\slash"}';
    expect(JSON.parse(stripJsonc(src))).toEqual({ a: 'say "hi" // x', b: "back\\slash" });
  });

  test("removes a trailing comma inside an array whose last element ends in a comma", () => {
    expect(JSON.parse(stripJsonc('["a,",]'))).toEqual(["a,"]);
  });
});

describe("defaults and merging (§9.1)", () => {
  test("an absent file yields the computed defaults and is never created", async () => {
    const dir = await mkdtemp(join(tmpdir(), "isc-cfg-"));
    dirs.push(dir);
    const cfg = await loadConfig(noop, join(dir, "does-not-exist.jsonc"));
    expect(cfg.present).toBe(false);
    expect(cfg.explicitRoot).toBeNull();
    expect(cfg.values).toEqual(DEFAULT_VALUES);
  });

  test("stated defaults are body 8000, subject 120, dormancy 10, notice 5/80", () => {
    expect(DEFAULT_VALUES.message).toEqual({ maxBodyChars: 8000, maxSubjectChars: 120 });
    expect(DEFAULT_VALUES.archive).toEqual({ enabled: true, minDormantDays: 10 });
    expect(DEFAULT_VALUES.notice).toEqual({ enabled: true, maxItems: 5, maxSubjectChars: 80 });
  });

  test("a partial nested object merges over defaults, changing only that leaf", () => {
    const c = mergeConfig({ notice: { maxItems: 8 } }, noop);
    expect(c.values.notice).toEqual({ enabled: true, maxItems: 8, maxSubjectChars: 80 });
    expect(c.values.message).toEqual(DEFAULT_VALUES.message);
  });

  test("no accumulation-trigger or candidate-preference key exists", () => {
    const warnings: string[] = [];
    mergeConfig({ archive: { maxJobs: 20, preferOldest: true } }, (m) => void warnings.push(m));
    expect(warnings).toHaveLength(2);
    expect(warnings.join(" ")).toContain("archive.maxJobs");
  });
  test("the coordination console's own `console` key is accepted without a warning and changes nothing here", () => {
    const warnings: string[] = [];
    const withConsole = mergeConfig({ notice: { maxItems: 8 }, console: { launcher: ["x", "{folder}", "{session}"], interlinkV2: "/i/oc-interlink-v2.ts" } }, (m) => void warnings.push(m));
    expect(warnings).toEqual([]);
    expect(withConsole).toEqual(mergeConfig({ notice: { maxItems: 8 } }, noop));
    mergeConfig({ consoles: {} }, (m) => void warnings.push(m)); // a near miss is still an unknown key
    expect(warnings).toEqual(["isc: ignoring unknown configuration key 'consoles'"]);
  });
});

describe("boundaries fail closed (§9.1, §9.2)", () => {
  test("message.maxBodyChars: a site's stricter cap (100, even 1) is accepted; 0, a fraction and over 8000 are refused", async () => {
    for (const ok of [1, 100, 200, 8000]) expect(await codeOf(`{"message":{"maxBodyChars":${ok}}}`)).toBe("SUCCESS");
    for (const bad of ["0", "-1", "1.5", "8001", '"100"']) expect(await codeOf(`{"message":{"maxBodyChars":${bad}}}`)).toBe("VALIDATION");
  });

  test("message.maxSubjectChars: a site's stricter cap (32, even 1) is accepted; 0 and a fraction are refused", async () => {
    for (const ok of [1, 32, 40, 100000]) expect(await codeOf(`{"message":{"maxSubjectChars":${ok}}}`)).toBe("SUCCESS");
    for (const bad of ["0", "-1", "31.5", "null"]) expect(await codeOf(`{"message":{"maxSubjectChars":${bad}}}`)).toBe("VALIDATION");
  });

  test("archive.minDormantDays accepts 1 and rejects 0", async () => {
    expect(await codeOf('{"archive":{"minDormantDays":1}}')).toBe("SUCCESS");
    expect(await codeOf('{"archive":{"minDormantDays":0}}')).toBe("VALIDATION");
  });

  test("notice.maxItems and notice.maxSubjectChars require at least 1", async () => {
    expect(await codeOf('{"notice":{"maxItems":1,"maxSubjectChars":1}}')).toBe("SUCCESS");
    expect(await codeOf('{"notice":{"maxItems":0}}')).toBe("VALIDATION");
    expect(await codeOf('{"notice":{"maxSubjectChars":0}}')).toBe("VALIDATION");
  });

  test("wrong types, nulls, and fractional numbers invalidate the whole file", async () => {
    expect(await codeOf('{"notice":{"enabled":"yes"}}')).toBe("VALIDATION");
    expect(await codeOf('{"notice":{"maxItems":null}}')).toBe("VALIDATION");
    expect(await codeOf('{"notice":{"maxItems":2.5}}')).toBe("VALIDATION");
    expect(await codeOf('{"notice":[]}')).toBe("VALIDATION");
    expect(await codeOf('{"notice":"on"}')).toBe("VALIDATION");
  });

  test("invalid JSONC is invalid configuration and never falls back to defaults", async () => {
    expect(await codeOf("{ not json }")).toBe("VALIDATION");
    expect(await codeOf("")).toBe("VALIDATION");
  });

  test("root must be a nonempty absolute path string", async () => {
    expect(await codeOf('{"root":"relative/path"}')).toBe("VALIDATION");
    expect(await codeOf('{"root":""}')).toBe("VALIDATION");
    expect(await codeOf('{"root":null}')).toBe("VALIDATION");
    expect(await codeOf('{"root":123}')).toBe("VALIDATION");
  });

  test("an absolute root inside a repository is accepted; validity is cwd-independent", async () => {
    const inside = join(tmpdir(), "sample-repository", ".isc");
    const cfg = await loadConfig(noop, await withFile(JSON.stringify({ root: inside })));
    expect(cfg.explicitRoot).toBe(inside);
  });

  test("unknown keys warn with their full dotted path and are ignored", async () => {
    const warnings: string[] = [];
    const cfg = await loadConfig((m) => void warnings.push(m), await withFile('{"nope":1,"notice":{"bogus":2,"maxItems":3}}'));
    expect(cfg.values.notice.maxItems).toBe(3);
    expect(warnings.some((w) => w.includes("'nope'"))).toBe(true);
    expect(warnings.some((w) => w.includes("'notice.bogus'"))).toBe(true);
  });

  test("an unknown key named like something every object has is still only unknown; a mistyped known key still invalidates the file", async () => {
    // Names an object inherits are no settings: they warn and the file's real settings still apply.
    const text = '{"constructor":"x","toString":"y","__proto__":{"a":1},"hasOwnProperty":1,"notice":{"maxItems":3,"toString":"z","constructor":"w"},"archive":{"enabled":false}}';
    const warnings: string[] = [];
    const cfg = await loadConfig((m) => void warnings.push(m), await withFile(text));
    expect(cfg.values.notice.maxItems).toBe(3); expect(cfg.values.archive.enabled).toBe(false);
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty", "notice.toString", "notice.constructor"])
      expect(warnings).toContain(`isc: ignoring unknown configuration key '${key}'`);
    // The same file with a known key of the wrong type is still refused whole.
    expect(await codeOf(text.replace('"enabled":false', '"enabled":"false"'))).toBe("VALIDATION");
  });

  test("a leading UTF-8 byte-order mark (as Notepad saves) is read; malformed JSONC after one is still refused", async () => {
    const valid = '\uFEFF{\n  // comment\n  "notice": { "maxItems": 4, },\n}\n';
    const cfg = await loadConfig(noop, await withFile(valid));
    expect(cfg.values.notice.maxItems).toBe(4);
    expect(await codeOf('\uFEFF{ "notice": { "maxItems": 4 } /* unterminated')).toBe("VALIDATION");
    expect(await codeOf('\uFEFF{ not json }')).toBe("VALIDATION");
    expect(await codeOf('\uFEFF\uFEFF{}')).toBe("VALIDATION"); // one mark is the encoding; a second is content
    // Inside the file a mark is content, not whitespace: a trailing comma before one is not a trailing comma.
    expect(await codeOf('{ "notice": { "maxItems": 4, \uFEFF} }')).toBe("VALIDATION");
    expect(await codeOf('\uFEFF{ "notice": { "maxItems": 4,\u00A0} }')).toBe("VALIDATION");
  });

  test("a comment separates tokens: a value split by one is refused, with or without a byte-order mark; a comment between tokens is read", async () => {
    for (const mark of ["", "\uFEFF"]) {
      const read = await loadConfig(noop, await withFile(`${mark}{ "queue": { "idleRelease": /* on */ true } }`));
      expect(read.values.queue.idleRelease).toBe(true);
      // Joined, `tr/*…*/ue` would become `true` and turn on idle release; it is two tokens, so the file is refused.
      expect(await codeOf(`${mark}{ "queue": { "idleRelease": tr/* on */ue } }`)).toBe("VALIDATION");
      expect(await codeOf(`${mark}{ "notice": { "maxItems": 1/**/2 } }`)).toBe("VALIDATION");
    }
  });
});

describe("only settings that are positively absent become defaults", () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";
  const dirs: string[] = [];
  afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
  const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "isc-cfg-absent-")); dirs.push(d); return d; };
  const oldRead = (p: string) => readFile(p, "utf8").then(() => "read", (e) => (e.code === "ENOENT" ? "defaults" : "refused"));

  test("no file at all gives defaults; a dangling link at the file's name or at its folder refuses", async () => {
    const d = await tmp();
    expect((await loadConfig(() => {}, join(d, "opencode", "isc.jsonc"))).present).toBe(false);
    const leaf = join(d, "leaf", "isc.jsonc");
    await mkdir(join(d, "leaf"));
    await symlink(join(d, "gone"), leaf, LINK);
    const folder = join(d, "linked-folder");
    await symlink(join(d, "gone-folder"), folder, LINK);
    for (const path of [leaf, join(folder, "isc.jsonc")]) {
      expect(await oldRead(path)).toBe("defaults"); // calibration: ENOENT alone, as the old reader took it
      await expect(loadConfig(() => {}, path)).rejects.toMatchObject({ code: "VALIDATION" });
      await expect(loadConfig(() => {}, path)).rejects.toThrow(/isc\.jsonc could not be read: /);
    }
  });

  const unmapped = process.platform === "win32" ? "QRSTUVWXYZ".split("").map((l) => `${l}:\\`).find((x) => !existsSync(x)) : undefined;
  test.if(unmapped !== undefined)("settings on a volume that is not connected refuse rather than become defaults; a missing file in a reachable folder gives defaults", async () => {
    const path = join(unmapped!, "config", "opencode", "isc.jsonc");
    expect(await oldRead(path)).toBe("defaults"); // calibration: the read itself says only "not found"
    await expect(loadConfig(() => {}, path)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(loadConfig(() => {}, path)).rejects.toThrow("no folder above it could be found");
    expect((await loadConfig(() => {}, join(await tmp(), "opencode", "isc.jsonc"))).present).toBe(false);
  });

  test("settings reached through a working folder link are read", async () => {
    const d = await tmp();
    await mkdir(join(d, "real"));
    await writeFile(join(d, "real", "isc.jsonc"), '{ "archive": { "enabled": false } }');
    await symlink(join(d, "real"), join(d, "via"), LINK);
    expect((await loadConfig(() => {}, join(d, "via", "isc.jsonc"))).values.archive.enabled).toBe(false);
  });

  test("bytes that are not UTF-8 refuse the file; a valid non-ASCII root after a BOM is read exactly", async () => {
    const d = await tmp(), path = join(d, "isc.jsonc");
    const root = process.platform === "win32" ? "C:\\Users\\Zoë\\状態" : "/home/zoë/状態";
    await writeFile(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ root }), "utf8")]));
    expect((await loadConfig(() => {}, path)).explicitRoot).toBe(root);
    // An ANSI-saved é is the byte 0xE9 alone, which UTF-8 cannot hold.
    const ansi = Buffer.concat([Buffer.from('{ "root": "' + (process.platform === "win32" ? "C:\\\\Users\\\\Zo" : "/home/zo"), "latin1"), Buffer.from([0xe9]), Buffer.from('" }', "latin1")]);
    await writeFile(path, ansi);
    expect(ansi.toString("utf8")).toContain("\ufffd"); // calibration: a replacing decode turns it into U+FFFD silently
    await expect(loadConfig(() => {}, path)).rejects.toThrow(/isc\.jsonc is not valid UTF-8/);
  });
});

describe("where isc.jsonc is", () => {
  test("an absolute XDG_CONFIG_HOME names the file under it and an empty one the home default; a relative one is refused, not resolved against the current folder", () => {
    const abs = join(tmpdir(), "isc-xdg-config");
    expect(configPath({ XDG_CONFIG_HOME: abs })).toBe(join(abs, "opencode", "isc.jsonc"));
    expect(configPath({ XDG_CONFIG_HOME: "" })).toBe(join(homedir(), ".config", "opencode", "isc.jsonc"));
    expect(configPath({})).toBe(join(homedir(), ".config", "opencode", "isc.jsonc"));
    for (const relative of ["cfg", "./cfg", join("..", "cfg")]) {
      let err: unknown;
      try { configPath({ XDG_CONFIG_HOME: relative }); } catch (e) { err = e; }
      expect((err as IscError).code).toBe("VALIDATION");
      expect((err as IscError).message).toContain(`XDG_CONFIG_HOME must be ${FULL_PATH}`);
    }
  });
});

describe("a full path names one place from any folder and drive", () => {
  const { win32 } = require("node:path") as typeof import("node:path");
  const DEVICE = "ISC does not handle device-namespace paths; give the folder as C:\\… or \\\\server\\share\\…";
  const DOTS = "it has a . or .. part, which ISC does not resolve; give the folder's path without it";

  test("Windows: a drive's root or a share with its server and share name, spaces and any letters included", () => {
    // Two current folders on two drives: a path that names one place resolves the same from both.
    const fromBoth = (p: string) => win32.resolve("C:\\work", p) === win32.resolve("D:\\work", p);
    for (const p of ["C:\\Users\\x", "c:/Users/x", "\\\\srv\\share\\x", "//srv/share", "C:\\Program Files\\state", "C:\\Users\\Zoë\\状態"]) {
      expect(fullyQualified(p, "win32")).toBe(true);
      expect(fromBoth(p)).toBe(true);
    }
  });

  test("Windows: refused when the drive, the root or the share is missing, each with why", () => {
    const fromBoth = (p: string) => win32.resolve("C:\\work", p) === win32.resolve("D:\\work", p);
    for (const p of ["\\x", "/x", "C:x", "C:", "x", "\\\\host", "\\\\host\\"]) {
      expect(fullyQualified(p, "win32")).toBe(false);
      expect(fullPathRefusal("XDG_STATE_HOME", p, "win32")).toContain("so it names another folder from another current folder or drive; give it as C:\\… or \\\\server\\share\\…");
    }
    for (const p of ["\\x", "/x", "C:x", "C:"]) expect(fromBoth(p)).toBe(false); // the failure the rule refuses
  });

  test("Windows: any device-namespace path is refused, with the forms that name the same folder", () => {
    for (const p of ["\\\\?\\C:\\x", "\\\\.\\C:\\x", "\\\\?\\UNC\\h\\s\\x", "\\\\?\\UNC\\h\\s\\..\\o", "\\\\?\\Volume{0b7d8c2a-1c3e-4f5a-9b6d-7e8f90a1b2c3}\\x",
      "\\\\?\\", "\\\\.\\", "\\\\?", "\\\\.\\pipe\\x", "//?/C:/x"]) {
      expect(fullyQualified(p, "win32")).toBe(false);
      expect(fullPathRefusal("XDG_STATE_HOME", p, "win32")).toBe(`XDG_STATE_HOME must be ${FULL_PATH}, not '${p}': ${DEVICE}`);
    }
    // What a device path would let through: this one resolves to another share than the one it spells.
    expect(win32.resolve("\\\\?\\UNC\\h\\s\\..\\o")).toBe("\\\\?\\UNC\\h\\o");
  });

  test("a . or .. part is refused on Windows and POSIX alike: resolved, it leaves the folder it spells", () => {
    for (const p of ["C:\\a\\..\\b", "C:\\a\\.\\b", "C:\\a\\..", "\\\\srv\\share\\..\\other", "\\\\srv\\..\\x"]) {
      expect(fullyQualified(p, "win32")).toBe(false);
      expect(fullPathRefusal("--root", p, "win32")).toBe(`--root must be ${FULL_PATH}, not '${p}': ${DOTS}`);
    }
    expect(win32.resolve("\\\\srv\\share\\..\\other")).toBe("\\\\srv\\share\\other"); // another place than \\srv\share\.. spells
    for (const p of ["/a/../b", "/a/./b", "/.."]) expect(fullyQualified(p, "linux")).toBe(false);
    // A name holding dots is an ordinary name.
    for (const p of ["C:\\a..b\\.hidden\\x.y", "\\\\srv\\share\\...\\x"]) expect(fullyQualified(p, "win32")).toBe(true);
    for (const p of ["/a..b/.hidden/x.y", "/home/u/with space/日本"]) expect(fullyQualified(p, "linux")).toBe(true);
  });

  test("POSIX: a path from /; not a relative one, nor a Windows spelling", () => {
    expect(fullyQualified("/home/u/state", "linux")).toBe(true);
    for (const p of ["state", "./state", "\\state", "C:\\state", ""]) expect(fullyQualified(p, "linux")).toBe(false);
  });

  test("a home folder is checked as it is, before .local\\state or .config is joined to it", () => {
    const sep = process.platform === "win32" ? "\\" : "/";
    const good = process.platform === "win32" ? "C:\\Users\\u" : "/home/u";
    expect(declaredRegistration({}, () => good)).toBe([good, ".local", "state", "opencode", "service-local.json"].join(sep));
    expect(configPath({}, () => good)).toBe([good, ".config", "opencode", "isc.jsonc"].join(sep));
    const bad = process.platform === "win32" ? ["C:", "\\\\host", "\\\\?\\C:\\Users\\u"] : ["home", "/home/../u"];
    for (const home of bad) {
      expect(() => declaredRegistration({}, () => home)).toThrow(`the home folder is not ${FULL_PATH}, so the state folder is unknown; set XDG_STATE_HOME`);
      let err: unknown;
      try { configPath({}, () => home); } catch (e) { err = e; }
      expect((err as IscError).message).toBe(`the home folder is not ${FULL_PATH}, so isc.jsonc's folder is unknown; set XDG_CONFIG_HOME`);
    }
    // Joined first, these homes would have seemed to have the root or share they lack.
    if (process.platform === "win32") {
      expect(fullyQualified(win32.join("C:", ".local", "state"), "win32")).toBe(true);
      expect(fullyQualified(win32.join("\\\\host", ".local", "state"), "win32")).toBe(true);
    }
  });

  test.if(process.platform === "win32")("a drive-less XDG_CONFIG_HOME is refused; the same with its drive is taken", () => {
    let err: unknown;
    try { configPath({ XDG_CONFIG_HOME: "\\fixture-config" }); } catch (e) { err = e; }
    expect((err as IscError).message).toBe(fullPathRefusal("XDG_CONFIG_HOME", "\\fixture-config"));
    expect(configPath({ XDG_CONFIG_HOME: "C:\\fixture-config" })).toBe("C:\\fixture-config\\opencode\\isc.jsonc");
  });

  test.if(process.platform === "win32")("with XDG_CONFIG_HOME unset or empty, the home folder stands in for it and is held to the same rule", () => {
    for (const env of [{}, { XDG_CONFIG_HOME: "" }]) {
      expect(configPath(env, () => "C:\\Users\\u")).toBe("C:\\Users\\u\\.config\\opencode\\isc.jsonc");
      let err: unknown;
      try { configPath(env, () => "\\Users\\u"); } catch (e) { err = e; }
      expect((err as IscError).message).toBe(`the home folder is not ${FULL_PATH}, so isc.jsonc's folder is unknown; set XDG_CONFIG_HOME`);
    }
  });
});

describe("where the default root is", () => {
  test("isc in acf-opencode's state folder, the folder its service registration is in; an empty XDG_STATE_HOME is unset; a relative one, or a home folder that is not absolute, is refused", () => {
    const abs = join(tmpdir(), "isc-xdg-state");
    expect(defaultRoot({ XDG_STATE_HOME: abs })).toBe(join(abs, "opencode", "isc"));
    expect(dirname(defaultRoot({ XDG_STATE_HOME: abs }))).toBe(dirname(declaredRegistration({ XDG_STATE_HOME: abs })));
    expect(defaultRoot({ XDG_STATE_HOME: "" }, () => abs)).toBe(join(abs, ".local", "state", "opencode", "isc"));
    expect(defaultRoot({}, () => abs)).toBe(join(abs, ".local", "state", "opencode", "isc"));
    const drive = process.platform === "win32" ? [[{ XDG_STATE_HOME: "\\fixture-state" }, abs, `XDG_STATE_HOME must be ${FULL_PATH}, not '\\fixture-state'`],
      [{}, "\\Users\\u", `the home folder is not ${FULL_PATH}`]] as const : [];
    for (const [env, home, said] of [[{ XDG_STATE_HOME: "state" }, abs, `XDG_STATE_HOME must be ${FULL_PATH}, not 'state'`],
      [{}, "", `the home folder is not ${FULL_PATH}`], [{}, "relative-home", `the home folder is not ${FULL_PATH}`], ...drive] as const) {
      let err: unknown;
      try { defaultRoot(env, () => home); } catch (e) { err = e; }
      expect((err as IscError).code).toBe("VALIDATION");
      expect((err as IscError).message).toContain(said);
    }
  });
});