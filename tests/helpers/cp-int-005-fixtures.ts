import { type IscEvent, nowTs, serializeEvent } from "../../src/core/model.js";
import { Reach, type Chain, type ReachModule, type ReachSession, type Delivery, type CallOptions } from "../../src/core/reach.js";
export const A = "A@demo:ses_a", B = "B@demo:ses_b", C = "C@demo:ses_c", D = "D@demo:ses_d";
export const T = Date.parse("2026-10-29T00:00:00.000-05:00");
export type Input = Partial<IscEvent> & Pick<IscEvent, "kind">;
export const base: Input[] = [{ kind: "job_open", by: A }, ...[A, B, C, D].map((by) => ({ kind: "join" as const, by, groups: ["main", "extra"], start_at: 1 }))];
export const encode = (rows: Input[]) => rows.map((r, i) => serializeEvent({ ts: nowTs(new Date(T)), by: A, ...r, seq: i + 1 } as IscEvent) + "\n").join("");
export const claim = (by = A, fields: Partial<IscEvent> = {}): Input => ({ kind: "claim", by, class: "memory", eta: 1, note: "fixture", ...fields });
export const node = (session: string, parent: string | null = null, fields: Partial<ReachSession> = {}): ReachSession => ({
  session, parent, isRoot: parent === null, agent: `agent-${session}`, state: "idle", busyUnder: 0, idleSince: T - 20 * 60_000, activity: null, ...fields,
});
export const chain = (...sessions: ReachSession[]): Chain => ({ complete: true, sessions });
export function fake(docs: Record<string, Chain> = {}, api: "v1" | "v2" = "v1", changes: Partial<ReachModule> = {}, ms = 25) {
  const calls: { kind: string; session: string; options: CallOptions; line?: string; mode?: string }[] = [];
  const module: ReachModule = { contract: "isc-reach/1",
    async chain(session, options) { calls.push({ kind: "chain", session, options }); return docs[session] ?? chain(node(session)); },
    async deliver(session, line, mode, prepared, options) {
      calls.push({ kind: "deliver", session, line, mode, options }); prepared(`msg_${session}`);
      return { result: "delivered", messageId: `msg_${session}`, detail: "admitted" };
    },
    async register(session, options) { calls.push({ kind: "register", session, options }); return { own: { registered: true }, root: { sessionId: session, registered: false, reason: "caller is a root" } }; },
    ...changes,
  };
  let imports = 0;
  const env = { XDG_STATE_HOME: "C:/fake-state", ISC_SESSION: "ses_a", ISC_HOST_PID: "42" };
  const reach = new Reach({ module: "C:/fake/isc-reach.ts", api }, env, async () => { imports++; return module; }, { import: ms, chain: ms, deliver: ms, register: ms });
  return { reach, module, calls, env, imports: () => imports, deliveries: () => calls.filter((c) => c.kind === "deliver") };
}
export const message: IscEvent = { seq: 16, kind: "message", ts: nowTs(new Date(T)), by: A, group: "main", tag: "NEED", subject: "Please decide", body: "body" };
export const delivered = (detail = "control"): Delivery => ({ result: "delivered", messageId: "msg_test", detail });
