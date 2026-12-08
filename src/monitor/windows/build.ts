import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fullyQualified } from "../../core/service-location.js";
import { isPositivelyDead } from "../../core/store.js";
import { child } from "../child.js";

const recipe = ["/noconfig", "/nologo", "/target:exe", "/platform:x64", "/optimize+", "/reference:System.dll", "/reference:System.Core.dll"];
const source = fileURLToPath(new URL("./helper.cs", import.meta.url));
const exe = /^helper-[a-f0-9]{16}\.exe$/;
const tmp = /^helper-[a-f0-9]{16}\.([1-9]\d*)-[a-f0-9]{16}\.tmp$/;
export const helperKey = (src: Buffer, compiler: string, binary: Buffer) =>
  createHash("sha256").update(JSON.stringify([compiler, recipe])).update("\0")
    .update(createHash("sha256").update(src).digest()).update(createHash("sha256").update(binary).digest()).digest("hex").slice(0, 16);

/** A nonempty partial PE is still a failed build. Check its bounded header and all file-backed sections. */
export async function completeHelper(path: string): Promise<boolean> {
  const entry = await lstat(path).catch(() => undefined);
  if (!entry?.isFile() || entry.size < 64) return false;
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(64);
    if ((await file.read(head, 0, head.length, 0)).bytesRead !== 64 || head.readUInt16LE(0) !== 0x5a4d) return false;
    const pe = head.readUInt32LE(60), hdr = Buffer.alloc(24);
    if (pe < 64 || pe + hdr.length > entry.size ||
        (await file.read(hdr, 0, hdr.length, pe)).bytesRead !== hdr.length ||
        hdr.readUInt32LE(0) !== 0x4550 || hdr.readUInt16LE(4) !== 0x8664) return false;
    const sections = hdr.readUInt16LE(6), optional = hdr.readUInt16LE(20);
    const start = pe + hdr.length + optional;
    if (!sections || sections > 96 || optional < 112 || start + sections * 40 > entry.size) return false;
    const table = Buffer.alloc(sections * 40);
    if ((await file.read(table, 0, table.length, start)).bytesRead !== table.length) return false;
    for (let i = 0; i < table.length; i += 40) {
      const size = table.readUInt32LE(i + 16), offset = table.readUInt32LE(i + 20);
      if (size && (offset < start + table.length || offset + size > entry.size)) return false;
    }
    return true;
  } finally { await file.close(); }
}

const discard = (path: string) => unlink(path).catch(() => {});
const compile = (compiler: string, temporary: string, input: string, cwd: string) =>
  child(compiler, [...recipe, `/out:${temporary}`, input], { cwd }).exited;

export async function windowsHelper(cache: string, dependencies: {
  compiler?: string; source?: string; compile?: typeof compile;
} = {}): Promise<string> {
  const windows = process.env.WINDIR;
  const compiler = dependencies.compiler ?? (windows && fullyQualified(windows, "win32")
    ? join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe") : "");
  const input = dependencies.source ?? source;
  // This key covers recipe, source and exact compiler bytes; framework assemblies bind at runtime.
  const binary = compiler ? await readFile(compiler).catch(() => undefined) : undefined;
  if (!binary) throw new Error("compiler absent");
  const key = helperKey(await readFile(input), compiler, binary), final = join(cache, `helper-${key}.exe`);
  if (await completeHelper(final)) return final;
  await mkdir(cache, { recursive: true });
  for (const name of await readdir(cache)) {
    const match = tmp.exec(name);
    if (match && isPositivelyDead(Number(match[1]))) await discard(join(cache, name));
  }
  const temporary = join(cache, `helper-${key}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  try {
    if (await (dependencies.compile ?? compile)(compiler, temporary, input, cache) !== 0 ||
        !(await completeHelper(temporary))) throw new Error("compile failed");
    // Atomic no-clobber publication. A concurrent winner's bytes cannot be replaced by this build.
    try { await link(temporary, final); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    if (!(await completeHelper(final))) throw new Error("invalid cached helper");
    return final;
  } finally { await discard(temporary); }
}

/** Only after this generation's helper is running. Windows refuses deletion of a running image. */
export async function discardOldHelpers(current: string): Promise<void> {
  const cache = dirname(current);
  for (const name of await readdir(cache)) {
    const path = join(cache, name);
    if (path !== current && exe.test(name)) await discard(path);
  }
}
