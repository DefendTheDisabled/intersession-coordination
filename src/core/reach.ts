/** CP-int-005 §3.3–3.4. Only this CLI-side boundary loads Interlink; no job state is stored here. */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { InterlinkConfig } from "./config.js";
import { USER_UUID } from "./identity.js";
import { agentOf, cpSlice, type IscEvent, isValidSession, sessionOf } from "./model.js";
import { capSummary, normalizeLine, summarize } from "../plugin/notice.js";

export interface ReachSession {
  session: string; parent: string | null; isRoot: boolean; agent?: string;
  state: "running" | "idle" | "unknown"; idleSince: number | null; busyUnder: number | null;
  activity: { tools: { name: string; sinceMs: number; basis: "call" | "step" }[]; task?: { child: string; background: boolean } } | null;
}
export interface Chain { complete: boolean; reason?: string; sessions: ReachSession[] }
export interface Delivery { result: "delivered" | "refused" | "unknown" | "failed"; messageId?: string; detail: string }
export interface Registration { own: { registered: boolean; reason?: string }; root: { sessionId: string; registered: boolean; reason?: string } }
export interface CallOptions { api: "v1" | "v2"; signal: AbortSignal; serviceFile?: string; description?: string }
export interface ReachModule {
  contract: "isc-reach/1";
  chain(session: string, options: CallOptions): Promise<Chain>;
  deliver(session: string, text: string, mode: "turn" | "store", onPrepared: (messageId: string) => void, options: CallOptions): Promise<Delivery>;
  register(session: string, options: CallOptions): Promise<Registration>;
}
const object = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: any) => typeof v === "string" && v.length > 0;
const number = (v: any) => typeof v === "number" && Number.isFinite(v);
const optionalReason = (v: any) => v.reason === undefined || typeof v.reason === "string";
const errorDetail = (e: unknown) => e instanceof Error ? e.message : String(e);
function chainShape(v: any, asked: string): v is Chain {
  if (object(v) && v.complete === false && typeof v.reason === "string"
    && Array.isArray(v.sessions) && v.sessions.length === 0) return true;
  return object(v) && typeof v.complete === "boolean" && optionalReason(v) && Array.isArray(v.sessions)
    && v.sessions.length > 0 && v.sessions.length <= 32 && v.sessions[0]?.session === asked
    && new Set(v.sessions.map((s: any) => s?.session)).size === v.sessions.length
    && v.sessions.every((s: any, i: number) => object(s)
      && typeof s.session === "string" && isValidSession(s.session)
      && (s.parent === null || (typeof s.parent === "string" && isValidSession(s.parent)))
      && typeof s.isRoot === "boolean" && s.isRoot === (s.parent === null)
      && (s.agent === undefined || typeof s.agent === "string")
      && ["running", "idle", "unknown"].includes(s.state) && (s.idleSince === null || number(s.idleSince))
      && (s.busyUnder === null || (Number.isSafeInteger(s.busyUnder) && s.busyUnder >= 0))
      && (i === v.sessions.length - 1 || s.parent === v.sessions[i + 1]?.session)
      && (s.activity === null || (object(s.activity) && Array.isArray(s.activity.tools)
        && s.activity.tools.every((t: any) => object(t) && text(t.name)
          && number(t.sinceMs) && ["call", "step"].includes(t.basis))
        && (s.activity.task === undefined || (object(s.activity.task)
          && text(s.activity.task.child) && typeof s.activity.task.background === "boolean")))))
    && (!v.complete || v.sessions.at(-1).isRoot);
}
const unknownChain = (reason: string): Chain => ({ complete: false, reason, sessions: [] });
const time = (ms: number | null) => ms === null ? "unknown" : new Date(ms).toTimeString().slice(0, 5);
const label = (s: string, n = 24) => capSummary(normalizeLine(s), n);
export function classification(s: ReachSession) {
  if (s.state === "running") return "running";
  if (s.state !== "idle" || s.busyUnder === null) return "unknown";
  return s.busyUnder > 0 ? "yielded" : "stopped";
}

