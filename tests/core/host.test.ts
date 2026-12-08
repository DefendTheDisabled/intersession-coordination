/**
 * ISC's built-in client of its local service (`src/core/host.ts`, CP-int-015): how it selects
 * and binds the service's registration, reads session state and admits pointers, against an
 * in-test loopback service that counts every request. Each selection, incarnation and admission
 * case sits beside its confusable control.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHost, generateMessageId, type HostFiles } from "../../src/core/host.js";
import { Reach } from "../../src/core/reach.js";
import { FULL_PATH, fullPathRefusal, loopbackHost } from "../../src/core/service-location.js";
import { add, idleRow, json, pendingRow, register, serve, type Service, sourceHome, stopServices, tempHome as home } from "../helpers/fake-service.js";

afterEach(stopServices);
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
  const s = serve(), other = serve(), { state } = await sourceHome(s);
  await register(other, join(state, "opencode", "service.json"));
  add(s, "ses_b");
  const chain = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
  expect(chain.complete).toBe(true); expect(other.requests).toHaveLength(0);
});

test("console or terminal caller (no PID): an inherited OPENCODE_SERVICE_FILE or hint is ignored, and a cleared PID counts as absent", async () => {
  const s = serve(), stale = serve(), { state } = await sourceHome(s), staleFile = await register(stale, join(await home(), "service.json"));
  add(s, "ses_b"); add(stale, "ses_b");
  for (const extra of [{ OPENCODE_SERVICE_FILE: staleFile }, { ISC_HOST_STATE: dirname(dirname(staleFile)) }, { ISC_HOST_PID: "", OPENCODE_SERVICE_FILE: staleFile }]) {
    expect((await createHost({ XDG_STATE_HOME: state, ...extra }).chain("ses_b", call())).complete).toBe(true);
  }
  expect(stale.requests).toHaveLength(0);
});

test("a console that proved its service by PID passes that file with that PID: the same route as an agent shell, over its declared home", async () => {
  const s = serve(), declared = serve(), proven = await register(s, join(await home(), "state", "opencode", "service-local.json"));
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
  // The home folder that stands in for XDG_STATE_HOME is held to the same rule.
  if (process.platform === "win32") {
    // Checked before .local\state is joined: joined, C: and \\host would seem to have the root or share they lack.
    for (const bad of ["\\Users\\u", "C:", "\\\\host", "\\\\?\\C:\\Users\\u"]) {
      const c = counting(), r = await createHost({}, { files: c.files, home: () => bad }).chain("ses_b", call());
      expect(r.reason).toBe(`the home folder is not ${FULL_PATH}, so the state folder is unknown; set XDG_STATE_HOME`); expect(c.reads()).toBe(0);
    }
  }
  for (const bad of ["relative/state", [base, "x", "..", "state"].join(sep), // join() would resolve the .. away
    ...(process.platform === "win32" ? ["\\fixture-state", "/fixture-state", "C:fixture-state", `\\\\?\\${base}`] : [])]) {
    const c = counting(), r = await createHost({ XDG_STATE_HOME: bad }, { files: c.files, home: () => base }).chain("ses_b", call());
    expect(r.reason).toBe(fullPathRefusal("XDG_STATE_HOME", bad)); expect(c.reads()).toBe(0);
  }
});

test("agent shell (PID and Core's file): the host-named file whose PID matches; a wrong PID or a missing or relative name refuses before any request", async () => {
  const s = serve(), file = await register(s, join(await home(), "state", "opencode", "service-local.json")); add(s, "ses_b");
  expect((await createHost({ ISC_HOST_PID: String(s.pid), OPENCODE_SERVICE_FILE: file }).chain("ses_b", call())).complete).toBe(true);
  const before = s.requests.length;
  const other = s.pid + 4; // never the registration's PID
  const wrong = await createHost({ ISC_HOST_PID: String(other), OPENCODE_SERVICE_FILE: file }).chain("ses_b", call());
  expect(wrong.reason).toBe(`the service registration at ${file} is not this shell's service (PID ${other}); it may have restarted`);
  for (const [named, reason] of [[undefined, "this shell's service did not say where it registers"], ["", "this shell's service did not say where it registers"],
    ["relative/service.json", fullPathRefusal("OPENCODE_SERVICE_FILE", "relative/service.json")]] as const) {
    const c = counting();
    // A Core-supplied name is the only PID route: the declared state home is never substituted.
    const r = await createHost({ ISC_HOST_PID: "4242", XDG_STATE_HOME: dirname(dirname(file)), ...(named === undefined ? {} : { OPENCODE_SERVICE_FILE: named }) }, { files: c.files }).chain("ses_b", call());
    expect(r.reason).toBe(reason); expect(c.reads()).toBe(0);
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
  // The registration itself resolving to another file is a link someone else put there (the service renames its own file into place).
  const { realpath } = await import("node:fs/promises");
  const redirected: HostFiles = { readFile: (p) => readFile(p, "utf8"), realpath: async (p) => resolve(p) === resolve(file) ? join(dirname(p), "elsewhere.json") : realpath(p) };
  expect((await createHost({ XDG_STATE_HOME: state }, { files: redirected }).chain("ses_b", call())).reason).toBe(`the service registration ${file} is a link to another file`);
  expect(s.requests).toHaveLength(0);
});

test("a state home kept through a folder link binds on both routes; a registration that is itself a link to another home's refuses", async () => {
  const { symlink } = await import("node:fs/promises");
  const s = serve(), other = serve(), physical = await home(), alias = join(await home(), "state-link");
  await register(s, join(physical, "opencode", "service-local.json")); add(s, "ses_b");
  // A junction needs no privilege on Windows; elsewhere a directory symlink.
  await symlink(physical, alias, process.platform === "win32" ? "junction" : "dir");
  expect((await createHost({ XDG_STATE_HOME: alias }).chain("ses_b", call())).complete).toBe(true);
  const viaAlias = join(alias, "opencode", "service-local.json");
  expect((await createHost({ ISC_HOST_PID: String(s.pid), OPENCODE_SERVICE_FILE: viaAlias }).chain("ses_b", call())).complete).toBe(true);
  // The same file spelled through the link, but the file in the folder it resolves to leading elsewhere, refuses before any request.
  const { realpath } = await import("node:fs/promises");
  const inFolder = join(await realpath(physical), "opencode", "service-local.json");
  const leaf: HostFiles = { readFile: (p) => readFile(p, "utf8"), realpath: async (p) => resolve(p) === resolve(inFolder) ? join(physical, "other.json") : realpath(p) };
  const before = s.requests.length;
  expect((await createHost({ XDG_STATE_HOME: alias }, { files: leaf }).chain("ses_b", call())).reason).toBe(`the service registration ${viaAlias} is a link to another file`);
  expect(s.requests.length).toBe(before);
  if (process.platform !== "win32") { // a real file link, which Windows grants only with a privilege
    const elsewhere = await register(other, join(await home(), "opencode", "service-local.json")); add(other, "ses_b");
    const linked = await home();
    await mkdir(join(linked, "opencode"), { recursive: true });
    await symlink(elsewhere, join(linked, "opencode", "service-local.json"), "file");
    expect((await createHost({ XDG_STATE_HOME: linked }).chain("ses_b", call())).reason).toBe(`the service registration ${join(linked, "opencode", "service-local.json")} is a link to another file`);
    expect(other.requests).toHaveLength(0);
  }
});

test("the registration file itself binds and is read in its physical folder; a link there refuses, even to a file whose name differs only in letter case", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  const { realpath, lstat } = await import("node:fs/promises");
  const inFolder = join(await realpath(dirname(file)), "service-local.json"), reads: string[] = [];
  // In a case-sensitive folder SERVICE-LOCAL.json is another file, which a link at service-local.json could lead to.
  const recased = join(dirname(inFolder), "SERVICE-LOCAL.json");
  const files = (link: boolean): HostFiles => ({
    readFile: (p) => { reads.push(resolve(p)); return readFile(p, "utf8"); },
    realpath: async (p) => link && resolve(p) === resolve(inFolder) ? recased : realpath(p),
    lstat: async (p) => resolve(p) === resolve(inFolder) ? { isFile: () => !link, isSymbolicLink: () => link } : lstat(p),
  });
  expect((await createHost({ XDG_STATE_HOME: state }, { files: files(false) }).chain("ses_b", call())).complete).toBe(true);
  expect(reads[0]).toBe(resolve(inFolder)); // the file checked in the physical folder, not the selected path read again
  const before = s.requests.length;
  expect((await createHost({ XDG_STATE_HOME: state }, { files: files(true) }).chain("ses_b", call())).reason).toBe(`the service registration ${file} is a link to another file`);
  expect(s.requests.length).toBe(before);
});

test("a regular registration whose real path differs only in letter case is the same file where file names ignore case, and another file where they do not", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  const { realpath } = await import("node:fs/promises");
  const inFolder = join(await realpath(dirname(file)), "service-local.json"), recased = join(dirname(inFolder), "SERVICE-LOCAL.json");
  const files: HostFiles = { readFile: (p) => readFile(p, "utf8"), realpath: async (p) => resolve(p) === resolve(inFolder) ? recased : realpath(p) };
  const r = await createHost({ XDG_STATE_HOME: state }, { files }).chain("ses_b", call());
  // Windows file names ignore case, so the system may report the name in its stored case; elsewhere that name is another file.
  if (process.platform === "win32") expect(r.complete).toBe(true);
  else expect(r.reason).toBe(`the service registration ${file} is a link to another file`);
});

test("a state folder link moved while the registration is checked: the file is checked and read in the folder resolved first, never in the link's later target", async () => {
  const s = serve(), other = serve(), a = await home(), b = await home();
  await register(s, join(a, "opencode", "service-local.json")); add(s, "ses_b");
  await register(other, join(b, "opencode", "service-local.json")); add(other, "ses_b");
  // Never created: these operations stand for a link that leads to A until it is first resolved or examined, then to B.
  // So any read or check through the link after its folder is resolved would reach B.
  const alias = join(await home(), "state-link");
  const { realpath, lstat } = await import("node:fs/promises");
  let target = a;
  const through = (p: string) => { const r = relative(alias, resolve(p)); return r === "" || (!r.startsWith("..") && !isAbsolute(r)) ? join(target, r) : null; };
  const files: HostFiles = {
    readFile: (p) => readFile(through(p) ?? p, "utf8"),
    realpath: async (p) => { const t = through(p), real = await realpath(t ?? p); if (t) target = b; return real; },
    lstat: async (p) => { const t = through(p), info = await lstat(t ?? p); if (t) target = b; return info; },
  };
  const r = await createHost({ XDG_STATE_HOME: alias }, { files }).chain("ses_b", call());
  expect(r.complete).toBe(true);
  expect(other.requests).toHaveLength(0); // B's service, which the moved link leads to, is never contacted
  expect(s.requests.length).toBeGreaterThan(0);
});

test("only a credential-free loopback HTTP endpoint is contacted, and the service must confirm PID and version", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  let fetches = 0; const fetcher = async (u: string, i: RequestInit) => { fetches++; return fetch(u, i); };
  for (const url of ["http://example.com:1/", "https://127.0.0.1:1/", "http://u:p@127.0.0.1:1/", `${s.url}x`, `${s.url}?q=1`, "not a url"]) {
    await register(s, file, { url });
    expect((await createHost({ XDG_STATE_HOME: state }, { fetcher }).chain("ses_b", call())).reason).toBe(`the service registration at ${file} names no loopback HTTP endpoint`);
  }
  expect(fetches).toBe(0);
  // Another PID that the liveness check passes (injected) but the service does not confirm, or another version:
  // exactly one confirming request each, and nothing after it.
  for (const fields of [{ pid: s.pid + 4 }, { version: "other" }]) {
    await register(s, file, fields);
    const before = s.requests.length;
    expect((await createHost({ XDG_STATE_HOME: state }, { dead: () => false }).chain("ses_b", call())).reason).toBe(`the service at ${file} did not confirm its registration`);
    expect(s.requests.length).toBe(before + 1);
  }
  expect(s.requests.every((r) => r.path === "/api/info")).toBe(true);
  await register(s, file, { version: undefined });
  expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).complete).toBe(true); // an undeclared version is not compared
});

test("a service on another loopback address (127.0.0.2) is local and reached with its credentials; a near non-loopback address or a wrong PID is not", async () => {
  const s = serve({ hostname: "127.0.0.2", password: "pw" }), { state, file } = await sourceHome(s); add(s, "ses_b");
  expect(s.url).toStartWith("http://127.0.0.2:");
  const chain = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
  expect(chain.complete).toBe(true);
  expect(s.requests.length).toBeGreaterThan(0); expect(s.requests.every((q) => q.headers.authorization === `Basic ${Buffer.from("opencode:pw").toString("base64")}`)).toBe(true);
  // The same registration shape naming a near address outside 127.0.0.0/8: refused before any request.
  let fetches = 0; const fetcher = async (u: string, i: RequestInit) => { fetches++; return fetch(u, i); };
  const port = new URL(s.url).port;
  for (const url of [`http://128.0.0.2:${port}/`, `http://127.0.0.2.example.com:${port}/`, `http://[::2]:${port}/`]) {
    await register(s, file, { url });
    expect((await createHost({ XDG_STATE_HOME: state }, { fetcher }).chain("ses_b", call())).reason).toBe(`the service registration at ${file} names no loopback HTTP endpoint`);
  }
  expect(fetches).toBe(0);
  // The right address with another PID is another service.
  const before = s.requests.length;
  await register(s, file, { pid: s.pid + 4 });
  expect((await createHost({ XDG_STATE_HOME: state }, { dead: () => false }).chain("ses_b", call())).reason).toBe(`the service at ${file} did not confirm its registration`);
  expect(s.requests.slice(before).map((q) => q.path)).toEqual(["/api/info"]);
});

test("loopback is 127.0.0.0/8, ::1 however written, and localhost, as the URL parser spells them", () => {
  for (const url of ["http://127.0.0.1:1/", "http://127.0.0.2:1/", "http://127.255.255.254:1/", "http://[::1]:1/", "http://[0:0:0:0:0:0:0:1]:1/", "http://localhost:1/", "http://127.1:1/"])
    expect(loopbackHost(new URL(url).hostname)).toBe(true);
  for (const url of ["http://128.0.0.1:1/", "http://126.255.255.255:1/", "http://[::2]:1/", "http://0.0.0.0:1/", "http://127.0.0.1.example.com:1/", "http://localhost.example.com:1/", "http://10.0.0.1:1/"])
    expect(loopbackHost(new URL(url).hostname)).toBe(false);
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
  // The redirect points at a live service that counts what it receives, so following it and failing would show there.
  const target = serve(), location = `${target.url}/api/session/active`;
  for (const answer of [new Response(null, { status: 302, headers: { location } }), new Response("<html>body-text</html>", { headers: { "content-type": "text/html" } })]) {
    s.on = (q) => q.path === "/api/session/active" ? answer.clone() : undefined;
    const r = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
    expect(r.complete).toBe(false);
    for (const leak of ["secret", s.url, "body-text", target.url]) expect(r.reason!).not.toContain(leak);
  }
  expect(s.requests.some((q) => q.path === "/api/session/active")).toBe(true);
  expect(target.requests).toEqual([]); // refused, not followed
  await fetch(location); expect(target.requests.length).toBe(1); // the destination was live: a followed redirect would have reached it
});

test("a proxy set in the environment receives nothing, not even the first request with the password; the service itself still answers", async () => {
  const s = serve({ password: "proxy-test-secret" }), { state } = await sourceHome(s); add(s, "ses_root");
  const proxied: { url: string; authorization: string | null }[] = [];
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { proxied.push({ url: req.url, authorization: req.headers.get("authorization") }); return new Response("proxy", { status: 502 }); } });
  const names = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  try {
    // Agent shells here list loopback in NO_PROXY, which would make Bun connect directly anyway and the check meaningless.
    for (const n of ["NO_PROXY", "no_proxy"]) delete process.env[n];
    process.env.HTTP_PROXY = process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;
    // Calibration: the same client with the direct-connection option removed does go through the proxy.
    const viaEnvironment = async (u: string, i: RequestInit) => { const { proxy: _, ...rest } = i as RequestInit & { proxy?: unknown }; return fetch(u, rest); };
    const armed = await createHost({ XDG_STATE_HOME: state }, { fetcher: viaEnvironment }).chain("ses_root", call());
    expect(armed.complete).toBe(false);
    expect(proxied.length).toBeGreaterThan(0);
    expect(proxied[0]!.authorization).toBe(`Basic ${Buffer.from("opencode:proxy-test-secret").toString("base64")}`);
    const before = proxied.length, served = s.requests.length;
    const chain = await createHost({ XDG_STATE_HOME: state }).chain("ses_root", call());
    const delivered = await createHost({ XDG_STATE_HOME: state }).deliver("ses_root", "one line", "turn", () => {}, call());
    expect(chain.complete).toBe(true); expect(delivered.result).toBe("delivered");
    expect(proxied.length).toBe(before);
    expect(s.requests.length).toBeGreaterThan(served);
  } finally {
    for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
    proxy.stop(true);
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
// Bringing a session back from the archive before a turn pointer
// ---------------------------------------------------------------------------

const ARCHIVED = { time: { created: 1, updated: 2, archived: 3 } };
/** A delivery that asks (or not) for the session to be brought back first; `events` orders outcomes, the ID's preparation and requests. */
async function wakeTo(s: Service, state: string, options: { mode?: "turn" | "store"; ask?: boolean; fetcher?: any; ms?: number } = {}) {
  const prepared: string[] = [], outcomes: unknown[] = [], events: string[] = [];
  const r = await createHost({ XDG_STATE_HOME: state }, options.fetcher ? { fetcher: options.fetcher } : {})
    .deliver("ses_b", "one line", options.mode ?? "turn", (id) => { prepared.push(id); events.push("prepared"); },
      { ...call(options.ms), ...(options.ask === false ? {} : { onUnarchive: (u) => { outcomes.push(u); events.push(`unarchive ${u.result}`); } }) });
  const patches = s.requests.filter((q) => q.method === "PATCH");
  return { r, prepared, outcomes, events, patches };
}

