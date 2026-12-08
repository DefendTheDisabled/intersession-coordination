import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHost } from "../../src/core/host.js";
import { Reach } from "../../src/core/reach.js";
import { nowTs, serializeEvent, type IscEvent } from "../../src/core/model.js";
import { replay } from "../../src/core/replay.js";
import { isPositivelyDead } from "../../src/core/store.js";
import { dispatchMemory, memoryNotice, postMemory, routeMemory } from "../../src/monitor/alert.js";
import { systemEnv } from "../../src/monitor/child.js";
import { crossing, displayCommand, homeDigest, labels, type Crossing, type Dispatch, type Owner } from "../../src/monitor/core/facts.js";
import { RECORD_BYTES } from "../../src/monitor/core/limits.js";
import {
  add, idleRow, json, register, serve, sourceHome, stopServices, tempHome, type Service,
} from "../helpers/fake-service.js";

const cli = fileURLToPath(new URL("../../src/cli/isc.ts", import.meta.url));
const alert = fileURLToPath(new URL("../../src/monitor/alert.ts", import.meta.url));
const lockChild = fileURLToPath(new URL("./fixtures/lock-child.ts", import.meta.url));
const rootID = "ses_000000001234Aa123456789012";
const childID = "ses_000000001233Bb123456789012";
const branchID = "ses_000000001232Cc123456789012";
const originalID = "edecdb20-dea1-4c5c-9600-d9cc8d7015c5";
const replacedID = "2d3444f0-f2b8-455b-a128-5048fab23e4f";
const actor = "agent@fixtures:ses_example";
const digest = "bef01234ab569123";
const start = "134000000000000000";
const openEvent = (dir: string): IscEvent => ({ seq: 1, kind: "job_open", ts: "2026-01-01T12:00:00.000+00:00", by: actor, title: dir });
const opening = (dir: string) => {
  const open = openEvent(dir), actorRecord = { ts: open.ts, by: open.by };
  // cmdInit's single append creates the open + founding join that checkLiveJob requires.
  return [open, { ...actorRecord, kind: "join", seq: 2, start_at: 1, groups: ["main"] },
    { ...actorRecord, kind: "leave", seq: 3 }] satisfies IscEvent[];
};
const encodeEvents = (events: IscEvent[]) => events.map(serializeEvent).join("\n") + "\n";
const make = (session: string, command = "call_a"): Crossing & { owner: Owner } => ({
  owner: { home: digest, session, command }, source: "windows", line: 1000, bytes: 3000, available: 5000,
  processes: [{ pid: 101, name: "fixture.exe", start }],
});
const wsl = (sampledAt: number, home: string, id = rootID): Crossing & { source: "wsl"; owner: Owner } => ({
  source: "wsl", sampledAt, line: 1024 ** 3, bytes: 2 * 1024 ** 3, available: 3 * 1024 ** 3,
  processes: [{ pid: 42, name: "vmmem", start }], owner: { home, session: id, command: "call_wsl" },
});
const privateSentinel = "fixture_$private?do-not-copy";
const minEnv = () => ({ ...systemEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}) });