/** Injectable importer/limits allow in-memory contract tests without touching a real Interlink installation. */
export class Reach {
  private module?: ReachModule;
  private unsettled = false;
  constructor(readonly config?: InterlinkConfig, private env = process.env,
    private load: (path: string) => Promise<unknown> = (path) => import(pathToFileURL(path).href),
    private limits = { import: 5000, chain: 10_000, deliver: 45_000, register: 10_000 }) {}
  private async bounded<T>(action: (signal: AbortSignal) => Promise<T>, ms: number, deadline: number): Promise<T> {
    if (this.unsettled) throw new Error("previous module call still unsettled");
    const remaining = Math.min(ms, deadline - Date.now());
    if (remaining <= 0) throw new Error("budget exhausted");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.unsettled = true;
    const pending = Promise.resolve().then(() => action(controller.signal));
    void pending.then(() => { this.unsettled = false; }, () => { this.unsettled = false; });
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("deadline exceeded")); }, remaining);
      })]);
    } finally { clearTimeout(timer); }
  }
  private async call<T>(kind: "chain" | "deliver" | "register", action: (m: ReachModule, o: CallOptions) => Promise<T>, deadline: number): Promise<T> {
    if (!this.config) throw new Error("not configured");
    const serviceFile = this.config.api === "v2" ? this.env.XDG_STATE_HOME && join(this.env.XDG_STATE_HOME, "opencode", "service-local.json") : undefined;
    if (this.config.api === "v2" && !serviceFile) throw new Error("failed: XDG_STATE_HOME is required for v2");
    if (!this.module) {
      try {
        const m: any = await this.bounded(() => this.load(this.config!.module), this.limits.import, deadline);
        if (m?.contract !== "isc-reach/1" || !["chain", "deliver", "register"].every((k) => typeof m[k] === "function")) {
          throw new Error("contract mismatch or missing function");
        }
        this.module = m;
      } catch (e) { throw new Error(`not configured: ${errorDetail(e)}`); }
    }
    return this.bounded((signal) => action(this.module!, { api: this.config!.api, signal, ...(serviceFile ? { serviceFile } : {}) }), this.limits[kind], deadline);
  }
  async chain(session: string, deadline = Infinity): Promise<Chain> {
    try {
      const v = await this.call("chain", (m, o) => m.chain(session, o), deadline);
      return chainShape(v, session) ? v : unknownChain("malformed chain");
    } catch (e) { return unknownChain(errorDetail(e)); }
  }
  async deliver(session: string, line: string, mode: "turn" | "store", deadline = Infinity, description?: string): Promise<Delivery> {
    let prepared: string | undefined;
    let called = false;
    try {
      const v = await this.call("deliver", (m, o) => m.deliver(session, line, mode, (id) => {
        called = true;
        if (text(id) && prepared === undefined) prepared = id;
      }, { ...o, ...(description === undefined ? {} : { description }) }), deadline);
      if (!object(v) || !["delivered", "refused", "unknown", "failed"].includes(v.result) || typeof v.detail !== "string"
        || (v.messageId !== undefined && !text(v.messageId)) || (v.result === "delivered" && !prepared)
        || (prepared && v.messageId !== undefined && v.messageId !== prepared)) throw new Error("malformed deliver result");
      if (called && (v.result === "refused" || v.result === "failed")) throw new Error(v.detail);
      return { ...v, ...(prepared ? { messageId: prepared } : {}) };
    } catch (e) { return { result: called ? "unknown" : "failed", ...(prepared ? { messageId: prepared } : {}),
      detail: `${called ? "admission unknown: do not resend; " : ""}${errorDetail(e)}` }; }
  }
  async register(session: string, deadline = Infinity): Promise<string[]> {
    if (this.config?.api !== "v1" || !this.env.ISC_SESSION || !this.env.ISC_HOST_PID) return [];
    if (session !== this.env.ISC_SESSION) return [`registration skipped: command session ${session} differs from shell session ${this.env.ISC_SESSION}`];
    try {
      const v = await this.call("register", (m, o) => m.register(session, o), deadline);
      if (!object(v) || !object(v.own) || !object(v.root) || typeof v.own.registered !== "boolean" || typeof v.root.registered !== "boolean"
        || !text(v.root.sessionId) || !optionalReason(v.own) || !optionalReason(v.root)) throw new Error("malformed registration");
      const root = !v.root.registered && v.root.reason !== "caller is a root"
        ? `root not registered: ${v.root.reason ?? "reason not supplied"}` : "";
      if (!v.own.registered)
        return [`own session not registered: ${v.own.reason ?? "refused"}${root ? `; ${root}` : ""}`];
      return root ? [root] : [];
    } catch (e) { return [`registration failed: ${errorDetail(e)}`]; }
  }
}

