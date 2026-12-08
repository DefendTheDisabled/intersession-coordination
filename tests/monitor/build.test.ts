import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isPositivelyDead } from "../../src/core/store.js";
import { child } from "../../src/monitor/child.js";
import { completeHelper, discardOldHelpers, helperKey, windowsHelper } from "../../src/monitor/windows/build.js";
import { stopServices, tempHome } from "../helpers/fake-service.js";

afterEach(stopServices);
/** Only the loader's file-backed structure, not an executable or a stand-in for csc/runtime qualification. */
function image(marker: number) {
  const pe = Buffer.alloc(512, 0);
  pe.writeUInt16LE(0x5a4d, 0); pe.writeUInt32LE(64, 60);
  pe.writeUInt32LE(0x4550, 64); pe.writeUInt16LE(0x8664, 68); pe.writeUInt16LE(1, 70);
  pe.writeUInt16LE(112, 84); pe.writeUInt16LE(0x20b, 88);
  const section = 64 + 24 + 112;
  pe.writeUInt32LE(8, section + 16); pe.writeUInt32LE(504, section + 20);
  pe[511] = marker;
  return pe;
}
async function fixture() {
  const root = await tempHome(), compiler = join(root, "csc.exe"), source = join(root, "helper.cs"), cache = join(root, "cache");
  const tool = Buffer.from("compiler bytes"), program = Buffer.from("source bytes");
  await writeFile(compiler, tool); await writeFile(source, program);
  return { cache, compiler, source, tool, program };
}

test("compatible cache key covers compiler path/bytes, recipe and source; same key never builds again", async () => {
  const f = await fixture();
  let builds = 0;
  const compile = async (bin: string, output: string, input: string, cwd: string) => {
    expect([bin, input, cwd]).toEqual([f.compiler, f.source, f.cache]);
    builds++; await writeFile(output, image(8)); return 0;
  };
  const one = await windowsHelper(f.cache, { ...f, compile });
  expect(basename(one)).toBe(`helper-${helperKey(f.program, f.compiler, f.tool)}.exe`);
  expect(await windowsHelper(f.cache, { ...f, compile })).toBe(one);
  expect(builds).toBe(1);
  await writeFile(f.source, "source bytes updated");
  const two = await windowsHelper(f.cache, { ...f, compile });
  expect(two).not.toBe(one); expect(builds).toBe(2);
  await writeFile(f.compiler, "compiler updater touched this binary");
  const three = await windowsHelper(f.cache, { ...f, compile });
  expect(new Set([one, two, three]).size).toBe(3); expect(builds).toBe(3);
  await discardOldHelpers(three);
  expect(await readdir(f.cache)).toEqual([basename(three)]);
});

test("failed or truncated output cannot occupy the final name; a retry builds a complete current-key file", async () => {
  const f = await fixture(), options = { compiler: f.compiler, source: f.source };
  await expect(windowsHelper(f.cache, { ...options, compiler: f.compiler + ".missing" })).rejects.toThrow("compiler absent");
  await expect(windowsHelper(f.cache, { ...options, compile: async (_, out) => {
    await writeFile(out, image(1)); return 1;
  } })).rejects.toThrow("compile failed");
  await expect(windowsHelper(f.cache, { ...options, compile: async (_, out) => {
    await writeFile(out, image(1).subarray(0, -1)); return 0;
  } })).rejects.toThrow("compile failed");
  expect(await readdir(f.cache)).toEqual([]);
  const final = await windowsHelper(f.cache, { ...options, compile: async (_, out) => {
    await writeFile(out, image(2)); return 0;
  } });
  expect(await completeHelper(final)).toBe(true);
  expect(await readFile(final)).toEqual(image(2));
});