test("unarchive: an archived session gets one PATCH archived:false before its turn pointer is prepared; one that is not archived gets none", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  const w = await wakeTo(s, state);
  expect(w.r).toEqual({ result: "delivered", messageId: w.prepared[0], detail: "synthetic pointer admitted" });
  expect(w.patches).toHaveLength(1); expect(w.patches[0]!.path).toBe("/api/session/ses_b"); expect(w.patches[0]!.body).toEqual({ archived: false });
  expect(w.patches[0]!.headers.authorization).toBeUndefined(); // this service has no password; a password-protected one gets Basic auth (below)
  expect(w.outcomes).toEqual([{ result: "unknown", archived: true, detail: "no answer before the deadline" }, { result: "done", archived: true }]);
  expect(w.events).toEqual(["unarchive unknown", "unarchive done", "prepared"]);
  expect(s.requests.indexOf(w.patches[0]!)).toBeLessThan(s.requests.indexOf(posts(s)[0]!));
  expect((s.sessions.get("ses_b")!.time as any).archived).toBeUndefined(); // the service now holds it unarchived
  expect(posts(s)).toHaveLength(1); expect(posts(s)[0]!.body.resume).toBe(true);
  // Control: the same wake to a session the service reports not archived sends no PATCH and reports nothing.
  for (const fields of [{}, { time: { created: 1, updated: 2 } }, { time: { created: 1, updated: 2, archived: null } }]) {
    const c = serve(), h = await sourceHome(c); add(c, "ses_b", fields);
    const n = await wakeTo(c, h.state);
    expect(n.r.result).toBe("delivered"); expect(n.patches).toHaveLength(0); expect(n.outcomes).toEqual([]); expect(posts(c)).toHaveLength(1);
  }
});

