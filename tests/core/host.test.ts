/**
 * ISC's built-in service client (CP-int-015 §3) against an in-test loopback service that counts
 * every request. Each selection, incarnation and admission case sits beside its confusable control.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHost, generateMessageId, type HostFiles } from "../../src/core/host.js";
import { Reach } from "../../src/core/reach.js";

type Row = Record<string, unknown>;
interface Seen { method: string; path: string; search: string; headers: Record<string, string>; body?: any }
interface Service {
  url: string; pid: number; version: string; password?: string; requests: Seen[];
  sessions: Map<string, Row>; active: Set<string>; rows: Map<string, Row[]>; inbox: Map<string, Row[]>; failing: Set<string>;
  admit: "inbox" | "history" | "none"; on?: (r: Seen) => Promise<Response | void> | Response | void; stop(): void;
}
const services: Service[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) s.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const idleRow = (id: string, created: number): Row => ({ id, type: "idle", outcome: "succeeded", time: { created } });

function serve(options: { pid?: number; version?: string; password?: string } = {}): Service {
  const s: Service = { url: "", pid: options.pid ?? 4242, version: options.version ?? "local", ...(options.password ? { password: options.password } : {}),
    requests: [], sessions: new Map(), active: new Set(), rows: new Map(), inbox: new Map(), failing: new Set(), admit: "inbox", stop: () => {} };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url), headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const seen: Seen = { method: req.method, path: url.pathname, search: url.search, headers, ...(req.method === "POST" ? { body: await req.json() } : {}) };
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
      const row = { id: seen.body.id, sessionID: id, type: "synthetic", payload: { text: seen.body.text }, delivery: "steer", time: { created: 1 } };
      if (s.admit === "inbox") s.inbox.set(id!, [...(s.inbox.get(id!) ?? []), row]);
      if (s.admit === "history") s.rows.set(id!, [...(s.rows.get(id!) ?? []), { id: seen.body.id, type: "synthetic", text: seen.body.text, time: { created: 1 } }]);
      return json({ data: row });
    }
    return json({}, 404);
  } });
  s.url = `http://127.0.0.1:${server.port}/`; s.stop = () => server.stop(true);
  services.push(s);
  return s;
}
const add = (s: Service, id: string, fields: Row = {}) => { s.sessions.set(id, { id, location: { directory: "C:/work/proj" }, ...fields }); return id; };

async function home(): Promise<string> { const d = await mkdtemp(join(tmpdir(), "isc-host-")); dirs.push(d); return d; }
async function register(s: Service, file: string, fields: Row = {}): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ id: "srv_1", pid: s.pid, url: s.url, version: s.version, ...(s.password ? { password: s.password } : {}), ...fields }));
  return file;
}
/** A home whose state base holds the source channel's registration for `s`. */
async function sourceHome(s: Service, fields: Row = {}) {
  const state = join(await home(), "state"), file = await register(s, join(state, "opencode", "service-local.json"), fields);
  return { state, file };
}
function counting(): { files: HostFiles; reads: () => number } {
  let n = 0;
  return { reads: () => n, files: {
    readFile: async (p) => { n++; return readFile(p, "utf8"); },
    realpath: async (p) => { n++; const { realpath } = await import("node:fs/promises"); return realpath(p); },
  } };
}
const call = (ms = 10_000) => ({ signal: new AbortController().signal, deadline: Date.now() + ms });
const posts = (s: Service) => s.requests.filter((r) => r.method === "POST");

// ---------------------------------------------------------------------------
// Selection (§3.2)
// ---------------------------------------------------------------------------

test("console or terminal caller (no PID): exactly service-local.json in the declared state home; an unrelated service.json gets nothing", async () => {
  const s = serve(), other = serve({ pid: 9 }), { state } = await sourceHome(s);
  await register(other, join(state, "opencode", "service.json"));
  add(s, "ses_b");
  const chain = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
  expect(chain.complete).toBe(true); expect(other.requests).toHaveLength(0);
});