test("a cache miss discards only the temporary whose builder is positively dead", async () => {
  const f = await fixture();
  await mkdir(f.cache);
  const ended = Bun.spawn([process.execPath, "--no-env-file", "-e", ""], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
  });
  expect(await ended.exited).toBe(0);
  expect(isPositivelyDead(ended.pid)).toBe(true);
  expect(isPositivelyDead(process.pid)).toBe(false);
  const name = (pid: number) => `helper-aaaaaaaaaaaaaaaa.${pid}-bbbbbbbbbbbbbbbb.tmp`;
  const live = name(process.pid), dead = name(ended.pid);
  await writeFile(join(f.cache, live), image(6));
  await writeFile(join(f.cache, dead), image(7));
  const final = await windowsHelper(f.cache, { ...f, compile: async (_, output) => {
    await writeFile(output, image(8));
    return 0;
  } });
  expect((await readdir(f.cache)).sort()).toEqual([basename(final), live].sort());
  expect(await readFile(join(f.cache, live))).toEqual(image(6));
});

test("two builders use unique temporaries; a later completion preserves the earlier complete winner", async () => {
  const f = await fixture();
  await mkdir(f.cache);
  let started!: () => void, proceed!: () => void;
  const building = new Promise<void>((done) => { started = done; }), wait = new Promise<void>((done) => { proceed = done; });
  const temporary: string[] = [];
  const slow = windowsHelper(f.cache, { ...f, compile: async (_, out) => {
    temporary.push(out); await writeFile(out, image(3)); started(); await wait; return 0;
  } });
  await building;
  try {
    const winner = await windowsHelper(f.cache, { ...f, compile: async (_, out) => {
      temporary.push(out); await writeFile(out, image(4)); return 0;
    } });
    expect(new Set(temporary).size).toBe(2);
    proceed();
    expect(await slow).toBe(winner);
    expect(await readFile(winner)).toEqual(image(4));
    expect(await readdir(f.cache)).toEqual([basename(winner)]);
  } finally { proceed(); await slow.catch(() => {}); }
});

test.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "actual concurrent compiles both launch the one completed executable; a running old helper is left alone", async () => {
    const dir = await tempHome(), cache = join(dir, "cache"), source = join(dir, "fixture.cs");
    await writeFile(source, `using System;
      static class Fixture { static int Main() { Console.WriteLine("ready"); Console.ReadLine(); return 41; } }`);
    let entered = 0;
    let letBothFinish!: () => void;
    const both = new Promise<void>((done) => { letBothFinish = done; });
    const compile = async (name: string, output: string, input: string, cwd: string) => {
      if (++entered === 2) letBothFinish();
      await both;
      // Use the real compiler and the same platform/target/output facts as the production path.
      // The parent test schedules two compiles at once, not two copies of the live monitor.
      return (await Bun.spawn([name, "/noconfig", "/nologo", "/target:exe", "/platform:x64", "/optimize+",
        `/out:${output}`, input], { cwd, stdout: "ignore", stderr: "ignore", windowsHide: true }).exited);
    };
    const [one, two] = await Promise.all([windowsHelper(cache, { source, compile }), windowsHelper(cache, { source, compile })]);
    expect(entered).toBe(2);
    expect(one).toBe(two);
    expect(await completeHelper(one)).toBe(true);
    const ps = [child(one, [], { input: "sample", output: true }), child(two, [], { input: "sample", output: true })];
    try {
      for (const p of ps) expect(await new Promise<string>((done) => p.output!.once("data", (b) => done(String(b).trim())))).toBe("ready");
      await writeFile(source, "static class Fixture { static int Main() { return 42; } }");
      const newPath = await windowsHelper(cache, { source });
      expect(newPath).not.toBe(one);
      await discardOldHelpers(newPath);
      expect(await readdir(cache)).toEqual(expect.arrayContaining([basename(one), basename(newPath)]));
      for (const p of ps) p.close();
      expect(await Promise.all(ps.map((p) => p.exited))).toEqual([41, 41]);
      await discardOldHelpers(newPath);
      expect(await readdir(cache)).toEqual([basename(newPath)]);
    } finally { for (const p of ps) p.close(); }
  }, 15000);
