/** Public directory loading must resolve the native entry without a copied source packet. */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dir, "../..");
test("package main and native directory exports identify the same v2 entry", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  expect(pkg.name).toBe("intersession-coordination"); expect(pkg.private).toBeUndefined();
  expect(pkg.main).toBe("src/v2/plugin-entry.ts"); expect(pkg.exports["."]).toBe(`./${pkg.main}`);
  const resolved = Bun.resolveSync(pkg.name, ROOT);
  expect(resolved).toBe(join(ROOT, pkg.main));
  const entry = (await import(pathToFileURL(resolved).href)).default;
  expect(entry.id).toBe("isc"); expect(typeof entry.setup).toBe("function");
});

test("native entry does not depend on a copied global skill or a runtime SDK package", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  expect(pkg.dependencies ?? {}).toEqual({});
  expect(pkg.devDependencies["@opencode-ai/plugin"]).toBeUndefined();
  const source = await readFile(join(ROOT, pkg.main), "utf8");
  expect(source).not.toContain("installer"); expect(source).not.toContain("@opencode");
});