async function exec(entry: string, args: string[], input?: Uint8Array, env = minEnv()) {
  const p = spawn(process.execPath, ["--no-env-file", entry, ...args], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  p.stdout.on("data", (b) => stdout.push(Buffer.from(b))); p.stderr.on("data", (b) => stderr.push(Buffer.from(b)));
  p.stdin.on("error", () => {}); p.stdin.end(input);
  const exit = await new Promise<number | null>((resolve, reject) => {
    p.once("close", resolve); p.once("error", reject);
  });
  return { exit, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}
async function queue(root: string, id = "host-queue-1", project = "global") {
  const dir = join(root, project, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plan.md"), "# Test plan\n");
  await writeFile(join(dir, "events.jsonl"), encodeEvents(opening(id)));
  return dir;
}
const state = async (dir: string) => replay(await readFile(join(dir, "events.jsonl")));
const posts = (s: Service) => s.requests.filter((r) => r.method === "POST" || r.method === "PATCH");
const boundEnv = (file: string, pid: number) => ({ ISC_HOST_PID: String(pid), OPENCODE_SERVICE_FILE: file });
async function native() {
  const s = serve();
  const { file } = await sourceHome(s, { id: originalID });
  const named = boundEnv(file, s.pid);
  return { s, file, named, reach: new Reach(createHost(named, { expectedInstance: originalID })) };
}
/** Core schema/session.ts has required created/updated, optional archived + parentID. Fake host preserves those fields. */
function session(s: Service, id: string, extra = {}, parentID?: string) {
  const now = Date.now();
  add(s, id, {
    ...(parentID ? { parentID } : {}), time: { created: now - 1000, updated: now }, ...extra,
  });
  s.rows.set(id, [idleRow("msg_fixture", now)]);
}
const until = (ms: number) => Date.now() + ms;
afterEach(stopServices);

test("owner running or yielded is stored, idle root gets a turn, and child is always stored or escalated", async () => {
  const { s, reach } = await native();
  session(s, rootID); session(s, childID, {}, rootID); session(s, branchID, {}, childID);
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("turn admitted");
  expect(posts(s).at(-1)!.body.resume).toBe(true);
  s.active.add(rootID);
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("stored");
  expect(posts(s).at(-1)!.body.resume).toBe(false);
  expect(await routeMemory(reach, make(childID), until(2000))).toBe("caller notified");
  expect(posts(s).at(-1)!.path).toContain(rootID);
  s.active.delete(rootID); s.active.add(childID);
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("stored"); // root waiting on child
  expect(posts(s).at(-1)!.path).toContain(rootID);
  expect(await routeMemory(reach, make(childID), until(2000))).toBe("stored");
  expect(posts(s).at(-1)!.body.text).toContain("not from your director");
  expect(posts(s).at(-1)!.body.resume).toBe(false);
  expect(await routeMemory(reach, make(branchID), until(2000))).toBe("caller notified");
  expect(posts(s).at(-1)!.path).toContain(childID);
  expect(posts(s).at(-1)!.body.text).toContain("not from your director");
  s.active.clear();
  expect(await routeMemory(reach, make(branchID), until(2000))).toBe("turn admitted");
  expect(posts(s).at(-1)!.path).toContain(rootID);
  s.sessions.delete(childID);
  const n = posts(s).length;
  expect(await routeMemory(reach, make(branchID), until(2000))).toContain("not sent");
  expect(await routeMemory(reach, make(childID), until(2000))).toContain("not sent");
  expect(posts(s)).toHaveLength(n);
});

test("archive and undo controls refuse owner and caller; a fresh target read also controls", async () => {
  const { s, reach } = await native();
  session(s, rootID); session(s, childID, {}, rootID);
  const archived = { created: 100, updated: 200, archived: 300 };
  session(s, childID, { time: archived }, rootID);
  expect(await routeMemory(reach, make(childID), until(2000))).toContain("archived");
  session(s, childID, {}, rootID);
  session(s, rootID, { time: archived });
  s.active.add(rootID);
  expect(await routeMemory(reach, make(childID), until(2000))).toContain("archived");
  session(s, rootID, { time: { archived: null } });
  expect(await routeMemory(reach, make(rootID), until(2000))).toContain("unknown");
  session(s, rootID, { revert: { messageID: "msg_stage" } });
  expect(await routeMemory(reach, make(rootID), until(2000))).toContain("refused");
  session(s, rootID);
  let reads = 0;
  s.on = (r) => {
    if (r.path === `/api/session/${rootID}` && ++reads === 2)
      return json({ data: { ...s.sessions.get(rootID), time: archived } });
  };
  expect(await routeMemory(reach, make(rootID), until(2000))).toContain("refused");
  expect(reads).toBe(2);
  expect(posts(s)).toEqual([]);
  s.on = undefined;
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("stored");
  expect(posts(s)).toHaveLength(1);
});

test("same PID and different instance cannot bind; a lost admission is unknown without replay", async () => {
  const { s, reach, file } = await native();
  session(s, rootID);
  await register(s, file, { id: replacedID });
  expect(await routeMemory(reach, make(rootID), until(2000))).toContain("not sent");
  expect(s.requests).toHaveLength(0);
  await register(s, file, { id: originalID });
  s.failing.add(`/api/session/${rootID}/synthetic`);
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("unknown");
  expect(posts(s)).toHaveLength(1);
  s.failing.clear();
  expect(await routeMemory(reach, make(rootID), until(2000))).toBe("turn admitted");
  expect(posts(s)).toHaveLength(2);
  expect(posts(s).every((r) => !r.headers.origin && !r.headers["sec-fetch-site"])).toBe(true);
});

test("Reach passes the earlier absolute cutoff or chain cap without rebuilding it from a second clock read", async () => {
  const { s, named } = await native();
  session(s, rootID);
  const host = createHost(named, { expectedInstance: originalID });
  const realNow = Date.now;
  for (const [outerMs, expectedMs] of [[3_000, 3_000], [12_000, 10_000]] as const) {
    const start = realNow();
    let reads = 0, received: number | undefined;
    const reach = new Reach({ ...host, chain(id, call) {
      received = call.deadline;
      Date.now = realNow;
      return host.chain(id, call);
    } });
    Date.now = () => start + 50 * reads++;
    try {
      expect((await reach.chain(rootID, start + outerMs, true)).complete).toBe(true);
      expect(received).toBe(start + expectedMs);
    } finally { Date.now = realNow; }
  }
});

test.skipIf(!process.env.ACF_SRC)("actual monitor requests pass this Core's RequestSite; cross-site requests do not", async () => {
  const { s, reach } = await native();
  const { RequestSite } = await import(pathToFileURL(join(process.env.ACF_SRC!, "packages", "server", "src", "request-site.ts")).href);
  session(s, rootID);
  expect(await routeMemory(reach, make(rootID), until(4000))).toBe("turn admitted");
  const req = (url: string, headers: Record<string, string>) => ({ url, headers });
  const paths = new Set(s.requests.map((r) => r.path));
  expect(paths.has(`/api/session/${rootID}/synthetic`)).toBe(true);
  expect(paths.has(`/api/session/${rootID}`)).toBe(true);
  for (const r of s.requests) {
    expect(Object.keys(r.headers).filter((k) => k === "origin" || k.startsWith("sec-fetch-"))).toEqual([]);
    expect(RequestSite.rejected(req(r.path, r.headers))).toBe(false);
  }
  const path = `/api/session/${rootID}/synthetic`, host = new URL(s.url).host;
  expect(RequestSite.rejected(req(path, { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", origin: "https://other.example" }))).toBe(true);
  expect(RequestSite.rejected(req(path, { host, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", origin: new URL(s.url).origin }))).toBe(false);
});

test("alert entry checks agent, stdin and matching home before new effects", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  session(s, rootID);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  const label = labels({ OPENCODE_SESSION_ID: rootID, OPENCODE_TOOL_CALL_ID: privateSentinel,
    OPENCODE_SERVICE_FILE: file }, process.platform === "win32" ? "win32" : "linux");
  if (typeof label === "string") throw new Error("valid producer command did not retain ownership");
  const c = make(rootID, label.command);
  const own: Dispatch = { home, crossing: { ...c, owner: { ...c.owner!, home } } };
  const foreign: Dispatch = { ...own, home: digest };
  const env = { ...minEnv(), ...named, ISC_ROOT: root, ISC_MONITOR_INSTANCE: originalID };
  const run = (doc: Dispatch, env2 = env) => exec(alert, [], Buffer.from(JSON.stringify(doc)), env2);
  expect(await run(own, { ...env, OPENCODE_SESSION_ID: rootID } as typeof env)).toEqual({ exit: 2, stdout: "", stderr: "" });
  for (const input of [Buffer.alloc(RECORD_BYTES + 1, 65), Buffer.from(`{"not":"${privateSentinel}"`)]) {
    expect(await exec(alert, [], input, env)).toEqual({ exit: 2, stdout: "", stderr: "" });
  }
  const str = JSON.stringify(own);
  expect(await exec(alert, [], Buffer.from(str.padEnd(RECORD_BYTES + 1, " ")), env)).toEqual({ exit: 2, stdout: "", stderr: "" });
  expect((await state(dir)).messages).toHaveLength(0); expect(posts(s)).toHaveLength(0);
  expect((await run(foreign)).exit).toBe(0); expect(posts(s)).toHaveLength(0);
  expect((await run(own, { ...env, ISC_HOST_PID: String(s.pid + 1) })).exit).toBe(3);
  expect((await exec(alert, [], Buffer.from(str.padEnd(RECORD_BYTES, " ")), env)).exit).toBe(0);
  expect(posts(s)).toHaveLength(1);
  const record = await state(dir);
  expect(record.messages.map((r) => r.tag)).toEqual(["MEMORY", "MEMORY", "MEMORY"]);
  expect(record.messages.map((r) => r.body)).toEqual([
    expect.stringContaining("another home"), expect.stringContaining("not bound"), expect.stringContaining("turn admitted"),
  ]);
  expect(record.claims).toHaveLength(0);
  expect(record.participants.every((p) => !p.active)).toBe(true);
  const text = JSON.stringify({ out: posts(s)[0]!.body, messages: record.messages });
  expect(text).toContain(displayCommand(label.command)); expect(text).not.toContain(label.command);
  expect(text).not.toContain(privateSentinel); expect(text).not.toContain(file);
  expect(memoryNotice(own.crossing!, false, false).length).toBeLessThanOrEqual(800);
});

test("a matched registration whose process the OS reports gone gets no request; the warning still posts, not bound", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  session(s, rootID);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  const c = make(rootID);
  const own: Dispatch = { home, crossing: { ...c, owner: { ...c.owner, home } } };
  const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  await child.exited;
  const dead = child.pid;
  expect(isPositivelyDead(dead)).toBe(true);
  const env = { ...minEnv(), ISC_ROOT: root, ISC_MONITOR_INSTANCE: originalID };
  const run = (scope: Record<string, string>) => exec(alert, [], Buffer.from(JSON.stringify(own)), { ...env, ...scope });
  // The same instance and the same PID in the file and the alert's pin: only the OS's answer differs.
  await register(s, file, { id: originalID, pid: dead });
  expect(await run(boundEnv(file, dead))).toEqual({ exit: 3, stdout: "", stderr: "" });
  expect(s.requests).toHaveLength(0);
  await register(s, file, { id: originalID });
  expect((await run(named)).exit).toBe(0);
  expect(posts(s)).toHaveLength(1);
  expect((await state(dir)).messages.map((r) => r.body)).toEqual([
    expect.stringContaining("not sent (registration not bound)"), expect.stringContaining("turn admitted"),
  ]);
});

test("WSL advisory reports the likely machine but only notifies the matched and unarchived command session", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  const c = wsl(Date.now(), home);
  const { owner, ...sample } = c;
  const env = { ...minEnv(), ...named, ISC_ROOT: root, ISC_MONITOR_INSTANCE: originalID };
  const run = (crossing: Crossing) => exec(alert, [], Buffer.from(JSON.stringify({ home, crossing })), env);
  session(s, rootID);
  expect((await run(c)).exit).toBe(0);
  const requests = posts(s);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.path).toEqual(`/api/session/${rootID}/synthetic`);
  expect(requests[0]!.body.description).toBe("ISC memory monitor · WSL advisory");
  const text = requests[0]!.body.text as string;
  expect(text).toContain("The process selected as likely WSL's machine uses 2.00 GiB private commit");
  expect(text).toContain("If it is WSL, this includes Linux file cache.");
  expect(text).toContain("Host line 1.00 GiB; Windows RAM available 3.00 GiB");
  expect(text).toContain(new Date(sample.sampledAt).toISOString());
  expect(text).toContain("your command call_wsl was the only qualifying labelled agent command with a live WSL launcher");
  expect(text).toContain("It may be unrelated to the rise.");
  expect(text).toMatch(/Check only your own known(?:, still-running WSL work| WSL work, and only if it is still running)\./);
  expect(text).toContain("Do not start WSL or inspect or act on others' work in response.");
  expect(text).toContain("No new authority");
  expect(text.length).toBeLessThanOrEqual(800);

  expect((await run({ ...sample, reason: "unattributed" })).exit).toBe(0);
  expect((await run({ ...sample, owner: { ...owner, home: digest } })).exit).toBe(0);
  const now = Date.now();
  session(s, rootID, { time: { created: now - 1010, updated: now - 10, archived: now } });
  expect((await run(c)).exit).toBe(0);
  s.sessions.delete(rootID);
  expect((await run(c)).exit).toBe(0);
  expect(posts(s)).toHaveLength(1);
  const messages = (await state(dir)).messages;
  expect(messages.map((row) => row.tag)).toEqual(Array.from({ length: 5 }, () => "MEMORY"));
  expect(messages.map((row) => row.body)).toEqual([
    expect.stringContaining("Not a causal attribution. Alert turn admitted."),
    expect.stringContaining("No unique qualifying labelled command of this home to notify."),
    expect.stringContaining("not sent (another home)"),
    expect.stringContaining("not sent (archived or archive state unknown)"),
    expect.stringContaining("not sent (owner or target unavailable)"),
  ]);
});

test("the alert child posts an expired chosen WSL record even without a binding; a fresh one can notify", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  const env = { ...minEnv(), ISC_ROOT: root };
  const bound = { ...env, ...named, ISC_MONITOR_INSTANCE: originalID };
  const run = (sampledAt: number, scope = bound) =>
    exec(alert, [], Buffer.from(JSON.stringify({ home, crossing: wsl(sampledAt, home) })), scope);
  session(s, rootID);
  const aged = Date.now() - 60_000;
  expect(await run(aged)).toEqual({ exit: 0, stdout: "", stderr: "" });
  expect(await run(aged, { ...bound, ISC_MONITOR_INSTANCE: "" })).toEqual({ exit: 0, stdout: "", stderr: "" });
  expect(s.requests).toHaveLength(0);
  expect((await run(Date.now())).exit).toBe(0);
  expect(posts(s)).toHaveLength(1);
  expect((await state(dir)).messages.map((r) => r.body)).toEqual([
    expect.stringContaining("Alert not sent (expired)."), expect.stringContaining("Alert not sent (expired)."),
    expect.stringContaining("Alert turn admitted."),
  ]);
});

test("WSL expiry during binding, chain lookup or the fresh target read still posts; after prepare it is unknown", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  const env = { ...named, ISC_MONITOR_INSTANCE: originalID };
  const realNow = Date.now, t = realNow(), end = t + 60_000, cutoff = t + 5000;
  const target = `/api/session/${rootID}`;
  const record = { home, crossing: wsl(cutoff - 60_000, home) };
  session(s, rootID);
  for (const [path, nth, mutated] of [
    ["/api/info", 1, false], [target, 1, false], [target, 2, false], [`${target}/synthetic`, 1, true],
  ] as const) {
    let now = t, visits = 0, hit = false;
    s.requests.length = 0;
    s.on = (req) => {
      if (req.path === path && ++visits === nth) { now = cutoff; hit = true; }
    };
    Date.now = () => now;
    try {
      expect(await dispatchMemory(root, record, end, env)).toBe(0);
      expect(hit).toBe(true);
      expect(posts(s)).toHaveLength(mutated ? 1 : 0);
      const saved = await state(dir);
      expect(saved.messages.at(-1)?.body?.endsWith(mutated ? "Alert unknown." : "Alert not sent (expired).")).toBe(true);
      expect(saved.participants.every((p) => !p.active)).toBe(true);
    } finally { Date.now = realNow; }
  }
  // A reading whose timestamp is later because of wall-clock skew does not extend the child's own deadline.
  let now = t;
  s.requests.length = 0;
  s.on = (req) => { if (req.path === target) now = cutoff; };
  Date.now = () => now;
  try {
    expect(await dispatchMemory(root, { home, crossing: wsl(t + 1, home) }, cutoff, env)).toBe(4);
    expect(s.requests.some((r) => r.path === target)).toBe(true);
    expect(posts(s)).toHaveLength(0);
    expect((await state(dir)).messages).toHaveLength(4);
  } finally { Date.now = realNow; }
});

test("two finished WSL subagents at separate rises can each notify their shared caller", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  session(s, rootID); session(s, childID, {}, rootID); session(s, branchID, {}, rootID);
  s.active.add(rootID);
  const now = Date.now(), env = { ...named, ISC_MONITOR_INSTANCE: originalID };
  for (const id of [childID, branchID]) {
    expect(await dispatchMemory(root, { home, crossing: wsl(now, home, id) }, now + 60_000, env)).toBe(0);
  }
  expect(posts(s).map((r) => r.path)).toEqual([`/api/session/${rootID}/synthetic`, `/api/session/${rootID}/synthetic`]);
  expect(posts(s).map((r) => r.body.text)).toEqual([childID, branchID].map((id) => expect.stringContaining(`of subagent ${id}`)));
  expect((await state(dir)).messages.map((r) => r.body)).toEqual(
    [childID, branchID].map((id) => expect.stringContaining(`${id}, command call_wsl. Not a causal attribution. Alert caller notified.`)),
  );
});

test("longest displayable identity and three largest processes fit the alert without eliding the identifying facts", () => {
  const command = "x".repeat(128);
  const c = crossing({ ...make(childID, command), source: "linux",
    bytes: Number.MAX_SAFE_INTEGER, line: Number.MAX_SAFE_INTEGER - 1, available: Number.MAX_SAFE_INTEGER,
    processes: Array.from({ length: 3 }, (_, i) => ({ pid: 4294967295 - i, start: "9999999999999999999", name: "z".repeat(64) })),
  });
  expect(c).toBeDefined();
  const text = memoryNotice(c!, true, true);
  expect(text.length).toBeLessThanOrEqual(800);
  expect(text).toContain(command);
  expect(text).toContain(childID);
  expect(text).toContain("4294967293");
});

test("the alert child delivers valid WSL advisories to a root caller and the maximum form to a nested caller", async () => {
  const { s, file, named } = await native(), root = await tempHome(), dir = await queue(root);
  const home = homeDigest(file, process.platform === "win32" ? "win32" : "linux")!;
  session(s, rootID); session(s, childID, {}, rootID); session(s, branchID, {}, childID);
  const ordinary = wsl(Date.now(), home, childID), command = "x".repeat(128);
  const maximum = {
    ...wsl(8_640_000_000_000_000, home, branchID),
    bytes: Number.MAX_SAFE_INTEGER, line: Number.MAX_SAFE_INTEGER - 1, available: Number.MAX_SAFE_INTEGER,
    processes: [{ pid: 0xffff_ffff, name: "VmmemWSL", start: "9999999999999999999" }],
    owner: { home, session: branchID, command },
  };
  const env = { ...minEnv(), ...named, ISC_MONITOR_INSTANCE: originalID, ISC_ROOT: root };
  for (const [row, caller] of [[ordinary, rootID], [maximum, childID]] as const) {
    s.active.clear(); s.active.add(caller);
    const run = await exec(alert, [], Buffer.from(JSON.stringify({ home, crossing: row })), env);
    expect(run).toEqual({ exit: 0, stdout: "", stderr: "" });
  }
  const sent = posts(s);
  expect(sent.map((r) => r.path)).toEqual([rootID, childID].map((id) => `/api/session/${id}/synthetic`));
  expect(sent.map((r) => r.body.resume)).toEqual([false, false]);
  expect(sent[0]!.body.text).toContain("(automated; no reply needed)");
  expect(sent[0]!.body.text).toContain(`command call_wsl of subagent ${childID}`);
  const text = sent[1]!.body.text;
  expect(text).toContain("(not from your director; no reply)");
  expect(text.length).toBeLessThanOrEqual(800);
  expect(text).toContain(`command ${command} of subagent ${branchID}`);
  expect(text).toContain(`"VmmemWSL" (PID 4294967295, start `);
  expect(text).toContain("8388608.00 GiB private commit");
  expect((await state(dir)).messages.map((r) => r.body)).toEqual(
    [childID, branchID].map((id) => expect.stringMatching(new RegExp(`${id}.*Alert caller notified\\.$`))),
  );
});

test("the deadline can refuse a new write but cannot interrupt a started lock step or skip leaving", async () => {
  const root = await tempHome(), job = await queue(root), lock = join(job, ".lock");
  const record: Dispatch = { home: digest, crossing: make(rootID) };
  expect(await postMemory(root, record, "positive lock control", 1500, () => 1000)).toBe(true);
  let check = 0;
  expect(await postMemory(root, record, "outside operation deadline", 1500, () => ++check >= 3 ? 1500 : 1000)).toBe(false);
  check = 0;
  let unlock: ReturnType<typeof setTimeout> | undefined, lockDelaySettled = false;
  const now = () => {
    check++;
    if (check === 3) {
      // Same path a competing writer creates; timed release before the real lock retries.
      writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
      unlock = setTimeout(() => { void unlink(lock).then(() => { lockDelaySettled = true; }); }, 40);
      return 1000;
    }
    return lockDelaySettled ? 2000 : 1000;
  };
  // The ordinary 60s deadline does not interrupt a write step already taking the lock.
  try {
    expect(await postMemory(root, record, "admitted write finishes", 1500, now)).toBe(true);
    expect(lockDelaySettled).toBe(true);
  } finally { clearTimeout(unlock); }
  expect((await state(job)).events.slice(3).map((e) => e.kind)).toEqual(["join", "message", "leave", "join", "leave", "join", "message", "leave"]);
  expect((await state(job)).participants.every((p) => !p.active)).toBe(true);
});

function startLockProcess(dir: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--no-env-file", lockChild, dir], { env: minEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    p.once("error", reject);
    p.once("exit", (code) => { if (code !== null && code !== 0) reject(new Error(`lock child exited ${code}`)); });
    p.stdout!.once("data", (b) => {
      if (String(b).startsWith("held")) resolve(p);
      else reject(new Error("lock child did not reach owned append lock"));
    });
  });
}

test("dead writer owns the stale lock, not the service; live writer holds it even past the age floor", async () => {
  const root = await tempHome(), dir = await queue(root), file = join(dir, ".lock");
  const p = await startLockProcess(dir), exit = new Promise<void>((done) => p.once("exit", () => done()));
  try {
    expect((await readFile(file, "utf8")).trim()).toBe(String(p.pid));
    const stale = new Date(Date.now() - 31000);
    await utimes(file, stale, stale);
    const record: Dispatch = { home: digest, crossing: make(rootID) };
    await expect(postMemory(root, record, "while live", until(3000))).rejects.toThrow("append lock is held");
    expect((await readFile(file, "utf8")).trim()).toBe(String(p.pid));
    p.kill(); await exit;
    expect(isPositivelyDead(p.pid!)).toBe(true);
    expect(await postMemory(root, record, "after writer exited", until(3000))).toBe(true);
    expect((await state(dir)).messages.map((r) => r.body)).toEqual(["after writer exited"]);
  } finally { if (p.exitCode === null && p.signalCode === null) { p.kill(); await exit; } }
}, 10000);

test("no queue is a no-op; two homes keep separate memberships and an abandoned same-home join clears", async () => {
  const root = await tempHome();
  const record: Dispatch = { home: digest, crossing: make(rootID) };
  expect(await postMemory(root, record, "not created", until(5000))).toBe(false);
  const dir = await queue(root);
  const a = `memory-monitor@isc:memory-monitor-${digest}`, other = "a12bf167849860b1", b = `memory-monitor@isc:memory-monitor-${other}`;
  for (const by of [a, b]) {
    const res = await exec(cli, ["--root", root, "join", "--job", "global/host-queue-1", "--uuid", by]);
    expect(res.exit).toBe(0);
  }
  expect(await postMemory(root, record, "a post", until(5000))).toBe(true);
  const afterA = await state(dir);
  expect(afterA.bySession.get(a.split(":")[1]!)?.active).toBe(false);
  expect(afterA.bySession.get(b.split(":")[1]!)?.active).toBe(true);
  expect(await postMemory(root, { ...record, home: other }, "b post", until(5000))).toBe(true);
  expect((await state(dir)).participants.every((p) => !p.active)).toBe(true);
});

test("the same over-limit text is admitted as a generated MEMORY post and refused as caller input", async () => {
  const root = await tempHome(), dir = await queue(root), config = join(await tempHome(), "opencode");
  await mkdir(config);
  await writeFile(join(config, "isc.jsonc"), '{"message":{"maxBodyChars":32}}');
  const env = { ...minEnv(), XDG_CONFIG_HOME: join(config, ".."), ISC_ROOT: root };
  expect((await exec(cli, ["join", "--job", "global/host-queue-1", "--uuid", actor], undefined, env)).exit).toBe(0);

  const other = "fedcba0987654321", c = make(rootID);
  const record: Dispatch = { home: digest, crossing: { ...c, owner: { ...c.owner, home: other } } };
  expect((await exec(alert, [], Buffer.from(JSON.stringify(record)), env)).exit).toBe(0);
  const message = (await state(dir)).messages[0]!;
  expect(message.tag).toBe("MEMORY");
  expect(message.body).toContain("another home");
  expect([...message.body!].length).toBeGreaterThan(32);

  const write = (body: string) => exec(cli, ["write", "--job", "global/host-queue-1", "--uuid", actor,
    "--tag", "TEST", "--", body], undefined, env);
  const refused = await write(message.body!);
  expect(refused.exit).not.toBe(0);
  expect(refused.stderr).toContain("32");
  expect((await write("x".repeat(32))).exit).toBe(0);
  expect((await state(dir)).messages.map((row) => row.tag)).toEqual(["MEMORY", "TEST"]);
});

test("actual rollover window keeps the attempt and its cleanup on the selected job", async () => {
  const root = await tempHome(), old = await queue(root), successor = join(root, "global", "host-queue-2");
  expect((await exec(cli, ["--root", root, "join", "--job", "global/host-queue-1", "--uuid", actor])).exit).toBe(0);
  const record: Dispatch = { home: digest, crossing: make(rootID) };
  let clocks = 0;
  const now = () => {
    if (++clocks === 3) {
      // The joined writer has released its lock. With no other processes writing this
      // fixture, put the accepted close + next job at exactly this boundary.
      appendFileSync(join(old, "events.jsonl"),
        serializeEvent({ kind: "job_close", seq: 6, by: actor, ts: nowTs() }) + "\n");
      mkdirSync(successor);
      writeFileSync(join(successor, "plan.md"), "# Successor\n");
      writeFileSync(join(successor, "events.jsonl"), encodeEvents(opening("second")));
    }
    return 1000;
  };
  await expect(postMemory(root, record, "missed old queue", 2000, now)).rejects.toThrow("closed");
  const oldState = await state(old);
  expect(oldState.closed).toBe(true);
  expect(oldState.bySession.get(`memory-monitor-${digest}`)?.active).toBe(false);
  expect(oldState.messages).toEqual([]);
  expect((await state(successor)).events.map((e) => e.kind)).toEqual(["job_open", "join", "leave"]);
  expect(await postMemory(root, record, "next crossing", until(5000))).toBe(true);
  expect((await state(successor)).messages.map((r) => r.body)).toEqual(["next crossing"]);
});

test("plugin cannot load the service client, including via the CLI-only queue edge", async () => {
  const root = fileURLToPath(new URL("../../src/", import.meta.url));
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "bun", minifyWhitespace: true });
  const imports = (text: string) => transpiler.scan(text).imports;
  expect(imports(`import type { HostCall } from "./host.js";
      import { Reach } from "./reach.js"; export const run = () => Reach;`).map((i) => i.path)).toEqual(["./reach.js"]);
  const usesQueueReach = (text: string) => /\bQueueReach\b/.test(transpiler.transformSync(text));
  expect(usesQueueReach('import type { QueueReach } from "./queue.js"; export type Peer = QueueReach;')).toBe(false);
  expect(usesQueueReach('import { QueueReach as Peer } from "./queue.js"; export const client = Peer;')).toBe(true);
  const lazy = new Map<string, { from: string; to: string; specifier: string }>();
  const visit = async (file: string, seen = new Set<string>(), noteLazy = false, followLazy = false): Promise<Set<string>> => {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = await readFile(file, "utf8");
    for (const { path, kind } of imports(text)) {
      if (!path.startsWith(".")) continue;
      const next = fileURLToPath(new URL(path.replace(/\.js$/, ".ts"), pathToFileURL(file)));
      if (kind === "dynamic-import" && !followLazy) {
        if (noteLazy) lazy.set(`${file}\n${next}`, { from: file, to: next, specifier: path });
      } else if (kind !== "require-resolve") {
        await visit(next, seen, noteLazy, followLazy);
      }
    }
    return seen;
  };
  const holder = join(root, "monitor", "holder.ts");
  const plugin = await visit(join(root, "v2", "plugin-entry.ts"), await visit(holder, new Set(), true), true);
  const alertDeps = await visit(alert), client = join(root, "core", "host.ts"), reach = join(root, "core", "reach.ts");
  expect(plugin.has(holder)).toBe(true);
  expect([...plugin].filter((path) => path === client || path === reach)).toEqual([]);
  expect(plugin.has(alert)).toBe(false);
  expect(alertDeps.has(client)).toBe(true);
  const reachesClient = [];
  for (const edge of lazy.values()) {
    const loaded = await visit(edge.to, new Set(), false, true);
    if (loaded.has(client) || loaded.has(reach)) reachesClient.push(edge);
  }
  // QueueReach.notify is a CLI-only call, already lazy in the baseline. A new path to
  // the service client must not quietly inherit this one method's exception.
  const queueModule = join(root, "core", "queue.ts");
  expect(reachesClient).toEqual([{ from: queueModule, to: reach, specifier: "./reach.js" }]);
  const queueText = await readFile(queueModule, "utf8");
  expect(queueText).not.toMatch(/\bnew\s+QueueReach\b/);
  expect(queueText).toMatch(
    /private async notify\([^\n]*\) \{\s*const started =[^\n]*\s*try \{\s*const \{ routePointers \} = await import\("\.\/reach\.js"\);/,
  );
  // Importing queue constants is fine. Calling the queue's CLI-only delivery class
  // would evaluate the client through the existing lazy edge instead of adding one.
  const clients = [];
  for (const file of plugin) if (file !== queueModule && usesQueueReach(await readFile(file, "utf8"))) clients.push(file);
  expect(clients).toEqual([]);
});
