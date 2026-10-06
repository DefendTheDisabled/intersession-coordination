/**
 * Stored delivery — SPEC-ISC v0.6 §8.6 (CP-int-001 §9, T1–T14). Covers AC38.
 *
 * The transform receives a constructed CP-ctx-065 H4 input whose writer is a fake
 * host history: it records every call, stores a record per new `(producer, key)`,
 * returns `"existing"` for a key it already holds, and lets a test delete a record to
 * simulate `/undo`. Each positive case is paired with a confusable negative that must
 * give the opposite result. T15 (the real host) runs with CP-ctx-065's integration
 * gates, not here.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import type { HostMessage } from "../../src/plugin/index.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import { type NoticeStoreRequest, noticeKey, unreadSet } from "../../src/plugin/stored-notice.js";

const A = "Principal-Opus@demo:ses_a";
const B = "Principal-GPT@demo:ses_b";
const C = "Principal-Fable@demo:ses_c";
const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const msg = (seq: number, over: Record<string, unknown> = {}): string =>
  L({ seq, kind: "message", ts: ts(seq), by: A, group: "main", tag: "STATUS", subject: `s${seq}`, body: "b", ...over });

const OPENED =
  L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
  L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
  L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 });
const WITH_UNREAD = OPENED + msg(4);

const userMsg = (sessionID: string, text: string, agent?: string): HostMessage => ({
  info: { id: `msg_${"0".repeat(12)}${"a".repeat(14)}`, role: "user", sessionID, ...(agent ? { agent } : {}) },
  parts: [{ type: "text", text }],
});
const syntheticMsg = (sessionID: string, text: string): HostMessage => ({
  info: { id: `msg_${"1".repeat(12)}${"b".repeat(14)}`, role: "user", sessionID },
  parts: [{ type: "text", text, synthetic: true }],
});

let root: string;
let xdg: string;
let prevXdg: string | undefined;

const jobDir = (project: string, id: string): string => join(root, project, id);
async function makeJob(project: string, id: string, log: string): Promise<void> {
  await mkdir(jobDir(project, id), { recursive: true });
  await writeFile(join(jobDir(project, id), "events.jsonl"), log, "utf8");
  await writeFile(join(jobDir(project, id), "plan.md"), "", "utf8");
}
const append = (project: string, id: string, lines: string): Promise<void> =>
  appendFile(join(jobDir(project, id), "events.jsonl"), lines, "utf8");

type Hooks = Record<string, (i: unknown, o?: unknown) => Promise<void>>;
async function loadPlugin(): Promise<Hooks> {
  const { iscPlugin } = await import("../../src/plugin/index.js");
  return (await iscPlugin({ directory: root })) as Hooks;
}

/** One session's stored history, as the host's notice writer sees it (CP-ctx-065 H2). */
class FakeHistory {
  records: NoticeStoreRequest[] = [];
  calls: NoticeStoreRequest[] = [];
  settled = 0;
  /** A fresh writer per request, as the host binds one to each preparation. */
  writer(behavior: { result?: string; error?: Error } = {}): (r: NoticeStoreRequest) => Promise<string> {
    return (r) => {
      this.calls.push({ ...r });
      return new Promise((resolve, reject) => setTimeout(() => {
        this.settled++;
        if (behavior.error) return reject(behavior.error);
        if (behavior.result !== undefined) return resolve(behavior.result);
        if (this.records.some((x) => x.producer === r.producer && x.key === r.key)) return resolve("existing");
        this.records.push({ ...r });
        resolve("stored");
      }, 5));
    };
  }
}

let n = 0;
/** A full H4 input (CP-ocp-048 §3.4). */
function h4(sessionID: string, requestOnly: unknown, store?: unknown, purpose = "prompt"): Record<string, unknown> {
  n++;
  return {
    sessionID, responseID: `msg_resp${n}`, model: { providerID: "anthropic", modelID: "claude-opus-5-5" },
    notices: store === undefined ? { requestOnly } : { requestOnly, store },
    presentation: { declare: () => {} }, purpose,
  };
}
const refuse = (sessionID: string, h: FakeHistory, behavior?: { result?: string; error?: Error }) =>
  h4(sessionID, "refuse", h.writer(behavior));

async function run(hooks: Hooks, input: unknown, messages: HostMessage[] = [userMsg("ses_b", "t")]): Promise<HostMessage[]> {
  await hooks["experimental.chat.messages.transform"]!(input, { messages });
  return messages;
}

