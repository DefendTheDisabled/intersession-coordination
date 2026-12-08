/**
 * An in-test loopback stand-in for the local acf-opencode service that ISC's built-in client
 * (`src/core/host.ts`) reaches (CP-int-015): it answers the native
 * shapes ISC consumes and counts every request. Call `stopServices()` after each test.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type Row = Record<string, unknown>;
export interface Seen { method: string; path: string; search: string; headers: Record<string, string>; body?: any }
export interface Service {
  url: string; pid: number; version: string; password?: string; requests: Seen[];
  sessions: Map<string, Row>; active: Set<string>; rows: Map<string, Row[]>; inbox: Map<string, Row[]>; failing: Set<string>;
  admit: "inbox" | "history" | "none"; on?: (r: Seen) => Promise<Response | void> | Response | void; stop(): void;
}
const services: Service[] = [], dirs: string[] = [];
export async function stopServices(): Promise<void> {
  for (const s of services.splice(0)) s.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
}
export const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
export const idleRow = (id: string, created: number): Row => ({ id, type: "idle", outcome: "succeeded", time: { created } });
/** Core's pending synthetic row for `session`, as the inbox serves it. */
export const pendingRow = (id: string, session: string, fields: Row = {}): Row =>
  ({ id, sessionID: session, type: "synthetic", payload: { text: "pointer" }, delivery: "steer", time: { created: 1 }, ...fields });

/**
 * `hostname`: the loopback address it listens on (127.0.0.1 unless a test names another). `pid`: the process ID it
 * reports, by default this test process's own, so the client's check that a registered service is running passes.
 */
export function serve(options: { pid?: number; version?: string; password?: string; hostname?: string } = {}): Service {
  const s: Service = { url: "", pid: options.pid ?? process.pid, version: options.version ?? "local", ...(options.password ? { password: options.password } : {}),
    requests: [], sessions: new Map(), active: new Set(), rows: new Map(), inbox: new Map(), failing: new Set(), admit: "inbox", stop: () => {} };
  const hostname = options.hostname ?? "127.0.0.1";
  const server = Bun.serve({ hostname, port: 0, async fetch(req) {
    const url = new URL(req.url), headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const seen: Seen = { method: req.method, path: url.pathname, search: url.search, headers, ...(req.method === "POST" || req.method === "PATCH" ? { body: await req.json() } : {}) };
    s.requests.push(seen);
    const hooked = await s.on?.(seen); if (hooked) return hooked;
    if (s.password && headers.authorization !== `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}`) return json({}, 401);
    if (s.failing.has(url.pathname)) return json({}, 500);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (url.pathname === "/api/info") return json({ version: s.version, pid: s.pid, hostname: "h", urls: [], paths: { tmp: "t" }, capabilities: {} });
    if (url.pathname === "/api/session/active") return json({ data: Object.fromEntries([...s.active].map((id) => [id, { type: "running" }])) });
    const [, , id, kind, mid] = parts;
    const session = s.sessions.get(id!);
    if (!session) return json({}, 404);
    if (parts.length === 3 && req.method === "GET") return json({ data: session });
    // Core's session update: `archived` false restores, true archives, and repeating the current state changes nothing.
    if (parts.length === 3 && req.method === "PATCH") {
      const time = { ...(session.time as Row | undefined) };
      if (seen.body?.archived === false) delete time.archived;
      if (seen.body?.archived === true && time.archived === undefined) time.archived = Date.now();
      session.time = time;
      return new Response(null, { status: 204 });
    }
    if (kind === "message" && mid) {
      const row = (s.rows.get(id!) ?? []).find((r) => r.id === mid);
      return row ? json({ data: row }) : json({}, 404);
    }
    if (kind === "message") {
      const type = url.searchParams.get("type"), rows = (s.rows.get(id!) ?? []).filter((r) => !type || r.type === type).reverse().slice(0, 1);
      return json({ data: rows, cursor: rows.length ? { previous: "p", next: "n" } : { previous: null, next: null } });
    }
    if (kind === "inbox") return json({ data: s.inbox.get(id!) ?? [] });
    if (kind === "synthetic" && req.method === "POST") {
      const row = pendingRow(seen.body.id, id!, { payload: { text: seen.body.text } });
      if (s.admit === "inbox") s.inbox.set(id!, [...(s.inbox.get(id!) ?? []), row]);
      if (s.admit === "history") s.rows.set(id!, [...(s.rows.get(id!) ?? []), { id: seen.body.id, type: "synthetic", text: seen.body.text, time: { created: 1 } }]);
      return json({ data: row });
    }
    return json({}, 404);
  } });
  s.url = `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}/`; s.stop = () => server.stop(true);
  services.push(s);
  return s;
}
export const add = (s: Service, id: string, fields: Row = {}) => { s.sessions.set(id, { id, location: { directory: "C:/work/proj" }, ...fields }); return id; };

export async function tempHome(): Promise<string> { const d = await mkdtemp(join(tmpdir(), "isc-host-")); dirs.push(d); return d; }
export async function register(s: Service, file: string, fields: Row = {}): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ id: "srv_1", pid: s.pid, url: s.url, version: s.version, ...(s.password ? { password: s.password } : {}), ...fields }));
  return file;
}
/** A home whose state base holds the source channel's registration for `s`. */
export async function sourceHome(s: Service, fields: Row = {}) {
  const state = join(await tempHome(), "state"), file = await register(s, join(state, "opencode", "service-local.json"), fields);
  return { state, file };
}
