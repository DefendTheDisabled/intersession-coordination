/** Optional wake selection and a known caller-less console user. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routePointers } from "../../src/core/reach.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { A, B, C, base, chain, encode, fake, message, node } from "../helpers/reach-fixtures.js";

let root: string, dir: string, xdg: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "uw-")); dir = join(root, "demo", "j"); xdg = join(root, "xdg");
  await mkdir(dir, { recursive: true }); await mkdir(join(xdg, "opencode"), { recursive: true });
  await writeFile(join(dir, "events.jsonl"), encode(base)); await writeFile(join(dir, "plan.md"), "");
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root }));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function cli(args: string[], script: object = {}, killOnChain = false) {
  const c = spawn(process.execPath, ["--no-env-file", "run", join(import.meta.dir, "../helpers/reach-cli.ts"), ...args], {
    cwd: root, windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
      TMP: process.env.TEMP, TMPDIR: process.env.TEMP, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: join(root, "state"),
      ISC_TEST_JOB: dir, ISC_TEST_SCRIPT: JSON.stringify(script) },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (x) => { stdout += x; }); c.stderr.on("data", (x) => {
    stderr += x; if (killOnChain && stderr.includes('TRACE:{"kind":"chain"')) c.kill();
  });
  const timer = setTimeout(() => c.kill(), 4000);
  let code: number | null;
  try { code = await new Promise<number | null>((resolve, reject) => { c.on("error", reject); c.on("close", resolve); }); }
  finally { clearTimeout(timer); }
  const calls = stderr.split(/\r?\n/).filter((s) => s.startsWith("TRACE:")).map((s) => JSON.parse(s.slice(6)));
  return { code, stdout, stderr, calls };
}
const user = (...flags: string[]) => ["write", "--job", "demo/j", "--as-user", ...flags, "--", "body"];
const agent = (...flags: string[]) => ["write", "--job", "demo/j", "--uuid", A, "--tag", "NEED", ...flags];
const log = () => readFile(join(dir, "events.jsonl"));

test("console boolean wake before --to and before the body delimiter wakes every addressee", async () => {
  for (const flags of [["--wake", "--to", `${B},${C}`], ["--to", `${B},${C}`, "--wake"]]) {
    const r = await cli(user(...flags)); expect(r.code).toBe(0);
    expect(r.calls.filter((c) => c.kind === "deliver").map((c) => c.session)).toEqual(["ses_b", "ses_c"]);
    expect(r.stdout).toContain("wrote seq"); expect(r.stdout).toContain("wake requested");
    expect(replay(await log()).bySession.get("user")!.active).toBe(false);
  }
  const literal = await cli([...user("--to", "ses_b", "--wake").slice(0, -1), "-text"]);
  expect(literal.code).toBe(0); expect(replay(await log()).messages.at(-1)!.body).toBe("-text");
});

test("selective lists resolve sessions/latest joins, wake only their subset, and do not change unread", async () => {
  const renamed = "Latest@elsewhere:ses_b";
  const r = await cli(user("--wake", "Old@elsewhere:ses_b", "--to", `${B},${C}`), { beforeLock: { by: renamed, groups: ["main"] } });
  expect(r.code).toBe(0); expect(r.calls.filter((c) => c.kind === "deliver").map((c) => c.session)).toEqual(["ses_b"]);
  const st = replay(await log()); expect(st.messages.at(-1)!.to).toEqual([renamed, C]);
  expect(unreadFor(st, st.bySession.get("ses_c")!).map((e) => e.seq)).toEqual([st.messages.at(-1)!.seq]);
  const both = await cli(user("--wake", "ses_a,ses_b", "--to", "ses_a,ses_b"));
  expect(both.code).toBe(0); expect(both.calls.filter((c) => c.kind === "deliver").map((c) => c.session)).toEqual(["ses_a", "ses_b"]);
});

test("agent boolean trailing-body calls remain valid; agents also get selective wakes", async () => {
  const legacy = await cli(agent("--to", B, "--wake", "body")); expect(legacy.code).toBe(0);
  expect(legacy.stdout.split("\n").filter((s) => s.startsWith(`${B}:`))).toHaveLength(1);
  expect(legacy.stdout).toContain("pointer admitted to root");
  const narrowed = await cli([...agent("--to", `${B},${C}`, "--wake", "ses_b"), "--", "body"]);
  expect(narrowed.code).toBe(0); expect(narrowed.calls.filter((c) => c.kind === "deliver").map((c) => c.session)).toEqual(["ses_b"]);
  expect(narrowed.stdout).toContain(`${C}: in job; last ISC record `); expect(narrowed.stdout).toContain("; not prompted by this post (not selected for wake); before waiting on its reply, prompt it (for a subagent, its caller)\n");
});

test("a wake not also in --to is USAGE before any user or agent record is written", async () => {
  for (const args of [user("--to", B, "--wake", "ses_c"), [...agent("--to", B, "--wake", "ses_c"), "--", "body"]]) {
    const before = await log(), r = await cli(args); expect(r.code).toBe(2); expect(r.stdout).toBe("");
    expect(r.calls).toEqual([]); expect(await log()).toEqual(before);
  }
  const before = await log(), missing = await cli(user("--to", "ses_missing", "--wake", "ses_missing"));
  expect(missing.code).toBe(5); expect(await log()).toEqual(before);
  for (const value of ["", "not a session"]) {
    const r = await cli(user("--to", B, "--wake", value)); expect(r.code).toBe(5);
    expect(r.stderr).toContain("--wake requires"); expect(await log()).toEqual(before);
  }
});

test("repeated --wake refuses before append instead of widening or dropping a selection", async () => {
  for (const value of [[], ["ses_c"]]) {
    const before = await log(), r = await cli(user("--to", `${B},${C}`, "--wake", "ses_b", "--wake", ...value));
    expect(r.code).toBe(2); expect(r.stderr).toContain("give --wake once"); expect(r.stdout).toBe("");
    expect(r.calls).toEqual([]); expect(await log()).toEqual(before);
  }
  expect((await cli(["write", "--help"])).stdout).toContain("--wake [<value>]");
});

test("the CLI passes the canonical user's sender and message through subagent routing", async () => {
  for (const running of [false, true]) {
    const r = await cli(user("--to", B, "--wake"), { chains: { ses_b: chain(node("ses_b", "ses_director"),
      node("ses_director", "ses_root", running ? { state: "running" } : {}), node("ses_root")) } });
    expect(r.code).toBe(0); const delivery = r.calls.filter((c) => c.kind === "deliver"); expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatchObject(running ? { session: "ses_director", mode: "store" } : { session: "ses_root", mode: "turn" });
    expect(delivery[0].line).toContain("a NOTE from user"); expect(r.calls.some((c) => c.kind === "chain" && c.session === "user")).toBe(false);
  }
  const failed = await cli(user("--to", B, "--wake"), { chains: { ses_b: { complete: false, reason: "fixture unknown", sessions: [] } } });
  expect(failed.stdout).toContain("not delivered: fixture unknown"); expect(failed.stdout).not.toContain("tell the user");
  const thrown = await cli(user("--to", B, "--wake"), { routeThrow: true });
  expect(thrown.stdout).toContain("wake failed: Error: injected route failure"); expect(thrown.stdout).not.toContain("tell the user");
  const busy = await cli(user("--to", B, "--wake"), { chains: { ses_b: chain(node("ses_b", null,
    { state: "running", activity: { tools: [{ name: "fixture", sinceMs: 0, basis: "call" }] } })) } });
  expect(busy.stdout).toContain("running fixture"); expect(busy.stdout).not.toContain("tell the user");
  // A running member is sent no pointer, for the user's post as for an agent's: it is left to its notice, which is not a wake.
  const consoleLine = busy.stdout.split(/\r?\n/).filter((l) => l.startsWith(`${B}: `) && !/; last ISC record \d\d:\d\d; /.test(l)).at(-1)!;
  expect(consoleLine).toContain("; no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)"); expect(busy.stdout).not.toMatch(/sees it|reads it/);
  expect(busy.calls.some((c) => c.kind === "deliver")).toBe(false);
  const agentBusy = await cli([...agent("--to", B, "--wake"), "--", "body"], { chains: { ses_b: chain(node("ses_b", null,
    { state: "running", activity: { tools: [{ name: "fixture", sinceMs: 0, basis: "call" }] } })) } });
  expect(agentBusy.stdout).toContain("; no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)");
});

test("with notices off in this home, a running member sent no pointer is reported as not told; with them on, as left to its notice", async () => {
  const running = { chains: { ses_b: chain(node("ses_b", null, { state: "running" })) } };
  for (const [enabled, wanted, other] of [[true, "no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)", "notices are off"],
    [false, "no pointer sent: notices are off in the ISC settings this command read, so it learns of the post only when it reads the job", "left to its ISC notice"]] as const) {
    await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, notice: { enabled } }));
    for (const args of [user("--to", B, "--wake"), [...agent("--to", B, "--wake"), "--", "body"]]) {
      const r = await cli(args, running);
      expect(r.code).toBe(0); expect(r.stdout).toContain(wanted); expect(r.stdout).not.toContain(other);
      expect(r.calls.some((c) => c.kind === "deliver")).toBe(false);
    }
  }
});

test("console commit and every membership line survive a killed wake after unlock", async () => {
  const r = await cli(user("--to", `${B},${C}`, "--wake"), { stall: true }, true);
  expect(r.code).not.toBe(0); expect(r.calls.some((c) => c.kind === "chain")).toBe(true);
  expect(r.stdout).toContain("wrote seq 7"); expect(r.stdout).toContain("unread for 4 other active participant(s)");
  for (const by of [B, C]) expect(r.stdout).toContain(`${by}: in job; last ISC record`);
  const st = replay(await log()); expect(st.events.slice(5).map((e) => e.kind)).toEqual(["join", "message", "leave"]);
  expect(st.bySession.get("user")!.active).toBe(false);
  expect(await access(join(dir, ".lock")).then(() => true, () => false)).toBe(false);
});

const pointer = { kind: "message" as const, job: "demo/j", message: { ...message, by: "user@human:user", tag: "NOTE" } };
test("a stopped root receives a user-attributed turn pointer with the exact label", async () => {
  const f = fake({ ses_b: chain(node("ses_b")) });
  await routePointers(f.reach, [{ by: B, active: true }], "user", pointer);
  expect(f.deliveries()).toHaveLength(1); expect(f.deliveries()[0]).toMatchObject({ session: "ses_b", mode: "turn" });
  expect(f.deliveries()[0]!.line).toBe("ISC notice: a NOTE from user is for you: Please decide. Read it: `isc read --job demo/j --ids 16`.");
  expect(f.deliveries()[0]!.options.description).toBe("ISC notice · NOTE from user · demo/j#16 · Please decide");
});

test("the console user has a complete empty chain: store with a running non-root director or reach the stopped root", async () => {
  for (const running of [false, true]) {
    const f = fake({ ses_b: chain(node("ses_b", "ses_c", { idleSince: null }),
      node("ses_c", "ses_root", running ? { state: "running" } : {}), node("ses_root")) });
    await routePointers(f.reach, [{ by: B, active: true }], "user", pointer);
    expect(f.deliveries()).toHaveLength(1);
    expect(f.deliveries()[0]).toMatchObject(running ? { session: "ses_c", mode: "store" } : { session: "ses_root", mode: "turn" });
    expect(f.deliveries()[0]!.line).toContain("a NOTE from user");
    expect(f.deliveries()[0]!.line).toBe(running
      ? "ISC notice, not from your director: a NOTE from user is for your subagent B (ses_b, idle since unknown): Please decide. It is #16 in ISC job demo/j. If it bears on your work, resume the subagent or answer. Then carry on, and end with your full task result as usual."
      : "ISC notice: a NOTE from user is for B (ses_b, idle since unknown) under your subagent agent-ses_c (ses_c, idle): Please decide. It is #16 in ISC job demo/j. Resume them as needed so the addressee can read #16, or answer.");
    expect(f.calls.some((c) => c.kind === "chain" && c.session === "user")).toBe(false);
  }
});

test("unknown agent chains still refuse; a running root director keeps the existing turn mode", async () => {
  const docs = { ses_b: chain(node("ses_b", "ses_c"), node("ses_c")), ses_agent: { complete: false, reason: "fixture unknown", sessions: [] } };
  for (const sender of [null, "ses_agent"]) {
    const f = fake(docs), reports = await routePointers(f.reach, [{ by: B, active: true }], sender, pointer);
    expect(f.deliveries()).toEqual([]); expect(reports[0]).toContain(sender === null ? "sender session unknown" : "fixture unknown");
  }
  const historical = fake({ ...docs, user: { complete: false, reason: "historical agent unknown", sessions: [] } });
  const refused = await routePointers(historical.reach, [{ by: B, active: true }], "user", { ...pointer, message });
  expect(historical.deliveries()).toEqual([]); expect(refused[0]).toContain("historical agent unknown");
  const f = fake({ ses_b: chain(node("ses_b", "ses_root"), node("ses_root", null, { state: "running" })) });
  await routePointers(f.reach, [{ by: B, active: true }], "user", pointer);
  expect(f.deliveries()[0]).toMatchObject({ session: "ses_root", mode: "turn" });
});