test("unarchive: a password-protected service gets the same Basic auth on the PATCH, and no project-loading header", async () => {
  const s = serve({ password: "pw" }), { state } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  const w = await wakeTo(s, state);
  expect(w.r.result).toBe("delivered");
  expect(w.patches[0]!.headers.authorization).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);
  expect(w.patches[0]!.headers["x-opencode-no-load"]).toBeUndefined(); expect(w.patches[0]!.headers["x-opencode-directory"]).toBeUndefined();
});

test("unarchive: a stored pointer, or a delivery that does not ask, never sends the PATCH, even to an archived session", async () => {
  for (const [label, options] of [["stored pointer", { mode: "store" as const }], ["not asked", { ask: false }]] as const) {
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
    const w = await wakeTo(s, state, options);
    expect(w.r.result, label).toBe("delivered"); expect(w.patches, label).toHaveLength(0); expect(w.outcomes, label).toEqual([]);
    expect((s.sessions.get("ses_b")!.time as any).archived, label).toBe(3);
  }
});

test("unarchive: an archive value that is not a time is unknown, so the PATCH is sent and the outcome says the state was unknown", async () => {
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b", { time: { created: 1, updated: 2, archived: "yes" } });
  const w = await wakeTo(s, state);
  expect(w.r.result).toBe("delivered"); expect(w.patches).toHaveLength(1); expect(w.outcomes.at(-1)).toEqual({ result: "done", archived: null });
});

