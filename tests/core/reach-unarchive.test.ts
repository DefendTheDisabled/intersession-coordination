/**
 * Bringing a session back from the archive before an ISC turn pointer, against an in-memory host: which routes ask
 * for it, what the report line says about it, and how `Reach` keeps the outcome whatever becomes of the pointer.
 * Each asking route sits beside a confusable route that must not ask.
 */
import { expect, test } from "bun:test";
import { type Delivery, type HostCall, routePointers, type Unarchive } from "../../src/core/reach.js";
import { A, B, chain, fake, message, node, T } from "../helpers/reach-fixtures.js";

const pointer = { kind: "message" as const, job: "demo/j", message };
const ADVICE = "; if this blocks you, prompt it another way, or tell the user (--tag USER)";
/** A host whose deliver reports `outcomes` through the call, then returns `result` (delivered by default). */
function reporting(docs: Parameters<typeof fake>[0], outcomes: Unarchive[], result?: Omit<Delivery, "messageId">) {
  const asked: { session: string; mode: string; asked: boolean }[] = [];
  const f = fake(docs, { deliver: async (session, _line, mode, prepared, options: HostCall) => {
    asked.push({ session, mode, asked: typeof options.onUnarchive === "function" });
    for (const u of outcomes) options.onUnarchive?.(u);
    if (result && result.result !== "delivered") return result;
    prepared(`msg_${session}`); return { result: "delivered", messageId: `msg_${session}`, detail: "admitted" };
  } });
  return { ...f, asked };
}
const route = (f: ReturnType<typeof fake>, by = B, active = true, p: any = pointer) => routePointers(f.reach, [{ by, active }], "ses_a", p);

test("an idle top-level addressee's wake asks to unarchive it; the line ends with what happened, after the pointer's own outcome", async () => {
  for (const busyUnder of [0, 1]) { // stopped, and waiting on a subagent: both are woken
    const f = reporting({ ses_b: chain(node("ses_b", null, { busyUnder })) }, [{ result: "unknown", archived: true, detail: "no answer before the deadline" }, { result: "done", archived: true }]);
    const [line] = await route(f);
    expect(f.asked).toEqual([{ session: "ses_b", mode: "turn", asked: true }]);
    expect(line).toBe(`${B}: idle since ${new Date(T - 20 * 60_000).toTimeString().slice(0, 5)}; pointer admitted to root ses_b, asking it to start a turn; ISC unarchived ses_b first`);
  }
  // Control: the same wake when the host reports nothing (the session was not archived) adds nothing to the line.
  const quiet = reporting({ ses_b: chain(node("ses_b")) }, []);
  const [plain] = await route(quiet);
  expect(quiet.asked[0]!.asked).toBe(true); expect(plain).toEndWith("asking it to start a turn");
});

test("a wake that is not needed, or not a wake, never asks: running root, running departed member, stored pointer", async () => {
  // An idle subagent whose top-level session is running: the root gets a turn pointer, but it is busy, so no unarchive.
  const busyRoot = reporting({ ses_b: chain(node("ses_b", "ses_root"), node("ses_root", null, { state: "running", busyUnder: 1 })) }, [{ result: "done", archived: true }]);
  const [root] = await route(busyRoot);
  expect(busyRoot.asked).toEqual([{ session: "ses_root", mode: "turn", asked: false }]); expect(root).toContain("pointer admitted with running root ses_root"); expect(root).not.toContain("unarchive");
  // A running member that has left the job: a stored pointer.
  const departed = reporting({ ses_b: chain(node("ses_b", null, { state: "running", idleSince: null })) }, [{ result: "done", archived: true }]);
  const [stored] = await route(departed, B, false);
  expect(departed.asked).toEqual([{ session: "ses_b", mode: "store", asked: false }]); expect(stored).not.toContain("unarchive");
  // An idle subagent under a running caller: the pointer is stored with the caller.
  const caller = reporting({ ses_b: chain(node("ses_b", "ses_parent"), node("ses_parent", "ses_root", { state: "running" }), node("ses_root")) }, []);
  await route(caller);
  expect(caller.asked).toEqual([{ session: "ses_parent", mode: "store", asked: false }]);
  // A running active member gets no pointer at all.
  const member = reporting({ ses_b: chain(node("ses_b", null, { state: "running", idleSince: null })) }, []);
  expect((await route(member))[0]).toContain("no pointer sent: left to its ISC notice"); expect(member.asked).toEqual([]);
  // Control: an idle subagent whose callers are all idle reaches its top-level session with a turn pointer, which asks.
  const climbing = reporting({ ses_b: chain(node("ses_b", "ses_root"), node("ses_root")) }, []);
  await route(climbing);
  expect(climbing.asked).toEqual([{ session: "ses_root", mode: "turn", asked: true }]);
});

