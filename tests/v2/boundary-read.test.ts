/**
 * The compaction-boundary read — specification §8.7.2. A host offering `session.messages` is asked only for
 * compaction rows, newest first, in pages; `session.context`, which loads the whole history after the boundary,
 * is read only on hosts without it or when that answer cannot be trusted. The store below answers both reads as
 * acf-opencode does (SessionStore.messages and SessionHistory.load(…, "latest")).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCache, scanRoot } from "../../src/plugin/notice.js";
import { noticeKey, noticeSet } from "../../src/plugin/stored-notice.js";
import { compactionBoundary, type Context, setup, type SyntheticNotice } from "../../src/v2/plugin.js";

type Status = "running" | "completed" | "failed";
interface Row { seq: number; id: string; type: string; status?: Status }
type Page = Parameters<NonNullable<Context["session"]["messages"]>>[0];

class Store {
  rows: Row[] = [];
  add(type: string, status?: Status) {
    const seq = this.rows.length;
    this.rows.push({ seq, id: `msg_${String(seq).padStart(4, "0")}`, type, ...(status ? { status } : {}) });
    return this.rows.at(-1)!.id;
  }
  /** SessionHistory.load(db, id, "latest"): from the latest completed compaction, inclusive, or every row. */
  context(): { id: string; type: string; status?: Status }[] {
    const latest = this.rows.findLast((row) => row.type === "compaction" && row.status === "completed");
    return this.rows.filter((row) => !latest || row.seq >= latest.seq)
      .map(({ id, type, status }) => ({ id, type, ...(status ? { status } : {}) }));
  }
  /** SessionStore.messages (messageRows): type filter, seq order, limit, and a cursor paging from its anchor. */
  messages(input: { type: string; order?: "asc" | "desc"; limit?: number; cursor?: { id: string; direction: "next" | "previous" } }) {
    const direction = input.cursor?.direction ?? "next";
    const requested = input.order ?? "desc";
    const order = direction === "previous" ? (requested === "asc" ? "desc" : "asc") : requested;
    const anchor = input.cursor ? this.rows.find((row) => row.id === input.cursor!.id) : undefined;
    if (input.cursor && !anchor) return [];
    let rows = this.rows.filter((row) => row.type === input.type &&
      (!anchor || (order === "asc" ? row.seq > anchor.seq : row.seq < anchor.seq)));
    rows = order === "desc" ? rows.toReversed() : rows;
    rows = rows.slice(0, input.limit);
    if (direction === "previous") rows = rows.toReversed();
    return rows.map(({ id, type, status }) => ({ id, type, ...(status ? { status } : {}) }));
  }
}

class Host {
  contextReads = 0;
  pages: Page[] = [];
  pageRows = 0;
  calls: SyntheticNotice[] = [];
  hooks = new Map<string, (event: unknown) => Promise<void>>();
  messagesImpl?: (input: Page) => Promise<{ id: string; type: string; status?: string }[]>;
  readonly ctx: Context;
  constructor(readonly store: Store, withMessages = true, directory = "demo") {
    const registration = { dispose: async () => {} };
    this.ctx = {
      location: { directory },
      skill: { transform: async () => registration },
      session: {
        hook: async (name, callback) => { this.hooks.set(name, callback as (event: unknown) => Promise<void>); return registration; },
        synthetic: async (input) => { this.calls.push(structuredClone(input)); return {}; },
        context: async () => { this.contextReads++; return this.store.context(); },
        ...(withMessages ? {
          messages: async (input: Page) => {
            this.pages.push(structuredClone(input));
            const rows = this.messagesImpl ? await this.messagesImpl(input) : this.store.messages(input);
            this.pageRows += rows.length;
            return rows;
          },
        } : {}),
      },
      shell: { hook: async () => registration },
      // No events: the iterator only ends, on abort, as the Promise adapter's does.
      event: { subscribe: (options) => ({ [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<{ type: string }>>((resolve) => {
          const done = () => resolve({ done: true, value: undefined });
          if (options?.signal?.aborted) done(); else options?.signal?.addEventListener("abort", done, { once: true });
        }),
      }) }) },
    };
  }
}

const layout = (steps: string): Store => {
  const store = new Store();
  for (const step of steps.split(" ").filter(Boolean)) {
    if (step === "r") store.add("user");
    else if (step === "C") store.add("compaction", "completed");
    else if (step === "R") store.add("compaction", "running");
    else if (step === "F") store.add("compaction", "failed");
    else throw new Error(step);
  }
  return store;
};
const many = (step: string, n: number) => Array.from({ length: n }, () => step).join(" ");
const latestCompleted = (store: Store) =>
  store.rows.findLast((row) => row.type === "compaction" && row.status === "completed")?.id ?? "";