test("unarchive: an error answer is failed and an unanswered request unknown; the pointer is still sent once, and the PATCH is never repeated", async () => {
  const failing = serve(), f = await sourceHome(failing); add(failing, "ses_b", ARCHIVED);
  failing.on = (q) => q.method === "PATCH" ? json({}, 500) : undefined;
  const w = await wakeTo(failing, f.state);
  expect(w.r.result).toBe("delivered"); expect(w.patches).toHaveLength(1); expect(posts(failing)).toHaveLength(1);
  expect(w.outcomes.at(-1)).toEqual({ result: "failed", archived: true, detail: "service HTTP 500 (PATCH /api/session/ses_b)" });
  const lost = serve(), l = await sourceHome(lost); add(lost, "ses_b", ARCHIVED);
  const fetcher = async (u: string, i: RequestInit) => { const answer = await fetch(u, i); if (i.method === "PATCH") throw new Error("connection reset"); return answer; };
  const u = await wakeTo(lost, l.state, { fetcher });
  expect(u.r.result).toBe("delivered"); expect(u.patches).toHaveLength(1); expect(posts(lost)).toHaveLength(1);
  expect(u.outcomes.at(-1)).toEqual({ result: "unknown", archived: true, detail: "no answer from the service (PATCH /api/session/ses_b)" });
  // Neither the secret nor the URL is echoed in an outcome.
  for (const o of [...w.outcomes, ...u.outcomes]) for (const leak of [failing.url, lost.url]) expect(JSON.stringify(o)).not.toContain(leak);
});