test("console or terminal caller (no PID): an inherited OPENCODE_SERVICE_FILE or hint is ignored, and a cleared PID counts as absent", async () => {
  const s = serve(), stale = serve({ pid: 4242 }), { state } = await sourceHome(s), staleFile = await register(stale, join(await home(), "service.json"));
  add(s, "ses_b"); add(stale, "ses_b");
  for (const extra of [{ OPENCODE_SERVICE_FILE: staleFile }, { ISC_HOST_STATE: dirname(dirname(staleFile)) }, { ISC_HOST_PID: "", OPENCODE_SERVICE_FILE: staleFile }]) {
    expect((await createHost({ XDG_STATE_HOME: state, ...extra }).chain("ses_b", call())).complete).toBe(true);
  }
  expect(stale.requests).toHaveLength(0);
});

test("a console that proved its service by PID passes that file with that PID: the same route as an agent shell, over its declared home", async () => {
  const s = serve(), declared = serve({ pid: 9 }), proven = await register(s, join(await home(), "state", "opencode", "service-local.json"));
  const { state } = await sourceHome(declared);
  add(s, "ses_b"); add(declared, "ses_b");
  const env = { XDG_STATE_HOME: state, ISC_HOST_PID: String(s.pid), OPENCODE_SERVICE_FILE: proven };
  expect((await createHost(env).chain("ses_b", call())).complete).toBe(true);
  expect(declared.requests).toHaveLength(0);
  // The file without the PID it was proved by is not a binding: the declared home is used instead.
  const { ISC_HOST_PID: _, ...fileOnly } = env;
  expect((await createHost(fileOnly).chain("ses_b", call())).complete).toBe(true);
  expect(declared.requests.length).toBeGreaterThan(0);
});

test("unset and empty XDG_STATE_HOME use the host's default under the home directory; a relative value refuses with no reads", async () => {
  const s = serve(), base = await home();
  await register(s, join(base, ".local", "state", "opencode", "service-local.json")); add(s, "ses_b");
  for (const env of [{}, { XDG_STATE_HOME: "" }]) expect((await createHost(env, { home: () => base }).chain("ses_b", call())).complete).toBe(true);
  const c = counting(), r = await createHost({ XDG_STATE_HOME: "relative/state" }, { files: c.files, home: () => base }).chain("ses_b", call());
  expect(r.reason).toBe("XDG_STATE_HOME must be an absolute path"); expect(c.reads()).toBe(0);
});

test("agent shell (PID and Core's file): the host-named file whose PID matches; a wrong PID or a missing or relative name refuses before any request", async () => {
  const s = serve(), file = await register(s, join(await home(), "state", "opencode", "service-local.json")); add(s, "ses_b");
  expect((await createHost({ ISC_HOST_PID: "4242", OPENCODE_SERVICE_FILE: file }).chain("ses_b", call())).complete).toBe(true);
  const before = s.requests.length;
  const wrong = await createHost({ ISC_HOST_PID: "4243", OPENCODE_SERVICE_FILE: file }).chain("ses_b", call());
  expect(wrong.reason).toBe(`the service registration at ${file} is not this shell's service (PID 4243); it may have restarted`);
  for (const named of [undefined, "", "relative/service.json"]) {
    const c = counting();
    // A Core-supplied name is the only PID route: the declared state home is never substituted.
    const r = await createHost({ ISC_HOST_PID: "4242", XDG_STATE_HOME: dirname(dirname(file)), ...(named === undefined ? {} : { OPENCODE_SERVICE_FILE: named }) }, { files: c.files }).chain("ses_b", call());
    expect(r.reason).toBe("this shell's service did not say where it registers"); expect(c.reads()).toBe(0);
  }
  for (const pid of ["0", "-3", "1.5", "abc", " 42", "99999999999999999999"]) {
    const c = counting(), r = await createHost({ ISC_HOST_PID: pid, OPENCODE_SERVICE_FILE: file }, { files: c.files }).chain("ses_b", call());
    expect(r.reason).toBe("malformed ISC_HOST_PID"); expect(c.reads()).toBe(0);
  }
  expect(s.requests.length).toBe(before);
});

test("missing, unreadable, malformed and redirected registrations refuse; ISC never starts a service", async () => {
  const s = serve(), { state, file } = await sourceHome(s);
  await rm(file);
  expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).reason).toBe(`no service registration at ${file}; ISC never starts a service`);
  for (const text of ["not json", "[]", JSON.stringify({ id: "x", pid: 0, url: s.url }), JSON.stringify({ id: " ", pid: 1, url: s.url }), JSON.stringify({ id: "x", pid: 1, url: s.url, password: 7 })]) {
    await writeFile(file, text);
    expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).reason).toBe(`the service registration at ${file} is unreadable or malformed`);
  }
  await register(s, file);
  const redirected: HostFiles = { readFile: (p) => readFile(p, "utf8"), realpath: async (p) => join(dirname(p), "elsewhere.json") };
  expect((await createHost({ XDG_STATE_HOME: state }, { files: redirected }).chain("ses_b", call())).reason).toBe(`the service registration ${file} resolves through a filesystem redirect`);
  expect(s.requests).toHaveLength(0);
});