const firstWindowRow = (store: Store) => { const [first] = store.context(); return first?.type === "compaction" ? first.id : ""; };

describe("compactionBoundary", () => {
  const layouts: [string, string][] = [
    ["empty", ""],
    ["no compaction", "r r r"],
    ["one completed", "r r C r r"],
    ["two completed", "r C r C r"],
    ["completed, then running", "r C r R"],
    ["completed, then failed across three pages", `r C ${many("F", 20)} r`],
    ["exactly one full page of failed above it", `r C ${many("F", 8)}`],
    ["only failed", "r F F F r"],
    ["completed first", "C r r"],
    ["completed under a newer completed and failed", `C r C ${many("F", 9)} r`],
  ];
  for (const [name, steps] of layouts) test(`${name}: the latest completed compaction, from compaction rows only`, async () => {
    const store = layout(steps);
    const host = new Host(store);
    const boundary = await compactionBoundary(host.ctx, "ses_b");
    expect(boundary).toBe(latestCompleted(store));
    expect(boundary).toBe(firstWindowRow(store)); // what ISC 1.2.0's whole read gave
    expect(host.contextReads).toBe(0);
    expect(host.pages.every((page) => page.type === "compaction" && page.order === "desc" && page.limit === 8)).toBe(true);
    expect(host.pageRows).toBeLessThanOrEqual(store.rows.filter((row) => row.type === "compaction").length);
  });

  test("pages continue from the last row's ID and stop on a short page", async () => {
    const store = layout(`r ${many("F", 17)}`);
    const host = new Host(store);
    expect(await compactionBoundary(host.ctx, "ses_b")).toBe("");
    expect(host.pages.map((page) => page.cursor?.id)).toEqual([undefined, "msg_0010", "msg_0002"]);
    expect(host.pages.every((page) => !page.cursor || page.cursor.direction === "next")).toBe(true);
  });

  for (const [name, steps, withMessages, wholeReads] of [
    ["from compaction rows", "R r r", true, 0],
    ["through the whole read, on a host without session.messages", "R r r", false, 1],
    ["through the whole read, past the page cap", many("F", 128), true, 1],
  ] as const) test(`an unfinished compaction opening a history with no completed one is not a boundary ${name}`, async () => {
    const store = layout(steps);
    expect(firstWindowRow(store)).toBe("msg_0000"); // ISC 1.2.0 keyed to it
    const host = new Host(store, withMessages);
    expect(await compactionBoundary(host.ctx, "ses_b")).toBe("");
    expect(host.contextReads).toBe(wholeReads);
  });

  test("a host without session.messages gets the whole read, as before", async () => {
    const store = layout("r C r");
    const host = new Host(store, false);
    expect(await compactionBoundary(host.ctx, "ses_b")).toBe("msg_0001");
    expect(host.contextReads).toBe(1);
  });

  test("more than sixteen pages of unfinished compactions fall back to the whole read", async () => {
    const store = layout(`r C ${many("F", 128)}`);
    const host = new Host(store);
    expect(await compactionBoundary(host.ctx, "ses_b")).toBe("msg_0001");
    expect(host.pages).toHaveLength(16);
    expect(host.contextReads).toBe(1);
  });

  const untrusted: [string, (store: Store) => (input: Page) => Promise<{ id: string; type: string; status?: string }[]>][] = [
    ["ignores the type filter", (store) => async (input) => {
      const below = input.cursor ? store.rows.find((row) => row.id === input.cursor!.id)!.seq : Infinity;
      return store.rows.filter((row) => row.seq < below).toReversed().slice(0, input.limit)
        .map(({ id, type, status }) => ({ id, type, ...(status ? { status } : {}) }));
    }],
    ["ignores the cursor", (store) => async (input) => store.messages({ ...input, cursor: undefined })],
    ["returns a row without an ID", () => async () => [{ type: "compaction", status: "failed" } as never]],
    ["returns a completed row followed by a row of another type", () => async () =>
      [{ id: "msg_0005", type: "compaction", status: "completed" }, { id: "msg_0012", type: "user" }]],
  ];
  for (const [name, impl] of untrusted) test(`a host that ${name} gets the whole read`, async () => {
    const store = layout(`r C r ${many("F", 9)} r`);
    const host = new Host(store);
    host.messagesImpl = impl(store);
    expect(await compactionBoundary(host.ctx, "ses_b")).toBe("msg_0001");
    expect(host.contextReads).toBe(1);
    expect(host.pages.length).toBeLessThanOrEqual(2);
  });

  test("a failed page read rejects without the whole read", async () => {
    const host = new Host(layout("r C r"));
    host.messagesImpl = async () => { throw new Error("database busy"); };
    await expect(compactionBoundary(host.ctx, "ses_b")).rejects.toThrow("database busy");
    expect(host.contextReads).toBe(0);
  });
});