const NOTICE = DEFAULT_VALUES.notice;
async function expectedText(sessionID: string): Promise<string> {
  return renderNotice(await scanRoot(root, sessionID, () => {}), NOTICE);
}
async function expectedKey(sessionID: string): Promise<string> {
  return noticeKey(unreadSet(await scanRoot(root, sessionID, () => {})));
}

beforeEach(async () => {
  resetCache();
  root = await mkdtemp(join(tmpdir(), "isc-stored-root-"));
  xdg = await mkdtemp(join(tmpdir(), "isc-stored-xdg-"));
  await mkdir(join(xdg, "opencode"), { recursive: true });
  await writeFile(join(xdg, "opencode", "isc.jsonc"), `{ "root": ${JSON.stringify(root)} }\n`, "utf8");
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
});
afterEach(async () => {
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
  await rm(root, { recursive: true, force: true });
  await rm(xdg, { recursive: true, force: true });
});

describe("T1 one new unread message (§8.6 (1)–(3), (7))", () => {
  test("exactly one awaited write with the §8.4 text and §8.6 key; the request is untouched", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    const logBefore = await readFile(join(jobDir("demo", "j1"), "events.jsonl"));
    const messages = [userMsg("ses_b", "do the thing")];
    const snapshot = structuredClone(messages);
    const output = { messages };

    await hooks["experimental.chat.messages.transform"]!(refuse("ses_b", h), output);

    expect(h.calls).toHaveLength(1);
    expect(h.settled).toBe(1); // the write was awaited before the transform resolved
    const call = h.calls[0]!;
    expect(call.producer).toBe("isc");
    expect(call.key).toBe(await expectedKey("ses_b"));
    expect(call.key).toBe(noticeKey(new Set(["demo/j1#4"])));
    expect(call.text).toBe(await expectedText("ses_b"));
    expect("kind" in call).toBe(false);
    expect(output.messages).toBe(messages);
    expect(messages).toEqual(snapshot);
    expect(await readFile(join(jobDir("demo", "j1"), "events.jsonl"))).toEqual(logBefore);
  });

  test("negative: the same fixture under \"allow\" pushes as today and never writes", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    const messages = await run(hooks, h4("ses_b", "allow", h.writer()));
    expect(messages).toHaveLength(2);
    expect(messages[1]!.parts[0]!.text).toContain("demo/j1");
    expect(h.calls).toHaveLength(0);
  });
});

describe("T2 unchanged unread at the next model call", () => {
  test("a new responseID and writer with the same unread set makes no write", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });

  test("negative: under \"allow\" the second call pushes again", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    expect(await run(hooks, h4("ses_b", "allow"))).toHaveLength(2);
    expect(await run(hooks, h4("ses_b", "allow"))).toHaveLength(2);
  });
});

describe("T3 reads shrink the set; a new arrival re-lists everything unread", () => {
  test("no write after a read; one write after the next arrival, listing remaining and new", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    await makeJob("demo", "j2", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);

    await append("demo", "j1", L({ seq: 5, kind: "read", ts: ts(5), by: B, through: 4 }));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);

    await append("demo", "j1", msg(6));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.key).toBe(noticeKey(new Set(["demo/j1#6", "demo/j2#4"])));
    expect(h.calls[1]!.text).toContain("demo/j1 · 1 unread");
    expect(h.calls[1]!.text).toContain("[6]");
    expect(h.calls[1]!.text).toContain("demo/j2 · 1 unread");
  });
});

describe("T4 a repeat join exposing an older message outside the shown five", () => {
  const SIX = OPENED + msg(4, { group: "side" }) + [5, 6, 7, 8, 9, 10].map((s) => msg(s)).join("");

  test("one write with a different key whose set includes the older message", async () => {
    await makeJob("demo", "j1", SIX);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
    const firstShown = h.calls[0]!.text.split("\n").filter((l) => l.trimStart().startsWith("["));

    await append("demo", "j1", L({ seq: 11, kind: "join", ts: ts(11), by: B, groups: ["main", "side"], start_at: 3 }));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.key).not.toBe(h.calls[0]!.key);
    expect(h.calls[1]!.key).toBe(noticeKey(new Set([4, 5, 6, 7, 8, 9, 10].map((s) => `demo/j1#${s}`))));
    // The display is unchanged in what it shows: same five newest, same highest sequence.
    expect(h.calls[1]!.text.split("\n").filter((l) => l.trimStart().startsWith("["))).toEqual(firstShown);
    expect(h.calls[1]!.text).toContain("+2 earlier");
  });

  test("negative: a repeat join with the same groups makes no write", async () => {
    await makeJob("demo", "j1", SIX);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    await append("demo", "j1", L({ seq: 11, kind: "join", ts: ts(11), by: B, groups: ["main"], start_at: 3 }));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });
});