test("only a credential-free loopback HTTP endpoint is contacted, and the service must confirm PID and version", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  let fetches = 0; const fetcher = async (u: string, i: RequestInit) => { fetches++; return fetch(u, i); };
  for (const url of ["http://example.com:1/", "https://127.0.0.1:1/", "http://u:p@127.0.0.1:1/", `${s.url}x`, `${s.url}?q=1`, "not a url"]) {
    await register(s, file, { url });
    expect((await createHost({ XDG_STATE_HOME: state }, { fetcher }).chain("ses_b", call())).reason).toBe(`the service registration at ${file} names no loopback HTTP endpoint`);
  }
  expect(fetches).toBe(0);
  for (const fields of [{ pid: 4243 }, { version: "other" }]) {
    await register(s, file, fields);
    expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).reason).toBe(`the service at ${file} did not confirm its registration`);
  }
  expect(s.requests.every((r) => r.path === "/api/info")).toBe(true);
  await register(s, file, { version: undefined });
  expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).complete).toBe(true); // an undeclared version is not compared
});

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

test("requests carry Basic auth, encoded paths and directory, no origin claim, no-load only on exact-session reads", async () => {
  const s = serve({ password: "pa:ss wörd" }), { state } = await sourceHome(s);
  const dir = "C:/work/a project/ünï";
  add(s, "ses_root", { location: { directory: dir } });
  const r = await createHost({ XDG_STATE_HOME: state }).deliver("ses_root", "one line", "turn", () => {}, { ...call(), description: "ISC notice · label" });
  expect(r.result).toBe("delivered");
  const auth = `Basic ${Buffer.from("opencode:pa:ss wörd").toString("base64")}`;
  expect(s.requests.every((q) => q.headers.authorization === auth)).toBe(true);
  expect(s.requests.some((q) => Object.keys(q.headers).some((k) => k.startsWith("x-acf")))).toBe(false);
  for (const q of s.requests) expect(q.headers["x-opencode-no-load"] === "1").toBe(q.method === "GET" && /^\/api\/session\/ses[^/]*$/.test(q.path));
  const post = posts(s)[0]!;
  expect(post.headers["x-opencode-directory"]).toBe(encodeURIComponent(dir));
  expect(post.body).toEqual({ id: r.messageId, text: "one line", delivery: "steer", resume: true, description: "ISC notice · label", metadata: { source: "isc" } });
});

