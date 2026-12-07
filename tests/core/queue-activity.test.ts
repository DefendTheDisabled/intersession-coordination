/**
 * Idle release and acf-opencode's activity read (CP-ocp-130): a holder that reads idle but is still owed an attached
 * command's result, or has a subagent job running, keeps its claim; a service without the read keeps the rule before it;
 * an answer that cannot be used releases nothing. Through the production path: waitForTurn, QueueReach, Reach and the
 * built-in host, against an in-test service whose activity answers have the live service's shape (helpers/activity.ts).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idleReleaseReason, nowTs } from "../../src/core/model.js";
import { QueueReach, type QueueRuntime, waitForTurn } from "../../src/core/queue.js";
import { replay } from "../../src/core/replay.js";
import { createHost } from "../../src/core/host.js";
import { Reach } from "../../src/core/reach.js";
import { add, idleRow, json, register, serve, sourceHome, stopServices } from "../helpers/fake-service.js";
import { ACTIVITY, activityPage, activityRecord, answerActivity, type Counts } from "../helpers/activity.js";
import { A, B, T, base, chain, claim, encode, fake, node, type Input } from "../helpers/reach-fixtures.js";

const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); await stopServices(); });
const at = (minutes: number) => nowTs(new Date(T + minutes * 60_000));
async function fixture(...rows: Input[]) {
  const root = await mkdtemp(join(tmpdir(), "isc-queue-activity-")); roots.push(root);
  await writeFile(join(root, "owner.json"), JSON.stringify({ owner: "fixture-owner-b" }));
  const dir = join(root, "global", "host-queue-1"); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), encode([...base.map((r) => ({ ...r, ts: at(-60) })), ...rows])); await writeFile(join(dir, "plan.md"), "");
  return dir;
}
const from = async (dir: string) => replay(await readFile(join(dir, "events.jsonl")));
/** A virtual clock; `advance` lets a stand-in answer take time. */
function clock() {
  let mono = 0;
  const r: QueueRuntime = { now: () => T + mono, monotonic: () => mono, status: () => "unknown", pollMs: 1000, refreshMs: 30_000,
    sleep: async (ms) => { mono += ms; } };
  return Object.assign(r, { advance: (ms: number) => { mono += ms; } });
}
// A holds a claim it started well before its session went idle at T-20; B waits behind it.
const rows = () => [claim(A, { ts: at(-40) }), { kind: "start", claim: 6, ts: at(-35) } as Input, claim(B, { ts: at(-19) })];
const IDLE = T - 20 * 60_000;
const released = async (dir: string) => (await from(dir)).events.filter((e) => e.kind === "release" && e.reason?.startsWith("idle release:"));

/** B waits for A's claim; the holder's session ses_a reads idle on the in-test service, which answers the activity read with `answer`. */
async function wait(answer?: Parameters<typeof answerActivity>[1]) {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_a"); s.rows.set("ses_a", [idleRow("msg_i", IDLE)]);
  if (answer) answerActivity(s, answer);
  const dir = await fixture(...rows()), r = clock();
  const result = await waitForTurn(dir, { supplied: B }, 150_000, () => {}, r, undefined,
    new QueueReach(new Reach(createHost({ XDG_STATE_HOME: state })), true, () => {}, r)).catch((e) => e);
  return { s, file, result, mono: r.monotonic(), releases: await released(dir), reads: s.requests.filter((q) => q.path === ACTIVITY) };
}
const page = (counts: Counts) => activityPage([activityRecord("ses_a", counts)]);
const reason = idleReleaseReason("ses_a", nowTs(new Date(IDLE)));

test("an attached command still owed keeps the claim; once its result is delivered, a fresh pair releases", async () => {
  const kept = await wait(() => page({ commands: 1 }));
  expect(kept.releases).toHaveLength(0);
  expect(kept.result.code).toBe("LOCKED");
  expect(kept.result.message).toContain("holder idle: not idle: 1 attached command(s) owed");
  // Every sample read the holder's activity, by its session ID alone.
  expect(kept.reads.length).toBeGreaterThanOrEqual(2);
  expect(kept.reads.every((q) => q.method === "GET" && new URLSearchParams(q.search).get("sessionID") === "ses_a")).toBe(true);
  // Delivered between samples: the sample that saw it owed counts for nothing, so the pair starts one minute later.
  let n = 0;
  const later = await wait(() => page({ commands: n++ === 0 ? 1 : 0 }));
  expect(later.releases).toHaveLength(1);
  expect(later.result.warning?.release.reason).toBe(reason);
  expect(later.mono).toBe(120_000);
  // Nothing owed from the start: the ordinary pair, one minute apart.
  const none = await wait(() => page({}));
  expect(none.releases).toHaveLength(1);
  expect(none.mono).toBe(60_000);
});

test("a detached background command alone keeps the rule before it: the idle holder is released (SPEC AC 64)", async () => {
  const r = await wait(() => page({ background: 1 }));
  expect(r.releases).toHaveLength(1);
  expect(r.result.warning?.release.reason).toBe(reason);
  expect(r.mono).toBe(60_000);
});

