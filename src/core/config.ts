/**
 * Configuration loading and command-input limits.
 *
 * Configuration governs whether a NEW agent-supplied command value is admitted. It
 * never determines whether an existing record is valid, which is why nothing in
 * `model.ts` or `replay.ts` imports this module (AC30).
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { entryAt } from "./entry.js";
import { fail } from "./errors.js";
import { FULL_PATH, fullPathRefusal, fullyQualified } from "./service-location.js";

export interface NoticeConfig { enabled: boolean; maxItems: number; maxSubjectChars: number }
export interface MessageConfig { maxBodyChars: number; maxSubjectChars: number }
export interface ArchiveConfig { enabled: boolean; minDormantDays: number }

export interface IscConfig {
  root: string;
  notice: NoticeConfig;
  message: MessageConfig;
  archive: ArchiveConfig;
  queue: { idleRelease: boolean };
}

export type ConfigValues = Omit<IscConfig, "root">;

export interface LoadedConfig {
  values: ConfigValues;
  /** A validated absolute `root` from the file, or null when the key is absent. */
  explicitRoot: string | null;
  present: boolean;
}

export const DEFAULT_VALUES: ConfigValues = {
  notice: { enabled: true, maxItems: 5, maxSubjectChars: 80 },
  message: { maxBodyChars: 8000, maxSubjectChars: 120 },
  archive: { enabled: true, minDormantDays: 10 },
  queue: { idleRelease: false },
};

/**
 * An `XDG_CONFIG_HOME`, or the home folder that stands in for it when it is unset or empty, that is not a full path
 * would name a different file from each folder (or, on Windows, drive) ISC is run in, so it is refused, as the
 * service lookup refuses such an `XDG_STATE_HOME`.
 */
export function configPath(env: NodeJS.ProcessEnv = process.env, home: () => string = homedir): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && !fullyQualified(xdg)) throw fail("VALIDATION", fullPathRefusal("XDG_CONFIG_HOME", xdg), { XDG_CONFIG_HOME: xdg });
  const base = xdg || home();
  if (!xdg && !fullyQualified(base)) throw fail("VALIDATION", `the home folder is not ${FULL_PATH}, so isc.jsonc's folder is unknown; set XDG_CONFIG_HOME`, { home: base });
  return join(xdg || join(base, ".config"), "opencode", "isc.jsonc");
}

/**
 * Strip JSONC comments and trailing commas in one pass.
 *
 * String literals are copied verbatim, and the trailing-comma scan only runs when a
 * closing brace or bracket is reached OUTSIDE a string — so a comma inside a string
 * value is always protected by its own closing quote.
 */
