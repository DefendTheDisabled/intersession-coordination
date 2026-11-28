/**
 * Protocol-markdown front matter and cooperative editing claims.
 *
 * This block is file-local edit metadata, NOT a projection of event state (§2.4): it
 * affects no derived value, notice, or archive eligibility. It arbitrates concurrent
 * access; the separate `PLAN` message announces intent to cross an ownership
 * boundary. They are not substitutes and neither is a lock.
 *
 * D-3 RESOLUTION — the fsync boundary, which the SPEC leaves to the implementer.
 * §5.3 requires temp-file fsync before rename but is silent on the parent directory,
 * and does not define whether "crash" includes power loss. What is guaranteed here:
 *   • PROCESS DEATH, every platform: the target is always either the intact original
 *     or the complete replacement. `rename` is atomic with respect to concurrent
 *     readers, so no reader can observe a truncated file. This is what AC34's three
 *     injected-failure points establish.
 *   • POWER LOSS / filesystem failure, POSIX: additionally guaranteed, because the
 *     parent directory is fsynced after the rename — on POSIX a rename is not durable
 *     without it.
 *   • POWER LOSS, Windows: NOT guaranteed. Neither Node nor Bun exposes a portable
 *     directory-fsync primitive on Windows (a directory cannot be opened for sync),
 *     so the directory entry's durability is left to NTFS. The parent-fsync attempt
 *     below is therefore best-effort and its failure is deliberately non-fatal.
 * No test here covers power loss; that needs a filesystem or power-loss harness.
 */
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fail, IscError } from "./errors.js";
import { isValidTs, isValidUuid } from "./model.js";
import { FILE_MODE, POSIX } from "./modes.js";

/** ISC-reserved temporaries: front-matter replacements (§5.3) and lock-break claims (§7.1). */
export const RESERVED_TMP = /^\..*\.isc-tmp-/;

export type BlockParse =
  | { kind: "absent" }
  /** A leading `---` fence carrying no ISC keys — unrelated front matter, never reinterpreted. */
  | { kind: "foreign" }
  /** A leading fence carrying ISC keys but not conforming to either exact form. */
  | { kind: "malformed" }
  /** A file ISC cannot read as UTF-8 at all (UTF-16, or NUL bytes), so whether it holds a claim cannot be told. */
  | { kind: "encoding" }
  | ({ kind: "available"; updated: string } & Span)
  | ({ kind: "editing"; editor: string; reason: string; since: string; updated: string } & Span);

/**
 * Where the block lies, in BYTES of the original file: from after a leading UTF-8 BOM, if any, to just after the
 * closing fence's line ending. `eol` is the block's own line ending: a plan saved by a Windows editor has CRLF.
 */
export interface Span { spanStart: number; spanEnd: number; eol: "\n" | "\r\n" }

/** The refusal for a protocol file ISC cannot read as UTF-8. */
export const unsupportedEncoding = (rel: string) =>
  fail("VALIDATION", `unsupported encoding: save ${rel} as UTF-8 (it is UTF-16 or holds NUL bytes, so whether it is claimed cannot be told)`, { file: rel });

/** Every quoted placeholder is exactly `JSON.stringify(value)`, which is also a YAML double-quoted scalar. */
const q = (v: string): string => JSON.stringify(v);

export const renderAvailable = (updated: string): string =>
  `---\nisc-status: available\nisc-updated: ${q(updated)}\n---\n`;

export const renderEditing = (editor: string, reason: string, since: string, updated: string): string =>
  `---\nisc-status: editing\nisc-editor: ${q(editor)}\nisc-reason: ${q(reason)}\n` +
  `isc-since: ${q(since)}\nisc-updated: ${q(updated)}\n---\n`;

