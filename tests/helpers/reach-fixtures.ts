import { type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";
import { Reach, type Chain, type Host, type HostCall, type ReachSession, type Delivery } from "../../src/core/reach.js";
export const A = "A@demo:ses_a", B = "B@demo:ses_b", C = "C@demo:ses_c", D = "D@demo:ses_d";
export const T = Date.parse("2026-10-29T00:00:00.000-05:00");
export type Input = Partial<IscEvent> & Pick<IscEvent, "kind">;
export const base: Input[] = [{ kind: "job_open", by: A }, ...[A, B, C, D].map((by) => ({ kind: "join" as const, by, groups: ["main", "extra"], start_at: 1 }))];
export const encode = (rows: Input[]) => rows.map((r, i) => serializeEvent({ ts: nowTs(new Date(T)), by: A, ...r, seq: i + 1 } as IscEvent) + "\n").join("");
export const claim = (by = A, fields: Partial<IscEvent> = {}): Input => ({ kind: "claim", by, class: "memory", eta: 1, note: "fixture", ...fields });
export const node = (session: string, parent: string | null = null, fields: Partial<ReachSession> = {}): ReachSession => ({
  session, parent, isRoot: parent === null, agent: `agent-${session}`, state: "idle", busyUnder: 0, idleSince: T - 20 * 60_000, activity: null, ...fields,
});
/** A complete chain names its service incarnation, as the built-in host's always does. */
export const chain = (...sessions: ReachSession[]): Chain => ({ complete: true, sessions, incarnation: "fixture-incarnation" });
/**
 * An in-memory host: no registration, file or request is ever touched. Its activity read reports no owed work, from
 * the incarnation its last chain for that session named, as a current service does.
 */
export function fake(docs: Record<string, Chain> = {}, changes: Partial<Host> = {}, ms = 25) {
  const calls: { kind: string; session: string; options: HostCall; line?: string; mode?: string }[] = [];
  const named = new Map<string, string | undefined>(), { chain: changedChain, ...rest } = changes;
  const host: Host = {
    async chain(session, options) {
      calls.push({ kind: "chain", session, options });
      const v = await (changedChain?.(session, options) ?? docs[session] ?? chain(node(session)));
      named.set(session, v.incarnation); return v;
    },
    async work(session, options) {
      calls.push({ kind: "work", session, options });
      return { result: "read", open: false, commands: 0, subagents: 0, incarnation: named.get(session) ?? "fixture-incarnation" };
    },
    async deliver(session, line, mode, prepared, options) {
      calls.push({ kind: "deliver", session, line, mode, options }); prepared(`msg_${session}`);
      return { result: "delivered", messageId: `msg_${session}`, detail: "admitted" };
    },
    ...rest,
  };
  const reach = new Reach(host, { chain: ms, deliver: ms });
  return { reach, host, calls, deliveries: () => calls.filter((c) => c.kind === "deliver") };
}
export const message: IscEvent = { seq: 16, kind: "message", ts: nowTs(new Date(T)), by: A, group: "main", tag: "NEED", subject: "Please decide", body: "body" };
export const delivered = (detail = "control"): Delivery => ({ result: "delivered", messageId: "msg_test", detail });