describe("T5 restart: a new plugin instance relies on the key", () => {
  test("same set: one attempt returning \"existing\", one record, then no further calls", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const h = new FakeHistory();
    await run(await loadPlugin(), refuse("ses_b", h));
    expect(h.records).toHaveLength(1);

    const restarted = await loadPlugin();
    await run(restarted, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.key).toBe(h.calls[0]!.key);
    expect(h.records).toHaveLength(1);

    await run(restarted, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2); // "existing" counted as announced
  });

  test("negative: a different set after the restart stores a second record under a new key", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const h = new FakeHistory();
    await run(await loadPlugin(), refuse("ses_b", h));
    await append("demo", "j1", msg(5));
    await run(await loadPlugin(), refuse("ses_b", h));
    expect(h.records).toHaveLength(2);
    expect(h.records[1]!.key).not.toBe(h.records[0]!.key);
  });
});

describe("T6 key determinism (§8.6 (4))", () => {
  const ev = (seq: number) => ({ seq }) as never;
  const j1 = { canonical: "demo/j1", unread: [ev(9), ev(10)], closed: false, lastActivity: ts(1) };
  const j2 = { canonical: "alpha/j2", unread: [ev(3)], closed: false, lastActivity: ts(2) };

  test("a fixed fixture gives a fixed key, pinning the member format and the code-unit sort", () => {
    // Independently computed: SHA-256 of "alpha/j2#3\ndemo/j1#10\ndemo/j1#9" (UTF-8).
    // "#10" sorts before "#9" by code unit; a numeric sort would give a different digest.
    expect(noticeKey(unreadSet([j1, j2]))).toBe("unread:bebd22695f88f8e16bc19010eddce9abe73013c55f336f18f6745f12f1a743ee");
  });

  test("mixed-case project names pin code-unit order, not locale collation", () => {
    // Independently computed: SHA-256 of "Zeta/j1#4\nalpha/j2#10". "Z" (U+005A) sorts
    // before "a" (U+0061) by code unit; localeCompare would put "alpha" first.
    const zeta = { canonical: "Zeta/j1", unread: [ev(4)], closed: false, lastActivity: ts(1) };
    const alpha = { canonical: "alpha/j2", unread: [ev(10)], closed: false, lastActivity: ts(2) };
    const expected = "unread:da5ff5515fd4219711979b7dc24904ad61846169691cbf99d0583df51fb1ff5f";
    expect(noticeKey(unreadSet([alpha, zeta]))).toBe(expected);
    expect(noticeKey(unreadSet([zeta, alpha]))).toBe(expected);
  });

  test("scan order does not matter; one changed sequence does", () => {
    expect(noticeKey(unreadSet([j2, j1]))).toBe(noticeKey(unreadSet([j1, j2])));
    const changed = { ...j1, unread: [ev(9), ev(11)] };
    expect(noticeKey(unreadSet([changed, j2]))).not.toBe(noticeKey(unreadSet([j1, j2])));
  });
});

describe("T7 a failed or refused write", () => {
  async function attempt(behavior: { result?: string; error?: Error }) {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
    let lines: string[];
    let messages: HostMessage[];
    try {
      messages = await run(hooks, refuse("ses_b", h, behavior));
      lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("isc:"));
    } finally {
      spy.mockRestore();
    }
    expect(messages).toHaveLength(1); // never a fallback push
    expect(h.calls).toHaveLength(1); // no retry inside the call
    await run(hooks, refuse("ses_b", h));
    return { lines, h };
  }

  test("a thrown error is logged once by the transform's handler and the notice stays due", async () => {
    const { lines, h } = await attempt({ error: new Error("disk full") });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("isc: transform failed");
    expect(lines[0]).toContain("disk full");
    expect(h.calls).toHaveLength(2);
  });

  test("\"refused\" is not logged and the notice stays due", async () => {
    const { lines, h } = await attempt({ result: "refused" });
    expect(lines).toHaveLength(0);
    expect(h.calls).toHaveLength(2);
  });

  test("negative: after a successful write the next call does not write", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });
});

