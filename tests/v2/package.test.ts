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

test("the window part is the package's `./tui` export: it resolves by the package's own name, ships with its notices, and adds no dependency", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  expect(pkg.exports["./tui"]).toBe("./src/tui/v2/tui.tsx");
  expect(Bun.resolveSync(`${pkg.name}/tui`, ROOT)).toBe(join(ROOT, "src", "tui", "v2", "tui.tsx"));
  expect(Object.keys(pkg.exports).sort()).toEqual([".", "./tui"]); // the host also looks for ./server, which ISC does not have
  expect(pkg.files).toEqual(["src", "schemas", "THIRD_PARTY_NOTICES"]);
  expect(pkg.dependencies ?? {}).toEqual({}); expect(pkg.devDependencies.fuzzysort).toBeUndefined(); // vendored, never installed
});