test("a wrong password, a redirect or a non-JSON answer fails without echoing the secret, URL or body", async () => {
  const s = serve({ password: "secret-value" }), { state, file } = await sourceHome(s); add(s, "ses_b");
  await register(s, file, { password: "wrong-secret" });
  const denied = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
  expect(denied.complete).toBe(false);
  await register(s, file);
  for (const answer of [new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/" } }), new Response("<html>body-text</html>", { headers: { "content-type": "text/html" } })]) {
    s.on = (q) => q.path === "/api/session/active" ? answer.clone() : undefined;
    const r = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
    expect(r.complete).toBe(false);
    for (const leak of ["secret", s.url, "body-text", "127.0.0.1:1"]) expect(r.reason!).not.toContain(leak);
  }
});

// ---------------------------------------------------------------------------
// Chain reads (§3.4)
// ---------------------------------------------------------------------------

test("chain: the active map first, then the walk; counts include self; idle and activity facts; a bound incarnation", async () => {
  const s = serve(), { state } = await sourceHome(s);
  add(s, "ses_root"); add(s, "ses_mid", { parentID: "ses_root", agent: "partner" }); add(s, "ses_leaf", { parentID: "ses_mid" }); add(s, "ses_kid", { parentID: "ses_mid" });
  s.active = new Set(["ses_mid", "ses_kid"]);
  s.rows.set("ses_leaf", [idleRow("msg_a", 1000), { id: "msg_b", type: "user", text: "x", time: { created: 2000 } }, idleRow("msg_c", 3000)]);
  s.rows.set("ses_mid", [{ id: "msg_d", type: "assistant", agent: "partner", model: { providerID: "p", id: "m" }, time: { created: 5 },
    content: [{ type: "tool", id: "t1", name: "bash", time: { created: 5, ran: 7000 }, state: { status: "running", input: {}, metadata: {} } },
      { type: "tool", id: "t2", name: "read", time: { created: 5, ran: 6000 }, state: { status: "completed", input: {}, content: [{ type: "text", text: "x" }] } },
      { type: "text", text: "thinking" }] }]);
  const chain = await createHost({ XDG_STATE_HOME: state }).chain("ses_leaf", call());
  expect(s.requests.filter((q) => q.path !== "/api/info")[0]!.path).toBe("/api/session/active");
  expect(chain.complete).toBe(true); expect(typeof chain.incarnation).toBe("string");
  expect(chain.sessions).toEqual([
    { session: "ses_leaf", parent: "ses_mid", isRoot: false, state: "idle", idleSince: 3000, busyUnder: 0, activity: null },
    { session: "ses_mid", parent: "ses_root", isRoot: false, agent: "partner", state: "running", idleSince: null, busyUnder: 2,
      activity: { tools: [{ name: "bash", sinceMs: 7000, basis: "call" }] } },
    { session: "ses_root", parent: null, isRoot: true, state: "idle", idleSince: null, busyUnder: 2, activity: null },
  ]);
  expect(JSON.stringify(chain)).not.toContain(s.url);
});

test("chain: 32 sessions are accepted, 33 and a parent cycle refuse; a failed subtree read is null, never 0", async () => {
  const s = serve(), { state } = await sourceHome(s), host = createHost({ XDG_STATE_HOME: state });
  const line = (n: number) => { s.sessions.clear(); for (let i = 0; i < n; i++) add(s, `ses_${i}`, i + 1 < n ? { parentID: `ses_${i + 1}` } : {}); };
  line(32); expect((await host.chain("ses_0", call())).sessions).toHaveLength(32);
  line(33); expect((await host.chain("ses_0", call())).reason).toBe("the session's parent chain exceeds 32 sessions");
  s.sessions.clear(); add(s, "ses_x", { parentID: "ses_y" }); add(s, "ses_y", { parentID: "ses_x" });
  expect((await host.chain("ses_x", call())).reason).toBe("the session's parent chain has a cycle");
  s.sessions.clear(); add(s, "ses_root"); s.active = new Set(["ses_gone"]);
  const unknown = await host.chain("ses_root", call());
  expect(unknown.complete).toBe(true); expect(unknown.sessions[0]!.busyUnder).toBeNull();
  s.active = new Set(); s.failing.add("/api/session/ses_root/message");
  expect((await host.chain("ses_root", call())).complete).toBe(false); // a failed message read is incomplete, not idle
});

test("chain: a registration replaced during the lookup discards every fact read", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  s.on = async (q) => { if (q.path === "/api/session/ses_b/message") await register(s, file, { id: "srv_2" }); };
  expect(await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).toEqual({ complete: false, reason: "service changed during lookup", sessions: [] });
});

// ---------------------------------------------------------------------------
// Delivery and the admission oracle (§3.5)
// ---------------------------------------------------------------------------

async function deliverTo(s: Service, state: string, options: { mode?: "turn" | "store"; incarnation?: string; text?: string; description?: string; fetcher?: any; ms?: number } = {}) {
  let prepared: string[] = [];
  const r = await createHost({ XDG_STATE_HOME: state }, options.fetcher ? { fetcher: options.fetcher } : {})
    .deliver("ses_b", options.text ?? "one line", options.mode ?? "turn", (id) => prepared.push(id),
      { ...call(options.ms), ...(options.description === undefined ? {} : { description: options.description }), ...(options.incarnation === undefined ? {} : { incarnation: options.incarnation }) });
  return { r, prepared };
}

