/** A child that could not be run is neither a program's exit status nor a missing executable unless that is what it was. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/core/exec.js";

describe("what a child's run reports", () => {
  test("a program's own exit status is its code, with nothing else reported", async () => {
    const r = await run(process.execPath, ["-e", "process.exit(1)"]);
    expect(r).toMatchObject({ code: 1, missing: false });
    expect(r.failure).toBeUndefined();
  });

  test("a missing executable is missing; a working folder that is gone is a failure to run, not a missing executable", async () => {
    const here = mkdtempSync(join(tmpdir(), "isc-exec-"));
    try {
      expect(await run("isc-no-such-program", [], here)).toMatchObject({ missing: true, code: -1 });
      const gone = join(here, "gone");
      const r = await run(process.execPath, ["-e", "0"], gone);
      // Calibration: the runtime reports this as ENOENT, the very errno of a missing executable.
      expect(r.missing).toBe(false);
      expect(r.code).toBe(-1); // never 1, which a quiet Git probe reads as "not found"
      expect(r.failure).toBe(`the working folder ${gone} could not be found`);
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });
});
