/** C-10's probe must execute before it can establish anything about the host hook. */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodedEnvProbe, envProbeSource } from "../helpers/t15-env-probe.js";

test("T15 PID probe executes directly and inside encoded eval for present, blank and absent values", async () => {
  const root = await mkdtemp(join(tmpdir(), "isc-t15-probe-"));
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "ses_e880c7c9bffewSEjgOUMm1QSfb", kind: "t15-probe-unit" }));
  try {
    for (const source of [envProbeSource, encodedEnvProbe]) for (const value of ["731", "", undefined]) {
      const file = join(root, "observed.json");
      const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: tmpdir(),
        ...(value === undefined ? {} : { ISC_HOST_PID: value }) };
      const child = spawn(process.execPath, ["--no-env-file", "-e", source(file)], { cwd: root, env, windowsHide: true });
      let stdout = "", stderr = "";
      child.stdout.on("data", (s) => { stdout += s; }); child.stderr.on("data", (s) => { stderr += s; });
      const timer = setTimeout(() => child.kill(), 5000);
      let code;
      try { code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }); }
      finally { clearTimeout(timer); }
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ host: value ?? null });
      await rm(file);
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 15_000);