test("unarchive: a service change while the session is read refuses before the PATCH; the same change after it is a control that does PATCH", async () => {
  // The registration changes while the target session is read: the check before the PATCH sees it, so nothing is changed.
  const s = serve(), h = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  s.on = async (q) => { if (q.method === "GET" && q.path === "/api/session/ses_b") await register(s, h.file, { id: "srv_2" }); };
  const w = await wakeTo(s, h.state);
  expect(w.r).toEqual({ result: "refused", detail: "service changed; nothing was sent" });
  expect(w.patches).toHaveLength(0); expect(posts(s)).toHaveLength(0); expect(w.outcomes).toEqual([]); expect(w.prepared).toEqual([]);
  expect((s.sessions.get("ses_b")!.time as any).archived).toBe(3); // the service still holds it archived
  // Control: the PID the service confirms changes instead, also during the session read (endpoint and password the same).
  const p = serve(), g = await sourceHome(p); add(p, "ses_b", ARCHIVED);
  p.on = (q) => { if (q.method === "GET" && q.path === "/api/session/ses_b") p.pid = 5151; };
  const v = await wakeTo(p, g.state);
  expect(v.r.result).toBe("refused"); expect(v.patches).toHaveLength(0); expect(posts(p)).toHaveLength(0);
  // Control: no change at all, the same arrangement PATCHes and delivers.
  const c = serve(), k = await sourceHome(c); add(c, "ses_b", ARCHIVED);
  c.on = (q) => { if (q.method === "GET" && q.path === "/api/session/ses_b") return undefined; };
  const n = await wakeTo(c, k.state);
  expect(n.r.result).toBe("delivered"); expect(n.patches).toHaveLength(1);
});

