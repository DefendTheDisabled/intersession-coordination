/** T-11 — specification §6.2 / v2 §8.7 identity precedence. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveParticipant } from "../../src/core/identity.js";
import { replay } from "../../src/core/replay.js";

const CLI = join(import.meta.dir, "..", "..", "src", "cli", "isc.ts");
const identities = ["a@demo:ses_a", "b@demo:ses_b", "c@demo:ses_c"];
const lines = [
  { seq: 1, kind: "job_open", by: identities[0], title: "identity" },
  ...identities.map((by, i) => ({ seq: i + 2, kind: "join", by, groups: ["main"], start_at: i === 0 ? 1 : i + 2 })),
].map((event) => JSON.stringify({ ...event, ts: "2026-07-28T09:00:00.000-06:00" })).join("\n") + "\n";
const state = replay(lines);
let scratch: string;
let root: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "isc-v2-identity-"));
  root = join(scratch, "root");
  const dir = join(root, "demo", "job");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), lines);
  await writeFile(join(dir, "plan.md"), "");
});
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

async function cli(env: Record<string, string> = {}, args: string[] = []) {
  const child = Bun.spawn([process.execPath, "run", CLI, "--root", root, "list", "--job", "demo/job", "--json", ...args], {
    cwd: scratch,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, XDG_CONFIG_HOME: scratch, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

describe("T-11 post-join precedence (one home in identity.ts)", () => {
  test("--uuid > ISC_SESSION > OPENCODE_SESSION_ID", () => {
    expect(resolveParticipant(state, "ses_a", "ses_b", true, "ses_c").sessionId).toBe("ses_a");
    expect(resolveParticipant(state, null, "ses_b", true, "ses_c").sessionId).toBe("ses_b");
    expect(resolveParticipant(state, undefined, undefined, true, "ses_c").sessionId).toBe("ses_c");
    expect(() => resolveParticipant(state, "", "ses_b", true, "ses_c")).toThrow("empty value");
  });

  test("a blank ISC_SESSION is a cleared variable: the host's session decides; a nonempty bad one and an explicit empty --uuid still refuse", async () => {
    expect(resolveParticipant(state, null, "", true, "ses_c").sessionId).toBe("ses_c");
    expect(resolveParticipant(state, null, " \t", true, "ses_c").sessionId).toBe("ses_c");
    expect(() => resolveParticipant(state, null, " ses_b", true, "ses_c")).toThrow("neither a full ISC UUID nor a session ID"); // not blank: still first
    expect(() => resolveParticipant(state, null, "", true, undefined)).toThrow("no participant identity");
    expect(() => resolveParticipant(state, null, "not a session!", true, "ses_c")).toThrow("neither a full ISC UUID nor a session ID");
    expect(() => resolveParticipant(state, null, "ses_never", true, "ses_c")).toThrow("never joined");
    expect(() => resolveParticipant(state, "", "", true, "ses_c")).toThrow("empty value");
    // The real CLI, as a wrapper that clears the old variable leaves it.
    const cleared = await cli({ ISC_SESSION: "", OPENCODE_SESSION_ID: "ses_c" });
    expect(cleared.code).toBe(0); expect(JSON.parse(cleared.stdout).command).toBe("list");
    expect((await cli({ ISC_SESSION: "", OPENCODE_SESSION_ID: "ses_c" }, ["--uuid", ""])).code).not.toBe(0);
  });

  test("the real CLI wires the fallback, keeps precedence and names both missing variables", async () => {
    const fallback = await cli({ OPENCODE_SESSION_ID: "ses_c" });
    expect(fallback.code).toBe(0);
    expect(JSON.parse(fallback.stdout).command).toBe("list");
    expect((await cli({ ISC_SESSION: "ses_b", OPENCODE_SESSION_ID: "ses_never" })).code).toBe(0);
    expect((await cli({ ISC_SESSION: "ses_never", OPENCODE_SESSION_ID: "ses_never" }, ["--uuid", "ses_a"])).code).toBe(0);
    const missing = await cli();
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("ISC_SESSION");
    expect(missing.stderr).toContain("OPENCODE_SESSION_ID");
  });
});
