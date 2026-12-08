/**
 * ISC's built-in client of the local acf-opencode service it runs under (CP-int-015): it reads
 * session state and delivers ISC's own one-line pointers, so `--wake`, queue turn pointers and
 * idle release need no external module.
 *
 * Reached through `Reach` from the CLI and the monitor's separate alert process: nothing here runs at import, and the
 * plugin never imports this file. It reads the service's registration, never starts,
 * stops or retries a service, persists nothing and sends at most one POST per delivery.
 * Before a pointer that asks an idle session to start a turn, it sends at most one PATCH,
 * which brings that session back from the archive (`archived: false`) unless the service
 * reported it not archived.
 * Each call binds afresh: an incarnation is the registration's file, id, PID, endpoint and
 * a digest of its password, compared in memory and never printed. A registration whose
 * process the OS reports gone gets no request at all, so its password never reaches whatever
 * now listens on its port.
 */
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Chain, Delivery, ReachSession, Unarchive, Work } from "./reach.js";
import { declaredRegistration, loopbackHost, shellRegistration } from "./service-location.js";
import { isPositivelyDead } from "./store.js";

/**
 * `onUnarchive`, given only for a turn pointer to a session that is not running, asks the host to bring the
 * session back from the archive before preparing the pointer. It is called once before the request is sent,
 * with the outcome unknown, and again with the outcome; it is not called when the service reports the
 * session not archived, and nothing is then sent for it.
 */