describe("T8 compaction under \"refuse\" (§8.6 (6))", () => {
  const compactionInput = () => h4("ses_b", "refuse", undefined, "compaction");

  test("the marker skips the writerless compaction call silently; the next prompt call writes", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await hooks["experimental.session.compacting"]!({ sessionID: "ses_b" }, { context: [] });
    const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
    let messages: HostMessage[];
    let lines: string[];
    try {
      messages = await run(hooks, compactionInput());
      lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("isc:"));
    } finally {
      spy.mockRestore();
    }
    expect(messages).toHaveLength(1);
    expect(lines).toHaveLength(0);
    await run(hooks, refuse("ses_b", h));
    expect(h.records).toHaveLength(1);
  });

  test("negative: without the compacting hook first, the call reaches the missing writer and is logged", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
    let messages: HostMessage[];
    let lines: string[];
    try {
      messages = await run(hooks, compactionInput());
      lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("isc:"));
    } finally {
      spy.mockRestore();
    }
    expect(messages).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("isc: transform failed");
  });
});

describe("T9 /undo (§8.6 (5))", () => {
  const removed = (sessionID: string) => ({ event: { type: "message.removed", properties: { sessionID, messageID: "msg_x" } } });

  test("after the notice is deleted, the next call stores it again under the same key", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    h.records = []; // /undo deleted the notice
    await hooks.event!(removed("ses_b"));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.key).toBe(h.calls[0]!.key);
    expect(h.records).toHaveLength(1);
  });

  test("negative: a removal in another session leaves this session's announcement in place", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    h.records = [];
    await hooks.event!(removed("ses_other"));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });

  test("negative: a removal that left the notice intact attempts, but stores no new record", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    await hooks.event!(removed("ses_b"));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.records).toHaveLength(1);
  });

  test("the accepted residual (§8.6 (5)): a removal after the set shrank re-lists what is still unread once", async () => {
    await makeJob("demo", "j1", WITH_UNREAD + msg(5));
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    expect(h.calls[0]!.key).toBe(noticeKey(new Set(["demo/j1#4", "demo/j1#5"])));

    await append("demo", "j1", L({ seq: 6, kind: "dismiss", ts: ts(6), by: B, through: 4 }));
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1); // shrinking alone never makes a notice due

    await hooks.event!(removed("ses_b")); // the original notice survives in history
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.key).toBe(noticeKey(new Set(["demo/j1#5"])));
    expect(h.records).toHaveLength(2);
  });

  test("the removal is handled synchronously, before the host could await the hook", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    // The host calls the event hook without awaiting it (`void hook.event(...)`), so the
    // deletion must have happened by the time the call returns, not on a later tick.
    const spy = spyOn(Map.prototype, "delete");
    let pending: Promise<void>;
    let deletedNow: number;
    try {
      pending = hooks.event!(removed("ses_b"));
      deletedNow = spy.mock.calls.filter((c) => c[0] === "ses_b").length;
    } finally {
      spy.mockRestore();
    }
    await pending;
    expect(deletedNow).toBe(1);
    h.records = [];
    await run(hooks, refuse("ses_b", h));
    expect(h.records).toHaveLength(1);
  });

  test("negative: a message.updated event for the session deletes nothing, synchronously or later", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const spy = spyOn(Map.prototype, "delete");
    let deleted: number;
    try {
      await hooks.event!({ event: { type: "message.updated", properties: { sessionID: "ses_b" } } });
      deleted = spy.mock.calls.filter((c) => c[0] === "ses_b").length;
    } finally {
      spy.mockRestore();
    }
    expect(deleted).toBe(0);
  });
});

