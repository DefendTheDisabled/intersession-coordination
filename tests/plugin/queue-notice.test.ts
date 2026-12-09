/** Personal queue lines, bounded lapse display and native key discrimination. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { nowTs } from "../../src/core/model.js";
import { LAPSE_REASON } from "../../src/core/queue.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import { noticeKey, noticeSet, unreadSet } from "../../src/plugin/stored-notice.js";
import { type Context, setup, type SyntheticNotice } from "../../src/v2/plugin.js";

const A = "A@demo:ses_a", B = "B@demo:ses_b";
const T = Date.now() - 45 * 60_000;
const event = (seq: number, kind: string, fields: object = {}, minutes = 0) => JSON.stringify({ seq, kind, ts: nowTs(new Date(T + minutes * 60_000)), by: A, ...fields }) + "\n";
const BASE = event(1, "job_open") + event(2, "join", { groups: ["main"], start_at: 1 }) + event(3, "join", { by: B, groups: ["main"], start_at: 1 });
const claim = (seq: number, by = A, minutes = 0) => event(seq, "claim", { by, class: "gpu", eta: 5, note: "fixture work" }, minutes);
const time = (minutes: number) => { const d = new Date(T + minutes * 60_000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const turn = (seq: number, minutes: number, job = "demo/queue") => `your machine turn has come (claim ${seq}, ${job}): run isc wait --job ${job} --timeout 1 by ${time(minutes)} or it passes to the next claim`;
const lapsed = (seq: number, minutes: number) => `your machine claim ${seq} lapsed at ${time(minutes)}; hold again if you still need the machine`;
let scratch: string, root: string, xdg: string, previousXdg: string | undefined;
const cleanups: (() => Promise<void>)[] = [];
const path = () => join(root, "demo", "queue", "events.jsonl");
async function fixture(text: string, project = "demo", id = "queue") {
  resetCache(); const dir = join(root, project, id); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plan.md"), ""); await writeFile(join(dir, "events.jsonl"), text);
}
const append = (text: string) => appendFile(path(), text);
const scan = (session = "ses_a", now?: number) => scanRoot(root, session, () => {}, now);

class V2Host {
  hooks = new Map<string, (event: unknown) => Promise<void>>();
  calls: SyntheticNotice[] = [];
  rows: { id: string; type: string }[] = [];
  constructor(readonly records: SyntheticNotice[] = []) {}
  async activate() {
    const registration = { dispose: async () => {} };
    const ctx: Context = {
      location: { directory: scratch }, skill: { transform: async () => registration },
      session: {
        hook: async (name, action) => { this.hooks.set(name, action as (e: unknown) => Promise<void>); return registration; },
        context: async () => this.rows,
        synthetic: async (input) => {
          this.calls.push(structuredClone(input));
          if (!this.records.some((r) => r.sessionID === input.sessionID && r.metadata.stored_notice.key === input.metadata.stored_notice.key)) this.records.push(structuredClone(input));
          return {};
        },
      },
      shell: { hook: async () => registration },
      event: { subscribe: ({ signal } = {}) => ({ async *[Symbol.asyncIterator]() {
        if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      } }) },
    };
    const cleanup = await setup(ctx); if (cleanup) cleanups.push(cleanup); return this;
  }
  async context(sessionID = "ses_a") { await this.hooks.get("context")!({ sessionID }); }
  async prompt(sessionID = "ses_a") {
    const event = { sessionID, notices: [] as { text: string; stored_notice: { key: string } }[] };
    await this.hooks.get("prompt")!(event); return event.notices;
  }
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "isc-queue-notice-"));
  await writeFile(join(scratch, "owner.json"), JSON.stringify({ owner: "fixture-owner-a", kind: "queue-notice-unit" }));
  root = join(scratch, "root"); xdg = join(scratch, "xdg"); await mkdir(join(xdg, "opencode"), { recursive: true });
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false } }));
  previousXdg = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = xdg; resetCache();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
  resetCache(); await rm(scratch, { recursive: true, force: true });
});

test("queue scan derives a local ten-minute deadline from becoming holder, not claiming; no queue writes or unread", async () => {
  await fixture(BASE + claim(4) + event(5, "start", { claim: 4 }) + claim(6, B, 1) + event(7, "release", { claim: 4 }, 30));
  const before = await readFile(path()), jobs = await scan("ses_b");
  expect(jobs).toHaveLength(1); expect(jobs[0]!.queueLine).toEqual({ kind: "turn", claim: 6, text: turn(6, 40) });
  expect(jobs[0]!.unread).toEqual([]); expect(unreadSet(jobs).size).toBe(0);
  expect(noticeSet(jobs)).toEqual(new Set(["demo/queue#turn:6"]));
  const text = renderNotice(jobs, DEFAULT_VALUES.notice);
  expect(text).toContain("ISC · 1 job with updates"); expect(text).toContain(turn(6, 40)); expect(text).not.toContain("isc read --job");
  const state = replay(before); expect(state.messages).toEqual([]); expect(state.warnings).toEqual([]);
  for (const p of state.participants) expect(unreadFor(state, p)).toEqual([]);
  expect(await readFile(path())).toEqual(before);
});

test("lapse line is only for the latest own claim and a recorded lapse; scans do not expire old turns", async () => {
  await fixture(BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10));
  expect((await scan())[0]!.queueLine).toEqual({ kind: "lapsed", claim: 4, text: lapsed(4, 10) });
  expect((await scan())[0]!.queueLine!.text).toBe(lapsed(4, 10));
  await append(claim(6, B, 11) + claim(7, A, 12)); expect(await scan()).toEqual([]);
  await append(event(8, "release", { claim: 7 }, 13)); expect(await scan()).toEqual([]);
  await fixture(BASE + claim(4)); const before = await readFile(path());
  expect((await scan())[0]!.queueLine!.text).toBe(turn(4, 10)); expect(await readFile(path())).toEqual(before);
});

test("queue notice identity follows session across a renamed join and remains job-scoped", async () => {
  await fixture(BASE + claim(4) + event(5, "join", { by: "Renamed@other:ses_a", groups: ["main"], start_at: 1 }));
  await fixture(BASE + claim(4), "other", "queue"); const jobs = await scan();
  expect(jobs).toHaveLength(2); expect(jobs.map((j) => j.queueLine!.text)).toContain(turn(4, 10, "other/queue"));
  expect(noticeSet(jobs)).toEqual(new Set(["demo/queue#turn:4", "other/queue#turn:4"]));
});

test("lapse display is present before sixty minutes, absent at the boundary, and leave clears it sooner", async () => {
  const raw = BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10);
  await fixture(raw); expect((await scan("ses_a", T + 70 * 60_000 - 1))[0]!.queueLine!.text).toBe(lapsed(4, 10));
  expect(await scan("ses_a", T + 70 * 60_000)).toEqual([]); expect(await readFile(path(), "utf8")).toBe(raw);
  await append(event(6, "leave", {}, 11)); expect(await scan("ses_a", T + 12 * 60_000)).toEqual([]);
  await fixture(raw + event(6, "message", { by: B, group: "main", tag: "NOTE", body: "still unread" }, 11));
  const unread = await scan("ses_a", T + 70 * 60_000); expect(unread[0]!.unread).toHaveLength(1);
  expect(unread[0]!.queueLine).toBeUndefined(); expect(renderNotice(unread, DEFAULT_VALUES.notice)).not.toContain("lapsed at");
});

test("released line survives repeat join and terminal close", async () => {
  const raw = BASE + claim(4) + event(5, "start", { claim: 4 }) + event(6, "release", { by: B, claim: 4, reason: "forced fixture" })
    + event(7, "join", { groups: ["main"], start_at: 1 }) + event(8, "job_close");
  await fixture(raw, "global", "host-queue-1"); const member = new Set(["global/host-queue-1#released:4"]);
  const h = await new V2Host().activate(); await h.context(); await h.context();
  expect(h.records).toHaveLength(1); expect(h.records[0]!.metadata.stored_notice.key).toBe(noticeKey(member));
  expect(h.records[0]!.text).toContain("was released"); expect((await h.prompt())[0]?.text).toContain("was released");
  expect(await readFile(join(root, "global", "host-queue-1", "events.jsonl"), "utf8")).toBe(raw);
});

test("holder-only line with no unread; queued, started, nonmember and departed get none", async () => {
  await fixture(BASE + claim(4) + claim(5, B, 1)); const host = await new V2Host().activate();
  const deliver = async (sid: string) => {
    const before = await readFile(path()), n = host.calls.length; await host.context(sid);
    expect(await readFile(path())).toEqual(before); return host.calls.slice(n).map((r) => r.text);
  };
  const a = await deliver("ses_a"); expect(a).toHaveLength(1); expect(a[0]).toContain(turn(4, 10));
  expect(a[0]!.split("your machine turn has come")).toHaveLength(2);
  expect(await deliver("ses_b")).toEqual([]); expect(await deliver("ses_never")).toEqual([]);
  await append(event(6, "start", { claim: 4 }, 2)); expect(await deliver("ses_a")).toEqual([]);
  await append(event(7, "leave", {}, 3)); expect(await deliver("ses_a")).toEqual([]);
});

test("lapse-only notice, one line per delivery and no repeated stored record", async () => {
  await fixture(BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10));
  const before = await readFile(path()), h = await new V2Host().activate(); await h.context(); await h.context();
  expect(h.records).toHaveLength(1); expect(h.calls).toHaveLength(1); expect(h.records[0]!.text).toContain(lapsed(4, 10));
  expect(await readFile(path())).toEqual(before);
  await fixture(BASE + claim(4, A, -90) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, -16));
  const expired = await readFile(path()), fresh = await new V2Host().activate(); await fresh.context();
  expect(fresh.calls).toHaveLength(0); expect(await fresh.prompt()).toEqual([]); expect(await readFile(path())).toEqual(expired);
});

test("queue key stores a new turn and lapse with unchanged unread, once each across restart", async () => {
  await fixture(BASE + claim(4) + event(5, "start", { claim: 4 }) + claim(6, B, 1)
    + event(7, "message", { group: "main", tag: "NOTE", body: "ordinary unread" }, 2));
  const h = await new V2Host().activate(); await h.context("ses_b"); expect(h.records).toHaveLength(1);
  await append(event(8, "release", { claim: 4 }, 30)); await h.context("ses_b");
  expect(h.records, "new turn must participate in the key").toHaveLength(2); expect(h.records[1]!.text).toContain(turn(6, 40));
  await h.context("ses_b"); expect(h.calls).toHaveLength(2);
  await append(event(9, "release", { claim: 6, reason: LAPSE_REASON }, 40)); await h.context("ses_b");
  expect(h.records).toHaveLength(3); expect(h.records[2]!.text).toContain(lapsed(6, 40)); await h.context("ses_b"); expect(h.calls).toHaveLength(3);
  await append(claim(10, B, 41)); await h.context("ses_b"); expect(h.records).toHaveLength(4); expect(h.records[3]!.text).toContain(turn(10, 51));
  expect(new Set(h.records.map((r) => r.metadata.stored_notice.key)).size).toBe(4);
  const before = await readFile(path()), fresh = await new V2Host(h.records).activate();
  await fresh.context("ses_b"); await fresh.context("ses_b"); expect(fresh.calls).toHaveLength(1); expect(h.calls.length + fresh.calls.length).toBe(5);
  expect(fresh.records).toHaveLength(4); expect(fresh.calls[0]!.metadata.stored_notice.key).toBe(h.records[3]!.metadata.stored_notice.key);
  expect(unreadSet(await scan("ses_b"))).toEqual(new Set(["demo/queue#7"])); expect(await readFile(path())).toEqual(before);
});

test("queue-only prompt and context share keys; compaction and restart retain normal host dedupe", async () => {
  await fixture(BASE + claim(4)); const host = await new V2Host().activate(), before = await readFile(path());
  const prompt = await host.prompt(); expect(prompt).toHaveLength(1); expect(prompt[0]!.text).toContain(turn(4, 10));
  await host.context(); await host.context(); expect(host.calls).toHaveLength(1); expect(host.records).toHaveLength(1);
  expect(host.records[0]!.metadata.stored_notice.key).toBe(prompt[0]!.stored_notice.key); expect(await host.prompt()).toEqual(prompt);
  host.rows = [{ id: "msg_compaction", type: "compaction" }]; await host.hooks.get("compaction")!({ sessionID: "ses_a" });
  await host.context(); await host.context(); expect(host.records).toHaveLength(2); expect(host.calls).toHaveLength(2);
  expect(host.records[1]!.metadata.stored_notice.key).not.toBe(prompt[0]!.stored_notice.key);
  const fresh = new V2Host(host.records); fresh.rows = host.rows; await fresh.activate(); await fresh.context(); await fresh.context();
  expect(fresh.calls).toHaveLength(1); expect(fresh.records).toHaveLength(2); expect(await readFile(path())).toEqual(before);
});

test("queue-only notices honor disabled-notice configuration", async () => {
  await fixture(BASE + claim(4)); await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false }, notice: { enabled: false } }));
  const disabled = await new V2Host().activate(); await disabled.context(); expect(disabled.calls).toHaveLength(0); expect(await disabled.prompt()).toEqual([]);
});

const queueJob = (n: number) => `host-queue-${n}`;
const family = (text: string, n = 1) => fixture(text, "global", queueJob(n));
const queueLog = (n = 1) => join(root, "global", queueJob(n), "events.jsonl");
const purpose = "Must not appear in an outsider's history — café; running";
const quiet = (seq: number, by = A, minutes = 0, category = "timing") =>
  event(seq, "claim", { by, class: category, eta: 5, note: purpose }, minutes);

test("N1/N2/N7/N10: not the next claim; then nonmember quiet only, own turn only, and unchanged log", async () => {
  const before = BASE + claim(4) + event(5, "start", { claim: 4 }) + quiet(6, B, 1, "disk");
  await family(before);
  expect(await scan("ses_observer")).toEqual([]);
  const raw = before + event(7, "release", { claim: 4 }, 2);
  await appendFile(queueLog(), event(7, "release", { claim: 4 }, 2));
  const jobs = await scan("ses_observer");
  expect(noticeSet(jobs)).toEqual(new Set(["global/host-queue-1#quiet:6"]));
  expect(unreadSet(jobs).size).toBe(0);
  expect(renderNotice(jobs, DEFAULT_VALUES.notice)).toBe([
    "<isc:notice>", "ISC · 1 job with updates", "", "global/host-queue-1 · 0 unread · open",
    `  quiet window: disk claim host-queue-1#6 (B@demo) has had the queue turn since ${time(2)}, estimate 5m. Work that could disturb it can spoil its result until the claim is released; this line is a snapshot; check the queue before a launch.`,
    "</isc:notice>",
  ].join("\n"));
  const own = await scan("ses_b"); expect(noticeSet(own)).toEqual(new Set(["global/host-queue-1#turn:6"]));
  expect(own[0]!.queueLine?.text).toBe(turn(6, 12, "global/host-queue-1"));
  const state = replay(raw);
  expect(state.bySession.has("ses_observer")).toBe(false); expect(state.closed).toBe(false);
  for (const member of state.participants) expect(unreadFor(state, member)).toEqual([]);
  expect(await readFile(queueLog(), "utf8")).toBe(raw);
});

test("N3/N6: missed window, uncovered context write, prompt admission, covered subset and compaction", async () => {
  const msg = (seq: number) => event(seq, "message", { group: "main", tag: "NOTE", body: `message ${seq}` });
  await family(BASE + msg(4));
  const host = await new V2Host().activate();
  await host.context("ses_b");
  const original = host.calls[0]!;
  expect(original.metadata.stored_notice.key).toBe(noticeKey(new Set(["global/host-queue-1#4"])));
  expect(original.text).not.toContain("quiet window:");
  await appendFile(queueLog(), quiet(5) + event(6, "release", { claim: 5 }, 1)); // neither hook sampled this window
  await host.context("ses_b"); expect(host.calls).toHaveLength(1);
  const missed = await host.prompt("ses_b");
  expect(missed).toHaveLength(1);
  expect(missed[0]!.text).not.toContain("quiet window:");
  await appendFile(queueLog(), quiet(7, A, 2));
  await host.context("ses_b"); await host.context("ses_b");
  expect(host.calls).toHaveLength(2); expect(host.calls[1]!.text).toContain("quiet window:");
  const first = await host.prompt("ses_observer"); // first eligibility, no stored key
  expect(first).toHaveLength(1); expect(first[0]!.text).toContain("quiet window:");
  expect(first[0]!.stored_notice.key).toBe(noticeKey(new Set(["global/host-queue-1#quiet:7"])));
  expect(host.calls).toHaveLength(2); // preparation alone neither writes nor wakes
  await appendFile(queueLog(), msg(8)); await host.context("ses_b");
  expect(host.calls).toHaveLength(3); expect(host.calls[2]!.text).toContain("quiet window:");
  expect(host.calls[2]!.text).toContain("message 8");
  expect(host.calls[2]!.metadata.stored_notice.key).not.toBe(host.calls[1]!.metadata.stored_notice.key);
  const reload = await new V2Host(host.records).activate(); await reload.context("ses_b");
  expect(reload.calls[0]!.metadata.stored_notice.key).toBe(host.calls[2]!.metadata.stored_notice.key);
  expect(reload.records).toHaveLength(3);
  host.rows = [{ id: "msg_fixture_boundary", type: "compaction" }]; await host.hooks.get("compaction")!({ sessionID: "ses_b" });
  await host.context("ses_b"); await host.context("ses_b");
  expect(host.calls).toHaveLength(4); expect(host.calls[3]!.text).toContain("quiet window:");
  expect(host.calls[3]!.metadata.stored_notice.key).toBe(noticeKey(new Set(["global/host-queue-1#4", "global/host-queue-1#8", "global/host-queue-1#quiet:7"]), "msg_fixture_boundary"));
  await appendFile(queueLog(), event(9, "release", { claim: 7 }, 3));
  await host.context("ses_b"); expect(host.calls).toHaveLength(4); // strict covered subset; no end line
  const released = await host.prompt("ses_b");
  expect(released).toHaveLength(1);
  expect(released[0]!.text).not.toContain("quiet window:");
});

test("N4: a successor repeats the sequence, not the notice identity", async () => {
  await family(BASE + quiet(4));
  const first = noticeSet(await scan("ses_observer"));
  expect(first).toEqual(new Set(["global/host-queue-1#quiet:4"]));
  await appendFile(queueLog(), event(5, "release", { claim: 4 }) + event(6, "job_close"));
  await family(BASE + quiet(4), 2);
  const successor = noticeSet(await scan("ses_observer"));
  expect(successor).toEqual(new Set(["global/host-queue-2#quiet:4"]));
  expect(noticeKey(successor)).not.toBe(noticeKey(first));
});

test("N5: personal lapse is first, one quiet line second, neither makes no section", async () => {
  await family(BASE + claim(4, B, 0) + event(5, "release", { claim: 4, reason: LAPSE_REASON }, 10) + quiet(6, A, 11));
  const out = renderNotice(await scan("ses_b"), DEFAULT_VALUES.notice).split("\n");
  expect(out.slice(3, 5)).toEqual(["global/host-queue-1 · 0 unread · open", `  ${lapsed(4, 10)}`]);
  expect(out[5]).toStartWith("  quiet window: timing claim host-queue-1#6");
  expect(out.slice(6)).toEqual(["</isc:notice>"]);
  expect(noticeSet(await scan("ses_b"))).toEqual(new Set(["global/host-queue-1#lapsed:4", "global/host-queue-1#quiet:6"]));
  await family(BASE); expect(await scan("ses_b")).toEqual([]);
});

test("N8: same active window, enabled and disabled native hooks", async () => {
  await family(BASE + quiet(4));
  const enabled = await new V2Host().activate(); await enabled.context("ses_observer");
  expect(enabled.calls[0]?.text).toContain("quiet window:");
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false }, notice: { enabled: false } }));
  const disabled = await new V2Host().activate(); await disabled.context("ses_observer");
  expect(disabled.calls).toEqual([]); expect(await disabled.prompt("ses_observer")).toEqual([]);
});

test("N9: one valid open numbered job or none; ambiguity never suppresses personal lines", async () => {
  const old = BASE + claim(4, B) + event(5, "start", { by: B, claim: 4 })
    + event(6, "release", { claim: 4, reason: "fixture release" }) + event(7, "job_close");
  await family(old);
  await fixture(BASE + quiet(4), "global", "test-queue");
  await fixture(BASE + quiet(4), "demo", "host-queue-8");
  await fixture(BASE + quiet(4), "global", "host-queue-9007199254740992");
  expect(await scan("ses_observer")).toEqual([]);
  const ordinary = noticeSet(await scan("ses_b"));
  expect(ordinary).toEqual(new Set(["global/host-queue-1#released:4"]));
  await family(BASE + quiet(4), 2); await mkdir(join(root, "global", queueJob(4)));
  expect(noticeSet(await scan("ses_b"))).toEqual(new Set([...ordinary, "global/host-queue-2#quiet:4"]));
  await family(BASE + quiet(4), 3);
  expect(await scan("ses_observer")).toEqual([]);
  expect(noticeSet(await scan("ses_b"))).toEqual(ordinary);
});
