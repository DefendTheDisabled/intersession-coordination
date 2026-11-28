/**
 * Absence is proven, never assumed: what ISC may create, replace or delete rests on these answers.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absentSync, entryAt, lstatOrAbsent, realpathOrAbsent } from "../../src/core/entry.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "isc-entry-")); });
afterEach(async () => {
  await chmod(join(dir, "closed"), 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const LINK = process.platform === "win32" ? "junction" : "dir";
/** What the checks this helper replaced answered: `stat`, any failure taken as "nothing there". */
const oldAnswer = (p: string) => stat(p).then(() => true, () => false);

/** A Windows drive letter with no volume behind it: every look there answers "not found", as on a disconnected volume. */
const UNMAPPED = process.platform === "win32" ? "QRSTUVWXYZ".split("").map((l) => `${l}:\\`).find((d) => !existsSync(d)) : undefined;

describe("whether anything is at a path", () => {
  test.if(UNMAPPED !== undefined)("a path on a volume that is not connected is unknown, though every look there says 'not found'; a missing name in a reachable folder is absent", async () => {
    const p = join(UNMAPPED!, "opencode", "isc.jsonc");
    await expect(lstat(UNMAPPED!)).rejects.toMatchObject({ code: "ENOENT" }); // calibration: even the volume's root is "not found"
    expect(await oldAnswer(p)).toBe(false);
    await expect(entryAt(p)).rejects.toThrow("no folder above it could be found");
    await expect(realpathOrAbsent(join(UNMAPPED!, "proj"))).rejects.toThrow("no folder above it could be found");
    expect(await entryAt(join(dir, "free"))).toBe(false);
    expect(await realpathOrAbsent(join(dir, "free"))).toBeNull();
  });

  test("a folder's real path: links followed; null only where nothing is there; a link that leads nowhere is unknown", async () => {
    await mkdir(join(dir, "real"));
    await symlink(join(dir, "real"), join(dir, "linked"), LINK);
    await symlink(join(dir, "gone"), join(dir, "dangling"), LINK);
    expect(await realpathOrAbsent(join(dir, "linked"))).toBe(await realpath(join(dir, "real")));
    expect(await realpathOrAbsent(join(dir, "free"))).toBeNull();
    await expect(realpathOrAbsent(join(dir, "dangling"))).rejects.toThrow("could not be followed to a folder");
    await expect(realpathOrAbsent(join(dir, "dangling", "proj"))).rejects.toThrow("could not tell whether anything is at");
  });

  test("a free name in a real folder is free; a file or folder there is not", async () => {
    await writeFile(join(dir, "file"), "x");
    await mkdir(join(dir, "folder"));
    expect(await entryAt(join(dir, "free"))).toBe(false);
    expect(await entryAt(join(dir, "folder", "free"))).toBe(false);
    expect(await entryAt(join(dir, "file"))).toBe(true);
    expect(await entryAt(join(dir, "folder"))).toBe(true);
    expect(await lstatOrAbsent(join(dir, "free"))).toBeNull();
    expect((await lstatOrAbsent(join(dir, "file")))?.isFile()).toBe(true);
  });

  test("a free name below folders that do not exist yet is free, as long as the nearest existing one is a folder", async () => {
    expect(await entryAt(join(dir, "a", "b", "c"))).toBe(false);
  });

  test("a dangling link or junction occupies its name, where `stat` saw nothing", async () => {
    const link = join(dir, "dangling");
    await symlink(join(dir, "gone"), link, LINK);
    expect(await oldAnswer(link)).toBe(false); // calibration: the old check called it free
    expect(await entryAt(link)).toBe(true);
  });

  test("a name below a link or junction whose target is gone is unknown, not free", async () => {
    const link = join(dir, "dangling");
    await symlink(join(dir, "gone"), link, LINK);
    expect(await oldAnswer(join(link, "job"))).toBe(false);
    await expect(entryAt(join(link, "job"))).rejects.toThrow(/could not tell whether anything is at .*: .*dangling is a link or junction whose target cannot be reached/);
  });

  test("a name below a working link or junction is answered there", async () => {
    await mkdir(join(dir, "target"));
    await writeFile(join(dir, "target", "here"), "x");
    await symlink(join(dir, "target"), join(dir, "linked"), LINK);
    expect(await entryAt(join(dir, "linked", "here"))).toBe(true);
    expect(await entryAt(join(dir, "linked", "free"))).toBe(false);
  });

  test("a name below a regular file is unknown, not free", async () => {
    await writeFile(join(dir, "file"), "x");
    await expect(entryAt(join(dir, "file", "job"))).rejects.toThrow(/could not tell whether anything is at/);
  });

  test.if(process.platform !== "win32" && process.getuid?.() !== 0)("a name in a folder that cannot be searched is unknown, not free", async () => {
    await mkdir(join(dir, "closed"));
    await writeFile(join(dir, "closed", "job"), "x");
    await chmod(join(dir, "closed"), 0o000);
    expect(await oldAnswer(join(dir, "closed", "job"))).toBe(false); // calibration: it is there, and the old check said free
    await expect(entryAt(join(dir, "closed", "job"))).rejects.toThrow(/could not tell whether anything is at/);
  });
});

test("the synchronous answer agrees: absent only where the asynchronous one finds nothing", async () => {
  await writeFile(join(dir, "file"), "x");
  await symlink(join(dir, "gone"), join(dir, "dangling"), LINK);
  for (const [path, absent] of [
    [join(dir, "free"), true], [join(dir, "a", "b"), true], [join(dir, "file"), false], [join(dir, "dangling"), false],
    [join(dir, "dangling", "x"), false], [join(dir, "file", "x"), false],
    ...(UNMAPPED ? [[join(UNMAPPED, "opencode", "isc.jsonc"), false] as const] : []),
  ] as const) {
    expect(absentSync(path)).toBe(absent);
    expect(await entryAt(path).then((there) => !there, () => false)).toBe(absent);
  }
});