describe("T10 older hosts, \"allow\" and unexpected values keep today's request-only path", () => {
  type Step = { compacting: string } | { session: string; messages: () => HostMessage[] };
  const t = (session: string, messages: () => HostMessage[]): Step => ({ session, messages });
  // The transform cases of host-integration.test.ts, as fixtures.
  // `refuseWrites`: the writer calls each transform step must make under "refuse", where
  // the session comes from the input, not from the messages.
  const SCENARIOS: { name: string; log: string; steps: Step[]; refuseWrites: number[] }[] = [
    { name: "in-place push", log: WITH_UNREAD, steps: [t("ses_b", () => [userMsg("ses_b", "do the thing")])], refuseWrites: [1] },
    { name: "agent inherited", log: WITH_UNREAD, steps: [t("ses_b", () => [userMsg("ses_b", "older", "principal-opus"), syntheticMsg("ses_b", "<reminder/>")])], refuseWrites: [1] },
    { name: "all-synthetic", log: WITH_UNREAD, steps: [t("ses_b", () => [syntheticMsg("ses_b", "<reminder/>")])], refuseWrites: [1] },
    { name: "base without agent", log: WITH_UNREAD, steps: [t("ses_b", () => [userMsg("ses_b", "no agent field")])], refuseWrites: [1] },
    { name: "non-participant and author", log: WITH_UNREAD, steps: [t("ses_never", () => [userMsg("ses_never", "hello")]), t("ses_a", () => [userMsg("ses_a", "hello")])], refuseWrites: [0, 0] },
    {
      name: "unresolvable sessions", log: WITH_UNREAD,
      steps: [t("ses_b", () => []), t("ses_b", () => [{ info: { id: "x", role: "user" }, parts: [{ type: "text", text: "t" }] }]), t("ses_b", () => [userMsg("ses_b", "a"), userMsg("ses_other", "b")])],
      refuseWrites: [1, 0, 0],
    },
    {
      name: "compaction suppression", log: WITH_UNREAD,
      steps: [t("ses_b", () => [userMsg("ses_b", "t")]), { compacting: "ses_b" }, t("ses_b", () => [userMsg("ses_b", "t")]), t("ses_b", () => [userMsg("ses_b", "t")])],
      refuseWrites: [1, 0, 0],
    },
    { name: "closed job with unread", log: WITH_UNREAD + L({ seq: 5, kind: "job_close", ts: ts(5), by: A }), steps: [t("ses_b", () => [userMsg("ses_b", "t")])], refuseWrites: [1] },
  ];

  /** Run a scenario; return each transform's output with pushed notice IDs normalized. */
  async function play(log: string, steps: Step[], input: (session: string) => unknown, afterStep?: () => void): Promise<unknown[]> {
    resetCache();
    await rm(root, { recursive: true, force: true });
    await makeJob("demo", "j1", log);
    const hooks = await loadPlugin();
    const outputs: unknown[] = [];
    for (const step of steps) {
      if ("compacting" in step) {
        await hooks["experimental.session.compacting"]!({ sessionID: step.compacting }, { context: [] });
        continue;
      }
      const messages = step.messages();
      const before = messages.length;
      await run(hooks, input(step.session), messages);
      afterStep?.();
      outputs.push(messages.map((m, i) => (i < before ? m : { ...m, info: { ...m.info, id: "<fresh>" } })));
    }
    return outputs;
  }

  test("every case gives the {} output with a full \"allow\" input, no notices field, or \"Refuse\"; the writer is never called", async () => {
    const spy = new FakeHistory();
    const variants: [string, (s: string) => unknown][] = [
      ["allow", (s) => h4(s, "allow", spy.writer())],
      ["no notices", (s) => { const i = h4(s, "allow"); delete i.notices; return i; }],
      ["Refuse", (s) => h4(s, "Refuse", spy.writer())],
    ];
    for (const sc of SCENARIOS) {
      const baseline = await play(sc.log, sc.steps, () => ({}));
      for (const [label, input] of variants) {
        expect({ case: sc.name, label, out: await play(sc.log, sc.steps, input) }).toEqual({ case: sc.name, label, out: baseline });
      }
    }
    expect(spy.calls).toHaveLength(0);
  });

  test("negative: the same cases under \"refuse\" push nothing, and write exactly as the input's session requires", async () => {
    for (const sc of SCENARIOS) {
      const h = new FakeHistory();
      const writes: number[] = [];
      let seen = 0;
      const out = await play(sc.log, sc.steps, (s) => refuse(s, h), () => { writes.push(h.calls.length - seen); seen = h.calls.length; });
      const inputs = sc.steps.filter((s) => !("compacting" in s)).map((s) => (s as { messages: () => HostMessage[] }).messages());
      expect({ case: sc.name, out, writes }).toEqual({ case: sc.name, out: inputs, writes: sc.refuseWrites });
    }
  });
});

describe("§4.1 under \"refuse\" the input's sessionID is the only session authority", () => {
  test("a valid input session writes even when the messages name no session", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const h = new FakeHistory();
    await run(await loadPlugin(), refuse("ses_b", h), []);
    expect(h.records).toHaveLength(1);
  });

  test("negative: a missing, null, non-string or empty input session never falls back to the messages", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const bad of [undefined, null, 42, ""]) {
        const h = new FakeHistory();
        const input = refuse("ses_b", h);
        if (bad === undefined) delete input.sessionID;
        else input.sessionID = bad;
        const messages = await run(hooks, input, [userMsg("ses_b", "t")]);
        expect({ bad, calls: h.calls.length, pushed: messages.length }).toEqual({ bad, calls: 0, pushed: 1 });
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("negative: the input's author session is followed even when the messages name a participant", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const h = new FakeHistory();
    await run(await loadPlugin(), refuse("ses_a", h), [userMsg("ses_b", "t")]);
    expect(h.calls).toHaveLength(0);
  });
});

