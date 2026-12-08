/** The CLI's only reach boundary: bounded calls into ISC's built-in service client; no job state is stored here. */
import { createHost, type Host } from "./host.js";
import { USER_UUID } from "./identity.js";
import { agentOf, cpSlice, type IscEvent, isValidSession, sessionOf } from "./model.js";
import { capSummary, normalizeLine, summarize } from "../plugin/notice.js";

export type { Host, HostCall } from "./host.js";
export interface ReachSession {
  session: string; parent: string | null; isRoot: boolean; agent?: string;
  state: "running" | "idle" | "unknown"; idleSince: number | null; busyUnder: number | null;
  activity: { tools: { name: string; sinceMs: number; basis: "call" }[] } | null;
  archived?: boolean | null;
}
/** `incarnation` is the host's in-memory binding key for a complete chain; it is compared, never printed. */
export interface Chain { complete: boolean; reason?: string; sessions: ReachSession[]; incarnation?: string }
/**
 * Bringing a session back from the archive before a turn pointer: `done` when the service answered with success,
 * `failed` when it answered with an error, `unknown` when no answer settled it. `archived` is true when the service
 * reported the session archived, null when its archive state could not be read.
 */
export interface Unarchive { result: "done" | "failed" | "unknown"; archived: true | null; detail?: string }
export interface Delivery { result: "delivered" | "refused" | "unknown" | "failed"; messageId?: string; detail: string; unarchive?: Unarchive }
/**
 * Work that goes on while a session reads idle, as acf-opencode's activity read reports it (CP-ocp-130): `read` with
 * whether the session has a run open, the attached commands still owed to it and the live subagent jobs it is the
 * parent of; `absent` when the service has no such read; `unknown` when no usable answer came. `incarnation` is the
 * binding's key, as on a chain.
 */
export type Work = { result: "read"; open: boolean; commands: number; subagents: number; incarnation: string }
  | { result: "absent"; incarnation: string } | { result: "unknown"; reason: string };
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
      && (s.archived === undefined || s.archived === null || typeof s.archived === "boolean")
      && ["running", "idle", "unknown"].includes(s.state) && (s.idleSince === null || number(s.idleSince))
      && (s.busyUnder === null || (Number.isSafeInteger(s.busyUnder) && s.busyUnder >= 0))
      && (i === v.sessions.length - 1 || s.parent === v.sessions[i + 1]?.session)
      && (s.activity === null || (object(s.activity) && Array.isArray(s.activity.tools)
        && s.activity.tools.every((t: any) => object(t) && text(t.name) && number(t.sinceMs) && t.basis === "call"))))
    && (!v.complete || v.sessions.at(-1).isRoot)
    && (v.incarnation === undefined || typeof v.incarnation === "string");
}
const unknownChain = (reason: string): Chain => ({ complete: false, reason, sessions: [] });
const unarchiveShape = (u: any): u is Unarchive => object(u) && ["done", "failed", "unknown"].includes(u.result)
  && (u.archived === true || u.archived === null) && (u.detail === undefined || typeof u.detail === "string")
  && (u.result === "done" || typeof u.detail === "string");
const tally = (v: any) => Number.isSafeInteger(v) && v >= 0;
const workShape = (w: any): w is Work => object(w) && (w.result === "unknown" ? typeof w.reason === "string"
  : text(w.incarnation) && (w.result === "absent"
    || (w.result === "read" && typeof w.open === "boolean" && tally(w.commands) && tally(w.subagents))));
/**
 * What became of bringing `target` back from the archive, as the end of its report line; empty when nothing was asked.
 * An error answer or none says nothing certain about the session's state afterwards, so neither claims one.
 */
export const UNARCHIVE_UNCONFIRMED = "ISC could not confirm unarchiving";
function unarchiveNote(target: string, u: Unarchive | undefined): string {
  if (!u) return "";
  if (u.result === "done") return u.archived ? `; ISC unarchived ${target} first` : `; ISC made sure ${target} is not archived`;
  return `; ${UNARCHIVE_UNCONFIRMED} ${target} (${normalizeLine(u.detail ?? "")})`;
}
const time = (ms: number | null) => ms === null ? "unknown" : new Date(ms).toTimeString().slice(0, 5);
const label = (s: string, n = 24) => capSummary(normalizeLine(s), n);
export function classification(s: ReachSession) {
  if (s.state === "running") return "running";
  if (s.state !== "idle" || s.busyUnder === null) return "unknown";
  return s.busyUnder > 0 ? "yielded" : "stopped";
}

