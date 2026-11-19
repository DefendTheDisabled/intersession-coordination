import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfig } from "../../src/core/config.js";
import { isValidUuid, validateShape } from "../../src/core/model.js";
import { addressedTo, parseAddressees } from "../../src/core/identity.js";
import { replay } from "../../src/core/replay.js";
import { A, B, C, T, base, chain, encode, message, node } from "../helpers/reach-fixtures.js";
let root: string, dir: string, xdg: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-addressed-cli-")); dir = join(root, "demo", "j"); xdg = join(root, "xdg");
  await mkdir(dir, { recursive: true }); await mkdir(join(xdg, "opencode"), { recursive: true });
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "fixture-owner-b" }));
  await writeFile(join(dir, "events.jsonl"), encode(base)); await writeFile(join(dir, "plan.md"), "");
  await writeFile(join(xdg, "memory-reach.ts"), "throw new Error('in-memory fake was not installed');\n");
  await config();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const config = (api = "v1") => writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, interlink: { module: join(xdg, "memory-reach.ts"), api }, archive: { enabled: false } }));
async function run(args: string[], script: object = {}, env: Record<string, string | undefined> = {}) {
  const child = spawn(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "../helpers/reach-cli.ts"), ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: join(root, "state"), ISC_TEST_JOB: dir, ISC_TEST_SCRIPT: JSON.stringify(script), ...env },
  });
  let stdout = "", stderr = ""; child.stdout.on("data", (b) => { stdout += b; }); child.stderr.on("data", (b) => { stderr += b; });
  const timer = setTimeout(() => child.kill(), (script as { shellTimeout?: number }).shellTimeout ?? 5000);
  let code: number | null;
  try { code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }); }
  finally { clearTimeout(timer); }
  const calls = stderr.split(/\r?\n/).filter((s) => s.startsWith("TRACE:")).map((s) => JSON.parse(s.slice(6)));
  return { code, stdout, stderr, calls };
}
const write = (...extra: string[]) => ["write", "--job", "demo/j", "--uuid", A, "--tag", "NEED", ...extra, "body"];

test("addressed admission: full/session, duplicates, self, never-joined list, unsubscribed, departed and cap", async () => {
  const good = await run(write("--to", `${B},ses_b`)); expect(good.code).toBe(0);
  expect(good.stdout).toContain(`${B}: in job; last ISC record `);
  expect(good.stdout).toContain("; not prompted by this post: it sees this only when it next runs; before waiting on its reply, prompt it (for a subagent, its caller)\n");
  expect(good.stdout).not.toContain("this post prompted no one");
  expect(good.stdout).not.toContain("add --wake"); expect(good.stdout).not.toContain("host state not checked");
  const st = replay(await readFile(join(dir, "events.jsonl"))); expect(st.messages.at(-1)?.to).toEqual([B]);
  const plain = await run(["write", "--job", "demo/j", "--uuid", A, "--tag", "STATUS", "body"]); expect(plain.code).toBe(0);
  expect(plain.stdout).toMatch(/unread for \d+ other active participant\(s\); this post prompted no one; before waiting on a reply, prompt the recipient \(for a subagent, its caller\)\n/);
  for (const [to, detail] of [["ses_missing,not_joined", "ses_missing, not_joined"], [A, "own session"],
    [Array.from({ length: 17 }, (_, i) => `ses_${i}`).join(","), "1..16"], ["", "1..16"]]) {
    const result = await run(write("--to", to!)); expect(result.code).toBe(5); expect(result.stdout).toBe(""); expect(result.stderr).toContain(detail!);
  }
  const changed = await run(write("--group", "extra", "--to", "ses_b"), { beforeLock: { by: B, groups: ["main"] } });
  expect(changed.code).toBe(5); expect(changed.stderr).toContain("post in main");
  await writeFile(join(dir, "events.jsonl"), encode([...base, { kind: "leave", by: B }]));
  const left = await run(write("--to", "ses_b")); expect(left.code).toBe(0); expect(left.stdout).toContain("left at");
  expect(left.stdout).toContain("; not prompted by this post, and gets no notice since it left\n"); expect(left.stdout).not.toContain("only when it next runs");
  expect((await run(write("--wake"))).code).toBe(2);
});

test("locked latest join decides subscription and identity, not the earlier snapshot", async () => {
  const refusal = await run(write("--group", "extra", "--to", B), { beforeLock: { by: B, groups: ["main"] } });
  expect(refusal.code).toBe(5); expect(replay(await readFile(join(dir, "events.jsonl"))).messages).toHaveLength(0);
  const latest = "Renamed@other:ses_b";
  const accepted = await run(write("--to", B), { beforeLock: { by: latest, groups: ["main", "extra"] } });
  expect(accepted.code).toBe(0); expect(replay(await readFile(join(dir, "events.jsonl"))).messages[0]?.to).toEqual([latest]);
  await run(["join", "--job", "demo/j", "--uuid", latest, "--groups", "main"]);
  expect(replay(await readFile(join(dir, "events.jsonl"))).messages).toHaveLength(1);
});

test("write wake reports membership, last record, activity and outcome on one line per addressee", async () => {
  const r = await run(write("--to", "ses_b", "--wake"));
  expect(r.code).toBe(0);
  const lines = r.stdout.split("\n").filter((s) => s.startsWith(`${B}:`)); expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("in job"); expect(lines[0]).toContain("last ISC record"); expect(lines[0]).toContain("woke root");
});