test("a failed or unanswered unarchive is reported on the line, and the pointer's own outcome still leads it", async () => {
  const failed = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "failed", archived: true, detail: "service HTTP 500 (PATCH /api/session/ses_b)" }]);
  const [f] = await route(failed);
  // An error answer says nothing certain about the state afterwards (the update may have applied, or the session be gone).
  expect(f).toEndWith("; pointer admitted to root ses_b, asking it to start a turn; ISC could not confirm unarchiving ses_b (service HTTP 500 (PATCH /api/session/ses_b))");
  expect(f).not.toMatch(/stays archived|still archived/);
  const unknownState = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "failed", archived: null, detail: "service HTTP 404 (PATCH /api/session/ses_b)" }]);
  expect((await route(unknownState))[0]).toEndWith("; ISC could not confirm unarchiving ses_b (service HTTP 404 (PATCH /api/session/ses_b))");
  const unanswered = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "unknown", archived: true, detail: "no answer from the service (PATCH /api/session/ses_b)" }]);
  expect((await route(unanswered))[0]).toEndWith("; ISC could not confirm unarchiving ses_b (no answer from the service (PATCH /api/session/ses_b))");
  const unread = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "done", archived: null }]);
  expect((await route(unread))[0]).toEndWith("; ISC made sure ses_b is not archived");
});

test("a pointer refused after the unarchive keeps both facts; the advice to the sender still ends the line", async () => {
  const f = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "done", archived: true }], { result: "refused", detail: "service changed; nothing was sent" });
  expect(await route(f)).toEqual([`${B}: not delivered: refused service changed; nothing was sent; ISC unarchived ses_b first${ADVICE}`]);
});

test("queue turn pointers that start a turn in an idle top-level session also ask; one to a running holder does not", async () => {
  const q = { kind: "turn" as const, job: "global/host-queue-1", claim: 7, deadline: T };
  const idle = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "done", archived: true }]);
  expect((await routePointers(idle.reach, [{ by: B, active: false }], "ses_a", q))[0]).toContain("ISC unarchived ses_b first");
  expect(idle.asked).toEqual([{ session: "ses_b", mode: "turn", asked: true }]);
  const running = reporting({ ses_b: chain(node("ses_b", null, { state: "running", idleSince: null })) }, []);
  await routePointers(running.reach, [{ by: B, active: false }], "ses_a", q);
  expect(running.asked).toEqual([{ session: "ses_b", mode: "store", asked: false }]);
});

test("Reach keeps the last well-formed outcome through a timeout, ignores malformed ones and any outcome the host returns instead", async () => {
  // The host reports the request as sent, then never settles: the deadline's failure still says the unarchive is unknown.
  const stalled = fake({}, { deliver: async (_s, _l, _m, _p, options) => { options.onUnarchive?.({ result: "unknown", archived: true, detail: "no answer before the deadline" }); return await new Promise(() => {}); } }, 8);
  const r = await stalled.reach.deliver("ses_b", "line", "turn", Infinity, undefined, undefined, true);
  expect(r).toEqual({ result: "failed", detail: "deadline exceeded", unarchive: { result: "unknown", archived: true, detail: "no answer before the deadline" } });
  // Malformed outcomes are ignored; a later well-formed one counts.
  const bad: any[] = [{ result: "done", archived: false }, { result: "gone", archived: true }, { result: "failed", archived: true }, null, "done", { result: "done", archived: true, detail: 7 }];
  const mixed = fake({}, { deliver: async (s, _l, _m, prepared, options) => { for (const u of bad) options.onUnarchive?.(u); prepared(`msg_${s}`); return { result: "delivered", messageId: `msg_${s}`, detail: "x" }; } });
  expect((await mixed.reach.deliver("ses_b", "line", "turn", Infinity, undefined, undefined, true)).unarchive).toBeUndefined();
  // An outcome in the returned result rather than through the call is not evidence.
  const returned = fake({}, { deliver: async (s, _l, _m, prepared) => { prepared(`msg_${s}`); return { result: "delivered", messageId: `msg_${s}`, detail: "x", unarchive: { result: "done", archived: true } }; } });
  expect((await returned.reach.deliver("ses_b", "line", "turn", Infinity, undefined, undefined, true)).unarchive).toBeUndefined();
  // Not asked, or a stored pointer: the host gets no callback at all.
  for (const [mode, ask] of [["turn", false], ["store", true]] as const) {
    const f = fake(); await f.reach.deliver("ses_b", "line", mode, Infinity, undefined, undefined, ask);
    expect(f.deliveries()[0]!.options.onUnarchive).toBeUndefined();
  }
  const asked = fake(); await asked.reach.deliver("ses_b", "line", "turn", Infinity, undefined, undefined, true);
  expect(typeof asked.deliveries()[0]!.options.onUnarchive).toBe("function");
});

test("each addressee's line names its own target's outcome", async () => {
  const f = reporting({ ses_b: chain(node("ses_b")) }, [{ result: "done", archived: true }]);
  const lines = await routePointers(f.reach, [{ by: B, active: true }, { by: A, active: true }], "ses_a", pointer);
  expect(lines.find((l) => l.startsWith(B))).toContain("ISC unarchived ses_b first");
  expect(lines.find((l) => l.startsWith(A))).toContain("ISC unarchived ses_a first"); // its own wake, its own outcome
});
