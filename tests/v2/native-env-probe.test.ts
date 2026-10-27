/** The exact T-H13 pre-CLI guard must admit its Windows root and refuse a confusable other root. */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeEnvironmentProbe } from "../helpers/v2-native-env-probe.js";

test("T-H13 encoded native probe preserves a Windows root and blocks CLI execution for a confusable root", async () => {
  const root = await mkdtemp(join(tmpdir(), "isc-v2-native-probe-"));
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "ses_e880c7c9bffewSEjgOUMm1QSfb", kind: "native-env-probe-unit" }));
  try {
    for (const actual of [root, root + "-other"]) {
      const probe = nativeEnvironmentProbe(process.execPath, root, "PROBE_");
      expect(probe).not.toContain("\\"); // neither a path escape nor a Bash single-quote escape crosses the host's argv layer
      const command = `${probe} || exit $?; printf 'CLI_ALLOWED\\n'`;
      const env = {
        PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
        HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, ProgramData: root, TEMP: root, TMP: root, TMPDIR: root,
        ISC_ROOT: actual, ISC_HOST_PID: "731", OPENCODE_SESSION_ID: "ses_probe",
      };
      const shell = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
      const child = spawn(shell, ["--noprofile", "--norc", "-c", command], { env, cwd: root, windowsHide: true });
      let stdout = "", stderr = "";
      child.stdout.on("data", (s) => { stdout += s; }); child.stderr.on("data", (s) => { stderr += s; });
      const timer = setTimeout(() => child.kill(), 5000);
      let code: number | null;
      try { code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }); }
      finally { clearTimeout(timer); }
      const line = stdout.split(/\r?\n/).find((s) => s.startsWith("PROBE_ENV="));
      expect(line).toBeDefined();
      expect(JSON.parse(line!.slice("PROBE_ENV=".length))).toEqual({ root: actual, host: "731", session: "ses_probe", legacy: null });
      if (actual === root) expect({ code, stderr, allowed: stdout.includes("CLI_ALLOWED") }).toEqual({ code: 0, stderr: "", allowed: true });
      else { expect(code).not.toBe(0); expect(stderr).toContain("refused a non-scratch ISC_ROOT"); expect(stdout).not.toContain("CLI_ALLOWED"); }
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 15_000);