export interface ReachAddressee { by: string; active: boolean }
interface Route { source: ReachSession[]; addressee: ReachAddressee; target: ReachSession; mode: "turn" | "store" }
export interface Pointer { job: string; message?: IscEvent; kind: "message" | "turn" | "idle"; claim?: number; deadline?: number; idleSince?: number; director?: string }
function pointerDescription(p: Pointer): string {
  const job = normalizeLine(p.job);
  let row = `ISC machine queue · ${p.kind === "turn" ? "your turn" : "check hold"} · ${job}#${p.claim}`;
  if (p.kind === "message") {
    const m = p.message!, [agent, project] = m.by.slice(0, m.by.indexOf(":")).split("@");
    row = `ISC notice · ${label(m.tag!, 16)} from ${m.by === USER_UUID ? "user" : `${label(agent!)}@${label(project!)}`} · ${job}#${m.seq} · ${summarize(m, 60)}`;
  }
  // This compact display label may elide an ID; the pointer itself keeps exact job/sequence.
  return capSummary(row, 160);
}
const CARRY = " Then carry on, and end with your full task result as usual.";
/** The skill alone defines the `isc` shorthand; a receiver without it needs the runnable form (§6.7.3). */
const ISC_IS = "`isc` is `bun run` with the path in the `ISC_CLI` environment variable";
export function renderPointer(routes: Route[], p: Pointer): string {
  const { target, mode } = routes[0]!;
  const storedChild = mode === "store" && !target.isRoot;
  const prefix = p.kind === "message" ? `ISC notice${storedChild ? ", not from your director" : ""}:`
    : `ISC machine queue${storedChild ? " (not from your director)" : ""}:`;
  const indirect = routes.filter((r) => r.source[0]!.session !== target.session), own = indirect.length === 0;
  const names = indirect.slice(0, 2).map((r) =>
    `${label(agentOf(r.addressee.by))} (${r.source[0]!.session.slice(0, 12)}, idle since ${time(r.source[0]!.idleSince)})`).join(", ")
    + (indirect.length > 2 ? ` +${indirect.length - 2} others` : "");
  const source = (indirect[0] ?? routes[0])!.source;
  const between = source.slice(1, source.findIndex((s) => s.session === target.session));
  const sessionLabel = (s: ReachSession) => `${label(s.agent ?? s.session)} (${s.session.slice(0, 12)}, idle)`;
  const under = !between.length ? "" : between.length === 1 ? ` under your subagent ${sessionLabel(between[0]!)}`
    : ` under ${sessionLabel(between[0]!)}${between.length > 2 ? " …" : ""} under your subagent ${sessionLabel(between.at(-1)!)}`;
  const describe = (r: Route) => {
    const path = r.source.slice(1, r.source.findIndex((s) => s.session === target.session));
    const name = `${label(agentOf(r.addressee.by))} (${r.source[0]!.session.slice(0, 12)}, idle since ${time(r.source[0]!.idleSince)})`;
    if (!path.length) return `your subagent ${name}`;
    // One named branch keeps two intermediaries; two branches each keep the caller's own child.
    const trail = indirect.length === 1 ? under : `${path.length > 1 ? " …" : ""} under your subagent ${sessionLabel(path.at(-1)!)}`;
    return `${name}${trail}`;
  };
  const described = indirect.slice(0, 2).map(describe).join(", ") + (indirect.length > 2 ? ` +${indirect.length - 2} others` : "");
  const farther = indirect.some((r) => r.source.findIndex((s) => s.session === target.session) > 1);
  let subject = p.message ? summarize(p.message, 60) : "";
  const build = () => {
    let body: string;
    if (p.kind === "message") {
      const from = p.message!.by.slice(0, p.message!.by.indexOf(":")), [agent, project] = from.split("@");
      const attribution = `a ${label(p.message!.tag!, 16)} from ${p.message!.by === USER_UUID ? "user" : `${label(agent!)}@${label(project!)}`}`;
      const alsoYou = routes.some((r) => r.source[0]!.session === target.session) ? "you and " : "";
      const recipients = `${alsoYou}${described}`;
      body = own ? `${attribution} is for you: ${subject}. Read it: \`isc read --job ${p.job} --ids ${p.message!.seq}\` (${ISC_IS})`
        : `${attribution} is for ${recipients}: ${subject}. It is #${p.message!.seq} in ISC job ${p.job}. `
          + (farther ? `Resume them as needed so the ${indirect.length > 1 ? "addressees" : "addressee"} can read #${p.message!.seq}, or answer`
            : `If it bears on your work, resume the ${indirect.length > 1 ? "subagents" : "subagent"} or answer`);
    } else if (p.kind === "turn") {
      const whoseTurn = own ? "your turn" : `the turn of ${between.length ? "" : "your subagent "}${names}${under}`;
      body = `${whoseTurn} has come (${p.job.split("/").at(-1)}#${p.claim}). `
        + `${own ? "Run:" : "Resume it to run"} isc wait --job ${p.job} --timeout 1, by ${time(p.deadline!)}, `
        + (own ? `or it passes to the next claim (${ISC_IS})` : "or release the claim");
      if (p.director && sessionOf(p.director) !== source[0]!.parent) body += `; recorded director ${label(p.director)}`;
    } else {
      body = `released ${own ? "your" : "the"} started claim ${p.job.split("/").at(-1)}#${p.claim}${own ? "" : ` of ${names}${under}`} `
        + `after 15 idle minutes (idle since ${time(p.idleSince!)}). `
        + (own ? "Check whether your work crashed or is still running; hold again if you still need the machine"
          : "Check whether its work crashed, finished without releasing, or needs a restart; if you resume it, tell it its claim is gone");
    }
    return `${prefix} ${body}${body.endsWith(".") ? "" : "."}${storedChild ? CARRY : ""}`;
  };
  let line = build();
  while (line.length > 800 && subject.length) { subject = cpSlice(subject, [...subject].length - 1); line = build(); }
  return line;
}