test("committed write stays visible if a wake throws or the invoking shell kills its slow call", async () => {
  const thrown = await run(write("--to", "ses_b", "--wake"), { routeThrow: true });
  expect(thrown.code).toBe(0); expect(thrown.stdout).toContain("wrote seq 6"); expect(thrown.stdout).toContain("wake failed");
  expect(thrown.stdout).toContain("; it may have arrived, so do not resend; if this blocks you, tell the user (--tag USER)");
  const killed = await run(write("--to", "ses_b", "--wake"), { stall: true, shellTimeout: 500 });
  expect(killed.code).not.toBe(0); expect(killed.stdout).toContain("wrote seq 7");
  expect(replay(await readFile(join(dir, "events.jsonl"))).messages).toHaveLength(2);
});

test("resolved sender v1/v2/explicit feeds row 5; plain write/list/read never call the module", async () => {
  const docs = { ses_a: chain(node("ses_a", "ses_b"), node("ses_b", "ses_root"), node("ses_root")), ses_b: chain(node("ses_b", "ses_root"), node("ses_root")) };
  for (const env of [{ ISC_SESSION: "ses_a" }, { OPENCODE_SESSION_ID: "ses_a" }, { ISC_SESSION: "ses_wrong", OPENCODE_SESSION_ID: "ses_wrong" }]) {
    const args = write("--to", "ses_b", "--wake");
    if (!env.ISC_SESSION?.includes("wrong")) args.splice(args.indexOf("--uuid"), 2);
    const result = await run(args, { chains: docs }, env);
    expect(result.code).toBe(0); expect(result.stdout).toContain("return or checkpoint");
    expect(result.calls.some((c) => c.kind === "chain" && c.session === "ses_a")).toBe(true);
    expect(result.calls.some((c) => c.kind === "deliver")).toBe(false);
  }
  for (const args of [write(), write("--to", "ses_b"), ["list", "--job", "demo/j", "--uuid", A], ["read", "--job", "demo/j", "--uuid", A, "--no-advance"]]) {
    const r = await run(args); expect(r.code).toBe(0); expect(r.calls.filter((c) => c.kind !== "import")).toEqual([]);
  }
});

test("join and hold register once only in a v1 agent shell; failures leave the command successful", async () => {
  for (const command of ["join", "hold"]) {
    const args = [command, "--job", "demo/j", "--uuid", A, ...(command === "hold" ? ["--class", "memory", "--eta", "1", "fixture"] : [])];
    const result = await run(args, { refusedRoot: true }, { ISC_SESSION: "ses_a", ISC_HOST_PID: "42" });
    expect(result.code).toBe(0); expect(result.calls.filter((c) => c.kind === "register")).toHaveLength(1);
    expect(result.stderr).toContain("root not registered: fixture root refusal");
    if (command === "hold") await run(["release", "--job", "demo/j", "--uuid", A]);
    const terminal = await run(args, {}, { ISC_HOST_PID: "" }); expect(terminal.calls.some((c) => c.kind === "register")).toBe(false);
    if (command === "hold") await run(["release", "--job", "demo/j", "--uuid", A]);
    await config("v2"); const v2 = await run(args, {}, { ISC_SESSION: "ses_a", ISC_HOST_PID: "42" });
    expect(v2.calls.some((c) => c.kind === "register")).toBe(false); await config();
  }
});

test("D1/D2/D3/D4/D6 help, watch read/sample gap, leave guard and exact rejoin", async () => {
  expect((await run(["list", "--help"])).stdout).toContain("not a sequence");
  for (const fresh of [false, true]) {
    const followed = await run(["watch", "--job", "demo/j", ...(fresh ? ["--new"] : [])], { watch: true });
    expect(followed.code).toBe(0); expect(followed.stdout).toContain("watch-gap");
    if (fresh) expect(followed.stdout).not.toContain("job_open");
  }
  expect((await run(["hold", "--job", "demo/j", "--uuid", A, "--class", "memory", "--eta", "1", "fixture"])).code).toBe(0);
  const leave = await run(["leave", "--job", "demo/j", "--uuid", A]); expect(leave.code).toBe(4); expect(leave.stderr).toContain("isc release --job demo/j");
  const renamed = "New@demo:ses_a", hold = await run(["hold", "--job", "demo/j", "--uuid", renamed, "--class", "memory", "--eta", "1", "fixture"]);
  expect(hold.code).toBe(5); expect(hold.stderr).toContain(`isc join --job demo/j --uuid ${renamed}`);
});

test("to shape validity is intrinsic and malformed values never become accepted messages", () => {
  expect(validateShape({ ...message, to: [B] }).ok).toBe(true);
  for (const to of [[], [A], [B, "Changed@else:ses_b"], Array(17).fill(B), ["ses_b"], "ses_b", [null]]) expect(validateShape({ ...message, to }).ok).toBe(false);
});

test("configuration keys validate closed shape and idle-release defaults off", () => {
  expect(mergeConfig({}, () => {}).values.queue.idleRelease).toBe(false);
  for (const v of [true, false]) expect(mergeConfig({ queue: { idleRelease: v } }, () => {}).values.queue.idleRelease).toBe(v);
  const abs = join(tmpdir(), "a.ts"); // absolute on every OS, so only the api is invalid in the last two cases
  for (const interlink of [null, {}, { module: "relative", api: "v1" }, { module: abs, api: 1 }, { module: abs, api: "v3" }]) expect(() => mergeConfig({ interlink }, () => {})).toThrow();
  expect(() => mergeConfig({ queue: { idleRelease: "true" } }, () => {})).toThrow();
});