/** Decode a quoted scalar with `JSON.parse` rather than YAML type coercion (§5.3). */
function decode(line: string, key: string): string | null {
  const prefix = `${key}: `;
  if (!line.startsWith(prefix)) return null;
  try {
    const v = JSON.parse(line.slice(prefix.length)) as unknown;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
/** Strict UTF-8 for the block: a header that is not UTF-8 is never decoded into something else and accepted. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Parse the byte-zero block. Operates on a Buffer because the replaceable span must be
 * in BYTES: `isc-reason` may hold non-ASCII, and a UTF-16 index would corrupt the
 * remainder the SPEC requires to stay byte-identical.
 *
 * The block may follow a UTF-8 BOM and may use CRLF throughout, as a plan saved by a
 * Windows editor does; either is the same block, so a claim saved that way still counts.
 * Mixed line endings, or header bytes that are not UTF-8, make a block with ISC keys
 * malformed rather than absent. A file saved as UTF-16 (byte-order mark FF FE or FE FF,
 * as some Windows editors offer) or holding NUL bytes is not read at all: its claim, if
 * it has one, would not be seen, so it is an unsupported encoding.
 */
export function parseBlock(buf: Buffer): BlockParse {
  const utf16 = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
  if (utf16 || buf.includes(0)) return { kind: "encoding" };
  const spanStart = buf.subarray(0, 3).equals(BOM) ? 3 : 0;
  const eol = buf.subarray(spanStart, spanStart + 5).toString("latin1") === "---\r\n" ? "\r\n"
    : buf.subarray(spanStart, spanStart + 4).toString("latin1") === "---\n" ? "\n" : null;
  if (eol === null) return { kind: "absent" };
  const keys = hasIscKeys(buf.toString("latin1")); // ISC's keys are ASCII, so this needs no decoding

  const fence = Buffer.from(`${eol}---${eol}`, "latin1");
  const close = buf.indexOf(fence, spanStart + 3);
  if (close < 0) return keys ? { kind: "malformed" } : { kind: "foreign" };

  let body: string;
  try {
    body = UTF8.decode(buf.subarray(spanStart + 3 + eol.length, close + eol.length));
  } catch {
    return keys ? { kind: "malformed" } : { kind: "foreign" };
  }
  const lines = body.split(eol).slice(0, -1);
  // The span ends after the line ending immediately following the closing fence.
  const span: Span = { spanStart, spanEnd: close + fence.length, eol };
  const bad = (): BlockParse => (hasIscKeys(body) ? { kind: "malformed" } : { kind: "foreign" });
  if (lines.some((l) => /[\r\n]/.test(l))) return bad(); // a line ending of the other kind inside the block

  if (lines[0] === "isc-status: available") {
    if (lines.length !== 2) return bad();
    const updated = decode(lines[1] as string, "isc-updated");
    if (updated === null || !isValidTs(updated)) return { kind: "malformed" };
    return { kind: "available", updated, ...span };
  }
  if (lines[0] === "isc-status: editing") {
    if (lines.length !== 5) return bad();
    const editor = decode(lines[1] as string, "isc-editor");
    const reason = decode(lines[2] as string, "isc-reason");
    const since = decode(lines[3] as string, "isc-since");
    const updated = decode(lines[4] as string, "isc-updated");
    if (editor === null || reason === null || since === null || updated === null) return { kind: "malformed" };
    // §5.3: the reason is one nonempty line and literal newlines remain prohibited.
    // `JSON.parse` happily DECODES an escaped \n from a single physical YAML line, so
    // the constraint must be checked on the decoded value, not the source line.
    if (reason.length === 0 || /[\r\n\u2028\u2029]/.test(reason)) return { kind: "malformed" };
    if (!isValidUuid(editor) || !isValidTs(since) || !isValidTs(updated)) return { kind: "malformed" };
    return { kind: "editing", editor, reason, since, updated, ...span };
  }
  return bad();
}

const hasIscKeys = (s: string): boolean => /(^|\n)isc-[a-z]+:/.test(s);

/**
 * Crash-safe block transition (§5.3). Constructs the complete replacement, writes it
 * to an exclusively created sibling temporary, fsyncs, closes, then atomically
 * renames over the target. The temporary is a sibling so the rename stays on one
 * filesystem. See the D-3 note above for exactly which failure classes this covers.
 */
export async function replaceSpan(target: string, block: string, spanEnd: number, prior: Buffer, at: { spanStart: number; eol: string } = { spanStart: 0, eol: "\n" }): Promise<void> {
  // A BOM before the block, and the block's own line ending, are kept; everything after the block is unchanged.
  const bytes = Buffer.concat([prior.subarray(0, at.spanStart), Buffer.from(block.replaceAll("\n", at.eol), "utf8"), prior.subarray(spanEnd)]);
  const dir = dirname(target);
  const tmp = join(dir, `.${basename(target)}.isc-tmp-${process.pid}-${randomBytes(5).toString("hex")}`);

  // The replacement keeps the target's permission bits: a new file would otherwise take the umask's,
  // widening a private plan. Without them nothing is written: a guessed mode could widen the plan, and a
  // plan removed meanwhile would be created again.
  let mode: number;
  try {
    mode = (await stat(target)).mode & 0o777;
  } catch (err) {
    throw fail("INTERNAL", `could not read the mode of ${target}, so a replacement could not keep it; nothing was changed: ${(err as Error).message}`);
  }
  let fh;
  try {
    fh = await open(tmp, "wx", FILE_MODE);
  } catch (err) {
    throw fail("INTERNAL", `could not create front-matter temporary ${tmp}: ${(err as Error).message}`);
  }
  try {
    let off = 0;
    while (off < bytes.length) {
      const { bytesWritten } = await fh.write(bytes, off, bytes.length - off);
      if (bytesWritten <= 0) throw new Error("write made no progress");
      off += bytesWritten;
    }
    // The temporary stays private while it is written; the target's own bits apply once it is complete.
    if (POSIX) await fh.chmod(mode);
    await fh.sync();
    await fh.close();
  } catch (err) {
    await fh.close().catch(() => {});
    const cleaned = await rm(tmp, { force: true }).then(() => true).catch(() => false);
    throw fail(
      "INTERNAL",
      `front-matter write failed: ${(err as Error).message}${cleaned ? "" : `; temporary retained at ${tmp}`}`,
      cleaned ? undefined : { temporary: tmp },
    );
  }

  try {
    await rename(tmp, target);
  } catch (err) {
    const cleaned = await rm(tmp, { force: true }).then(() => true).catch(() => false);
    throw fail(
      "INTERNAL",
      `front-matter rename failed: ${(err as Error).message}${cleaned ? "" : `; temporary retained at ${tmp}`}`,
      cleaned ? undefined : { temporary: tmp },
    );
  }
  await fsyncDir(dir);
}

/** Best-effort parent-directory fsync; unsupported on Windows. See the D-3 note. */
async function fsyncDir(dir: string): Promise<void> {
  try {
    const dh = await open(dir, "r");
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch {
    /* Windows exposes no directory-fsync primitive; POSIX failures are equally non-fatal here. */
  }
}

export interface ProtocolFile {
  abs: string;
  /** Eliminates `.` and `..`, uses `/` on every platform, preserves on-disk code points and case (§6.3.14). */
  rel: string;
}

/**
 * The shared eligible protocol-file predicate (§5.3), used identically by `edit`,
 * `edit-done` and `close`'s claim scan: a strict descendant of the live job, a
 * nonsymlink regular file whose basename ends in `.md`, with no `.git` path component
 * and no basename in the reserved temporary family.
 */
export async function resolveProtocolFile(jobDir: string, input: string): Promise<ProtocolFile> {
  const abs = isAbsolute(input) ? resolve(input) : resolve(jobDir, input);

  // `events.jsonl` is checked FIRST and gets its own message (§6.3.14).
  if (basename(abs).toLowerCase() === "events.jsonl") {
    throw fail("VALIDATION", "events.jsonl is append-only; change it through 'isc write'", { file: abs });
  }

  let real: string;
  let jobReal: string;
  try {
    if ((await lstat(abs)).isSymbolicLink()) throw fail("VALIDATION", `edit target is a symbolic link: ${abs}`, { file: abs });
  } catch (err) {
    if (err instanceof IscError) throw err;
    throw fail("NOT_FOUND", `edit target does not exist: ${abs}`, { file: abs });
  }
  try {
    real = realpathSync.native(abs);
    jobReal = realpathSync.native(jobDir);
  } catch (err) {
    throw fail("NOT_FOUND", `edit target could not be resolved: ${(err as Error).message}`, { file: abs });
  }

  const rel = relative(jobReal, real);
  const parts = rel.split(sep);
  // Escape is tested on the first PATH SEGMENT, not a string prefix: `..notes.md` is a
  // perfectly ordinary file name and a valid strict descendant.
  if (rel.length === 0 || isAbsolute(rel) || parts[0] === "..") {
    throw fail("VALIDATION", `edit target is outside the job directory: ${real}`, { file: real });
  }
  if (parts.includes(".git")) throw fail("VALIDATION", `edit target is inside .git: ${real}`, { file: real });
  const base = parts[parts.length - 1] as string;
  if (RESERVED_TMP.test(base)) {
    throw fail("VALIDATION", `edit target uses the ISC-reserved temporary name pattern: ${real}`, { file: real });
  }
  if (!base.toLowerCase().endsWith(".md")) {
    throw fail("VALIDATION", `edit target is not a markdown file: ${real}`, { file: real });
  }
  if (!(await stat(real)).isFile()) throw fail("VALIDATION", `edit target is not a regular file: ${real}`, { file: real });

  return { abs: real, rel: parts.join("/") };
}

/** True when a path is an eligible protocol file, for the recursive `close` scan. */
export function isEligibleName(relParts: string[]): boolean {
  if (relParts.includes(".git")) return false;
  const base = relParts[relParts.length - 1] as string;
  return base.toLowerCase().endsWith(".md") && !RESERVED_TMP.test(base);
}