test("unarchive: refusals before it send no PATCH; a service change detected after it refuses the pointer and keeps the outcome", async () => {
  const s = serve(), { state } = await sourceHome(s);
  for (const [label, fields, reason] of [["parented turn", { ...ARCHIVED, parentID: "ses_p" }, "a subagent can receive only a stored pointer"],
    ["staged undo", { ...ARCHIVED, revert: { messageID: "msg_x" } }, "session ses_b has a staged undo"]] as const) {
    add(s, "ses_b", fields);
    const w = await wakeTo(s, state);
    expect(w.r.result, label).toBe("refused"); expect(w.r.detail, label).toStartWith(reason); expect(w.patches, label).toHaveLength(0); expect(w.outcomes, label).toEqual([]);
  }
  const t = serve(), h = await sourceHome(t); add(t, "ses_b", ARCHIVED);
  t.on = async (q) => { if (q.method === "PATCH") await register(t, h.file, { id: "srv_2" }); };
  const w = await wakeTo(t, h.state);
  expect(w.r).toEqual({ result: "refused", detail: "service changed after the unarchive request; the pointer was not sent" }); expect(w.prepared).toEqual([]); expect(posts(t)).toHaveLength(0);
  expect(w.patches).toHaveLength(1); expect(w.outcomes.at(-1)).toEqual({ result: "done", archived: true });
});

