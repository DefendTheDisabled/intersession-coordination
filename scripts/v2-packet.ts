/**
 * Committed v2 source packet — SPEC-ISC §13.1 (CP-int-002 C-7, as amended by phase 2, A).
 *
 *   bun run scripts/v2-packet.ts           write packet/v2 from the clean HEAD commit (a no-op when already current: no findings, no notes)
 *   bun run scripts/v2-packet.ts --check   verify packet/v2 and write nothing
 *
 * packet/v2 is exactly server.ts (the re-export v2 resolves a plugin DIRECTORY through), src/** and MANIFEST:
 * HEAD's src blobs byte for byte, LF only, no package.json (production imports are built-ins only). It is committed
 * in a SEPARATE commit after the source commit its MANIFEST names, so HEAD may later hold packet- or test-only
 * commits. The check therefore compares src tree identity with HEAD and never demands `source-commit == HEAD`.
 *
 * MANIFEST is LF text: `isc-v2-packet-manifest 1`, `source-commit <40 hex>`, `fields: sha256 size git-blob path`,
 * then one row `<sha256> <bytes> <Git blob id> <path>` per file, ascending by path. It does not list itself.
 *
 * Safety. Output is confined to packet/v2. A regeneration overwrites the files HEAD defines and deletes only files
 * the previous MANIFEST listed; anything else there (an extra file, a link, a malformed MANIFEST) refuses the run
 * with nothing changed. Bytes are never normalized: a CR in a source blob refuses rather than being rewritten.
 * MANIFEST is written last: a run interrupted before it finishes leaves the previous packet untouched or one that fails
 * --check (any changed, added or deleted file then disagrees with the old MANIFEST), never a MANIFEST vouching for missing bytes.
 *
 * Build refuses a dirty tree outside packet/v2. The read-only check compares with
 * HEAD, not uncommitted source; generated host receipts need not be committed to check it.
 * Exit status: 0 ok, 1 refused or failed, 2 usage.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PACKET = "packet/v2";
const DIR = join(ROOT, "packet", "v2");
const ENTRY = 'export { default } from "./src/v2/plugin-entry.ts";\n';
const HEADER = "isc-v2-packet-manifest 1";
const FIELDS = "fields: sha256 size git-blob path";
/** One path segment: no leading or trailing dot, so no `.`/`..`, and nothing Windows rewrites. */
const SEGMENT = /^[A-Za-z0-9_@+-](?:[A-Za-z0-9._@+-]*[A-Za-z0-9_@+-])?$/;

interface Row { path: string; sha256: string; size: number; blob: string }
interface Head { commit: string; src: Map<string, string>; committed: Map<string, string>; problems: string[] }

/** A refused run or failed check: a title plus `kind: subject - detail` lines. */
class Refusal extends Error {
  constructor(title: string, readonly lines: string[]) { super(title); }
}

const asc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const blobId = (b: Uint8Array): string => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const safe = (p: string): boolean => p.split("/").every((s) => SEGMENT.test(s));
const onDisk = (p: string): string => join(DIR, ...p.split("/"));
const parent = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const errno = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "";
const render = (commit: string, rows: Row[]): string =>
  `${HEADER}\nsource-commit ${commit}\n${FIELDS}\n${rows.map((r) => `${r.sha256} ${r.size} ${r.blob} ${r.path}\n`).join("")}`;