test("a running subagent job keeps the claim; an owed subagent result with no job running does not", async () => {
  const running = await wait(() => page({ running: 1, owedSubagents: 1 }));
  expect(running.releases).toHaveLength(0);
  expect(running.result.message).toContain("holder idle: not idle: 1 subagent(s) running");
  const both = await wait(() => page({ running: 2, commands: 3 }));
  expect(both.result.message).toContain("holder idle: not idle: 3 attached command(s) owed, 2 subagent(s) running");
  const owed = await wait(() => page({ owedSubagents: 1 }));
  expect(owed.releases).toHaveLength(1);
});

test("a run open in the activity answer keeps the claim, though the chain read just before found the session idle", async () => {
  const r = await wait(() => page({ open: true }));
  expect(r.releases).toHaveLength(0);
  expect(r.result.message).toContain("holder idle: not idle: a run is open");
  const all = await wait(() => page({ open: true, commands: 1, running: 1 }));
  expect(all.result.message).toContain("holder idle: not idle: a run is open, 1 attached command(s) owed, 1 subagent(s) running");
});

test("a service without the activity read (404, with or without a body) keeps the rule before it", async () => {
  for (const missing of [() => json({}, 404), () => new Response(null, { status: 404 }), undefined]) {
    const r = await wait(missing);
    expect(r.releases).toHaveLength(1);
    expect(r.result.warning?.release.reason).toBe(reason);
    expect(r.mono).toBe(60_000);
    expect(r.reads.length).toBeGreaterThanOrEqual(2); // asked, and answered 404
  }
});

test("an activity answer that cannot be used releases nothing", async () => {
  const good = activityRecord("ses_a");
  const variants: Record<string, Parameters<typeof answerActivity>[1]> = {
    "500": () => json({}, 500),
    "400": () => json({ name: "InvalidRequestError", data: { message: "sessionID", field: "sessionID" } }, 400),
    "401": () => json({}, 401),
    "204, no body": () => new Response(null, { status: 204 }),
    "200, empty body": () => new Response("", { status: 200, headers: { "content-type": "application/json" } }),
    "no run": () => activityPage([{ ...good, run: undefined }]),
    "run open as text": () => activityPage([{ ...good, run: { open: "false", stopping: false } }]),
    "not JSON": () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
    "invalid JSON": () => new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
    "wrapped in data": () => ({ data: activityPage([good]) }),
    "session missing": () => activityPage([], ["ses_a"]),
    "another session": () => activityPage([activityRecord("ses_b")]),
    "two records": () => activityPage([good, good]),
    "listed and missing": () => activityPage([good], ["ses_a"]),
    "no owed": () => activityPage([{ ...good, owed: undefined }]),
    "no subagents": () => activityPage([{ ...good, subagents: undefined }]),
    "commands as text": () => activityPage([{ ...good, owed: { subagents: 0, commands: "0" } }]),
    "negative commands": () => activityPage([{ ...good, owed: { subagents: 0, commands: -1 } }]),
    "fractional running": () => activityPage([{ ...good, subagents: { running: 0.5 } }]),
    "no missing list": () => ({ sessions: [good], coverage: { unresolvedInstances: 0, complete: true } }),
  };
  for (const [name, answer] of Object.entries(variants)) {
    const r = await wait(answer);
    expect(r.releases, name).toHaveLength(0);
    expect(r.result.code, name).toBe("LOCKED");
    expect(r.result.message, name).toContain("holder idle: unknown (service: ");
    expect(r.reads.length, name).toBeGreaterThanOrEqual(1);
  }
});

test("the activity read must come from the chain's service incarnation; a replaced service starts a fresh pair", async () => {
  let replaced = false;
  let file = "";
  const s = serve(), home = await sourceHome(s); file = home.file; add(s, "ses_a"); s.rows.set("ses_a", [idleRow("msg_i", IDLE)]);
  // The registration is replaced while the first activity read is answered: that read is not evidence.
  answerActivity(s, async () => { if (!replaced) { replaced = true; await register(s, file, { id: "srv_2" }); } return page({}); });
  const dir = await fixture(...rows()), r = clock();
  const result = await waitForTurn(dir, { supplied: B }, 150_000, () => {}, r, undefined,
    new QueueReach(new Reach(createHost({ XDG_STATE_HOME: home.state })), true, () => {}, r)).catch((e) => e);
  expect(await released(dir)).toHaveLength(1);
  expect(result.warning?.release.reason).toBe(reason);
  expect(r.monotonic()).toBe(120_000);
  // In memory: an activity read bound to another incarnation than the chain's never counts.
  const f = fake({}, { work: async () => ({ result: "read", open: false, commands: 0, subagents: 0, incarnation: "another" }) });
  const dir2 = await fixture(...rows()), r2 = clock();
  const kept = await waitForTurn(dir2, { supplied: B }, 150_000, () => {}, r2, undefined, new QueueReach(f.reach, true, () => {}, r2)).catch((e) => e);
  expect(await released(dir2)).toHaveLength(0);
  expect(kept.message).toContain("holder idle: unknown (service: service changed during lookup)");
});