// ---------------------------------------------------------------------------
// Message IDs, and what the plugin may import
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Review round: witness shapes (M1), idle and activity evidence (M2), late results (M3), sampled checks (S1)
// ---------------------------------------------------------------------------

test("M1: a wrong-session, repeated or truncated witness never confirms admission; a valid exact row after a bad inbox still does", async () => {
  const cases: [string, (s: Service) => void, "delivered" | "unknown"][] = [
    ["pending row for another session", (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [pendingRow(q.body.id, "ses_other")]); }; }, "unknown"],
    ["same ID twice in the inbox", (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [pendingRow(q.body.id, "ses_b"), pendingRow(q.body.id, "ses_b")]); }; }, "unknown"],
    ["pending row without a payload", (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [{ id: q.body.id, sessionID: "ses_b", type: "synthetic", delivery: "steer", time: { created: 1 } }]); }; }, "unknown"],
    ["truncated exact row", (s) => { s.admit = "none"; s.failing.add("/api/session/ses_b/inbox"); s.on = (q) => { if (q.method === "POST") s.rows.set("ses_b", [{ id: q.body.id, type: "synthetic" }]); }; }, "unknown"],
    ["exact row with an unrepresentable time", (s) => { s.admit = "none"; s.failing.add("/api/session/ses_b/inbox"); s.on = (q) => { if (q.method === "POST") s.rows.set("ses_b", [{ id: q.body.id, type: "synthetic", text: "x", time: { created: 1e20 } }]); }; }, "unknown"],
    // Enum fields are exact strings: a coerced array or number, or an unknown string, is malformed, not a witness.
    ...([["steer"], 0, "later"] as unknown[]).map((delivery): [string, (s: Service) => void, "unknown"] => [`pending delivery ${JSON.stringify(delivery)}`,
      (s) => { s.admit = "none"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [pendingRow(q.body.id, "ses_b", { delivery })]); }; }, "unknown"]),
    ["exact row whose type is an array", (s) => { s.admit = "none"; s.failing.add("/api/session/ses_b/inbox"); s.on = (q) => { if (q.method === "POST") s.rows.set("ses_b", [{ id: q.body.id, type: ["synthetic"], text: "x", time: { created: 1 } }]); }; }, "unknown"],
    ["bad inbox, valid exact row", (s) => { s.admit = "history"; s.on = (q) => { if (q.method === "POST") s.inbox.set("ses_b", [pendingRow("msg_other", "ses_other")]); }; }, "delivered"],
    ["promoted: inbox empty, valid exact row", (s) => { s.admit = "history"; }, "delivered"],
  ];
  for (const [label, arrange, result] of cases) {
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b"); arrange(s);
    const { r, prepared } = await deliverTo(s, state);
    expect(r.result, label).toBe(result); expect(r.messageId, label).toBe(prepared[0]);
    expect(posts(s), label).toHaveLength(1);
  }
});

test("M2: a malformed idle row, wrong-type page, bad cursor or malformed activity is incomplete, never idle evidence", async () => {
  const cases: [string, (s: Service) => void][] = [
    ["idle row without an outcome", (s) => s.rows.set("ses_b", [{ id: "msg_i", type: "idle", time: { created: 1000 } }])],
    ...([["succeeded"], 1, "paused"] as unknown[]).map((outcome): [string, (s: Service) => void] => [`idle outcome ${JSON.stringify(outcome)}`,
      (s) => s.rows.set("ses_b", [{ id: "msg_i", type: "idle", outcome, time: { created: 1000 } }])]),
    ["running tool status as an array", (s) => { s.active = new Set(["ses_b"]); s.rows.set("ses_b", [{ id: "msg_a", type: "assistant", agent: "x", time: { created: 1 },
      content: [{ type: "tool", id: "t", name: "bash", time: { created: 1, ran: 2 }, state: { status: ["running"], input: {}, metadata: {} } }] }]); }],
    ["idle row with an unrepresentable time", (s) => s.rows.set("ses_b", [{ id: "msg_i", type: "idle", outcome: "succeeded", time: { created: 1e20 } }])],
    ["a filtered page answering another type", (s) => { s.on = (q) => q.search.includes("type=idle") ? json({ data: [{ id: "msg_u", type: "user", text: "x", time: { created: 1 } }], cursor: { previous: "p", next: "n" } }) : undefined; }],
    ["a nonempty page without cursors", (s) => { s.on = (q) => q.search.includes("type=idle") ? json({ data: [idleRow("msg_i", 1000)], cursor: { previous: null, next: null } }) : undefined; }],
    ["running tool part without a name", (s) => { s.active = new Set(["ses_b"]); s.rows.set("ses_b", [{ id: "msg_a", type: "assistant", agent: "x", time: { created: 1 },
      content: [{ type: "tool", id: "t", time: { created: 1, ran: 2 }, state: { status: "running", input: {}, metadata: {} } }] }]); }],
  ];
  for (const [label, arrange] of cases) {
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b"); arrange(s);
    const r = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
    expect(r.complete, label).toBe(false); expect(r.sessions, label).toEqual([]);
  }
  // Controls: a valid idle row is evidence, and an empty page is absence, not failure.
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b"); s.rows.set("ses_b", [idleRow("msg_i", 1000)]);
  expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).sessions[0]!.idleSince).toBe(1000);
  s.rows.clear();
  const empty = await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call());
  expect(empty.complete).toBe(true); expect(empty.sessions[0]!.idleSince).toBeNull();
});

