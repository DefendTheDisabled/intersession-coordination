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
