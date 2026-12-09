import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClaimClass, hostExitReason, type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";
import { LAPSE_REASON } from "../../src/core/queue.js";
import { replay } from "../../src/core/replay.js";

const cli = join(import.meta.dir, "../../src/cli/isc.ts");
const A = "A@demo:ses_a", B = "B@demo:ses_ab", C = "C@demo:ses_c";
const windows = process.platform === "win32";
const ordinaryUnix = !windows && process.getuid?.() !== 0;
let lab: string, root: string, job: string, at: string;
const logs = new Map<string, string>();
const log = (dir = job) => join(dir, "events.jsonl");
const event = (seq: number, kind: IscEvent["kind"], by = A, rest: Partial<IscEvent> = {}) => ({ kind, seq, ts: at, by, ...rest });
const claim = (seq: number, category: ClaimClass, by = A, rest: Partial<IscEvent> = {}) =>
  event(seq, "claim", by, { class: category, eta: 7, note: "purpose; running — café", ...rest });
const bytes = (events: IscEvent[]) => events.map((e) => serializeEvent(e) + "\n").join("");
async function fixture(events: IscEvent[] = [], dir = job) {
  await mkdir(dir, { recursive: true }); await writeFile(join(dir, "plan.md"), "");
  const text = bytes([event(1, "job_open"), event(2, "join", A, { groups: ["main"], start_at: 1 }),
    event(3, "join", B, { groups: ["main"], start_at: 1 }), ...events]);
  await writeFile(log(dir), text); logs.set(log(dir), text);
}
async function add(...events: IscEvent[]) {
  const text = bytes(events);
  await appendFile(log(), text); logs.set(log(), logs.get(log())! + text);
}
function run(exe: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const c = spawn(exe, args, {
    cwd: lab, windowsHide: true,
    env: { PATH: process.env.PATH ?? "", PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot ?? "",
      TEMP: tmpdir(), XDG_CONFIG_HOME: join(lab, "config"), XDG_STATE_HOME: join(lab, "state"), ...env },
  });
  let stdout = "", stderr = "";
  c.stdout.on("data", (data) => { stdout += String(data); }); c.stderr.on("data", (data) => { stderr += String(data); });
  return { pid: c.pid!, done: new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    c.on("error", reject); c.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  }) };
}
type Result = Awaited<ReturnType<typeof run>["done"]>;
async function unchanged() {
  for (const [path, text] of logs) expect(await readFile(path, "utf8")).toBe(text);
}
const invoke = async (args: string[], env?: NodeJS.ProcessEnv, preload: string[] = []) => {
  const result = await run(process.execPath, ["--no-env-file", ...preload, cli, ...args], env).done;
  await unchanged();
  return result;
};
const gate = (args: string[] = [], env?: NodeJS.ProcessEnv, selected = root, preload: string[] = []) =>
  invoke(["--root", selected, "queue", "--gate", "--json", ...args], env, preload);
const summary = (seq: number, category: ClaimClass, by = A) => ({ claimRef: `host-queue-1#${seq}`, class: category, by });
const clear = (r: Result, path: string | null = job, holder: ReturnType<typeof summary> | null = null) => {
  expect(r).toEqual({ code: 0, stdout: JSON.stringify({ command: "queue", gate: "clear", job: path, holder }) + "\n", stderr: "" });
};
function refusal(r: Result, code: number, symbol: string, message: string | RegExp, details?: object) {
  expect(r.code).toBe(code); expect(r.stdout).toBe("");
  const body = JSON.parse(r.stderr);
  expect(body).toEqual({ ok: false, error: { code: symbol,
    message: typeof message === "string" ? message : expect.stringMatching(message), ...(details && { details }) } });
  expect(r.stderr).toBe(JSON.stringify(body) + "\n");
}
function locked(r: Result, seq: number, category: "disk" | "timing", started: boolean, by = A, since = at) {
  const h = summary(seq, category, by);
  refusal(r, 4, "LOCKED", `quiet window: ${category} claim ${h.claimRef} (${by}) has had the queue turn since ${since}, estimate 7m`,
    { job, ...h, becameHolderAt: since, eta: 7, started });
}

