/** Routing and containment against an in-memory host; no service, registration or file is touched. */
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createHost } from "../../src/core/host.js";
import { Reach, type Chain, routePointers } from "../../src/core/reach.js";
import { fake, chain, node, message, A, B, C, T } from "../helpers/reach-fixtures.js";
const pointer = { kind: "message" as const, job: "demo/j", message };
const to = (by = B, active = true) => [{ by, active }];
const route = (f: ReturnType<typeof fake>, by = B, active = true, sender: string | null = "ses_a") => routePointers(f.reach, to(by, active), sender, pointer);

test("constructing Reach and its built-in host performs no I/O; only a call reads the registration", async () => {
  let io = 0;
  const count = async (): Promise<never> => { io++; throw Object.assign(new Error("absent"), { code: "ENOENT" }); };
  // Absolute on every OS: a drive path is relative on POSIX and refuses before any read.
  const host = createHost({ XDG_STATE_HOME: resolve("/isc-fake-state") }, { files: { readFile: count, realpath: count, lstat: count }, fetcher: count });
  const reach = new Reach(host);
  expect(io).toBe(0);
  expect((await reach.chain("ses_b")).reason).toContain("no service registration at");
  expect(io).toBe(1); // one look at the one selected file itself, then refusal; no request
});

test("every mandatory chain and node field rejects missing and confusable mistyped values", async () => {
  const original = chain(node("ses_b", "ses_root", { state: "running", activity: { tools: [{ name: "shell", sinceMs: T, basis: "call" }] } }), node("ses_root"));
  const paths = ["complete", "sessions", ...["session", "parent", "isRoot", "state", "idleSince", "busyUnder", "activity"].map((k) => `sessions.0.${k}`),
    "sessions.0.activity.tools", "sessions.0.activity.tools.0.name", "sessions.0.activity.tools.0.sinceMs", "sessions.0.activity.tools.0.basis"];
  for (const path of paths) for (const wrong of [undefined, {}, NaN]) {
    const doc: any = structuredClone(original), parts = path.split("."), key = parts.pop()!;
    let parent = doc; for (const p of parts) parent = parent[p];
    if (wrong === undefined) delete parent[key]; else parent[key] = wrong;
    const f = fake({}, { chain: async () => doc });
    expect((await f.reach.chain("ses_b")).complete, `${path} ${String(wrong)}`).toBe(false);
  }
  expect((await fake({ ses_b: original }).reach.chain("ses_b")).complete).toBe(true);
  // The retired v1 forms no longer validate: a step basis, and a nonstring incarnation.
  const step = structuredClone(original) as any; step.sessions[0].activity.tools[0].basis = "step";
  expect((await fake({}, { chain: async () => step }).reach.chain("ses_b")).complete).toBe(false);
  expect((await fake({}, { chain: async () => ({ ...original, incarnation: 7 }) as any }).reach.chain("ses_b")).complete).toBe(false);
});

test("empty incomplete chain preserves row 1's reason; other empty results stay malformed", async () => {
  for (const reason of ["lookup failed before the asked session: no registered reader", ""]) {
    const failure = { complete: false, reason, sessions: [] };
    const f = fake({}, { chain: async () => failure });
    expect(await f.reach.chain("ses_b")).toBe(failure);
    expect(await route(f)).toEqual([`${B}: not delivered: ${reason}; if this blocks you, prompt it another way, or tell the user (--tag USER)`]);
    expect(f.deliveries()).toHaveLength(0);
  }
  const reason = "lookup failed", valid = { complete: false, reason, sessions: [] };
  const malformed = [{ complete: false, sessions: [] },
    ...[true, undefined, null, 0, "false"].map((complete) => ({ ...valid, complete })),
    ...[undefined, null, 0, false, {}, []].map((reason) => ({ ...valid, reason })),
    ...[undefined, null, {}, ""].map((sessions) => ({ ...valid, sessions }))];
  for (const doc of malformed) {
    const f = fake({}, { chain: async () => doc as any });
    expect(await f.reach.chain("ses_b")).toEqual({ complete: false, reason: "malformed chain", sessions: [] });
  }
});