export function stripJsonc(src: string): string {
  let out = "";
  // One leading byte-order mark (Notepad saves UTF-8 with one) marks the encoding; it is not part of the text.
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (c === '"') {
      out += c;
      i++;
      while (i < src.length) {
        const d = src[i] as string;
        out += d;
        i++;
        if (d === "\\") {
          if (i < src.length) { out += src[i] as string; i++; }
        } else if (d === '"') break;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      // An unterminated block comment is a SYNTAX error, not a comment that happens to
      // reach EOF. Silently accepting it would strip the remainder of the file and can
      // yield parseable JSON, which is exactly the fail-open §9.2 forbids.
      if (i >= src.length) throw new Error("unterminated block comment");
      i += 2;
      // A comment separates tokens, as whitespace does: `tr/*x*/ue` stays two tokens, which JSON refuses, never `true`.
      out += " ";
      continue;
    }
    if (c === "}" || c === "]") {
      let j = out.length;
      // Only JSON's own whitespace: `\s` would also pass over a byte-order mark or other Unicode space inside the file.
      while (j > 0 && /[ \t\n\r]/.test(out[j - 1] as string)) j--;
      if (j > 0 && out[j - 1] === ",") out = out.slice(0, j - 1);
    }
    out += c;
    i++;
  }
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

interface LeafSpec { min?: number; max?: number; bool?: true }

const SPEC: Record<string, Record<string, LeafSpec>> = {
  notice: { enabled: { bool: true }, maxItems: { min: 1 }, maxSubjectChars: { min: 1 } },
  // A cap of 0 would refuse every post; the body's upper bound is what one command line can carry.
  message: { maxBodyChars: { min: 1, max: 8000 }, maxSubjectChars: { min: 1 } },
  archive: { enabled: { bool: true }, minDormantDays: { min: 1 } },
  queue: { idleRelease: { bool: true } },
};

/**
 * Validate and recursively merge a parsed config object over the computed defaults.
 * Any type or range violation invalidates the WHOLE file rather than partially
 * applying it (§9.2). Unknown keys at any depth warn with their dotted path.
 */
export function mergeConfig(parsed: unknown, warn: (m: string) => void): LoadedConfig {
  if (!isPlainObject(parsed)) throw fail("VALIDATION", "isc.jsonc must contain a JSON object");
  const values: ConfigValues = {
    notice: { ...DEFAULT_VALUES.notice },
    message: { ...DEFAULT_VALUES.message },
    archive: { ...DEFAULT_VALUES.archive },
    queue: { ...DEFAULT_VALUES.queue },
  };

  let explicitRoot: string | null = null;
  // Only the file's own keys, looked up only among declared settings: a name every object inherits (`constructor`,
  // `toString`, `__proto__`) is an unknown key like any other, warned about and ignored, never mistaken for a setting.
  const declared = <T>(table: Record<string, T>, name: string): T | undefined => Object.hasOwn(table, name) ? table[name] : undefined;
  if (Object.hasOwn(parsed, "root")) {
    const r = parsed.root;
    if (typeof r !== "string" || r.length === 0) throw fail("VALIDATION", `config 'root' must be a nonempty string naming ${FULL_PATH}`, { key: "root" });
    if (!fullyQualified(r)) {
      throw fail("VALIDATION", fullPathRefusal("config 'root'", r), { key: "root" });
    }
    explicitRoot = resolve(r);
  }

  for (const key of Object.keys(parsed)) {
    if (key === "root") continue;
    // The coordination console's own settings: read only by ISC's window part (src/tui), outside this file's schema.
    if (key === "console") continue;
    const group = declared(SPEC, key);
    if (!group) { warn(`isc: ignoring unknown configuration key '${key}'`); continue; }
    const supplied = parsed[key];
    if (!isPlainObject(supplied)) throw fail("VALIDATION", `config '${key}' must be an object`, { key });
    for (const leaf of Object.keys(supplied)) {
      const rule = declared(group, leaf);
      if (!rule) { warn(`isc: ignoring unknown configuration key '${key}.${leaf}'`); continue; }
      const v = supplied[leaf];
      const dotted = `${key}.${leaf}`;
      if (rule.bool) {
        if (typeof v !== "boolean") throw fail("VALIDATION", `config '${dotted}' must be a boolean`, { key: dotted });
      } else {
        if (!isSafeInt(v)) throw fail("VALIDATION", `config '${dotted}' must be a safe integer`, { key: dotted });
        if (rule.min !== undefined && v < rule.min) {
          throw fail("VALIDATION", `config '${dotted}' must be at least ${rule.min}`, { key: dotted, value: v });
        }
        if (rule.max !== undefined && v > rule.max) {
          throw fail("VALIDATION", `config '${dotted}' must be at most ${rule.max}`, { key: dotted, value: v });
        }
      }
      (values as unknown as Record<string, Record<string, unknown>>)[key]![leaf] = v;
    }
  }
  return { values, explicitRoot, present: true };
}

/** Strict UTF-8: a byte sequence that is not UTF-8 refuses the file rather than become U+FFFD in, say, a root path. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Load `isc.jsonc`. An absent file yields computed defaults; the CLI never creates it (§9). */
export async function loadConfig(warn: (m: string) => void, path = configPath()): Promise<LoadedConfig> {
  let text: string;
  try {
    text = UTF8.decode(await readFile(path));
  } catch (err) {
    if (err instanceof TypeError) throw fail("VALIDATION", `isc.jsonc is not valid UTF-8: ${path}; save it as UTF-8`, { path });
    // ONLY absence means "use computed defaults". A permission error, a directory in
    // the config's place, or any other I/O failure is a real configuration failure and
    // must fail closed rather than silently becoming defaults (§9.2). So is a file that
    // cannot be reached: a dangling link at its name, or above it, is not "no settings".
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw fail("VALIDATION", `isc.jsonc could not be read: ${(err as Error).message}`, { path });
    }
    let there: boolean;
    try { there = await entryAt(path); }
    catch (e) { throw fail("VALIDATION", `isc.jsonc could not be read: ${(e as Error).message}`, { path }); }
    if (there) throw fail("VALIDATION", `isc.jsonc could not be read: ${path} is a link to a file that cannot be found`, { path });
    return { values: { notice: { ...DEFAULT_VALUES.notice }, message: { ...DEFAULT_VALUES.message }, archive: { ...DEFAULT_VALUES.archive }, queue: { ...DEFAULT_VALUES.queue } }, explicitRoot: null, present: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(text));
  } catch (err) {
    throw fail("VALIDATION", `isc.jsonc is not valid JSONC: ${(err as Error).message}`, { path });
  }
  return mergeConfig(parsed, warn);
}

/** The file the PLUGIN creates when none exists (§9). `root` is written resolved and absolute. */
export function renderConfigFile(root: string): string {
  const d = DEFAULT_VALUES;
  return `{
  // Absolute centralized ISC root; edit this value to relocate storage
  "root": ${JSON.stringify(root)},

  // Notices of a session's unread messages and machine-queue updates, stored through the host
  "notice": { "enabled": ${d.notice.enabled}, "maxItems": ${d.notice.maxItems}, "maxSubjectChars": ${d.notice.maxSubjectChars} },

  // Caps on what callers type, in code points: body 1..8000, subject family at least 1
  "message": { "maxBodyChars": ${d.message.maxBodyChars}, "maxSubjectChars": ${d.message.maxSubjectChars} },

  // Archive jobs only after structural completion plus dormancy
  "archive": { "enabled": ${d.archive.enabled}, "minDormantDays": ${d.archive.minDormantDays} },

  // Idle releases stay off until all queue writers are upgraded and activation is authorized
  "queue": { "idleRelease": false }
}
`;
}