test("admitted from the pending inbox, or from history when the inbox is unreadable; history is read only after the inbox", async () => {
  for (const admit of ["inbox", "history"] as const) {
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b"); s.admit = admit;
    if (admit === "history") s.failing.add("/api/session/ses_b/inbox");
    const { r, prepared } = await deliverTo(s, state, { mode: "store" });
    expect(r).toEqual({ result: "delivered", messageId: prepared[0], detail: "synthetic pointer admitted" });
    expect(posts(s)).toHaveLength(1); expect(posts(s)[0]!.body.resume).toBe(false);
    const after = s.requests.slice(s.requests.indexOf(posts(s)[0]!) + 1).map((q) => q.path);
    expect(after[0]).toBe("/api/session/ses_b/inbox");
    expect(after.includes(`/api/session/ses_b/message/${prepared[0]}`)).toBe(admit === "history");
  }
});

test("a lost reply with a positive witness is admitted: one POST, never a second", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  const fetcher = async (u: string, i: RequestInit) => { const answer = await fetch(u, i); if (i.method === "POST") throw new Error("connection reset"); return answer; };
  const { r } = await deliverTo(s, state, { fetcher });
  expect(r.result).toBe("delivered"); expect(posts(s)).toHaveLength(1);
});

test("absent, conflicting or malformed proof is unknown with the ID: one POST, no resend", async () => {
  const cases: [string, (s: Service) => void][] = [
    ["absent", (s) => { s.admit = "none"; }],
    ["user inbox row", (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [{ id: q.body.id, sessionID: "ses_b", type: "user", payload: { text: "x" }, delivery: "steer", time: { created: 1 } }]); }; }],
    ["user history row", (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.rows.set("ses_b", [{ id: q.body.id, type: "user", text: "x", time: { created: 1 } }]); }; }],
    ["malformed inbox and history", (s) => { s.admit = "none"; s.on = (q) => q.path.startsWith("/api/session/ses_b/inbox") || q.path.includes("/message/msg_") ? new Response("{", { headers: { "content-type": "application/json" } }) : undefined; }],
  ];
  for (const [label, arrange] of cases) {
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b"); arrange(s);
    const { r, prepared } = await deliverTo(s, state);
    expect(r, label).toEqual({ result: "unknown", messageId: prepared[0], detail: "admission unknown: do not resend" });
    expect(posts(s), label).toHaveLength(1);
  }
});

test("refusals before dispatch send nothing and prepare no ID", async () => {
  const s = serve(), { state } = await sourceHome(s);
  const cases: [string, () => void, Parameters<typeof deliverTo>[2], string][] = [
    ["parented turn", () => add(s, "ses_b", { parentID: "ses_p" }), {}, "a subagent can receive only a stored pointer"],
    ["staged undo", () => add(s, "ses_b", { revert: { messageID: "msg_x" } }), { mode: "store" }, "session ses_b has a staged undo"],
    ["long text", () => add(s, "ses_b"), { text: "x".repeat(1001) }, "ISC text must be one line"],
    ["line break", () => add(s, "ses_b"), { text: "a\u2028b" }, "ISC text must be one line"],
    ["long label", () => add(s, "ses_b"), { description: "d".repeat(161) }, "ISC description must be one line"],
    ["label break", () => add(s, "ses_b"), { description: "a\nb" }, "ISC description must be one line"],
    ["route from another incarnation", () => add(s, "ses_b"), { incarnation: "[\"other\"]" }, "service changed since the route was read; nothing was sent"],
  ];
  for (const [label, arrange, options, reason] of cases) {
    arrange();
    const { r, prepared } = await deliverTo(s, state, options);
    expect(r.result, label).toBe("refused"); expect(r.detail, label).toStartWith(reason);
    expect(prepared, label).toEqual([]); expect(posts(s), label).toHaveLength(0);
  }
  add(s, "ses_b"); expect((await deliverTo(s, state, { description: "d".repeat(160) })).r.result).toBe("delivered"); // the boundary itself
});

test("the delivery's own binding must equal the route's incarnation; the chain's key is that binding", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  const key = (await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).incarnation!;
  expect((await deliverTo(s, state, { incarnation: key })).r.result).toBe("delivered");
  expect(key).not.toContain("srv_secret"); // the password is digested, never carried
});