describe("the context hook on a host with session.messages", () => {
  let scratch: string, root: string, xdg: string, previousXdg: string | undefined;
  const cleanups: (() => Promise<void>)[] = [];
  const line = (event: Record<string, unknown>) => JSON.stringify({ ts: "2026-07-28T09:00:00.000-06:00", ...event }) + "\n";
  beforeEach(async () => {
    resetCache();
    scratch = await mkdtemp(join(tmpdir(), "isc-boundary-"));
    root = join(scratch, "root");
    xdg = join(scratch, "xdg");
    await mkdir(join(xdg, "opencode"), { recursive: true });
    previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    await writeFile(join(xdg, "opencode", "isc.jsonc"), JSON.stringify({ root, archive: { enabled: false } }));
    await mkdir(join(root, "demo", "j1"), { recursive: true });
    await writeFile(join(root, "demo", "j1", "plan.md"), "");
    await writeFile(join(root, "demo", "j1", "events.jsonl"),
      line({ seq: 1, kind: "job_open", by: "a@demo:ses_a", title: "test" }) +
      line({ seq: 2, kind: "join", by: "a@demo:ses_a", groups: ["main"], start_at: 1 }) +
      line({ seq: 3, kind: "join", by: "b@demo:ses_b", groups: ["main"], start_at: 3 }) +
      line({ seq: 4, kind: "message", by: "a@demo:ses_a", group: "main", tag: "STATUS", subject: "s4", body: "body" }));
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    resetCache();
    await rm(scratch, { recursive: true, force: true });
  });
  const activate = async (host: Host) => { const cleanup = await setup(host.ctx); if (cleanup) cleanups.push(cleanup); return host; };
  const keyFor = async (boundary: string) => noticeKey(noticeSet(await scanRoot(root, "ses_b", () => {})), boundary);
  const contextHook = (host: Host) => host.hooks.get("context")!({ sessionID: "ses_b" });

  test("keys the notice to the latest completed compaction, reads it once, and never loads the history", async () => {
    const store = layout(`r C r C ${many("F", 9)} r`);
    const host = await activate(new Host(store));
    await contextHook(host);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0]!.metadata.stored_notice.key).toBe(await keyFor("msg_0003"));
    const pages = host.pages.length;
    await host.hooks.get("prompt")!({ sessionID: "ses_b", notices: [] });
    expect(host.pages).toHaveLength(pages);
    expect(host.contextReads).toBe(0);
  });

  test("a compaction hook retires the cached boundary; the next read finds the new compaction", async () => {
    const store = layout("r r");
    const host = await activate(new Host(store));
    await contextHook(host);
    expect(host.calls[0]!.metadata.stored_notice.key).toBe(await keyFor(""));
    store.add("compaction", "completed");
    await host.hooks.get("compaction")!({ sessionID: "ses_b" });
    await contextHook(host);
    expect(host.calls).toHaveLength(2);
    expect(host.calls[1]!.metadata.stored_notice.key).toBe(await keyFor("msg_0002"));
    expect(host.contextReads).toBe(0);
  });

  test("a failed read is logged, keys this request to the empty boundary and is not cached", async () => {
    const store = layout("r C r");
    const host = await activate(new Host(store));
    host.messagesImpl = async () => { throw new Error("database busy"); };
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await contextHook(host);
      expect(String(stderr.mock.calls[0]![0])).toContain("session context read failed, using uncompacted key: database busy");
    } finally { stderr.mockRestore(); }
    expect(host.calls[0]!.metadata.stored_notice.key).toBe(await keyFor(""));
    host.messagesImpl = undefined;
    const notices: { stored_notice: { key: string } }[] = [];
    await host.hooks.get("prompt")!({ sessionID: "ses_b", notices });
    expect(notices[0]!.stored_notice.key).toBe(await keyFor("msg_0001"));
  });
});