export interface HostCall {
  signal: AbortSignal; deadline: number; description?: string; incarnation?: string;
  onUnarchive?: (outcome: Unarchive) => void; requireUnarchived?: true;
}
export interface Host {
  chain(session: string, call: HostCall): Promise<Chain>;
  deliver(session: string, text: string, mode: "turn" | "store", onPrepared: (messageId: string) => void, call: HostCall): Promise<Delivery>;
  /** acf-opencode's activity facts for one session, which idle release reads (CP-ocp-130); nothing is sent. */
  work(session: string, call: HostCall): Promise<Work>;
}
/** Filesystem reads the selection makes; injectable so tests can count them. */
/** File access, injectable for tests. `lstat` describes the path itself, never what a link there leads to. */
export interface HostFiles {
  readFile(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  lstat?(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean }>;
}
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
/**
 * Every request goes straight to the loopback service. Without `proxy: false`, Bun applies
 * HTTP_PROXY or ALL_PROXY even to 127.0.0.1 and localhost, so a proxy set in the shell would
 * receive the service's password with the first request. The Bun types this package builds
 * against predate the `false` value, which Bun 1.4.4 documents and honours.
 */
const DIRECT = { proxy: false } as unknown as RequestInit;
type Bag = Record<string, unknown>;
/** `file` is the path selected and shown; `physical` is the file it was checked to be, which is what is read. */
interface Registration { file: string; physical: string; id: string; pid: number; url: string; version?: string; password?: string }
interface Binding { reg: Registration; key: string; signal: AbortSignal; deadline: number; files: HostFiles; fetcher: Fetcher }
/** `archived`: false when the service reports no archive time, true for a valid one, null when its value is not a time. */
interface Session {
  id: string; parentID?: string; agent?: string; revert?: unknown; directory: string;
  archived: boolean | null; strictArchive: boolean | null;
}

/** Refused before any POST: nothing was sent. */
class Refusal extends Error {}
/** The registration no longer names the incarnation this call bound. */
class Changed extends Error {}
class HttpFailure extends Error {
  constructor(readonly status: number | undefined, what: string) {
    // Never echo the URL, headers, password or a response body.
    super(status === undefined ? `no answer from the service (${what})` : `service HTTP ${status} (${what})`);
  }
}

const SYSTEM_FILES: HostFiles = {
  readFile: (path) => readFile(path, "utf8"),
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
};
const record = (v: unknown): Bag | undefined => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Bag : undefined;
/** A millisecond time a `Date` can represent: the only times ISC formats or ages. */
const when = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && !Number.isNaN(new Date(v).getTime());
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const validTime = (v: unknown) => { const t = record(v); return !!t && when(t.created) && ["completed", "streamed", "ran"].every((k) => t[k] === undefined || when(t[k])); };
const mid = (v: unknown): v is string => typeof v === "string" && v.startsWith("msg_");
/** An exact enum member: a string equal to one listed value, never a coerced number, array or object. */
const member = (values: readonly string[], v: unknown): v is string => typeof v === "string" && values.includes(v);
const TEXT_TYPES = ["user", "synthetic", "system", "skill"];
const MESSAGE_TYPES = new Set([...TEXT_TYPES, "shell", "assistant", "compaction", "idle", "agent-switched", "model-switched", "location-switched"]);
const TOOL_STATES = ["streaming", "running", "completed", "error"];
/** The consumed fields of an assistant content part; anything else is malformed, never silently dropped. */
function contentPart(value: unknown): boolean {
  const part = record(value);
  if (!part) return false;
  if (part.type === "text" || part.type === "reasoning") return typeof part.text === "string";
  return part.type === "tool" && typeof part.name === "string" && member(TOOL_STATES, record(part.state)?.status) && validTime(part.time);
}
/** A native message row of the shape ISC reads, or undefined: wrong shapes are never evidence. */
function messageRow(value: unknown): Bag | undefined {
  const item = record(value);
  if (!item || !mid(item.id) || !(typeof item.type === "string" && MESSAGE_TYPES.has(item.type)) || !validTime(item.time)
    || (item.metadata !== undefined && !record(item.metadata))) return undefined;
  if (TEXT_TYPES.includes(item.type as string) && typeof item.text !== "string") return undefined;
  if (item.type === "idle" && !member(["succeeded", "failed", "interrupted"], item.outcome)) return undefined;
  if (item.type === "assistant" && (typeof item.agent !== "string" || !Array.isArray(item.content) || !item.content.every(contentPart))) return undefined;
  return item;
}
/** A pending inbox row for exactly this session, or undefined. */
function inboxRow(value: unknown, session: string): Bag | undefined {
  const item = record(value), payload = record(item?.payload);
  if (!item || !mid(item.id) || item.sessionID !== session || !payload || !validTime(item.time)
    || !member(["user", "synthetic", "compaction", "move"], item.type) || !member(["steer", "queue"], item.delivery)) return undefined;
  if ((item.type === "user" || item.type === "synthetic") && typeof payload.text !== "string") return undefined;
  return item;
}
const detail = (e: unknown) => e instanceof Error ? e.message : String(e);
const enc = encodeURIComponent;
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;
const sameFile = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function decodeRegistration(text: string, file: string, physical: string): Registration | undefined {
  let item: Bag | undefined;
  try { item = record(JSON.parse(text)); } catch { return undefined; }
  if (!item || typeof item.id !== "string" || !item.id.trim() || !Number.isSafeInteger(item.pid) || (item.pid as number) <= 0
    || typeof item.url !== "string" || (item.version !== undefined && typeof item.version !== "string")
    || (item.password !== undefined && typeof item.password !== "string")) return undefined;
  return { file, physical, id: item.id, pid: item.pid as number, url: item.url,
    ...(item.version === undefined ? {} : { version: item.version as string }),
    ...(item.password === undefined ? {} : { password: item.password as string }) };
}
/** Loopback HTTP only (any loopback address), without credentials, path, query or fragment; the origin is what requests use. */
function loopback(reg: Registration): string {
  let url: URL;
  try { url = new URL(reg.url); } catch { throw new Refusal(`the service registration at ${reg.file} names no loopback HTTP endpoint`); }
  if (url.protocol !== "http:" || !loopbackHost(url.hostname) || url.username || url.password
    || url.search || url.hash || url.pathname !== "/") throw new Refusal(`the service registration at ${reg.file} names no loopback HTTP endpoint`);
  return url.origin;
}
const incarnation = (reg: Registration, origin: string) => JSON.stringify([reg.physical, reg.id, reg.pid, origin,
  reg.password === undefined ? "" : createHash("sha256").update(reg.password).digest("hex")]);

/**
 * The registration file must be the file of that name in its folder, not a link to another file: the service replaces
 * its own registration by renaming a new file into place, so a link there was put by someone else and can name a
 * different home's service. The folders above it may be links (a state home kept on another disk, for example): the
 * service writes through the same path, so both see the same file.
 *
 * The folder is resolved first, and the file is then checked and read in that physical folder, so a link on the way
 * that is moved during the check cannot make the check and the read concern different homes. The physical path is
 * what the binding records. A file replaced in that same folder between the check and the read is not detected.
 */
async function checkedPath(files: HostFiles, file: string): Promise<string> {
  const missing = () => new Refusal(`no service registration at ${file}; ISC never starts a service`);
  const linked = () => new Refusal(`the service registration ${file} is a link to another file`);
  const folder = await files.realpath(dirname(file)).catch(() => { throw missing(); });
  const physical = join(folder, basename(file));
  // A link there is refused even when its target differs only in letter case.
  const leaf = await (files.lstat ?? lstat)(physical).catch(() => { throw missing(); });
  if (leaf.isSymbolicLink() || !leaf.isFile()) throw linked();
  // A regular file's real path is its own; on a case-insensitive filesystem it may differ only in letter case.
  const real = await files.realpath(physical).catch(() => { throw missing(); });
  if (!sameFile(real, physical)) throw linked();
  return physical;
}

/**
 * Choose the registration to bind (CP-int-015). A set `ISC_HOST_PID` means an agent shell: use the file its own
 * service names in `OPENCODE_SERVICE_FILE`, and require that file's PID to match. Without a PID, use the source
 * channel's file in the caller's state home. A file name alone never chooses the route, and neither route falls back
 * to the other, so a stale inherited value cannot point a send at another service.
 */
async function select(env: NodeJS.ProcessEnv, files: HostFiles, home: () => string, expectedInstance?: string): Promise<Registration> {
  const raw = env.ISC_HOST_PID;
  if (raw !== undefined && raw !== "") {
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Refusal("malformed ISC_HOST_PID");
    const pid = Number(raw);
    let file: string | null;
    try { file = shellRegistration(env); } catch (e) { throw new Refusal(detail(e)); }
    if (!file) throw new Refusal("this shell's service did not say where it registers");
    const physical = await checkedPath(files, file);
    const reg = await files.readFile(physical).then((text) => decodeRegistration(text, file, physical), () => undefined);
    if (!reg) throw new Refusal(`the service registration at ${file} is unreadable or malformed`);
    if (reg.pid !== pid) throw new Refusal(`the service registration at ${file} is not this shell's service (PID ${pid}); it may have restarted`);
    if (expectedInstance !== undefined && reg.id !== expectedInstance) throw new Refusal("the service instance changed");
    return reg;
  }
  if (expectedInstance !== undefined) throw new Refusal("expected service instance requires its PID and registration");
  let file: string;
  try { file = declaredRegistration(env, home); } catch (e) { throw new Refusal(detail(e)); }
  const physical = await checkedPath(files, file);
  const reg = await files.readFile(physical).then((text) => decodeRegistration(text, file, physical), () => undefined);
  if (!reg) throw new Refusal(`the service registration at ${file} is unreadable or malformed`);
  return reg;
}

function live(b: { signal: AbortSignal; deadline: number }): void {
  b.signal.throwIfAborted();
  if (Date.now() >= b.deadline) throw new Error("deadline exceeded");
}
/** `empty`: the answer's body is not read; any success status is the whole answer. */
async function request(b: Binding, method: "GET" | "POST" | "PATCH", path: string,
  options: { query?: Record<string, string | number>; body?: unknown; directory?: string; empty?: boolean } = {}): Promise<unknown> {
  live(b);
  const what = `${method} ${path}`, url = new URL(path, b.reg.url);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.directory) headers["x-opencode-directory"] = enc(options.directory);
  // Only an exact-session read may otherwise load a project's location.
  if (method === "GET" && /^\/api\/session\/ses[^/]*$/.test(path)) headers["x-opencode-no-load"] = "1";
  if (b.reg.password !== undefined) headers.Authorization = `Basic ${Buffer.from(`opencode:${b.reg.password}`).toString("base64")}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(30_000, b.deadline - Date.now()))));
  const response = await b.fetcher(url.href, { ...DIRECT, method, headers, redirect: "error", signal: AbortSignal.any([b.signal, timeout]),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }).catch(() => { throw new HttpFailure(undefined, what); });
  b.signal.throwIfAborted();
  if (!response.ok) throw new HttpFailure(response.status, what);
  if (response.status === 204 || options.empty) { await response.body?.cancel().catch(() => {}); live(b); return undefined; }
  if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) throw new Error(`the service's answer is not JSON (${what})`);
  const body: unknown = await response.json().catch(() => { throw new Error(`the service's answer is not valid JSON (${what})`); });
  // An answer that completes after the deadline is not evidence, however good it looks.
  live(b);
  return body;
}
function data(value: unknown, what: string): unknown {
  const item = record(value);
  if (!item || !Object.hasOwn(item, "data")) throw new Error(`the service's answer has no data (${what})`);
  return item.data;
}
async function verifyInfo(b: Binding): Promise<void> {
  const info = record(await request(b, "GET", "/api/info"));
  if (!info || !Number.isSafeInteger(info.pid) || typeof info.version !== "string" || info.pid !== b.reg.pid
    || (b.reg.version !== undefined && info.version !== b.reg.version)) throw new Changed(`the service at ${b.reg.file} did not confirm its registration`);
}
/** Re-read the selected file; a removed, unreadable or different registration is a change. */
async function sameIncarnation(b: Binding): Promise<boolean> {
  const text = await b.files.readFile(b.reg.physical).catch(() => undefined);
  const reg = text === undefined ? undefined : decodeRegistration(text, b.reg.file, b.reg.physical);
  if (!reg) return false;
  try { return incarnation(reg, loopback(reg)) === b.key; } catch { return false; }
}