beforeEach(async () => {
  lab = await mkdtemp(join(tmpdir(), "isc-queue-gate-"));
  root = join(lab, "isc"); job = join(root, "global", "host-queue-1"); at = nowTs(); logs.clear();
});
afterEach(async () => { await rm(lab, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

test("G1 and G2: started load allows; a started timing or unused disk head refuses", async () => {
  for (const category of ["load", "timing", "disk"] as const) {
    if (category === "disk") at = nowTs(new Date(Date.now() - 3 * 60_000));
    await fixture([claim(4, category), ...(category === "disk" ? [] : [event(5, "start", A, { claim: 4 })])]);
    const r = await gate();
    if (category === "load") clear(r, job, summary(4, "load"));
    else locked(r, 4, category, category === "timing");
  }
  const r = await invoke(["--root", root, "queue", "--gate"]);
  expect(r).toEqual({ code: 4, stdout: "", stderr: `isc: LOCKED: quiet window: disk claim host-queue-1#4 (${A}) has had the queue turn since ${at}, estimate 7m\n` });
});

test("G2/G3: next is not the holder; one accepted release starts its quiet window", async () => {
  const after = nowTs(new Date(Date.parse(at) + 1000));
  await fixture([claim(4, "load"), event(5, "start", A, { claim: 4 }), claim(6, "timing", B)]);
  clear(await gate(), job, summary(4, "load"));
  await add(event(7, "release", A, { claim: 4, ts: after }));
  locked(await gate(), 6, "timing", false, B, after);
});

test("G4/G8: exact sessions, no roster lookup, winning source cannot fall through", async () => {
  await fixture([claim(4, "timing")]);
  for (const [args, env] of [
    [[], {}], [["--uuid", "ses_ab"], { ISC_SESSION: "ses_a" }], [[], { ISC_SESSION: "ses_ab", OPENCODE_SESSION_ID: "ses_a" }],
    [["--uuid", C], {}],
  ] as [string[], NodeJS.ProcessEnv][]) locked(await gate(args, env), 4, "timing", false);
  for (const [args, env] of [
    [["--uuid", "Renamed@other:ses_a"], { ISC_SESSION: "invalid id" }], [["--uuid", "ses_a"], {}],
    [[], { ISC_SESSION: "ses_a", OPENCODE_SESSION_ID: "ses_ab" }], [[], { ISC_SESSION: "  ", OPENCODE_SESSION_ID: "ses_a" }],
  ] as [string[], NodeJS.ProcessEnv][]) clear(await gate(args, env), job, summary(4, "timing"));
  for (const [args, env] of [
    [["--uuid", ""], { ISC_SESSION: "ses_a" }], [["--uuid", "bad identity"], { ISC_SESSION: "ses_a" }],
    [[], { ISC_SESSION: "bad identity", OPENCODE_SESSION_ID: "ses_a" }], [[], { OPENCODE_SESSION_ID: "bad identity" }],
  ] as [string[], NodeJS.ProcessEnv][]) refusal(await gate(args, env), 5, "VALIDATION", "queue --gate identity must be a full ISC UUID or session ID");
});

test("G5: an unrecorded lapse is not release, but an accepted lapse is", async () => {
  at = nowTs(new Date(Date.now() - 11 * 60_000));
  await fixture([claim(4, "disk")]);
  const inspection = await invoke(["--root", root, "queue", "--json"]);
  expect(JSON.parse(inspection.stdout).claims[0].pending).toBe(LAPSE_REASON);
  locked(await gate(), 4, "disk", false);
  await add(event(5, "release", B, { claim: 4, reason: LAPSE_REASON, ts: nowTs() }));
  clear(await gate());
});

test("G6/G12: gone shown pending, no gate probes, recorded release with warning allows", async () => {
  const exited = run(process.execPath, ["--no-env-file", "-e", "process.exit(0)"]);
  expect((await exited.done).code).toBe(0);
  const reason = hostExitReason(exited.pid, true);
  await fixture([claim(4, "timing", A, { host_pid: exited.pid }), event(5, "start", A, { claim: 4 })]);
  expect(JSON.parse((await invoke(["--root", root, "queue", "--json"])).stdout).claims[0].pending).toBe(reason);
  locked(await gate(), 4, "timing", true);
  const preload = join(lab, "process-probe.ts");
  await writeFile(preload, 'process.kill = () => { console.error("PROCESS PROBE"); throw new Error("probe"); };\n');
  const instrumented = [`--preload=${preload}`];
  expect((await invoke(["--root", root, "queue", "--json"], {}, instrumented)).stderr).toContain("PROCESS PROBE");
  const gated = await gate([], {}, root, instrumented);
  expect(gated.stderr).not.toContain("PROCESS PROBE");
  locked(gated, 4, "timing", true);
  await add(event(6, "release", B, { claim: 4, reason }));
  expect(replay(logs.get(log())!).pendingWarning?.release.reason).toBe(reason);
  clear(await gate());
});

test("G7: explicit root, not a directory, no jobs, open empty and gate/flag admission", async () => {
  refusal(await gate(), 3, "NOT_FOUND", `ISC root does not exist: ${root}`, { root });
  clear(await invoke(["queue", "--gate", "--json"]), null);
  await writeFile(root, "not a directory");
  refusal(await gate(), 5, "VALIDATION", `ISC root is not a directory: ${root}`, { root });
  await rm(root); await mkdir(root);
  clear(await gate(), null);
  expect(await invoke(["--root", root, "queue", "--gate"])).toEqual({ code: 0, stdout: "no machine queue\n", stderr: "" });
  await fixture(); clear(await gate());
  const lock = join(job, ".lock");
  await writeFile(lock, `${process.pid}\n`);
  clear(await gate());
  expect(await readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  refusal(await gate(["--job", "global/host-queue-1"]), 2, "USAGE", "queue --gate uses the default machine queue; omit --job");
  refusal(await invoke(["--root", root, "queue", "--uuid", "ses_a", "--json"]), 2, "USAGE", "queue accepts --uuid only with --gate");
  const help = await invoke(["--root", join(lab, "missing"), "queue", "--help", "--gate", "--job", "no"]);
  expect(help).toMatchObject({ code: 0, stderr: "" });
  expect(help.stdout).toContain("queue [--job <addr> | --gate [--uuid <uuid|session>]] [--json]");
});

test("G7: incomplete above completed refuses only with no current; archive names and older residue", async () => {
  await fixture([event(4, "job_close")]);
  clear(await gate(), null);
  expect((await invoke(["--root", root, "queue", "--gate"])).stdout).toBe("no open machine queue\n");
  const newer = join(root, "global", "host-queue-3"), pending = join(root, "global", "host-queue-6");
  await mkdir(newer);
  refusal(await gate(), 3, "NOT_FOUND", "machine queue is being created or is incomplete", { job: newer });
  const archive = join(root, "global", "_archive"); await mkdir(archive);
  await writeFile(join(archive, "host-queue-5.tar.gz"), "reserved name");
  clear(await gate(), null);
  // #6 is newer than both the valid current #3 and the archive reservation #5.
  await fixture([], newer); await mkdir(pending);
  clear(await gate(), newer);
  await appendFile(log(newer), "torn frame\n"); logs.set(log(newer), logs.get(log(newer))! + "torn frame\n");
  expect(replay(logs.get(log(newer))!).warnings).not.toHaveLength(0);
  clear(await gate(), newer);
  await fixture([]); // now two valid open jobs
  refusal(await gate(), 5, "VALIDATION", "multiple open machine queues: global/host-queue-1, global/host-queue-3", { jobs: [job, newer] });
});

test("G7: follows valid numbered links; dangling links never establish clear", async () => {
  const target = join(lab, "elsewhere", "host-queue-1");
  await fixture([], target); await mkdir(join(root, "global"), { recursive: true });
  await symlink(target, job, windows ? "junction" : "dir");
  clear(await gate());
  const bad = join(root, "global", "host-queue-2");
  await symlink(join(lab, "absent"), bad, windows ? "junction" : "dir");
  refusal(await gate(), 1, "INTERNAL", /^machine queue global\/host-queue-2 is a link that could not be followed/, { path: bad });
  const brokenRoot = join(lab, "missing-target-root");
  await symlink(join(lab, "no-target"), brokenRoot, windows ? "junction" : "dir");
  refusal(await invoke(["queue", "--gate", "--json"], { ISC_ROOT: brokenRoot }), 1, "INTERNAL", /^reading ISC root .* failed: .*ENOENT/);
});

test("G7: root listing is optional; family and archive listings are required", async () => {
  const family = join(root, "global"), archive = join(family, "_archive");
  await mkdir(archive, { recursive: true });
  const preload = [`--preload=${join(import.meta.dir, "../helpers/queue-list-denied.ts")}`];
  const read = (denied: string) => gate([], { ISC_TEST_LIST_DENIED: denied }, root, preload);
  clear(await read(join(lab, "other")), null);
  // The root's own listing is unavailable, but that need not hide either fixed-name folder.
  clear(await read(root), null);
  for (const dir of [family, archive]) {
    refusal(await read(dir), 1, "INTERNAL", /^the machine queue's folder .* could not be listed \(EACCES/, { dir });
  }
  clear(await read(join(lab, "other")), null);
});

test.skipIf(!ordinaryUnix)("G7: a search-only root decides by its readable family", async () => {
  await mkdir(join(root, "global"), { recursive: true });
  await chmod(root, 0o100);
  try { clear(await gate(), null); }
  finally { await chmod(root, 0o700); }
  await fixture([claim(4, "timing", B)]);
  await chmod(root, 0o100);
  try { locked(await gate([], { ISC_SESSION: "ses_a" }), 4, "timing", false, B); }
  finally { await chmod(root, 0o700); }
});

test.skipIf(!ordinaryUnix)("G7: a root without search or a family without listing permission refuses", async () => {
  const family = join(root, "global");
  await mkdir(family, { recursive: true });
  clear(await gate(), null);
  for (const mode of [0o600, 0o000]) {
    await chmod(root, mode);
    try {
      const denied = await gate();
      expect(denied.code).toBe(1);
      expect(denied.stdout).toBe("");
      expect(JSON.parse(denied.stderr)).toMatchObject({
        ok: false, error: { code: "INTERNAL", message: expect.stringContaining("EACCES") },
      });
    } finally { await chmod(root, 0o700); }
  }
  await chmod(family, 0o100);
  try { refusal(await gate(), 1, "INTERNAL", /^the machine queue's folder .* could not be listed \(EACCES/, { dir: family }); }
  finally { await chmod(family, 0o700); }
  clear(await gate(), null);
});

test.skipIf(!ordinaryUnix)("G7: an inaccessible candidate is not merely incomplete", async () => {
  await fixture();
  const candidate = join(root, "global", "host-queue-2"); await mkdir(candidate);
  clear(await gate());
  await chmod(candidate, 0o000);
  try { refusal(await gate(), 1, "INTERNAL", /^machine queue global\/host-queue-2 could not be read/, { job: candidate }); }
  finally { await chmod(candidate, 0o700); }
});

test("G9: plain queue bytes, unopened default, and explicit closed field inspection", async () => {
  const plain = (args: string[] = []) => invoke(["--root", root, "queue", ...args]);
  await mkdir(root);
  refusal(await plain(["--json"]), 3, "NOT_FOUND", "machine queue not open yet");
  await fixture([claim(4, "load")]);
  expect(await plain()).toEqual({ code: 0, stdout: `[host-queue-1#4] ${A}; director unspecified; load 7m — purpose; running — café; turn unused 0m; not waiting; process unknown\n4 records\n`, stderr: "" });
  expect(await plain(["--json"])).toEqual({ code: 0, stderr: "", stdout: JSON.stringify({ command: "queue", job,
    claims: [{ claim: 4, by: A, director: null, class: "load", eta: 7, note: "purpose; running — café",
      host_pid: null, becameHolderAt: at, start: null, startedAt: null, state: "turn unused 0m", waiting: "not waiting",
      process: "unknown", pending: null, claimRef: "host-queue-1#4" }], recordCount: 4, rolloverDue: false, warning: null }) + "\n" });
  const field = join(root, "demo", "field");
  await fixture([event(4, "job_close")], field);
  expect(await plain(["--job", "demo/field", "--json"])).toEqual({ code: 0, stderr: "", stdout: JSON.stringify({
    command: "queue", job: field, claims: [], recordCount: 4, rolloverDue: false, warning: null,
  }) + "\n" });
});

test.skipIf(!windows)("G10: PowerShell launches only on this call's success, not a stale native zero", async () => {
  const command = [
    '& $env:GOOD_BUN --no-env-file -e "process.exit(0)"',
    'if ($LASTEXITCODE -ne 0) { throw "previous native call did not succeed" }',
    'if (-not $env:ISC_CLI -or -not (Test-Path -LiteralPath $env:ISC_CLI -PathType Leaf)) { return }',
    '& $env:GATE_BUN --no-env-file "$env:ISC_CLI" --root "$env:ISC_LAB" queue --gate',
    'if ($?) { "FIXTURE-LAUNCH" }',
  ].join("\n");
  const script = (bun = process.execPath, source = cli) => run("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command],
    { GOOD_BUN: process.execPath, GATE_BUN: bun, ISC_CLI: source, ISC_LAB: root }).done;
  await fixture();
  expect((await script()).stdout).toContain("FIXTURE-LAUNCH");
  const bad = await script(join(lab, "missing-bun.exe"));
  expect(bad.stderr).toContain("missing-bun"); expect(bad.stdout).not.toContain("FIXTURE-LAUNCH");
  for (const missing of ["", join(lab, "missing-cli.ts")]) {
    // A missing CLI should cause no invocation at all; the same bad executable must be reported when it is attempted.
    expect(await script(join(lab, "missing-bun.exe"), missing)).toMatchObject({ stdout: "", stderr: "" });
  }
  await add(claim(4, "timing")); const held = await script();
  expect(held.stderr).toContain("LOCKED"); expect(held.stdout).not.toContain("FIXTURE-LAUNCH");
  await unchanged();
}, 15_000);

test("G11: only the confirmed, started claim on this root is a covered start", async () => {
  const allowed = (r: Result) => {
    if (r.code !== 4) return false;
    const { code, details } = JSON.parse(r.stderr).error;
    return code === "LOCKED" && details.job === job && details.claimRef === "host-queue-1#4" && details.started === true;
  };
  await fixture([claim(4, "timing"), claim(5, "disk", B)]);
  expect(allowed(await gate())).toBe(false);
  await add(event(6, "start", A, { claim: 4 }));
  expect(allowed(await gate())).toBe(true);
  const other = join(lab, "other-root");
  await fixture([claim(4, "timing"), event(5, "start", A, { claim: 4 })], join(other, "global", "host-queue-1"));
  const sameName = await gate([], {}, other);
  expect(JSON.parse(sameName.stderr).error.details).toMatchObject({ claimRef: "host-queue-1#4", started: true });
  expect(allowed(sameName)).toBe(false);
  await add(event(7, "release", A, { claim: 4 }), event(8, "start", B, { claim: 5 }));
  expect(allowed(await gate())).toBe(false);
  await add(event(9, "release", B, { claim: 5 }));
  expect(allowed(await gate())).toBe(false);
});