test("the built-in host's activity read: one authenticated GET naming the session; 404 is absent; anything else unusable is unknown", async () => {
  const call = () => ({ signal: new AbortController().signal, deadline: Date.now() + 10_000 });
  const s = serve({ password: "pw" }), home = await sourceHome(s), host = createHost({ XDG_STATE_HOME: home.state });
  let answer: () => Response | object | Promise<object> = () => page({ commands: 2, running: 1 });
  answerActivity(s, () => answer());
  const read = await host.work("ses_a", call());
  expect(read).toMatchObject({ result: "read", open: false, commands: 2, subagents: 1 });
  expect(typeof (read as { incarnation?: unknown }).incarnation).toBe("string");
  const q = s.requests.filter((r) => r.path === ACTIVITY);
  expect(q).toHaveLength(1);
  expect(q[0]!.method).toBe("GET");
  expect(q[0]!.search).toBe("?sessionID=ses_a");
  expect(q[0]!.headers.authorization).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);
  expect(q[0]!.headers["x-opencode-directory"]).toBeUndefined();
  // Nothing is sent but reads.
  expect(s.requests.every((r) => r.method === "GET")).toBe(true);
  answer = () => json({}, 404);
  expect(await host.work("ses_a", call())).toMatchObject({ result: "absent", incarnation: (read as { incarnation: string }).incarnation });
  answer = () => new Response(null, { status: 204 }); // an empty success is not a missing route
  expect(await host.work("ses_a", call())).toEqual({ result: "unknown", reason: "malformed activity of ses_a" });
  for (const bad of [{ owed: { subagents: 0, commands: -1 } }, { run: { stopping: false } }, { run: { open: 1, stopping: false } }]) {
    answer = () => activityPage([{ ...activityRecord("ses_a"), ...bad }]);
    expect(await host.work("ses_a", call())).toEqual({ result: "unknown", reason: "malformed activity of ses_a" });
  }
  // The registration changes while the read is answered: the answer is not evidence for either service.
  answer = async () => { await register(s, home.file, { id: "srv_2" }); return page({}); };
  const changed = await host.work("ses_a", call());
  expect(changed).toEqual({ result: "unknown", reason: "service changed during lookup" });
});

test("the activity read follows a positive idle chain only; a malformed or late host answer is unknown", async () => {
  // Not idle by the chain: no activity read is made.
  const busy = fake({ ses_a: chain(node("ses_a", null, { busyUnder: 1 })) });
  const d1 = await fixture(...rows()), r1 = clock();
  await expect(waitForTurn(d1, { supplied: B }, 150_000, () => {}, r1, undefined, new QueueReach(busy.reach, true, () => {}, r1))).rejects.toMatchObject({ code: "LOCKED" });
  expect(busy.calls.filter((c) => c.kind === "work")).toHaveLength(0);
  // Idle: one activity read for the holder's session after each chain read of it.
  const idle = fake();
  const d2 = await fixture(...rows()), r2 = clock();
  await waitForTurn(d2, { supplied: B }, 150_000, () => {}, r2, undefined, new QueueReach(idle.reach, true, () => {}, r2));
  const holder = idle.calls.filter((c) => c.session === "ses_a" && (c.kind === "chain" || c.kind === "work")).map((c) => c.kind);
  // The release's pointer to the holder reads its chain once more, to route; it reads no activity.
  expect(holder).toEqual(["chain", "work", "chain", "work", "chain"]);
  expect(await released(d2)).toHaveLength(1);
  // The next observation is due a minute after the whole observation, activity read included, completed: a first read
  // that takes nine seconds moves the pair's second answer, and the release, to 69 seconds.
  const slow = clock(); let reads = 0;
  const late = fake({}, { work: async () => { if (reads++ === 0) slow.advance(9_000);
    return { result: "read", open: false, commands: 0, subagents: 0, incarnation: "fixture-incarnation" }; } });
  const d3 = await fixture(...rows());
  await waitForTurn(d3, { supplied: B }, 150_000, () => {}, slow, undefined, new QueueReach(late.reach, true, () => {}, slow));
  expect(await released(d3)).toHaveLength(1);
  expect(slow.monotonic()).toBe(69_000);
  // A host answer of the wrong shape, or none within the budget, is unknown.
  for (const work of [async () => ({ result: "read", open: false, commands: -1, subagents: 0, incarnation: "fixture-incarnation" }) as never,
    async () => ({ result: "read", commands: 0, subagents: 0, incarnation: "fixture-incarnation" }) as never,
    async () => ({ result: "absent" }) as never, () => new Promise<never>(() => {})]) {
    const f = fake({}, { work });
    const d = await fixture(...rows()), r = clock();
    const kept = await waitForTurn(d, { supplied: B }, 150_000, () => {}, r, undefined, new QueueReach(f.reach, true, () => {}, r)).catch((e) => e);
    expect(await released(d)).toHaveLength(0);
    expect(kept.message).toContain("holder idle: unknown (service: ");
  }
});