async function getSession(b: Binding, id: string): Promise<Session> {
  const what = `session ${id}`, item = record(data(await request(b, "GET", `/api/session/${enc(id)}`), what));
  const location = record(item?.location);
  if (!item || item.id !== id || typeof location?.directory !== "string"
    || (item.parentID !== undefined && (typeof item.parentID !== "string" || !item.parentID.startsWith("ses")))
    || (item.agent !== undefined && typeof item.agent !== "string")
    || (item.revert !== undefined && typeof record(item.revert)?.messageID !== "string")) throw new Error(`malformed ${what}`);
  // The service omits the archive time of a session that is not archived. Any other value than a time leaves it unknown.
  const time = record(item.time), stamp = time?.archived;
  const archived = stamp === undefined || stamp === null ? false : when(stamp) ? true : null;
  // Monitor delivery needs affirmative archive evidence, including the native time object that carries absence.
  const strictArchive = time && when(time.created) && when(time.updated)
    ? stamp === undefined ? false : when(stamp) ? true : null : null;
  return { id, directory: location.directory, archived, strictArchive, ...(item.parentID ? { parentID: item.parentID as string } : {}),
    ...(item.agent ? { agent: item.agent as string } : {}), ...(item.revert === undefined ? {} : { revert: item.revert }) };
}
/** The latest row of one type. An empty page is absence; a malformed page or row, or a row of another type, is not. */
async function latest(b: Binding, session: string, type: "idle" | "assistant"): Promise<Bag | undefined> {
  const what = `${type} rows of ${session}`;
  const page = record(await request(b, "GET", `/api/session/${enc(session)}/message`, { query: { type, order: "desc", limit: 1 } }));
  const cursor = record(page?.cursor);
  if (!page || !Array.isArray(page.data) || page.data.length > 1 || !cursor
    || !["previous", "next"].every((k) => cursor[k] == null || (typeof cursor[k] === "string" && cursor[k] !== ""))
    || (page.data.length === 1 && !(cursor.previous && cursor.next))) throw new Error(`malformed ${what}`);
  if (page.data.length === 0) return undefined;
  const item = messageRow(page.data[0]);
  if (!item || item.type !== type) throw new Error(`malformed ${what}`);
  return item;
}
function activityOf(row: Bag | undefined): ReachSession["activity"] {
  if (!row) return null;
  // messageRow has already validated every part; a running tool without a run time is not yet a call.
  return { tools: (row.content as Bag[]).flatMap((part) => {
    if (part.type !== "tool" || record(part.state)!.status !== "running") return [];
    const ran = record(part.time)!.ran;
    return when(ran) ? [{ name: part.name as string, sinceMs: ran, basis: "call" as const }] : [];
  }) };
}

