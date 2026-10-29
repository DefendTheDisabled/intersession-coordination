/** CP-int-004 §3.8: personal queue lines, bounded lapse display and key discrimination. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { nowTs } from "../../src/core/model.js";
import { LAPSE_REASON } from "../../src/core/queue.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { type HostMessage, iscPlugin } from "../../src/plugin/index.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import { type NoticeStoreRequest, noticeKey, noticeSet, unreadSet } from "../../src/plugin/stored-notice.js";
import { type Context, setup, type SyntheticNotice } from "../../src/v2/plugin.js";

const A = "A@demo:ses_a", B = "B@demo:ses_b";
const T = Date.now() - 45 * 60_000; // adapter fixtures stay inside the sixty-minute lapse window
const event = (seq: number, kind: string, fields: object = {}, minutes = 0) => JSON.stringify({ seq, kind, ts: nowTs(new Date(T + minutes * 60_000)), by: A, ...fields }) + "\n";
const BASE = event(1, "job_open") + event(2, "join", { groups: ["main"], start_at: 1 }) + event(3, "join", { by: B, groups: ["main"], start_at: 1 });
const claim = (seq: number, by = A, minutes = 0) => event(seq, "claim", { by, class: "gpu", eta: 5, note: "fixture work" }, minutes);
const time = (minutes: number) => { const d = new Date(T + minutes * 60_000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const turn = (seq: number, minutes: number, job = "demo/queue") => `your machine turn has come (claim ${seq}, ${job}): run isc wait --job ${job} --timeout 1 by ${time(minutes)} or it passes to the next claim`;
const lapsed = (seq: number, minutes: number) => `your machine claim ${seq} lapsed at ${time(minutes)}; hold again if you still need the machine`;
type Hooks = Record<string, (input: unknown, output?: unknown) => Promise<void>>;
let scratch: string, root: string, xdg: string, previousXdg: string | undefined;
const cleanups: (() => Promise<void>)[] = [];
const path = () => join(root, "demo", "queue", "events.jsonl");
async function fixture(text: string, project = "demo", id = "queue") {
  resetCache();
  const dir = join(root, project, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plan.md"), ""); await writeFile(join(dir, "events.jsonl"), text);
}
const append = (text: string) => appendFile(path(), text);
const scan = (session = "ses_a", now?: number) => scanRoot(root, session, () => {}, now);
const v1 = async () => await iscPlugin({ directory: scratch }) as Hooks;
const messages = (sessionID: string): HostMessage[] => [{ info: { id: "msg_user", role: "user", sessionID, agent: "base-agent" }, parts: [{ type: "text", text: "continue" }] }];

class History {
  calls: NoticeStoreRequest[] = [];
  records: NoticeStoreRequest[] = [];
  store = async (r: NoticeStoreRequest) => {
    this.calls.push(structuredClone(r));
    if (this.records.some((p) => p.producer === r.producer && p.key === r.key)) return "existing";
    this.records.push(structuredClone(r)); return "stored";
  };
}
async function stored(hooks: Hooks, history: History, sessionID = "ses_a") {
  const output = { messages: messages(sessionID) }, before = structuredClone(output);
  await hooks["experimental.chat.messages.transform"]!({ sessionID, notices: { requestOnly: "refuse", store: history.store } }, output);
  expect(output).toEqual(before);
}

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
    const cleanup = await setup(ctx); if (cleanup) cleanups.push(cleanup);
    return this;
  }
  async context(sessionID = "ses_a") { await this.hooks.get("context")!({ sessionID }); }
  async prompt(sessionID = "ses_a") {
    const event = { sessionID, notices: [] as { text: string; stored_notice: { key: string } }[] };
    await this.hooks.get("prompt")!(event); return event.notices;
  }
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "isc-cp004-queue-notice-"));
  await writeFile(join(scratch, "owner.json"), JSON.stringify({ owner: "ses_e880c7c9bffewSEjgOUMm1QSfb", kind: "queue-notice-unit" }));
  root = join(scratch, "root"); xdg = join(scratch, "xdg");
  await mkdir(join(xdg, "opencode"), { recursive: true });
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
  const before = await readFile(path());
  const jobs = await scan("ses_b");
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.queueLine).toEqual({ kind: "turn", claim: 6, text: turn(6, 40) });
  expect(jobs[0]!.unread).toEqual([]); expect(unreadSet(jobs).size).toBe(0);
  expect(noticeSet(jobs)).toEqual(new Set(["demo/queue#turn:6"]));
  const text = renderNotice(jobs, DEFAULT_VALUES.notice);
  expect(text).toContain("ISC · 1 job with updates"); expect(text).toContain(turn(6, 40));
  expect(text).not.toContain("isc read --job");
  const state = replay(before); expect(state.messages).toEqual([]); expect(state.warnings).toEqual([]);
  for (const p of state.participants) expect(unreadFor(state, p)).toEqual([]);
  expect(await readFile(path())).toEqual(before);
});

test("lapse line is only for the latest own claim and a recorded lapse; scans do not expire old turns", async () => {
  await fixture(BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10));
  expect((await scan())[0]!.queueLine).toEqual({ kind: "lapsed", claim: 4, text: lapsed(4, 10) });
  expect((await scan())[0]!.queueLine!.text).toBe(lapsed(4, 10));
  await append(claim(6, B, 11) + claim(7, A, 12));
  expect(await scan()).toEqual([]); // a later queued claim suppresses the historical lapse
  await append(event(8, "release", { claim: 7 }, 13));
  expect(await scan()).toEqual([]); // the latest claim was released normally, not lapsed
  await fixture(BASE + claim(4));
  const before = await readFile(path());
  expect((await scan())[0]!.queueLine!.text).toBe(turn(4, 10));
  expect(await readFile(path())).toEqual(before); // the old timestamp never becomes a read-time lapse
});

test("queue notice identity follows session across a renamed join and remains job-scoped", async () => {
  await fixture(BASE + claim(4) + event(5, "join", { by: "Renamed@other:ses_a", groups: ["main"], start_at: 1 }));
  await fixture(BASE + claim(4), "other", "queue");
  const jobs = await scan();
  expect(jobs).toHaveLength(2);
  expect(jobs.map((j) => j.queueLine!.text)).toContain(turn(4, 10, "other/queue"));
  expect(noticeSet(jobs)).toEqual(new Set(["demo/queue#turn:4", "other/queue#turn:4"]));
});

test("lapse display is present before sixty minutes, absent at the boundary, and leave clears it sooner", async () => {
  const raw = BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10);
  await fixture(raw);
  expect((await scan("ses_a", T + 70 * 60_000 - 1))[0]!.queueLine!.text).toBe(lapsed(4, 10));
  expect(await scan("ses_a", T + 70 * 60_000)).toEqual([]);
  expect(await readFile(path(), "utf8")).toBe(raw);
  await append(event(6, "leave", {}, 11)); expect(await scan("ses_a", T + 12 * 60_000)).toEqual([]);
  await fixture(raw + event(6, "message", { by: B, group: "main", tag: "NOTE", body: "still unread" }, 11));
  const unread = await scan("ses_a", T + 70 * 60_000);
  expect(unread[0]!.unread).toHaveLength(1); expect(unread[0]!.queueLine).toBeUndefined();
  expect(renderNotice(unread, DEFAULT_VALUES.notice)).not.toContain("lapsed at");
});

for (const mode of ["v1 request-only", "v1 stored", "v2 stored"] as const) {
  test(`${mode}: CP-int-005 released line survives repeat join and terminal close`, async () => {
    const raw = BASE + claim(4) + event(5, "start", { claim: 4 })
      + event(6, "release", { by: B, claim: 4, reason: "forced fixture" })
      + event(7, "join", { groups: ["main"], start_at: 1 }) + event(8, "job_close");
    await fixture(raw, "global", "host-queue-1");
    const member = new Set(["global/host-queue-1#released:4"]);
    if (mode === "v1 request-only") {
      const hooks = await v1(), output = { messages: messages("ses_a") };
      await hooks["experimental.chat.messages.transform"]!({}, output);
      expect(output.messages).toHaveLength(2);
      expect(String(output.messages[1]!.parts[0]!.text)).toContain("was released");
    } else if (mode === "v1 stored") {
      const hooks = await v1(), h = new History(); await stored(hooks, h); await stored(hooks, h);
      expect(h.records).toHaveLength(1); expect(h.records[0]!.key).toBe(noticeKey(member));
      expect(h.records[0]!.text).toContain("was released");
    } else {
      const h = await new V2Host().activate(); await h.context(); await h.context();
      expect(h.records).toHaveLength(1); expect(h.records[0]!.metadata.stored_notice.key).toBe(noticeKey(member));
      expect(h.records[0]!.text).toContain("was released"); expect((await h.prompt())[0]?.text).toContain("was released");
    }
    expect(await readFile(join(root, "global", "host-queue-1", "events.jsonl"), "utf8")).toBe(raw);
  });
  test(`${mode}: holder-only line with no unread; queued, started, nonmember and departed get none`, async () => {
    await fixture(BASE + claim(4) + claim(5, B, 1));
    const hooks = mode.startsWith("v1") ? await v1() : undefined;
    const history = new History(), host = mode === "v2 stored" ? await new V2Host().activate() : undefined;
    const deliver = async (sid: string) => {
      const before = await readFile(path());
      let texts: string[];
      if (mode === "v1 request-only") {
        const output = { messages: messages(sid) }, first = structuredClone(output.messages[0]);
        await hooks!["experimental.chat.messages.transform"]!({}, output);
        expect(output.messages[0]).toEqual(first);
        texts = output.messages.slice(1).map((m) => String(m.parts[0]!.text));
        if (texts.length) expect(output.messages[1]!.parts[0]!.synthetic).toBe(true);
      } else if (hooks) {
        const n = history.calls.length; await stored(hooks, history, sid); texts = history.calls.slice(n).map((r) => r.text);
      } else {
        const n = host!.calls.length; await host!.context(sid); texts = host!.calls.slice(n).map((r) => r.text);
      }
      expect(await readFile(path())).toEqual(before); return texts;
    };
    const a = await deliver("ses_a"); expect(a).toHaveLength(1); expect(a[0]).toContain(turn(4, 10));
    expect(a[0]!.split("your machine turn has come")).toHaveLength(2);
    expect(await deliver("ses_b")).toEqual([]); expect(await deliver("ses_never")).toEqual([]);
    await append(event(6, "start", { claim: 4 }, 2)); expect(await deliver("ses_a")).toEqual([]);
    await append(event(7, "leave", {}, 3)); expect(await deliver("ses_a")).toEqual([]);
  });

  test(`${mode}: lapse-only notice, one line per delivery and no repeated stored record`, async () => {
    await fixture(BASE + claim(4) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, 10));
    const before = await readFile(path());
    if (mode === "v1 request-only") {
      const hooks = await v1();
      for (let i = 0; i < 2; i++) {
        const output = { messages: messages("ses_a") };
        await hooks["experimental.chat.messages.transform"]!({}, output);
        expect(output.messages).toHaveLength(2);
        const text = String(output.messages[1]!.parts[0]!.text);
        expect(text).toContain(lapsed(4, 10)); expect(text.split("your machine claim 4 lapsed")).toHaveLength(2);
      }
    } else if (mode === "v1 stored") {
      const hooks = await v1(), h = new History();
      await stored(hooks, h); await stored(hooks, h);
      expect(h.records).toHaveLength(1); expect(h.calls).toHaveLength(1); expect(h.records[0]!.text).toContain(lapsed(4, 10));
    } else {
      const h = await new V2Host().activate(); await h.context(); await h.context();
      expect(h.records).toHaveLength(1); expect(h.calls).toHaveLength(1); expect(h.records[0]!.text).toContain(lapsed(4, 10));
    }
    expect(await readFile(path())).toEqual(before);
    await fixture(BASE + claim(4, A, -90) + event(5, "release", { by: B, claim: 4, reason: LAPSE_REASON }, -16));
    const expired = await readFile(path()); // sixty-one minutes old; fresh adapters avoid announcement masking
    if (mode === "v1 request-only") {
      const h = await v1(), output = { messages: messages("ses_a") };
      await h["experimental.chat.messages.transform"]!({}, output); expect(output.messages).toHaveLength(1);
    } else if (mode === "v1 stored") {
      const h = await v1(), history = new History(); await stored(h, history); expect(history.calls).toHaveLength(0);
    } else {
      const h = await new V2Host().activate(); await h.context(); expect(h.calls).toHaveLength(0); expect(await h.prompt()).toEqual([]);
    }
    expect(await readFile(path())).toEqual(expired);
  });
}

test("Q-R7 queue key stores a new turn and lapse with unchanged unread, once each across restart", async () => {
  await fixture(BASE + claim(4) + event(5, "start", { claim: 4 }) + claim(6, B, 1) + event(7, "message", { group: "main", tag: "NOTE", body: "ordinary unread" }, 2));
  const hooks = await v1(), h = new History();
  await stored(hooks, h, "ses_b"); expect(h.records).toHaveLength(1);
  await append(event(8, "release", { claim: 4 }, 30));
  await stored(hooks, h, "ses_b");
  expect(h.records, "Q-R7 new turn was lost because its key omitted the queue line").toHaveLength(2);
  expect(h.records[1]!.text).toContain(turn(6, 40));
  await stored(hooks, h, "ses_b"); expect(h.calls).toHaveLength(2);
  await append(event(9, "release", { claim: 6, reason: LAPSE_REASON }, 40));
  await stored(hooks, h, "ses_b"); expect(h.records).toHaveLength(3); expect(h.records[2]!.text).toContain(lapsed(6, 40));
  await stored(hooks, h, "ses_b"); expect(h.calls).toHaveLength(3);
  await append(claim(10, B, 41)); await stored(hooks, h, "ses_b"); expect(h.records).toHaveLength(4);
  expect(h.records[3]!.text).toContain(turn(10, 51));
  expect(new Set(h.records.map((r) => r.key)).size).toBe(4);
  const before = await readFile(path());
  const fresh = await v1(); await stored(fresh, h, "ses_b"); await stored(fresh, h, "ses_b");
  expect(h.calls).toHaveLength(5); expect(h.records).toHaveLength(4);
  expect(h.calls[4]!.key).toBe(h.records[3]!.key);
  expect(unreadSet(await scan("ses_b"))).toEqual(new Set(["demo/queue#7"]));
  expect(await readFile(path())).toEqual(before);
});

test("v2 queue-only prompt and context share keys; compaction and restart retain normal host dedupe", async () => {
  await fixture(BASE + claim(4));
  const host = await new V2Host().activate(), before = await readFile(path());
  const prompt = await host.prompt(); expect(prompt).toHaveLength(1); expect(prompt[0]!.text).toContain(turn(4, 10));
  await host.context(); await host.context(); expect(host.calls).toHaveLength(1); expect(host.records).toHaveLength(1);
  expect(host.records[0]!.metadata.stored_notice.key).toBe(prompt[0]!.stored_notice.key);
  expect(await host.prompt()).toEqual(prompt); // preparation still defers dedupe to host delivery
  host.rows = [{ id: "msg_compaction", type: "compaction" }];
  await host.hooks.get("compaction")!({ sessionID: "ses_a" }); await host.context(); await host.context();
  expect(host.records).toHaveLength(2); expect(host.calls).toHaveLength(2);
  expect(host.records[1]!.metadata.stored_notice.key).not.toBe(prompt[0]!.stored_notice.key);
  const fresh = new V2Host(host.records); fresh.rows = host.rows; await fresh.activate();
  await fresh.context(); await fresh.context(); expect(fresh.calls).toHaveLength(1); expect(fresh.records).toHaveLength(2);
  expect(await readFile(path())).toEqual(before);
});

test("queue-only v1 notices obey compaction suppression and disabled-notice configuration", async () => {
  await fixture(BASE + claim(4));
  const hooks = await v1(), h = new History();
  await hooks["experimental.session.compacting"]!({ sessionID: "ses_a" });
  await stored(hooks, h); expect(h.calls).toHaveLength(0);
  await stored(hooks, h); expect(h.calls).toHaveLength(1);
  await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false }, notice: { enabled: false } }));
  const disabled = await v1(), none = new History(); await stored(disabled, none);
  expect(none.calls).toHaveLength(0);
  const output = { messages: messages("ses_a") }; await disabled["experimental.chat.messages.transform"]!({}, output);
  expect(output.messages).toHaveLength(1);
  const v2 = await new V2Host().activate(); await v2.context(); expect(v2.calls).toHaveLength(0); expect(await v2.prompt()).toEqual([]);
});
