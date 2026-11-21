/**
 * ISC's built-in client of the local acf-opencode service it runs under (CP-int-015).
 *
 * Reached only through `Reach` calls from the CLI: nothing here runs at import, and the
 * plugin never imports this file. It reads the service's registration, never starts,
 * stops or retries a service, persists nothing and sends at most one POST per delivery.
 * Each call binds afresh: an incarnation is the registration's file, id, PID, endpoint and
 * a digest of its password, compared in memory and never printed.
 */
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Chain, Delivery, ReachSession } from "./reach.js";
import { declaredRegistration, shellRegistration } from "./service-location.js";

export interface HostCall { signal: AbortSignal; deadline: number; description?: string; incarnation?: string }
export interface Host {
  chain(session: string, call: HostCall): Promise<Chain>;
  deliver(session: string, text: string, mode: "turn" | "store", onPrepared: (messageId: string) => void, call: HostCall): Promise<Delivery>;
}
/** Filesystem reads the selection makes; injectable so tests can count them. */
export interface HostFiles { readFile(path: string): Promise<string>; realpath(path: string): Promise<string> }
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type Bag = Record<string, unknown>;
interface Registration { file: string; id: string; pid: number; url: string; version?: string; password?: string }
interface Binding { reg: Registration; key: string; signal: AbortSignal; deadline: number; files: HostFiles; fetcher: Fetcher }
interface Session { id: string; parentID?: string; agent?: string; revert?: unknown; directory: string }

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
};
const record = (v: unknown): Bag | undefined => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Bag : undefined;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const detail = (e: unknown) => e instanceof Error ? e.message : String(e);
const enc = encodeURIComponent;
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;
const sameFile = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function decodeRegistration(text: string, file: string): Registration | undefined {
  let item: Bag | undefined;
  try { item = record(JSON.parse(text)); } catch { return undefined; }
  if (!item || typeof item.id !== "string" || !item.id.trim() || !Number.isSafeInteger(item.pid) || (item.pid as number) <= 0
    || typeof item.url !== "string" || (item.version !== undefined && typeof item.version !== "string")
    || (item.password !== undefined && typeof item.password !== "string")) return undefined;
  return { file, id: item.id, pid: item.pid as number, url: item.url,
    ...(item.version === undefined ? {} : { version: item.version as string }),
    ...(item.password === undefined ? {} : { password: item.password as string }) };
}
/** Loopback HTTP only, without credentials, path, query or fragment; the origin is what requests use. */
function loopback(reg: Registration): string {
  let url: URL;
  try { url = new URL(reg.url); } catch { throw new Refusal(`the service registration at ${reg.file} names no loopback HTTP endpoint`); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password
    || url.search || url.hash || url.pathname !== "/") throw new Refusal(`the service registration at ${reg.file} names no loopback HTTP endpoint`);
  return url.origin;
}
const incarnation = (reg: Registration, origin: string) => JSON.stringify([resolve(reg.file), reg.id, reg.pid, origin,
  reg.password === undefined ? "" : createHash("sha256").update(reg.password).digest("hex")]);

async function noRedirect(files: HostFiles, file: string): Promise<void> {
  const real = await files.realpath(file).catch(() => { throw new Refusal(`no service registration at ${file}; ISC never starts a service`); });
  if (!sameFile(real, file)) throw new Refusal(`the service registration ${file} resolves through a filesystem redirect`);
}

/** §3.2 of CP-int-015: the PID chooses the route; the hint never does, and the routes never fall back to each other. */
async function select(env: NodeJS.ProcessEnv, files: HostFiles, home: () => string): Promise<Registration> {
  const raw = env.ISC_HOST_PID;
  if (raw !== undefined && raw !== "") {
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Refusal("malformed ISC_HOST_PID");
    const pid = Number(raw), file = shellRegistration(env);
    if (!file) throw new Refusal("this shell's service did not say where it registers");
    await noRedirect(files, file);
    const reg = await files.readFile(file).then((text) => decodeRegistration(text, file), () => undefined);
    if (!reg) throw new Refusal(`the service registration at ${file} is unreadable or malformed`);
    if (reg.pid !== pid) throw new Refusal(`the service registration at ${file} is not this shell's service (PID ${pid}); it may have restarted`);
    return reg;
  }
  let file: string;
  try { file = declaredRegistration(env, home); } catch (e) { throw new Refusal(detail(e)); }
  await noRedirect(files, file);
  const reg = await files.readFile(file).then((text) => decodeRegistration(text, file), () => undefined);
  if (!reg) throw new Refusal(`the service registration at ${file} is unreadable or malformed`);
  return reg;
}

