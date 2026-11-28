/**
 * Absence is proven, never assumed: what ISC may create, replace or delete rests on these answers.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryAt, lstatOrAbsent } from "../../src/core/entry.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "isc-entry-")); });
afterEach(async () => {
  await chmod(join(dir, "closed"), 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const LINK = process.platform === "win32" ? "junction" : "dir";
/** What the checks this helper replaced answered: `stat`, any failure taken as "nothing there". */
const oldAnswer = (p: string) => stat(p).then(() => true, () => false);

describe("whether anything is at a path", () => {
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