/** Moves `Date.now` forward on demand, so a deadline passes at an exact point. */
function clock() {
  const real = Date.now.bind(Date); let skew = 0;
  const spy = spyOn(Date, "now").mockImplementation(() => real() + skew);
  return { jump: () => { skew += 60_000; }, restore: () => spy.mockRestore() };
}
function readsThen(n: number, act: () => void): HostFiles {
  let reads = 0;
  return { readFile: async (p) => { const text = await readFile(p, "utf8"); if (++reads === n) act(); return text; },
    realpath: async (p) => (await import("node:fs/promises")).realpath(p) };
}

test("M3: a deadline that passes during the final check or a late answer gives no positive result", async () => {
  const c = clock();
  try {
    // Delivery: bind, pre-dispatch, after-dispatch and final registration reads; the deadline passes in the fourth.
    const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
    const prepared: string[] = [];
    const late = await createHost({ XDG_STATE_HOME: state }, { files: readsThen(4, c.jump) })
      .deliver("ses_b", "one line", "turn", (id) => prepared.push(id), call());
    expect(late.result).toBe("unknown"); expect(late.messageId).toBe(prepared[0]); expect(posts(s)).toHaveLength(1);
    // A pending witness whose answer arrives after the deadline.
    const t = serve(), h = await sourceHome(t); add(t, "ses_b");
    const fetcher = async (u: string, i: RequestInit) => { const answer = await fetch(u, i); if (u.includes("/inbox")) c.jump(); return answer; };
    const slow = await createHost({ XDG_STATE_HOME: h.state }, { fetcher }).deliver("ses_b", "one line", "turn", () => {}, call());
    expect(slow.result).toBe("unknown"); expect(posts(t)).toHaveLength(1);
    // A chain: bind and final registration reads; the deadline passes in the second.
    const u = serve(), g = await sourceHome(u); add(u, "ses_b");
    const chain = await createHost({ XDG_STATE_HOME: g.state }, { files: readsThen(2, c.jump) }).chain("ses_b", call());
    expect(chain.complete).toBe(false); expect(chain.reason).toBe("deadline exceeded");
  } finally { c.restore(); }
  // Control: the same schedules without the jump are positive.
  const s = serve(), { state } = await sourceHome(s); add(s, "ses_b");
  expect((await createHost({ XDG_STATE_HOME: state }, { files: readsThen(4, () => {}) }).deliver("ses_b", "one line", "turn", () => {}, call())).result).toBe("delivered");
  expect((await createHost({ XDG_STATE_HOME: state }, { files: readsThen(2, () => {}) }).chain("ses_b", call())).complete).toBe(true);
});

test("S1: a replacement between the inbox and exact reads discards the exact proof; nothing is confirmed after detection", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b"); s.admit = "history"; s.failing.add("/api/session/ses_b/inbox");
  s.on = async (q) => { if (q.path.includes("/message/msg_")) await register(s, file, { id: "srv_2" }); };
  const { r } = await deliverTo(s, state);
  expect(r.result).toBe("unknown"); expect(r.detail).toContain("the service changed after the pointer was sent"); expect(posts(s)).toHaveLength(1);
});

test("message IDs keep the historical bridge's vectors and default sources", () => {
  // Synthetic vectors: each ID is generateMessageId's output for the fixed times below and the fixed bytes `random` returns.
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