function activity(s: ReachSession, senderChain?: Chain, api?: string, consoleUser = false): string {
  const attention = consoleUser ? "" : "; for earlier attention address the Principal if joined, or tell the user (--tag USER)";
  if (classification(s) === "yielded") return `waiting on its subagents (idle since ${time(s.idleSince)}): reads it when one of them returns${attention}`;
  let out = s.activity?.tools.map((t) =>
    `running ${normalizeLine(t.name)} since ${time(t.sinceMs)}${t.basis === "step" ? " (step began)" : ""}`).join("; ")
    || "running, no tool call in progress";
  const task = s.activity?.task, callers = senderChain?.sessions.map((n) => n.session) ?? [];
  if (task?.background) out += `; dispatching an async Task to ${task.child}`;
  else if (task && callers.includes(task.child)) out += `; running a Task on ${task.child}; if it is waiting for your result, it sees this only after you return`;
  else if (api === "v2" && callers.includes(s.session)) out += "; if it is waiting on your Task, it sees this only after you return";
  const held = api === "v2" && (s.busyUnder ?? 0) > 1; // A running session counts itself.
  const when = s.activity?.tools.length ? "reads it after that call"
    : held ? "may be waiting on its subagents: reads it when one returns" : "reads it at its next step";
  return `${out}; ${when}${s.activity?.tools.length || held ? attention : ""}`;
}