/** Constructing is inert. An injected host and limits allow in-memory tests without a service. */
export class Reach {
  private unsettled = false;
  constructor(private host: Host = createHost(), private limits = { chain: 10_000, deliver: 45_000 }) {}
  private async bounded<T>(action: (signal: AbortSignal, end: number) => Promise<T>, ms: number, deadline: number): Promise<T> {
    if (this.unsettled) throw new Error("previous service call still unsettled");
    const now = Date.now(), end = Math.min(deadline, now + ms);
    const remaining = end - now;
    if (remaining <= 0) throw new Error("budget exhausted");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.unsettled = true;
    const pending = Promise.resolve().then(() => action(controller.signal, end));
    void pending.then(() => { this.unsettled = false; }, () => { this.unsettled = false; });
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("deadline exceeded")); }, remaining);
      })]);
    } finally { clearTimeout(timer); }
  }
  async chain(session: string, deadline = Infinity, requireUnarchived = false): Promise<Chain> {
    try {
      const v = await this.bounded((signal, end) => this.host.chain(session, { signal, deadline: end,
        ...(requireUnarchived ? { requireUnarchived: true } : {}) }), this.limits.chain, deadline);
      return chainShape(v, session) ? v : unknownChain("malformed chain");
    } catch (e) { return unknownChain(errorDetail(e)); }
  }
  /**
   * `incarnation`, when given, must equal the delivery's own binding, or nothing is sent. `unarchive` asks that a turn
   * pointer first bring its session back from the archive; the last outcome the host reported is returned whatever
   * becomes of the pointer, since that request is made before the pointer is prepared.
   */
  async deliver(session: string, line: string, mode: "turn" | "store", deadline = Infinity, description?: string,
    incarnation?: string, unarchive = false, requireUnarchived = false): Promise<Delivery> {
    let prepared: string | undefined;
    let called = false;
    let restored: Unarchive | undefined;
    const onUnarchive = (u: Unarchive) => { if (unarchiveShape(u)) restored = { ...u }; };
    const outcome = () => restored === undefined ? {} : { unarchive: restored };
    try {
      const v: any = await this.bounded((signal, end) => this.host.deliver(session, line, mode, (id) => {
        called = true;
        if (text(id) && prepared === undefined) prepared = id;
      }, { signal, deadline: end, ...(description === undefined ? {} : { description }), ...(incarnation === undefined ? {} : { incarnation }),
        ...(requireUnarchived ? { requireUnarchived: true } : unarchive && mode === "turn" ? { onUnarchive } : {}) }),
      this.limits.deliver, deadline);
      if (!object(v) || !["delivered", "refused", "unknown", "failed"].includes(v.result) || typeof v.detail !== "string"
        || (v.messageId !== undefined && !text(v.messageId)) || (v.result === "delivered" && !prepared)
        || (prepared && v.messageId !== undefined && v.messageId !== prepared)) throw new Error("malformed deliver result");
      if (called && (v.result === "refused" || v.result === "failed")) throw new Error(v.detail);
      const { unarchive: _, ...rest } = v; // only the outcome reported through the call counts
      return { ...rest, ...(prepared ? { messageId: prepared } : {}), ...outcome() };
    } catch (e) { return { result: called ? "unknown" : "failed", ...(prepared ? { messageId: prepared } : {}),
      detail: `${called ? "admission unknown: do not resend; " : ""}${errorDetail(e)}`, ...outcome() }; }
  }
  /** The host's activity read for one session, within the chain's budget; anything malformed is `unknown`. */
  async work(session: string, deadline = Infinity): Promise<Work> {
    try {
      const v = await this.bounded((signal, end) => this.host.work(session, { signal, deadline: end }), this.limits.chain, deadline);
      return workShape(v) ? v : { result: "unknown", reason: "malformed activity" };
    } catch (e) { return { result: "unknown", reason: errorDetail(e) }; }
  }
}