describe("T11 disabled or invalid configuration under \"refuse\"", () => {
  test("notice.enabled false, or an invalid root, makes no write", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    for (const cfg of [`{ "root": ${JSON.stringify(root)}, "notice": { "enabled": false } }`, `{ "root": "relative/not/absolute" }`]) {
      await writeFile(join(xdg, "opencode", "isc.jsonc"), cfg, "utf8");
      const h = new FakeHistory();
      await run(await loadPlugin(), refuse("ses_b", h));
      expect(h.calls).toHaveLength(0);
    }
  });

  test("negative: the same job with notices enabled writes", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const h = new FakeHistory();
    await run(await loadPlugin(), refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });
});

describe("T12 who receives a stored notice", () => {
  test("a non-participant, the author, and a departed session get no write", async () => {
    await makeJob("demo", "j1", WITH_UNREAD + L({ seq: 5, kind: "leave", ts: ts(5), by: B }));
    const hooks = await loadPlugin();
    for (const s of ["ses_never", "ses_a", "ses_b"]) {
      const h = new FakeHistory();
      await run(hooks, refuse(s, h), [userMsg(s, "t")]);
      expect({ s, calls: h.calls.length }).toEqual({ s, calls: 0 });
    }
  });

  test("negative: two active participants served by one process each get their own write", async () => {
    await makeJob("demo", "j1", OPENED + L({ seq: 4, kind: "join", ts: ts(3), by: C, groups: ["main"], start_at: 4 }) + msg(5));
    const hooks = await loadPlugin();
    const hb = new FakeHistory();
    const hc = new FakeHistory();
    await run(hooks, refuse("ses_b", hb), [userMsg("ses_b", "t")]);
    await run(hooks, refuse("ses_c", hc), [userMsg("ses_c", "t")]);
    expect(hb.records).toHaveLength(1);
    expect(hc.records).toHaveLength(1);
    expect(hb.records[0]!.key).toBe(hc.records[0]!.key);
  });
});

describe("T13 agentField beside a stored notice (§4.7)", () => {
  const notice = (parts: HostMessage["parts"]): HostMessage => ({
    info: { id: "msg_n", role: "user", sessionID: "s", agent: "notice-agent", notice: { producer: "isc", key: "k", kind: "event" } },
    parts,
  });

  test("a notice carrying an unflagged part, as ICM's <icm-id> part is, is selected", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    const tagged = notice([{ type: "text", text: "<notice producer=\"isc\">…</notice>", synthetic: true }, { type: "text", text: "<icm-id>msg0042</icm-id>" }]);
    expect(agentField([userMsg("s", "real", "user-agent"), tagged])).toEqual({ agent: "notice-agent" });
  });

  test("negative: a notice with only its synthetic part is skipped", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    const bare = notice([{ type: "text", text: "<notice producer=\"isc\">…</notice>", synthetic: true }]);
    expect(agentField([userMsg("s", "real", "user-agent"), bare])).toEqual({ agent: "user-agent" });
  });
});

describe("T14 hook surface and the event handler", () => {
  test("exactly four hooks, zero tools", async () => {
    const hooks = await loadPlugin();
    expect(Object.keys(hooks).sort()).toEqual([
      "event", "experimental.chat.messages.transform", "experimental.session.compacting", "shell.env",
    ]);
    expect("tool" in hooks).toBe(false);
  });

  test("the event handler returns without throwing for malformed and unrelated events", async () => {
    const hooks = await loadPlugin();
    for (const input of [
      { event: { type: "message.removed" } }, { event: { type: "message.removed", properties: null } },
      { event: { type: "session.idle", properties: { sessionID: "ses_b" } } }, { event: null }, {}, undefined, null,
    ]) {
      await expect(hooks.event!(input)).resolves.toBeUndefined();
    }
  });

  test("negative: a message.updated event for the session leaves the announcement intact", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const h = new FakeHistory();
    await run(hooks, refuse("ses_b", h));
    await hooks.event!({ event: { type: "message.updated", properties: { sessionID: "ses_b" } } });
    await run(hooks, refuse("ses_b", h));
    expect(h.calls).toHaveLength(1);
  });
});