export async function routePointers(reach: Reach, addressees: ReachAddressee[], sender: string | null, pointer: Pointer, deadline = Infinity): Promise<string[]> {
  const reports: string[] = [], groups = new Map<string, Route[]>();
  const context = new Map<string, string>();
  let senderChain: Chain | undefined;
  const consoleUser = sender === "user" && pointer.kind === "message" && pointer.message?.by === USER_UUID;
  // The reserved console user is known to have no agent callers; null is still unknown.
  const callers = async () => senderChain ??= consoleUser ? { complete: true, sessions: [] }
    : sender ? await reach.chain(sender, deadline) : unknownChain("sender session unknown");
  const report = (a: ReachAddressee, detail: string) => {
    const doing = context.has(a.by) ? `${context.get(a.by)}; ` : "";
    // Only a confirmed non-delivery of a message invites another prompt; an uncertain admission may have arrived.
    const escalate = consoleUser ? "" : pointer.kind === "message" && detail.startsWith("not delivered:")
      ? "; if this blocks you, prompt it by Interlink, or tell the user (--tag USER)"
      : /^(not delivered:|admission unknown)/.test(detail) ? "; if this blocks you, tell the user (--tag USER)" : "";
    reports.push(`${a.by}: ${doing}${detail}${escalate}`);
  };
  for (const a of addressees) {
    const chain = await reach.chain(sessionOf(a.by), deadline), s = chain.sessions[0];
    if (!chain.complete || !s || classification(s) === "unknown") {
      report(a, `not delivered: ${chain.reason ?? "state unknown or incomplete chain"}${s?.activity ? `; ${activity(s, undefined, undefined, consoleUser)}` : ""}`); continue;
    }
    const state = classification(s);
    if (state === "running") {
      const needsCallers = (s.activity?.task && !s.activity.task.background) || reach.config?.api === "v2";
      const doing = activity(s, needsCallers ? await callers() : senderChain, reach.config?.api, consoleUser);
      context.set(a.by, doing);
      // The console (console/src/core/isc.ts REACHED) counts only the older wording as reached.
      if (a.active) { report(a, consoleUser ? "sees it in its ISC notice at its next step" : "no pointer sent: relies on its ISC notice at its next step"); continue; }
    }
    let target = s, mode: Route["mode"] = state === "running" ? "store" : "turn";
    if (state !== "running" && !s.isRoot) {
      const c = await callers();
      if (!c.complete) { report(a, `not delivered: ${c.reason ?? "sender callers unknown"}`); continue; }
      if (c.sessions.slice(1).some((n) => n.session === s.session)) { report(a, "it is waiting on its subagents, including you: it sees this when you return; return or checkpoint"); continue; }
      for (const candidate of chain.sessions.slice(1)) {
        target = candidate;
        if (classification(candidate) !== "stopped" || candidate.isRoot) break;
      }
      if (classification(target) === "unknown") { report(a, `not delivered: ${target.session} state unknown`); continue; }
      if (target.session === sender) { report(a, "you are its nearest running caller: resume it through your Task"); continue; }
      mode = target.isRoot ? "turn" : "store";
    }
    if (mode === "turn" && target.parent !== null) { report(a, "not delivered: turn start requires a root primary"); continue; }
    const route = { source: chain.sessions, addressee: a, target, mode };
    groups.set(target.session, [...(groups.get(target.session) ?? []), route]);
  }
  for (const [target, routes] of groups) {
    const first = routes[0]!;
    if (routes.some((r) => r.mode === "turn")) first.mode = "turn";
    const line = renderPointer(routes, pointer);
    const result = line.length <= 800 ? await reach.deliver(target, line, first.mode, deadline, pointerDescription(pointer)) : { result: "failed", detail: "pointer exceeds 800 characters" } as Delivery;
    for (const r of routes) report(r.addressee, result.result === "delivered"
      ? first.mode === "turn" ? classification(first.target) === "running"
        ? `pointer admitted with running root ${target}${context.has(r.addressee.by) ? "" : `: ${activity(first.target, senderChain, reach.config?.api, consoleUser)}`}`
        : `idle since ${time(r.source[0]!.idleSince)}; woke root ${target}`
        : context.has(r.addressee.by) ? "pointer stored with it"
          : `idle since ${time(r.source[0]!.idleSince)}; pointer stored with ${target}: ${activity(first.target, senderChain, reach.config?.api, consoleUser)}`
      : result.result === "unknown"
        ? `admission unknown${result.messageId ? ` (message ${result.messageId})` : ""}: do not resend; ${result.detail.replace(/^admission unknown: do not resend; /, "")}`
        : `not delivered: ${result.result} ${result.detail}${result.messageId ? `; message ${result.messageId}` : ""}`);
  }
  return reports;
}