let lastMessageTimestamp = 0, messageCounter = 0;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Core's ascending message ID: 12 hex digits of time and a per-millisecond counter, then 14 random base-62 characters. */
// Adapted from OpenCode's packages/schema/src/identifier.ts (create); see THIRD_PARTY_NOTICES.
export function generateMessageId(timestamp = Date.now(), random: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length))): string {
  if (timestamp !== lastMessageTimestamp) { lastMessageTimestamp = timestamp; messageCounter = 0; }
  messageCounter++;
  const encoded = BigInt(timestamp) * 0x1000n + BigInt(messageCounter);
  const bytes = Buffer.alloc(6);
  for (let index = 0; index < 6; index++) bytes[index] = Number((encoded >> BigInt(40 - 8 * index)) & 0xffn);
  let suffix = "";
  for (const byte of random(14)) suffix += BASE62[byte % 62];
  return `msg_${bytes.toString("hex")}${suffix}`;
}

/**
 * Inbox before the exact message: promotion moves one into the other atomically. Only a
 * well-formed witness counts. A valid pending row with this ID decides (synthetic: admitted;
 * any other type: unknown). An unreadable or malformed inbox, including a row for another
 * session or a repeated ID, proves nothing and leaves only an independently valid exact row.
 */
async function admitted(b: Binding, session: string, id: string, directory: string): Promise<boolean> {
  const list = await request(b, "GET", `/api/session/${enc(session)}/inbox`, { directory })
    .then((v) => data(v, "inbox"), () => undefined).catch(() => undefined);
  const rows = Array.isArray(list) ? list.map((row) => inboxRow(row, session)) : undefined;
  const pending = rows && rows.every(Boolean) && new Set(rows.map((row) => row!.id)).size === rows.length
    ? rows.find((row) => row!.id === id) : undefined;
  if (pending) return pending.type === "synthetic";
  const exact = await request(b, "GET", `/api/session/${enc(session)}/message/${enc(id)}`, { directory })
    .then((v) => messageRow(data(v, "message")), () => undefined).catch(() => undefined);
  return exact?.id === id && exact.type === "synthetic";
}