async function git(args: string[], input?: string): Promise<Buffer> {
  const child = Bun.spawn(["git", "-C", ROOT, "--no-optional-locks", ...args], {
    stdin: input === undefined ? undefined : Buffer.from(input), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err.trim()}`);
  return Buffer.from(out);
}

/** HEAD's commit, its regular src blobs, and the packet/v2 blobs it already commits (state only). */
async function readHead(): Promise<Head> {
  const [rev, listing] = await Promise.all([
    git(["rev-parse", "--show-prefix", "--verify", "HEAD^{commit}"]),
    git(["ls-tree", "-r", "-z", "HEAD", "--", "src", PACKET]),
  ]);
  const [prefix, commit] = rev.toString().split("\n");
  if (prefix || !commit || commit.length !== 40) throw new Error("scripts/v2-packet.ts must sit at the root of a SHA-1 Git repository that has a commit");
  const src = new Map<string, string>();
  const committed = new Map<string, string>();
  const problems: string[] = [];
  for (const rec of listing.toString().split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(" ") as [string, string, string];
    const path = rec.slice(tab + 1);
    if (path.startsWith(`${PACKET}/`)) { if (type === "blob") committed.set(path.slice(PACKET.length + 1), oid); }
    else if (!path.startsWith("src/") || !safe(path)) problems.push(`structure: ${path} - name not allowed in a packet`);
    else if (type !== "blob" || (mode !== "100644" && mode !== "100755")) problems.push(`structure: ${path} - HEAD stores a ${type} (mode ${mode}), not a regular file`);
    else src.set(path, oid);
  }
  if (!src.size && !problems.length) problems.push("structure: src - HEAD tracks no files there");
  return { commit, src, committed, problems };
}

/** Changed or untracked paths anywhere EXCEPT inside the owned packet/v2 (generated output is not dirty source). */
async function dirtyOutsidePacket(): Promise<string[]> {
  const parts = (await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toString().split("\0");
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i] ?? "";
    if (!rec) continue;
    paths.push(rec.slice(3));
    if (/[RC]/.test(rec.slice(0, 2))) paths.push(parts[++i] ?? ""); // a rename or copy record carries its origin next
  }
  return paths.filter((p) => p && p !== PACKET && !p.startsWith(`${PACKET}/`));
}

/** Regular files under packet/v2 (packet-relative, sorted), or null when it is absent. Links and specials are reported, never followed. */
async function inventory(problems: string[]): Promise<string[] | null> {
  for (const [dir, label] of [[join(ROOT, "packet"), "packet"], [DIR, PACKET]] as const) {
    const st = await lstat(dir).catch((e: unknown) => { if (errno(e) === "ENOENT") return null; throw e; });
    if (!st) return null;
    if (!st.isDirectory()) { problems.push(`structure: ${label} - a link or file, not a real directory`); return []; }
  }
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const name of await readdir(rel ? onDisk(rel) : DIR)) {
      const path = rel ? `${rel}/${name}` : name;
      const st = await lstat(onDisk(path));
      if (st.isDirectory()) await walk(path);
      else if (st.isFile()) files.push(path);
      else problems.push(`structure: ${path} - a link or special file, not a regular file`);
    }
  };
  await walk("");
  return files.sort(asc);
}

function parseManifest(text: string): { commit: string; rows: Row[] } {
  if (text.includes("\r")) throw new Error("contains CR; MANIFEST is LF-only");
  if (!text.endsWith("\n")) throw new Error("does not end with a newline");
  const lines = text.slice(0, -1).split("\n");
  const commit = /^source-commit ([0-9a-f]{40})$/.exec(lines[1] ?? "")?.[1];
  if (lines[0] !== HEADER || !commit || lines[2] !== FIELDS) throw new Error(`header is not "${HEADER}" / "source-commit <40 hex>" / "${FIELDS}"`);
  const rows: Row[] = [];
  for (const line of lines.slice(3)) {
    const m = /^([0-9a-f]{64}) (0|[1-9][0-9]{0,14}) ([0-9a-f]{40}) (\S+)$/.exec(line);
    const path = m?.[4];
    if (!m || !path || !(path === "server.ts" || path.startsWith("src/")) || !safe(path)) throw new Error(`malformed row ${JSON.stringify(line.slice(0, 100))}`);
    if (rows.length && asc(rows[rows.length - 1]!.path, path) >= 0) throw new Error(`rows are not strictly ascending at ${path}`);
    rows.push({ path, sha256: m[1]!, size: Number(m[2]), blob: m[3]! });
  }
  if (!rows.length) throw new Error("lists no files");
  return { commit, rows };
}

/** Object ids for rev expressions, null where Git cannot resolve one. */
async function resolveObjects(names: string[]): Promise<(string | null)[]> {
  const lines = (await git(["cat-file", "--batch-check"], `${names.join("\n")}\n`)).toString().split("\n");
  return names.map((_, i) => { const f = (lines[i] ?? "").split(" "); return f.length >= 3 && f[1] !== "missing" ? f[0]! : null; });
}

/** `* -text` is the only thing keeping Git (whose system autocrlf may be true) from rewriting committed packet bytes. */
async function attrFindings(paths: string[]): Promise<string[]> {
  const f = (await git(["check-attr", "-z", "--stdin", "text"], paths.map((p) => `${PACKET}/${p}\0`).join(""))).toString().split("\0");
  const bad: string[] = [];
  for (let i = 0; i + 2 < f.length; i += 3) if (f[i + 2] !== "unset") bad.push(`${f[i]}=${f[i + 2]}`);
  return bad.length ? [`attr: ${PACKET} - Git's text attribute must be unset (.gitattributes "* -text") or Git may rewrite line endings; ${bad.length} path(s) differ, first ${bad[0]}`] : [];
}

interface Verdict { findings: string[]; files: number; committed: boolean; source?: string }

/** Everything --check asserts: structure, HEAD blob parity, MANIFEST agreement, provenance, LF, attributes. */
async function verify(head: Head): Promise<Verdict> {
  const out = [...head.problems];
  const want = new Map(head.src);
  want.set("server.ts", blobId(Buffer.from(ENTRY)));
  const disk = await inventory(out);
  if (disk === null) return { findings: [...out, `structure: ${PACKET} - directory is absent`], files: 0, committed: false };

  const have = new Map<string, Row>();
  const crlf: string[] = [];
  let manifestText: string | undefined;
  for (const p of disk) {
    const bytes = await readFile(onDisk(p));
    have.set(p, { path: p, sha256: sha256(bytes), size: bytes.length, blob: blobId(bytes) });
    if (bytes.includes(13)) crlf.push(p);
    if (p === "MANIFEST") manifestText = bytes.toString("utf8");
  }
  // Parity with HEAD: independent of what MANIFEST claims.
  for (const p of [...want.keys()].sort(asc)) {
    const h = have.get(p);
    if (!h) out.push(`missing: ${p}`);
    else if (h.blob !== want.get(p)) out.push(`blob: ${p} - packet ${h.blob.slice(0, 12)} != ${p === "server.ts" ? "generated entry" : "HEAD"} ${want.get(p)!.slice(0, 12)}`);
  }
  for (const p of [...have.keys()].sort(asc)) if (p !== "MANIFEST" && !want.has(p)) out.push(`extra: ${p}`);

  // MANIFEST agreement with the packet itself, and provenance of its source commit.
  let manifest: { commit: string; rows: Row[] } | undefined;
  if (manifestText === undefined) out.push("manifest: MANIFEST - missing");
  else {
    try { manifest = parseManifest(manifestText); } catch (e) { out.push(`manifest: MANIFEST - ${(e as Error).message}`); }
  }
  if (manifest) {
    const listed = new Map(manifest.rows.map((r) => [r.path, r] as const));
    const paths = new Set([...listed.keys(), ...[...have.keys()].filter((p) => p !== "MANIFEST")]);
    for (const p of [...paths].sort(asc)) {
      const r = listed.get(p);
      const h = have.get(p);
      if (!h) out.push(`manifest: ${p} - listed but absent from the packet`);
      else if (!r) out.push(`manifest: ${p} - present but not listed`);
      else {
        const differ = (["sha256", "size", "blob"] as const).filter((k) => r[k] !== h[k]);
        if (differ.length) out.push(`manifest: ${p} - ${differ.join(", ")} differ from the packet file`);
      }
    }
  }
  // Two independent Git questions, asked together: where the MANIFEST says the packet came from, and the attributes.
  const [provenance, attr] = await Promise.all([
    manifest && manifest.commit !== head.commit ? resolveObjects([`${manifest.commit}^{commit}`, `${manifest.commit}:src`, "HEAD:src"]) : null,
    attrFindings([...new Set([...have.keys(), ...want.keys()])].sort(asc)),
  ]);
  // Both bytes and provenance must be established. Rewritten history needs a
  // regenerated packet, not a successful check carrying an unverifiable header.
  if (manifest && provenance) {
    const [made, theirs, ours] = provenance;
    if (!made) out.push(`source: ${manifest.commit} - source commit is not in this repository; regenerate to re-pin provenance`);
    else if (theirs !== ours) out.push(`source: ${manifest.commit} - its src tree differs from HEAD's, so the packet is stale; regenerate it`);
  }
  for (const p of crlf.sort(asc)) out.push(`lf: ${p} - contains CR (0x0D); packets are LF-only and never normalized`);
  out.push(...attr);
  const committed = have.size === head.committed.size && [...have].every(([p, r]) => head.committed.get(p) === r.blob);
  return { findings: out, files: want.size, committed, source: manifest?.commit };
}

/** HEAD's src blobs, read from the object store (never the worktree), each checked against its tree id. */
async function readBlobs(head: Head): Promise<Map<string, Buffer>> {
  const entries = [...head.src].sort(([a], [b]) => asc(a, b));
  const raw = await git(["cat-file", "--batch"], `${entries.map(([, oid]) => oid).join("\n")}\n`);
  const blobs = new Map<string, Buffer>();
  let pos = 0;
  for (const [path, oid] of entries) {
    const nl = raw.indexOf(10, pos);
    const [id, type, size] = raw.subarray(pos, nl).toString("latin1").split(" ");
    if (id !== oid || type !== "blob") throw new Error(`git cat-file answered "${raw.subarray(pos, nl).toString("latin1")}" for ${path} (${oid})`);
    const bytes = Buffer.from(raw.subarray(nl + 1, nl + 1 + Number(size)));
    if (blobId(bytes) !== oid) throw new Error(`blob ${oid} for ${path} failed its identity check`);
    blobs.set(path, bytes);
    pos = nl + 1 + bytes.length + 1;
  }
  return blobs;
}

async function build(): Promise<string> {
  const [head, dirty] = await Promise.all([readHead(), dirtyOutsidePacket()]);
  const stop = [...dirty.map((p) => `dirty: ${p}`), ...head.problems];
  if (stop.length) throw new Refusal("refused; nothing was written", stop);
  const problems: string[] = [];
  const disk = await inventory(problems);
  if (problems.length) throw new Refusal("refused; nothing was changed", problems);
  if (disk) {
    const now = await verify(head);
    if (!now.findings.length) return `isc: packet is already current (${PACKET} matches HEAD's src tree); nothing written`;
  }

  const [blobs, attr] = await Promise.all([readBlobs(head), attrFindings([...head.src.keys(), "server.ts", "MANIFEST"])]);
  const crlf = [...blobs].filter(([, b]) => b.includes(13)).map(([p]) => p);
  if (crlf.length) {
    throw new Refusal("refused; nothing was written", crlf.map((p) => `lf: ${p} - HEAD blob contains CR (0x0D); byte parity and the LF-only packet conflict, so it is neither copied nor normalized`));
  }
  if (attr.length) throw new Refusal("refused; nothing was written", attr);
  const files = new Map<string, Buffer>([["server.ts", Buffer.from(ENTRY)], ...blobs]);

  // Ownership: whatever is on disk must be defined by HEAD now or listed by the previous MANIFEST.
  let previous = new Set<string>();
  if (disk?.includes("MANIFEST")) {
    try { previous = new Set(parseManifest((await readFile(onDisk("MANIFEST"))).toString("utf8")).rows.map((r) => r.path)); }
    catch (e) { throw new Refusal("refused; nothing was changed", [`manifest: MANIFEST - ${(e as Error).message}; restore it from Git or remove ${PACKET} yourself, then rerun`]); }
  }
  const existing = (disk ?? []).filter((p) => p !== "MANIFEST");
  const unowned = existing.filter((p) => !files.has(p) && !previous.has(p));
  if (unowned.length) throw new Refusal("refused; nothing was changed", unowned.map((p) => `unowned: ${p} - neither defined by HEAD nor listed by the previous MANIFEST, so it is not mine to delete; remove it by hand if it is stray, then rerun`));

  const stale = existing.filter((p) => previous.has(p) && !files.has(p)); // deletion is bounded by the old MANIFEST itself
  for (const p of stale) await unlink(onDisk(p));
  for (const emptied of new Set(stale.map(parent))) {
    for (let d = emptied; d; d = parent(d)) {
      try { await rmdir(onDisk(d)); } catch (e) { if (["ENOTEMPTY", "EEXIST", "ENOENT"].includes(errno(e))) break; throw e; }
    }
  }
  const rows: Row[] = [];
  for (const [p, bytes] of [...files].sort(([a], [b]) => asc(a, b))) {
    await mkdir(dirname(onDisk(p)), { recursive: true });
    await Bun.write(onDisk(p), bytes);
    rows.push({ path: p, sha256: sha256(bytes), size: bytes.length, blob: blobId(bytes) });
  }
  await Bun.write(onDisk("MANIFEST"), render(head.commit, rows));
  const after = await verify(head);
  if (after.findings.length) throw new Refusal(`wrote ${PACKET} but it fails its own check`, after.findings);
  return `isc: packet written to ${PACKET} (${rows.length} files + MANIFEST; source ${head.commit}; ${stale.length} stale removed)`;
}

async function checkPacket(): Promise<string> {
  const head = await readHead();
  const v = await verify(head);
  if (v.findings.length) throw new Refusal(`check FAILED (${v.findings.length} finding${v.findings.length === 1 ? "" : "s"})`, v.findings);
  return `isc: packet OK - ${v.files} files + MANIFEST in ${PACKET} match HEAD's src blobs; source=${v.source} head=${head.commit} state=${v.committed ? "committed" : "uncommitted"}`;
}

const args = process.argv.slice(2);
if (args.length > 1 || (args[0] !== undefined && args[0] !== "--check")) {
  console.error("usage: bun run scripts/v2-packet.ts [--check]");
  process.exitCode = 2;
} else {
  try {
    console.log(await (args[0] ? checkPacket() : build()));
  } catch (err) {
    if (err instanceof Refusal) console.error(`isc: packet ${err.message}:\n${err.lines.map((l) => `  ${l}`).join("\n")}`);
    else console.error(`isc: packet failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