test("caller deadline contains ignored abort, throws and prepared-ID uncertainty; only one call stays unsettled", async () => {
  const good = fake(); expect((await good.reach.deliver("ses_b", "one line", "turn")).result).toBe("delivered");
  for (const prepared of [false, true]) {
    const f = fake({}, { deliver: async (_s, _t, _m, prepare) => { if (prepared) prepare("msg_accepted"); return await new Promise(() => {}); } }, 8);
    const started = performance.now();
    const result = await Promise.race([f.reach.deliver("ses_b", "one line", "turn"), Bun.sleep(200).then(() => {
      throw new Error("ISC's own boundary did not settle a host call that ignores abort");
    })]);
    expect(performance.now() - started).toBeLessThan(200);
    expect(result.result).toBe(prepared ? "unknown" : "failed");
    if (prepared) { expect(result.messageId).toBe("msg_accepted"); expect(result.detail).toContain("do not resend"); }
    expect((await f.reach.chain("ses_b")).reason).toContain("still unsettled");
  }
  for (const prepared of [false, true]) for (const malformed of [true, false]) {
    const f = fake({}, { deliver: async (_s, _t, _m, prepare) => { if (prepared) prepare("msg_test"); if (!malformed) throw Error("injected"); return { result: "delivered" } as any; } });
    expect((await f.reach.deliver("ses_b", "line", "store")).result).toBe(prepared ? "unknown" : "failed");
  }
  const throwing = fake({}, { chain: async () => { throw Error("injected chain"); } });
  expect((await throwing.reach.chain("ses_b")).reason).toContain("injected chain");
  const late = fake({}, { chain: async () => await new Promise((r) => setTimeout(() => r(chain(node("ses_b"))), 20)) }, 8);
  expect((await late.reach.chain("ses_b")).complete).toBe(false);
  await Bun.sleep(25); expect((await late.reach.deliver("ses_b", "line", "turn")).result).toBe("delivered");
});

test("well-formed refused and failed results after preparation retain uncertainty and the prepared ID", async () => {
  for (const result of ["refused", "failed"] as const) for (const prepared of [false, true]) for (const withId of [false, true]) {
    const f = fake({}, { deliver: async (_s, _t, _m, onPrepared) => {
      if (prepared) onPrepared("msg_prepared");
      return { result, detail: "x", ...(withId && prepared ? { messageId: "msg_prepared" } : {}) };
    } });
    const answer = await f.reach.deliver("ses_b", "line", "store");
    expect(answer.result).toBe(prepared ? "unknown" : result);
    expect(answer.messageId).toBe(prepared ? "msg_prepared" : undefined);
    expect(answer.detail).toBe(prepared ? "admission unknown: do not resend; x" : "x");
  }
  const sequences: [string[], string | undefined][] = [
    [[""], undefined], [["msg_1", "msg_2"], "msg_1"], [["", "msg_1", "msg_2"], "msg_1"],
  ];
  for (const [ids, first] of sequences) for (const result of ["refused", "failed"] as const) {
    const f = fake({}, { deliver: async (_s, _t, _m, onPrepared) => {
      for (const id of ids) onPrepared(id); return { result, detail: "x" };
    } });
    const answer = await f.reach.deliver("ses_b", "line", "store");
    expect(answer.result).toBe("unknown"); expect(answer.messageId).toBe(first);
    expect(answer.detail).toContain("do not resend");
  }
});

test("delivered with a valid detail but no prepared callback is failed", async () => {
  const f = fake({}, { deliver: async () => ({ result: "delivered", detail: "x" }) });
  expect(await f.reach.deliver("ses_b", "line", "store")).toEqual({ result: "failed", detail: "malformed deliver result" });
});

test("running member is not delivered; departed member stores, but completeness precedes that row", async () => {
  const running = node("ses_b", "ses_root", { state: "running", activity: { tools: [{ name: "shell", sinceMs: T, basis: "call" }] } });
  const f = fake({ ses_b: chain(running, node("ses_root")) });
  expect((await route(f)).join(" ")).toContain("running shell since"); expect(f.deliveries()).toHaveLength(0);
  expect((await route(f, B, false)).join(" ")).toContain("pointer stored with");
  expect(f.deliveries().at(-1)).toMatchObject({ session: "ses_b", mode: "store" });
  expect(f.deliveries().at(-1)!.line).toContain("not from your director");
  expect(f.deliveries().at(-1)!.line).toEndWith("end with your full task result as usual.");
  f.host.chain = async () => ({ complete: false, sessions: [running] });
  const count = f.deliveries().length; await route(f, B, false); expect(f.deliveries()).toHaveLength(count);
});