/**
 * The registration outlives a service that stops without removing it, and its port can then be another program's.
 * Only the OS's "no such process" counts as gone (store.ts isPositivelyDead): a process it cannot signal, such as
 * one under another account, is still running here, and a PID the OS has reused is not detected.
 */
const gone = (reg: Registration) => `the service registered at ${reg.file} is not running (PID ${reg.pid}); ISC never starts a service`;

/** `dead`: whether the OS positively reports a PID gone; injectable for tests. */
export function createHost(env: NodeJS.ProcessEnv = process.env, options: {
  files?: HostFiles; fetcher?: Fetcher; home?: () => string; expectedInstance?: string; onBound?: () => void; dead?: (pid: number) => boolean;
} = {}): Host {
  const files = options.files ?? SYSTEM_FILES, fetcher = options.fetcher ?? fetch, home = options.home ?? homedir, dead = options.dead ?? isPositivelyDead;
  const bind = async (call: HostCall): Promise<Binding> => {
    const reg = await select(env, files, home, options.expectedInstance);
    // Before the first request, which carries the password.
    if (dead(reg.pid)) throw new Refusal(gone(reg));
    const b: Binding = { reg, key: incarnation(reg, loopback(reg)), signal: call.signal, deadline: call.deadline, files, fetcher };
    await verifyInfo(b).catch((e) => {
      throw new Refusal(e instanceof HttpFailure && e.status === undefined
        ? `no answer from the service registered at ${reg.file}: it may be busy or restarting; ISC never starts a service` : detail(e));
    });
    options.onBound?.();
    return b;
  };
  return {
    async chain(session, call) {
      try {
        const b = await bind(call);
        const active = record(data(await request(b, "GET", "/api/session/active"), "active sessions"));
        if (!active || !Object.entries(active).every(([id, row]) => id.startsWith("ses") && record(row)?.type === "running"))
          throw new Error("malformed active sessions");
        // One session cache per chain serves the parent walk and every subtree count.
        const cache = new Map<string, Promise<Session>>();
        const read = (id: string) => { if (!cache.has(id)) cache.set(id, getSession(b, id)); return cache.get(id)!; };
        const members: Session[] = [];
        for (let current = await read(session); ; current = await read(current.parentID!)) {
          if (members.some((m) => m.id === current.id)) throw new Error("the session's parent chain has a cycle");
          members.push(current);
          if (!current.parentID) break;
          if (members.length >= 32) throw new Error("the session's parent chain exceeds 32 sessions");
        }
        // Active sessions whose parent walk reaches the member, counting itself; unknown is null, never 0.
        const busyUnder = async (member: string): Promise<number | null> => {
          let count = 0;
          for (const id of Object.keys(active)) {
            const seen = new Set<string>();
            let current: string | undefined = id, found = false;
            try {
              for (; current && seen.size < 32;) {
                if (seen.has(current)) return null;
                seen.add(current);
                if (current === member) { found = true; current = undefined; break; }
                current = (await read(current)).parentID;
              }
              if (current) return null;
              if (found) count++;
            } catch { return null; }
          }
          return count;
        };
        const sessions: ReachSession[] = [];
        for (const info of members) {
          live(b);
          const running = !!active[info.id], count = await busyUnder(info.id);
          const idle = running ? undefined : await latest(b, info.id, "idle");
          sessions.push({ session: info.id, parent: info.parentID ?? null, isRoot: !info.parentID, ...(info.agent ? { agent: info.agent } : {}),
            state: running ? "running" : "idle", idleSince: idle ? record(idle.time)!.created as number : null,
            busyUnder: count, activity: running ? activityOf(await latest(b, info.id, "assistant")) : null,
            ...(call.requireUnarchived ? { archived: info.strictArchive } : {}) });
        }
        if (!(await sameIncarnation(b))) throw new Changed("service changed during lookup");
        live(b); // the final check itself must finish inside the budget
        return { complete: true, sessions, incarnation: b.key };
      } catch (e) { return { complete: false, reason: detail(e), sessions: [] }; }
    },

    // CP-ocp-130's read of the named sessions: `run.open` is whether the session has a run open now; `owed.commands`
    // counts attached commands whose results the session is owed and has not yet received; `subagents.running` counts
    // live subagent jobs it is the parent of. A service without the route answers 404, and only that reads as
    // `absent`; any other answer, an empty success included, that is not exactly this session's record is `unknown`.
    async work(session, call) {
      try {
        const b = await bind(call);
        let missing = false;
        const body = await request(b, "GET", "/api/experimental/acf/activity/sessions", { query: { sessionID: session } })
          .catch((e) => { if (e instanceof HttpFailure && e.status === 404) { missing = true; return undefined; } throw e; });
        let work: Work = { result: "absent", incarnation: b.key };
        if (!missing) {
          const page = record(body), rows = page?.sessions;
          const row = Array.isArray(rows) && rows.length === 1 ? record(rows[0]) : undefined;
          const run = record(row?.run), owed = record(row?.owed), subagents = record(row?.subagents);
          if (!page || !Array.isArray(page.missing) || page.missing.length !== 0 || row?.sessionID !== session
            || typeof run?.open !== "boolean" || !count(owed?.commands) || !count(subagents?.running)) throw new Error(`malformed activity of ${session}`);
          work = { result: "read", open: run.open, commands: owed!.commands as number, subagents: subagents!.running as number, incarnation: b.key };
        }
        if (!(await sameIncarnation(b))) throw new Changed("service changed during lookup");
        live(b);
        return work;
      } catch (e) { return { result: "unknown", reason: detail(e) }; }
    },

    async deliver(session, text, mode, onPrepared, call) {
      let prepared: string | undefined;
      try {
        live(call);
        if (LINE_BREAK.test(text) || [...text].length > 1_000) throw new Refusal("ISC text must be one line of at most 1,000 characters");
        if (mode !== "turn" && mode !== "store") throw new Refusal("invalid delivery mode");
        const { description } = call;
        if (description !== undefined && (typeof description !== "string" || LINE_BREAK.test(description) || [...description].length > 160))
          throw new Refusal("ISC description must be one line of at most 160 characters");
        const b = await bind(call);
        if (call.incarnation !== undefined && call.incarnation !== b.key) throw new Refusal("service changed since the route was read; nothing was sent");
        const info = await getSession(b, session);
        if (call.requireUnarchived && info.strictArchive !== false) throw new Refusal("target is archived or its archive state is unknown");
        if (mode === "turn" && info.parentID) throw new Refusal("a subagent can receive only a stored pointer");
        if (info.revert !== undefined) throw new Refusal(`session ${info.id} has a staged undo: a new prompt would make it permanent. Nothing was sent; its user must finish or clear the undo first.`);
        // The same registration, its process still running and confirmed again by the service: before each request
        // that changes anything. The process is checked before the file is re-read, before the confirming request
        // (which carries the password) and once more after it, immediately before the change is attempted; this
        // narrows the window, it does not close it. `after` says what a refusal here leaves unsent.
        const confirmed = async (after: string) => {
          const running = () => { if (dead(b.reg.pid)) throw new Refusal(`${gone(b.reg)}; ${after}`); };
          running();
          if (!(await sameIncarnation(b))) return false;
          running();
          const ok = await verifyInfo(b).then(() => true, (e) => { if (e instanceof Changed) return false; throw e; });
          if (ok) running();
          return ok;
        };
        // A turn pointer to a session that is not running first brings it back from the archive, as a typed prompt
        // would; the service's synthetic route leaves an archived session archived even when it starts a turn. One
        // request, never repeated; its outcome is reported, and the pointer is then attempted under the usual checks.
        let unarchiveSent = false;
        if (mode === "turn" && call.onUnarchive && info.archived !== false) {
          if (!(await confirmed("nothing was sent"))) throw new Refusal("service changed; nothing was sent");
          live(b);
          const archived = info.archived === true ? true : null;
          call.onUnarchive({ result: "unknown", archived, detail: "no answer before the deadline" });
          unarchiveSent = true;
          call.onUnarchive(await request(b, "PATCH", `/api/session/${enc(session)}`, { body: { archived: false }, empty: true })
            .then((): Unarchive => ({ result: "done", archived }),
              (e): Unarchive => ({ result: e instanceof HttpFailure && e.status !== undefined ? "failed" : "unknown", archived, detail: detail(e) })));
        }
        // Immediately before preparing: confirmed again.
        if (!(await confirmed(unarchiveSent ? "the pointer was not sent" : "nothing was sent")))
          throw new Refusal(unarchiveSent ? "service changed after the unarchive request; the pointer was not sent" : "service changed; nothing was sent");
        live(b);
        prepared = generateMessageId();
        onPrepared(prepared);
        live(b);
        // One POST, never repeated; its answer, success or failure, is not the verdict.
        await request(b, "POST", `/api/session/${enc(session)}/synthetic`, { directory: info.directory,
          body: { id: prepared, text, delivery: "steer", resume: mode === "turn", ...(description === undefined ? {} : { description, metadata: { source: "isc" } }) } })
          .catch(() => undefined);
        // After dispatch a change is never a refusal, and the proof is never read on a successor.
        if (!(await sameIncarnation(b))) throw new Changed("the service changed after the pointer was sent");
        const proof = await admitted(b, session, prepared, info.directory);
        if (!(await sameIncarnation(b))) throw new Changed("the service changed after the pointer was sent");
        if (proof) live(b); // a positive verdict needs its last check inside the budget
        return proof ? { result: "delivered", messageId: prepared, detail: "synthetic pointer admitted" }
          : { result: "unknown", messageId: prepared, detail: "admission unknown: do not resend" };
      } catch (e) {
        if (prepared) return { result: "unknown", messageId: prepared, detail: `admission unknown: do not resend (${detail(e)})` };
        return { result: e instanceof Refusal ? "refused" : "failed", detail: detail(e) };
      }
    },
  };
}