export interface ReachAddressee { by: string; active: boolean }
/** `facts` are the incarnations of the chains that selected this route's target. */
interface Route { source: ReachSession[]; addressee: ReachAddressee; target: ReachSession; mode: "turn" | "store"; facts: string[] }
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
      body = own ? `${attribution} is for you: ${subject}. Read it: \`isc read --job ${p.job} --ids ${p.message!.seq}\``
        : `${attribution} is for ${recipients}: ${subject}. It is #${p.message!.seq} in ISC job ${p.job}. `
          + (farther ? `Resume them as needed so the ${indirect.length > 1 ? "addressees" : "addressee"} can read #${p.message!.seq}, or answer`
            : `If it bears on your work, resume the ${indirect.length > 1 ? "subagents" : "subagent"} or answer`);
    } else if (p.kind === "turn") {
      const whoseTurn = own ? "your turn" : `the turn of ${between.length ? "" : "your subagent "}${names}${under}`;
      body = `${whoseTurn} has come (${p.job.split("/").at(-1)}#${p.claim}). `
        + `${own ? "Run:" : "Resume it to run"} isc wait --job ${p.job} --timeout 1, by ${time(p.deadline!)}, `
        + (own ? "or it passes to the next claim" : "or release the claim");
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

const attentionOf = (consoleUser: boolean) => consoleUser ? "" : "; for earlier attention address the top-level session above it if joined, or tell the user (--tag USER)";

/** What a running session was observed doing: no claim about when it reads anything. */
function observed(s: ReachSession, senderChain?: Chain): string {
  let out = s.activity?.tools.map((t) => `running ${normalizeLine(t.name)} since ${time(t.sinceMs)}`).join("; ")
    || "running, no tool call in progress";
  if (senderChain?.sessions.some((n) => n.session === s.session)) out += "; if it is waiting on your Task, nothing reaches it before you return";
  return out;
}

/** What a session is doing and, for a pointer stored with it, when its host shows it the pointer. */
function activity(s: ReachSession, senderChain?: Chain, consoleUser = false): string {
  const attention = attentionOf(consoleUser);
  if (classification(s) === "yielded") return `waiting on its subagents (idle since ${time(s.idleSince)}): reads it when one of them returns${attention}`;
  const held = (s.busyUnder ?? 0) > 1; // A running session counts itself.
  const when = s.activity?.tools.length ? "reads it after that call"
    : held ? "may be waiting on its subagents: reads it when one returns" : "reads it at its next step";
  return `${observed(s, senderChain)}; ${when}${s.activity?.tools.length || held ? attention : ""}`;
}

/** `notices`: whether this home's settings show ISC notices (`notice.enabled`). */
export async function routePointers(reach: Reach, addressees: ReachAddressee[], sender: string | null, pointer: Pointer, deadline = Infinity, notices = true): Promise<string[]> {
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
      ? "; if this blocks you, prompt it another way, or tell the user (--tag USER)"
      : /^(not delivered:|admission unknown)/.test(detail) ? "; if this blocks you, tell the user (--tag USER)" : "";
    reports.push(`${a.by}: ${doing}${detail}${escalate}`);
  };
  for (const a of addressees) {
    const chain = await reach.chain(sessionOf(a.by), deadline), s = chain.sessions[0];
    if (!chain.complete || !s || classification(s) === "unknown") {
      report(a, `not delivered: ${chain.reason ?? "state unknown or incomplete chain"}${s?.activity ? `; ${activity(s, undefined, consoleUser)}` : ""}`); continue;
    }
    const state = classification(s), facts = chain.incarnation === undefined ? [] : [chain.incarnation];
    if (state === "running") {
      const c = await callers();
      if (a.active) {
        // A running member is sent no pointer: it is left to its ISC notice. The setting reported is the one this
        // command read; the member's plugin read it when it started. Either way this is not a wake, and nothing
        // here says when the member reads the post.
        const held = (s.busyUnder ?? 0) > 1;
        context.set(a.by, `${observed(s, c)}${held ? "; with subagents running" : ""}${s.activity?.tools.length || held ? attentionOf(consoleUser) : ""}`);
        report(a, notices ? "no pointer sent: left to its ISC notice (notices are on in the ISC settings this command read)" : "no pointer sent: notices are off in the ISC settings this command read, so it learns of the post only when it reads the job"); continue;
      }
      context.set(a.by, activity(s, c, consoleUser));
    }
    let target = s, mode: Route["mode"] = state === "running" ? "store" : "turn";
    if (state !== "running" && !s.isRoot) {
      const c = await callers();
      if (!c.complete) { report(a, `not delivered: ${c.reason ?? "sender callers unknown"}`); continue; }
      if (c.incarnation !== undefined) facts.push(c.incarnation); // The sender's chain now shapes the target.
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
    const route = { source: chain.sessions, addressee: a, target, mode, facts };
    groups.set(target.session, [...(groups.get(target.session) ?? []), route]);
  }
  for (const [target, routes] of groups) {
    const first = routes[0]!;
    if (routes.some((r) => r.mode === "turn")) first.mode = "turn";
    // Facts read from different incarnations never combine into one delivery.
    const facts = [...new Set(routes.flatMap((r) => r.facts))];
    if (facts.length > 1) { for (const r of routes) report(r.addressee, "not delivered: service changed since the route was read; nothing was sent"); continue; }
    const line = renderPointer(routes, pointer);
    // A turn pointer to a session that is not running starts a turn there, so it first brings the session back from
    // the archive; a running session, which needs no wake, and a stored pointer get no such request.
    const unarchive = first.mode === "turn" && classification(first.target) !== "running";
    const result = line.length <= 800 ? await reach.deliver(target, line, first.mode, deadline, pointerDescription(pointer), facts[0], unarchive) : { result: "failed", detail: "pointer exceeds 800 characters" } as Delivery;
    const note = unarchiveNote(target, result.unarchive);
    for (const r of routes) report(r.addressee, (result.result === "delivered"
      ? first.mode === "turn" ? classification(first.target) === "running"
        ? `pointer admitted with running root ${target}${context.has(r.addressee.by) ? "" : `: ${activity(first.target, senderChain, consoleUser)}`}`
        : `idle since ${time(r.source[0]!.idleSince)}; pointer admitted to root ${target}, asking it to start a turn`
        : context.has(r.addressee.by) ? "pointer stored with it"
          : `idle since ${time(r.source[0]!.idleSince)}; pointer stored with ${target}: ${activity(first.target, senderChain, consoleUser)}`
      : result.result === "unknown"
        ? `admission unknown${result.messageId ? ` (message ${result.messageId})` : ""}: do not resend; ${result.detail.replace(/^admission unknown: do not resend; /, "")}`
        : `not delivered: ${result.result} ${result.detail}${result.messageId ? `; message ${result.messageId}` : ""}`) + note);
  }
  return reports;
}