test("a replacement detected before dispatch refuses with zero POSTs; detected after dispatch it is unknown, never retried or read on the successor", async () => {
  // Before: the registration changes while the target session is read; the recheck sees it.
  const before = serve(), b = await sourceHome(before); add(before, "ses_b");
  before.on = async (q) => { if (q.path === "/api/session/ses_b") await register(before, b.file, { id: "srv_2" }); };
  const early = await deliverTo(before, b.state);
  expect(early.r).toEqual({ result: "refused", detail: "service changed; nothing was sent" }); expect(early.prepared).toEqual([]); expect(posts(before)).toHaveLength(0);
  // After: the POST lands and the registration changes; no confirmation read follows.
  const after = serve(), a = await sourceHome(after); add(after, "ses_b");
  after.on = async (q) => { if (q.method === "POST") await register(after, a.file, { id: "srv_2" }); };
  const late = await deliverTo(after, a.state);
  expect(late.r).toEqual({ result: "unknown", messageId: late.prepared[0], detail: "admission unknown: do not resend (the service changed after the pointer was sent)" });
  expect(posts(after)).toHaveLength(1);
  expect(after.requests.slice(after.requests.indexOf(posts(after)[0]!) + 1)).toHaveLength(0);
  // After the confirmation reads: a positive witness no longer counts.
  const last = serve(), l = await sourceHome(last); add(last, "ses_b");
  last.on = async (q) => { if (q.path === "/api/session/ses_b/inbox") await rm(l.file); };
  const lost = await deliverTo(last, l.state);
  expect(lost.r.result).toBe("unknown"); expect(lost.r.detail).toContain("the service changed after the pointer was sent"); expect(posts(last)).toHaveLength(1);
});

test("the undetected race: a successor answering before its registration replaces the old one is reported per the proof found, with one POST", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  // Same address and password, a new process: only /api/info would show it, and no check after dispatch reads it.
  s.on = (q) => { if (q.method === "POST") s.pid = 5151; };
  const { r } = await deliverTo(s, state);
  expect(r.result).toBe("delivered"); expect(posts(s)).toHaveLength(1);
});

test("a deadline reached during the pre-dispatch recheck prepares nothing and posts nothing", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  let infos = 0;
  s.on = async (q) => { if (q.path === "/api/info" && ++infos === 2) await Bun.sleep(400); };
  const { r, prepared } = await deliverTo(s, state, { ms: 200 });
  expect(r.result).not.toBe("unknown"); expect(r.result).not.toBe("delivered"); expect(prepared).toEqual([]); expect(posts(s)).toHaveLength(0);
});

test("Reach's own budget aborts a stalled request; an uncertain post is never called failed", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  s.on = async (q) => { if (q.method === "POST") await Bun.sleep(1000); };
  const reach = new Reach(createHost({ XDG_STATE_HOME: state }), { chain: 300, deliver: 300 });
  const r = await reach.deliver("ses_b", "one line", "turn");
  expect(r.result).toBe("unknown"); expect(r.messageId).toMatch(/^msg_/); expect(r.detail).toContain("do not resend");
  await Bun.sleep(800); expect(posts(s)).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// Message IDs, and what the plugin may import
// ---------------------------------------------------------------------------

test("message IDs keep the historical bridge's vectors and default sources", () => {
  const random = (n: number) => Uint8Array.from({ length: n }, (_, i) => [0, 1, 61, 62, 127, 255][i % 6]!);
  expect([1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_001, 1_699_999_999_999, 0, 0].map((t) => generateMessageId(t, random))).toEqual([
    "msg_bcfe5680000101z03701z03701", "msg_bcfe5680000201z03701z03701", "msg_bcfe5680100101z03701z03701",
    "msg_bcfe567ff00101z03701z03701", "msg_00000000000101z03701z03701", "msg_00000000000201z03701z03701"]);
  expect(generateMessageId()).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
});

test("nothing the plugin loads reaches the service client", async () => {
  // Static value imports only: type imports are erased, and the queue's one dynamic import of
  // reach.js runs inside QueueReach, which only the CLI constructs.
  const seen = new Set<string>(), queue = [resolve(import.meta.dir, "../../src/v2/plugin-entry.ts")];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = await readFile(file, "utf8");
    for (const [, spec] of text.matchAll(/^(?:import|export)(?!\s+type\b)[^"';]*?from\s+["'](\.[^"']+)["']/gm)) {
      queue.push(resolve(dirname(file), spec!.replace(/\.js$/, ".ts")));
    }
  }
  expect([...seen].some((f) => f.endsWith("host.ts"))).toBe(false);
  expect([...seen].some((f) => f.endsWith("reach.ts"))).toBe(false);
  expect(seen.size).toBeGreaterThan(3);
});