function live(b: { signal: AbortSignal; deadline: number }): void {
  b.signal.throwIfAborted();
  if (Date.now() >= b.deadline) throw new Error("deadline exceeded");
}
async function request(b: Binding, method: "GET" | "POST", path: string,
  options: { query?: Record<string, string | number>; body?: unknown; directory?: string } = {}): Promise<unknown> {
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
  const response = await b.fetcher(url.href, { method, headers, redirect: "error", signal: AbortSignal.any([b.signal, timeout]),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }).catch(() => { throw new HttpFailure(undefined, what); });
  b.signal.throwIfAborted();
  if (!response.ok) throw new HttpFailure(response.status, what);
  if (response.status === 204) return undefined;
  if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) throw new Error(`the service's answer is not JSON (${what})`);
  return response.json().catch(() => { throw new Error(`the service's answer is not valid JSON (${what})`); });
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
  const text = await b.files.readFile(b.reg.file).catch(() => undefined);
  const reg = text === undefined ? undefined : decodeRegistration(text, b.reg.file);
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
  return { id, directory: location.directory, ...(item.parentID ? { parentID: item.parentID as string } : {}),
    ...(item.agent ? { agent: item.agent as string } : {}), ...(item.revert === undefined ? {} : { revert: item.revert }) };
}
async function latest(b: Binding, session: string, type: "idle" | "assistant"): Promise<Bag | undefined> {
  const what = `${type} rows of ${session}`;
  const page = record(await request(b, "GET", `/api/session/${enc(session)}/message`, { query: { type, order: "desc", limit: 1 } }));
  if (!page || !Array.isArray(page.data) || !record(page.cursor)) throw new Error(`malformed ${what}`);
  const row = page.data[0];
  if (row === undefined) return undefined;
  const item = record(row);
  if (!item || typeof item.id !== "string" || !item.id.startsWith("msg_") || typeof item.type !== "string" || !finite(record(item.time)?.created))
    throw new Error(`malformed ${what}`);
  return item;
}
function activityOf(row: Bag | undefined): ReachSession["activity"] {
  if (!row || row.type !== "assistant") return null;
  if (!Array.isArray(row.content)) throw new Error("malformed assistant row");
  return { tools: row.content.flatMap((value) => {
    const part = record(value), state = record(part?.state), ran = record(part?.time)?.ran;
    return part?.type === "tool" && state?.status === "running" && typeof part.name === "string" && finite(ran)
      ? [{ name: part.name, sinceMs: ran, basis: "call" as const }] : [];
  }) };
}

let lastMessageTimestamp = 0, messageCounter = 0;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Core's ascending message ID: 12 hex digits of time and a per-millisecond counter, then 14 random base-62 characters. */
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

/** Inbox before the exact message: promotion moves one into the other atomically. A positive witness of the same type only. */
async function admitted(b: Binding, session: string, id: string, directory: string): Promise<boolean> {
  const inbox = await request(b, "GET", `/api/session/${enc(session)}/inbox`, { directory })
    .then((v) => data(v, "inbox"), () => undefined).catch(() => undefined);
  const pending = Array.isArray(inbox) ? inbox.map(record).find((row) => row?.id === id) : undefined;
  if (pending) return pending.type === "synthetic";
  const exact = await request(b, "GET", `/api/session/${enc(session)}/message/${enc(id)}`, { directory })
    .then((v) => record(data(v, "message")), () => undefined).catch(() => undefined);
  return exact?.id === id && exact.type === "synthetic";
}

export function createHost(env: NodeJS.ProcessEnv = process.env, options: { files?: HostFiles; fetcher?: Fetcher; home?: () => string } = {}): Host {
  const files = options.files ?? SYSTEM_FILES, fetcher = options.fetcher ?? fetch, home = options.home ?? homedir;
  const bind = async (call: HostCall): Promise<Binding> => {
    const reg = await select(env, files, home);
    const b: Binding = { reg, key: incarnation(reg, loopback(reg)), signal: call.signal, deadline: call.deadline, files, fetcher };
    await verifyInfo(b).catch((e) => {
      throw new Refusal(e instanceof HttpFailure && e.status === undefined
        ? `no answer from the service registered at ${reg.file}: it may be busy or restarting; ISC never starts a service` : detail(e));
    });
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
            state: running ? "running" : "idle", idleSince: idle?.type === "idle" ? record(idle.time)!.created as number : null,
            busyUnder: count, activity: running ? activityOf(await latest(b, info.id, "assistant")) : null });
        }
        if (!(await sameIncarnation(b))) throw new Changed("service changed during lookup");
        return { complete: true, sessions, incarnation: b.key };
      } catch (e) { return { complete: false, reason: detail(e), sessions: [] }; }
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
        if (mode === "turn" && info.parentID) throw new Refusal("a subagent can receive only a stored pointer");
        if (info.revert !== undefined) throw new Refusal(`session ${info.id} has a staged undo: a new prompt would make it permanent. Nothing was sent; its user must finish or clear the undo first.`);
        // Immediately before preparing: the same registration, confirmed again by the service.
        const same = await sameIncarnation(b) && await verifyInfo(b).then(() => true, (e) => { if (e instanceof Changed) return false; throw e; });
        if (!same) throw new Refusal("service changed; nothing was sent");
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
        return proof ? { result: "delivered", messageId: prepared, detail: "synthetic pointer admitted" }
          : { result: "unknown", messageId: prepared, detail: "admission unknown: do not resend" };
      } catch (e) {
        if (prepared) return { result: "unknown", messageId: prepared, detail: `admission unknown: do not resend (${detail(e)})` };
        return { result: e instanceof Refusal ? "refused" : "failed", detail: detail(e) };
      }
    },
  };
}