test("stopped and yielded roots get turn starts, even a root waiting on sender", async () => {
  for (const busyUnder of [0, 1]) {
    const f = fake({ ses_b: chain(node("ses_b", null, { busyUnder })), ses_a: chain(node("ses_a", "ses_b"), node("ses_b", null, { busyUnder })) });
    await route(f); expect(f.deliveries()[0]).toMatchObject({ session: "ses_b", mode: "turn" });
    expect(f.deliveries()[0]!.line).toStartWith("ISC notice:"); expect(f.deliveries()[0]!.line).not.toContain("not from your director");
  }
});

test("routing rows 5 and 6: caller, grandparent, yield, sender-in-way, unknown and all-stopped", async () => {
  for (const [parentState, grandState, expected, mode] of [
    ["running", "idle", "ses_parent", "store"], ["idle", "running", "ses_grand", "store"], ["idle", "idle", "ses_root", "turn"],
  ] as const) {
    const f = fake({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_grand", { state: parentState }), node("ses_grand", "ses_root", { state: grandState }), node("ses_root")) });
    await route(f); expect(f.deliveries()[0]).toMatchObject({ session: expected, mode });
    if (expected === "ses_grand") expect(f.deliveries()[0]!.line).toContain("under your subagent");
  }
  const yielded = fake({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root", { busyUnder: 1 }), node("ses_root")) });
  expect((await route(yielded)).join(" ")).toContain("reads it when one of them returns");
  expect(yielded.deliveries()[0]!.mode).toBe("store");
  for (const field of [{ state: "unknown" as const }, { busyUnder: null }]) {
    const f = fake({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root", field), node("ses_root")) });
    expect((await route(f)).join(" ")).toContain("state unknown"); expect(f.deliveries()).toHaveLength(0);
  }
  const ownCaller = fake({ ses_b: chain(node("ses_b", "ses_a"), node("ses_a", null, { state: "running" })) });
  expect((await route(ownCaller)).join(" ")).toContain("resume it through your Task"); expect(ownCaller.deliveries()).toHaveLength(0);
  const ancestor = fake({ ses_a: chain(node("ses_a", "ses_b"), node("ses_b", "ses_root"), node("ses_root")), ses_b: chain(node("ses_b", "ses_root", { busyUnder: 1 }), node("ses_root")) });
  expect((await route(ancestor)).join(" ")).toContain("return or checkpoint"); expect(ancestor.deliveries()).toHaveLength(0);
  const missing = fake({ ses_b: chain(node("ses_b", "ses_root"), node("ses_root")) });
  expect((await route(missing, B, true, null)).join(" ")).toContain("sender session unknown"); expect(missing.deliveries()).toHaveLength(0);
});

test("a running addressee among the sender's callers sees the pointer only after the sender returns", async () => {
  const caller = fake({ ses_a: chain(node("ses_a", "ses_b"), node("ses_b")), ses_b: chain(node("ses_b", null, { state: "running" })) });
  expect((await route(caller)).join(" ")).toContain("if it is waiting on your Task");
  const other = fake({ ses_b: chain(node("ses_b", null, { state: "running" })) });
  expect((await route(other)).join(" ")).not.toContain("only after you return");
});

test("running subtree count includes self; only descendants imply a held step", async () => {
  for (const busyUnder of [0, 1, 2, null]) for (const activity of [null, { tools: [] }]) {
    const f = fake({ ses_b: chain(node("ses_b", null, { state: "running", busyUnder, idleSince: null, activity })) });
    const report = (await route(f)).join(" ");
    // The prefix is what was observed; nothing in it says when the member reads the post.
    expect(report).not.toMatch(/reads it|sees it/);
    expect(report.includes("with subagents running")).toBe(busyUnder === 2);
    expect(report).toContain("no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)"); expect(f.deliveries()).toHaveLength(0);
  }
});

test("stored caller report includes the addressee's idle time for running and yielded callers", async () => {
  const idle = new Date(T - 20 * 60_000).toTimeString().slice(0, 5);
  for (const state of ["running", "idle"] as const) {
    const parent = node("ses_parent", "ses_root", { state, busyUnder: 1, idleSince: state === "running" ? null : T - 5 * 60_000 });
    const f = fake({ ses_b: chain(node("ses_b", "ses_parent"), parent, node("ses_root", null, { busyUnder: 1 })) });
    const report = await route(f);
    expect(report).toHaveLength(1);
    expect(report[0]).toStartWith(`${B}: idle since ${idle}; pointer stored with ses_parent: `);
    expect(f.deliveries()[0]).toMatchObject({ session: "ses_parent", mode: "store" });
  }
});

test("one target per write; 16 maximum-component addressees coalesce with normalized one-line bounded pointers", async () => {
  const root = node("ses_root"), parent = node("ses_parent", "ses_root", { state: "running", agent: "x".repeat(64) });
  const docs: Record<string, Chain> = {}, addressees = Array.from({ length: 16 }, (_, i) => {
    const session = `ses_${i}`; docs[session] = chain(node(session, "ses_parent"), parent, root);
    return { by: `${"a".repeat(64)}@${"p".repeat(128)}:${session}`, active: true };
  });
  const f = fake(docs), job = `${"p".repeat(128)}/${"j".repeat(64)}`;
  const m = { ...message, by: `${"a".repeat(64)}@${"p".repeat(128)}:ses_a`, tag: "NEED\n\r\u2028\u0001😀", subject: " \n ", body: "\nFallback\r\nignored" };
  await routePointers(f.reach, addressees, "ses_a", { kind: "message", job, message: m });
  expect(f.deliveries()).toHaveLength(1);
  const line = f.deliveries()[0]!.line!; expect(line).not.toMatch(/[\r\n\u2028\u2029\u0001]/); expect(line.length).toBeLessThanOrEqual(800);
  expect(line).toContain("+14 others"); expect(line).toContain(job); expect(line).toContain("#16"); expect(line).toContain("Fallback");
  for (const kind of ["message", "turn", "idle"] as const) for (const stopped of [false, true]) {
    const g = fake({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root", { state: stopped ? "idle" : "running" }), root) });
    await routePointers(g.reach, to(), "ses_a", { kind, job, message: m, claim: 999, deadline: T, idleSince: T });
    const delivery = g.deliveries()[0]!; expect(delivery.line!.length).toBeLessThanOrEqual(800);
    expect(delivery.line!.includes("not from your director")).toBe(delivery.mode === "store");
    expect(delivery.line!.endsWith("end with your full task result as usual.")).toBe(delivery.mode === "store");
    if (delivery.mode === "store") expect(delivery.line).toContain(". Then carry on");
  }
});

test("every host call gets an abort signal and an absolute deadline inside its own budget", async () => {
  const f = fake({}, {}, 25), before = Date.now();
  await f.reach.chain("ses_b"); await f.reach.deliver("ses_b", "one line", "turn");
  expect(f.calls).toHaveLength(2);
  for (const c of f.calls) {
    expect(c.options.signal).toBeInstanceOf(AbortSignal);
    expect(c.options.deadline).toBeGreaterThanOrEqual(before); expect(c.options.deadline).toBeLessThanOrEqual(Date.now() + 25);
  }
  const outer = Date.now() + 5; await f.reach.chain("ses_b", outer);
  expect(f.calls.at(-1)!.options.deadline).toBeLessThanOrEqual(outer); // the caller's deadline wins when sooner
});

test("routes read from one incarnation carry it to delivery; mixed incarnations never combine into one post", async () => {
  const at = (key: string, ...sessions: ReturnType<typeof node>[]): Chain => ({ ...chain(...sessions), incarnation: key });
  const same = fake({ ses_a: at("one", node("ses_a")), ses_b: at("one", node("ses_b")), ses_c: at("one", node("ses_c", "ses_b"), node("ses_b")) });
  await routePointers(same.reach, [{ by: B, active: true }, { by: C, active: true }], "ses_a", pointer);
  expect(same.deliveries()).toHaveLength(1); expect(same.deliveries()[0]!.options.incarnation).toBe("one");
  const mixed = fake({ ses_b: at("one", node("ses_b")), ses_c: at("two", node("ses_c", "ses_b"), node("ses_b")) });
  const reports = await routePointers(mixed.reach, [{ by: B, active: true }, { by: C, active: true }], "ses_a", pointer);
  expect(mixed.deliveries()).toHaveLength(0);
  expect(reports).toEqual([B, C].map((by) => `${by}: not delivered: service changed since the route was read; nothing was sent; if this blocks you, prompt it another way, or tell the user (--tag USER)`));
  // An idle subagent's target also depends on the sender's chain: its incarnation must agree too.
  const sender = fake({ ses_b: at("one", node("ses_b", "ses_root"), node("ses_root")), ses_a: at("two", node("ses_a")) });
  expect((await route(sender)).join(" ")).toContain("service changed since the route was read"); expect(sender.deliveries()).toHaveLength(0);
  const agreed = fake({ ses_b: at("one", node("ses_b", "ses_root"), node("ses_root")), ses_a: at("one", node("ses_a")) });
  await route(agreed); expect(agreed.deliveries()[0]).toMatchObject({ session: "ses_root", mode: "turn" });
  expect(agreed.deliveries()[0]!.options.incarnation).toBe("one");
  // A running addressee's stored pointer does not depend on the sender's chain.
  const running = fake({ ses_b: at("one", node("ses_b", null, { state: "running", idleSince: null, busyUnder: 1 })), ses_a: at("two", node("ses_a")) });
  await route(running, B, false); expect(running.deliveries()[0]!.options.incarnation).toBe("one");
});

test("a malformed prepared callback still makes admission uncertain, never safely failed", async () => {
  for (const id of ["", null]) {
    const f = fake({}, { deliver: async (_s, _t, _m, prepared) => { prepared(id as any); throw Error("post may have happened"); } });
    expect((await f.reach.deliver("ses_b", "line", "store")).result).toBe("unknown");
  }
});

test("coalesced root-direct and child pointers name only the root's subagent; a running root caller reports activity", async () => {
  const root = node("ses_b", null, { state: "running", activity: { tools: [{ name: "shell", sinceMs: T, basis: "call" }] } });
  const docs = { ses_b: chain(root), ses_c: chain(node("ses_c", "ses_b"), root) }, f = fake(docs);
  await routePointers(f.reach, [{ by: B, active: false }, { by: C, active: true }], "ses_a", pointer);
  expect(f.deliveries()).toHaveLength(1); expect(f.deliveries()[0]!.line).toContain("your subagent C");
  expect(f.deliveries()[0]!.line).not.toContain("your subagent B");
  const g = fake(docs), report = await routePointers(g.reach, [{ by: C, active: true }], "ses_a", pointer);
  expect(report.join(" ")).toContain("running shell since");
});

test("a running active member with this home's notices off is reported as not told; a member that left the job still gets its stored pointer", async () => {
  const running = { ses_b: chain(node("ses_b", null, { state: "running" })) };
  const off = fake(running), report = await routePointers(off.reach, to(B, true), "ses_a", pointer, Infinity, false);
  expect(report.join(" ")).toContain("no pointer sent: notices are off in the ISC settings this command read, so it learns of the post only when it reads the job"); expect(off.deliveries()).toHaveLength(0);
  const left = fake(running); await routePointers(left.reach, to(B, false), "ses_a", pointer, Infinity, false);
  expect(left.deliveries()).toHaveLength(1); // notices do not decide this route
});

test("running plus unknown subtree count follows the running row, but idle plus unknown stays unknown", async () => {
  const f = fake({ ses_b: chain(node("ses_b", null, { state: "running", busyUnder: null })) });
  expect((await route(f)).join(" ")).toContain("no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)"); expect(f.deliveries()).toHaveLength(0);
  const g = fake({ ses_b: chain(node("ses_b", null, { busyUnder: null })) });
  expect((await route(g)).join(" ")).toContain("not delivered"); expect(g.deliveries()).toHaveLength(0);
});

test("far caller pointers retain the caller's own child, and failed routes include escalation", async () => {
  const f = fake({ ses_b: chain(node("ses_b", "ses_p1"), node("ses_p1", "ses_p2"), node("ses_p2", "ses_p3"), node("ses_p3", "ses_root"), node("ses_root")) });
  await route(f); const line = f.deliveries()[0]!.line!;
  expect(line).toContain("under your subagent agent-ses_p3"); expect(line).toContain("…");
  const failure = fake({}, { chain: async () => ({ complete: false, reason: "unknown owner", sessions: [] }) });
  expect((await route(failure)).join(" ")).toContain("if this blocks you, prompt it another way, or tell the user (--tag USER)");
});

test("maximum multi-level stored forms fit with 16 coalesced addressees and astral caller labels", async () => {
  for (const agent of ["x".repeat(64), "😀".repeat(64)]) for (const kind of ["message", "turn", "idle"] as const) {
    const docs: Record<string, Chain> = {}, root = node("ses_root"), target = node("ses_target", "ses_root", { state: "running", agent });
    const p1 = node("ses_p1", "ses_p2", { agent }), p2 = node("ses_p2", "ses_target", { agent });
    const addressees = Array.from({ length: 16 }, (_, i) => {
      const session = `ses_${i}_${"s".repeat(240)}`;
      docs[session] = chain(node(session, "ses_p1"), p1, p2, target, root);
      return { by: `${"a".repeat(64)}@${"p".repeat(128)}:${session}`, active: true };
    });
    const f = fake(docs), m = { ...message, tag: "😀".repeat(16), subject: "😀".repeat(60), by: `${"a".repeat(64)}@${"p".repeat(128)}:ses_a` };
    const report = await routePointers(f.reach, addressees, "ses_a", { kind, message: m, job: `${"p".repeat(128)}/${"j".repeat(64)}`, claim: Number.MAX_SAFE_INTEGER, deadline: T, idleSince: T });
    expect(f.deliveries(), report.join("\n")).toHaveLength(1);
    expect(f.deliveries()[0]!.line!.length).toBeLessThanOrEqual(800);
    expect(f.deliveries()[0]!.line).toContain("+14 others");
  }
});

test("coalesced recipients in distinct subtrees each name their own path, not the first recipient's", async () => {
  const root = node("ses_root");
  for (const direct of [false, true]) {
    const docs = {
      ses_b: direct ? chain(node("ses_b", "ses_root"), root) : chain(node("ses_b", "ses_p1"), node("ses_p1", "ses_root"), root),
      ses_c: chain(node("ses_c", "ses_p2"), node("ses_p2", "ses_root"), root),
    };
    const f = fake(docs); await routePointers(f.reach, [{ by: B, active: true }, { by: C, active: true }], "ses_a", pointer);
    const line = f.deliveries()[0]!.line!, idle = new Date(T - 20 * 60_000).toTimeString().slice(0, 5);
    const b = direct ? `your subagent B (ses_b, idle since ${idle})` : `B (ses_b, idle since ${idle}) under your subagent agent-ses_p1 (ses_p1, idle)`;
    expect(line).toBe(`ISC notice: a NEED from A@demo is for ${b}, C (ses_c, idle since ${idle}) under your subagent agent-ses_p2 (ses_p2, idle): Please decide. It is #16 in ISC job demo/j. Resume them as needed so the addressees can read #16, or answer.`);
  }
});

test("golden message and queue forms preserve read commands, task-result instructions and still-running work", async () => {
  const idle = new Date(T - 20 * 60_000).toTimeString().slice(0, 5), due = new Date(T).toTimeString().slice(0, 5);
  const carry = " Then carry on, and end with your full task result as usual.";
  const own = fake(); await route(own);
  expect(own.deliveries()[0]!.line).toBe("ISC notice: a NEED from A@demo is for you: Please decide. Read it: `isc read --job demo/j --ids 16`.");
  const departed = fake({ ses_b: chain(node("ses_b", "ses_root", { state: "running" }), node("ses_root")) });
  await route(departed, B, false);
  expect(departed.deliveries()[0]!.line).toBe(`ISC notice, not from your director: a NEED from A@demo is for you: Please decide. Read it: \`isc read --job demo/j --ids 16\`.${carry}`);
  const docs = { ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root", { state: "running" }), node("ses_root")) };
  const child = fake(docs); await route(child);
  expect(child.deliveries()[0]!.line).toBe(`ISC notice, not from your director: a NEED from A@demo is for your subagent B (ses_b, idle since ${idle}): Please decide. It is #16 in ISC job demo/j. If it bears on your work, resume the subagent or answer.${carry}`);
  const far = fake({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root"), node("ses_root")) }); await route(far);
  expect(far.deliveries()[0]!.line).toBe(`ISC notice: a NEED from A@demo is for B (ses_b, idle since ${idle}) under your subagent agent-ses_parent (ses_parent, idle): Please decide. It is #16 in ISC job demo/j. Resume them as needed so the addressee can read #16, or answer.`);
  const turn = fake(); await routePointers(turn.reach, to(), "ses_a", { kind: "turn", job: "global/host-queue-1", claim: 57, deadline: T });
  expect(turn.deliveries()[0]!.line).toBe(`ISC machine queue: your turn has come (host-queue-1#57). Run: isc wait --job global/host-queue-1 --timeout 1, by ${due}, or it passes to the next claim.`);
  const check = fake(); await routePointers(check.reach, to(), "ses_a", { kind: "idle", job: "global/host-queue-1", claim: 57, idleSince: T });
  expect(check.deliveries()[0]!.line).toBe(`ISC machine queue: released your started claim host-queue-1#57 after 15 idle minutes (idle since ${due}). Check whether your work crashed or is still running; hold again if you still need the machine.`);
});

test("uncertain admission is not called undelivered, and a coalesced root's activity appears once", async () => {
  const f = fake({}, { deliver: async (_s, _t, _m, prepared) => { prepared("msg_test"); return { result: "unknown", messageId: "msg_test", detail: "not confirmed" }; } });
  expect((await route(f)).join(" ")).toBe(`${B}: admission unknown (message msg_test): do not resend; not confirmed; if this blocks you, tell the user (--tag USER)`);
  const root = node("ses_b", null, { state: "running", activity: { tools: [{ name: "shell", sinceMs: T, basis: "call" }] } });
  const g = fake({ ses_b: chain(root), ses_c: chain(node("ses_c", "ses_b"), root) });
  const reports = await routePointers(g.reach, [{ by: B, active: false }, { by: C, active: true }], "ses_a", pointer);
  expect(reports.find((s) => s.startsWith(`${B}:`))?.match(/running shell since/g)).toHaveLength(1);
});

test("every pointer form forwards its exact notice-row label through deliver options", async () => {
  const root = node("ses_root"), parent = node("ses_parent", "ses_root");
  const forms: { docs: Record<string, Chain>; active: boolean; target: string; mode: string }[] = [
    { docs: {}, active: true, target: "ses_b", mode: "turn" },
    { docs: { ses_b: chain(node("ses_b", "ses_root", { state: "running", idleSince: null, busyUnder: 1 }), root) }, active: false, target: "ses_b", mode: "store" },
    { docs: { ses_b: chain(node("ses_b", "ses_parent"), { ...parent, state: "running", idleSince: null, busyUnder: 1 }, root) }, active: true, target: "ses_parent", mode: "store" },
    { docs: { ses_b: chain(node("ses_b", "ses_parent"), parent, root) }, active: true, target: "ses_root", mode: "turn" },
  ];
  for (const kind of ["message", "turn", "idle"] as const) for (const form of forms) {
    const f = fake(form.docs), job = kind === "message" ? "demo/j" : "global/host-queue-1";
    await routePointers(f.reach, to(B, form.active), "ses_a", { kind, job, message, claim: 57, deadline: T, idleSince: T });
    expect(f.deliveries()).toHaveLength(1);
    const delivery = f.deliveries()[0]!;
    expect(delivery).toMatchObject({ session: form.target, mode: form.mode });
    expect(delivery.options.description).toBe(kind === "message"
      ? "ISC notice · NEED from A@demo · demo/j#16 · Please decide"
      : `ISC machine queue · ${kind === "turn" ? "your turn" : "check hold"} · global/host-queue-1#57`);
    expect(delivery.options.signal).toBeInstanceOf(AbortSignal);
    expect(f.calls.filter((c) => c.kind !== "deliver").every((c) => !("description" in c.options))).toBe(true);
  }
  const f = fake();
  expect((await f.reach.deliver("ses_b", "legacy one line", "turn")).result).toBe("delivered");
  expect("description" in f.deliveries()[0]!.options).toBe(false);
});

test("notice-row labels normalize free text, retain the pointer's component caps and use the body fallback", async () => {
  const describe = async (m: typeof message) => {
    const f = fake(); await routePointers(f.reach, to(), "ses_a", { ...pointer, message: m });
    expect(f.deliveries()).toHaveLength(1); return f.deliveries()[0]!.options.description;
  };
  expect(await describe({ ...message, by: " A\t@de\u2029mo:ses_a", tag: " NEED\u0001\r\n\u2028 ", subject: " Hello\u2028 there\r\n \u0000 " }))
    .toBe("ISC notice · NEED from A@de mo · demo/j#16 · Hello there");
  expect(await describe({ ...message, tag: "X".repeat(32), by: `${"a".repeat(64)}@${"p".repeat(128)}:ses_a`, subject: "ok" }))
    .toBe(`ISC notice · ${"X".repeat(15)}… from ${"a".repeat(23)}…@${"p".repeat(23)}… · demo/j#16 · ok`);
  expect(await describe({ ...message, subject: "s".repeat(61) }))
    .toBe(`ISC notice · NEED from A@demo · demo/j#16 · ${"s".repeat(59)}…`);
  expect(await describe({ ...message, subject: " \n ", body: "\nFallback\tbody\nnot the first line" }))
    .toBe("ISC notice · NEED from A@demo · demo/j#16 · Fallback body");
});

test("notice-row labels fit 160 code points at maximum components without splitting an astral character", async () => {
  for (const kind of ["message", "turn", "idle"] as const) {
    const f = fake(), job = kind === "message" ? `${"p".repeat(128)}/${"j".repeat(64)}` : `global/host-queue-${Number.MAX_SAFE_INTEGER}`;
    const m = { ...message, seq: Number.MAX_SAFE_INTEGER, by: `${"a".repeat(64)}@${"p".repeat(128)}:ses_a`, tag: "X".repeat(32), subject: "😀".repeat(60) };
    await routePointers(f.reach, to(), "ses_a", { kind, job, message: m, claim: Number.MAX_SAFE_INTEGER, deadline: T, idleSince: T });
    expect(f.deliveries()).toHaveLength(1);
    const description = f.deliveries()[0]!.options.description;
    expect(typeof description).toBe("string"); expect([...description!].length).toBeLessThanOrEqual(160);
    expect(description).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
    if (kind === "message") { expect([...description!]).toHaveLength(160); expect(description).toEndWith("…"); }
    else expect(description).toBe(`ISC machine queue · ${kind === "turn" ? "your turn" : "check hold"} · ${job}#${Number.MAX_SAFE_INTEGER}`);
    // The compact display row is not the authoritative pointer: its job/sequence stay exact there.
    expect(f.deliveries()[0]!.line).toContain(kind === "idle" ? job.split("/").at(-1)! : job);
    expect(f.deliveries()[0]!.line).toContain(kind === "message" ? `--ids ${Number.MAX_SAFE_INTEGER}` : `#${Number.MAX_SAFE_INTEGER}`);
  }
  const job = `${"p".repeat(20)}/${"j".repeat(64)}`, prefix = `ISC notice · NEED from A@demo · ${job}#16 · `;
  for (const size of [160, 161]) {
    const f = fake(), subject = "z".repeat(size - [...prefix].length);
    await routePointers(f.reach, to(), "ses_a", { ...pointer, job, message: { ...message, subject } });
    expect(f.deliveries()[0]!.options.description).toBe(size === 160 ? `${prefix}${subject}` : `${prefix}${subject.slice(0, -2)}…`);
    expect([...f.deliveries()[0]!.options.description!]).toHaveLength(160);
  }
  const whole = fake(), subject = "😀".repeat(60);
  await routePointers(whole.reach, to(), "ses_a", { ...pointer, message: { ...message, subject } });
  const allowed = whole.deliveries()[0]!.options.description!;
  expect(allowed).toBe(`ISC notice · NEED from A@demo · demo/j#16 · ${subject}`);
  expect([...allowed].length).toBeLessThan(160); expect(allowed.length).toBeGreaterThan(160);
  const padding = 158 - [...prefix].length; expect(padding).toBeGreaterThan(0); expect(padding).toBeLessThan(55);
  const f = fake();
  await routePointers(f.reach, to(), "ses_a", { ...pointer, job, message: { ...message, subject: `${"x".repeat(padding)}😀tail` } });
  expect(f.deliveries()[0]!.options.description).toBe(`${prefix}${"x".repeat(padding)}😀…`);
  expect([...f.deliveries()[0]!.options.description!]).toHaveLength(160);
});
