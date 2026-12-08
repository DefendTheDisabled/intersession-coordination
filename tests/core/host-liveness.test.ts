/**
 * ISC's built-in client sends nothing, the service password included, to a registration whose process the OS reports
 * gone (`src/core/host.ts`, `isPositivelyDead`): a stopped service can leave its registration behind, and its loopback
 * port can then belong to another program. Each case sits beside the control in which the same process is running.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createHost } from "../../src/core/host.js";
import { isPositivelyDead } from "../../src/core/store.js";
import { add, register, serve, type Service, sourceHome, stopServices, tempHome as home } from "../helpers/fake-service.js";

afterEach(stopServices);
const call = (ms = 10_000) => ({ signal: new AbortController().signal, deadline: Date.now() + ms });
const basic = (pw: string) => `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
const gone = (file: string, pid: number) => `the service registered at ${file} is not running (PID ${pid}); ISC never starts a service`;
const ARCHIVED = { time: { created: 1, updated: 2, archived: 3 } };
/** The PID of a process that has just exited: the OS reports it gone, not merely unknown. */
async function exitedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  await child.exited;
  return child.pid;
}

test("a terminal's registration whose process is gone gets no request, not even /api/info; the same registration running gets /api/info with its password", async () => {
  const s = serve({ password: "pw" }), { state, file } = await sourceHome(s); add(s, "ses_b");
  const asked: number[] = [];
  const dead = (pid: number) => { asked.push(pid); return true; };
  expect(await createHost({ XDG_STATE_HOME: state }, { dead }).chain("ses_b", call())).toEqual({ complete: false, reason: gone(file, s.pid), sessions: [] });
  expect(await createHost({ XDG_STATE_HOME: state }, { dead }).work("ses_b", call())).toEqual({ result: "unknown", reason: gone(file, s.pid) });
  expect(await createHost({ XDG_STATE_HOME: state }, { dead }).deliver("ses_b", "one line", "turn", () => {}, call())).toEqual({ result: "refused", detail: gone(file, s.pid) });
  expect(asked).toEqual([s.pid, s.pid, s.pid]);
  // A cleared ISC_HOST_PID counts as absent: it is the registration's PID that is checked, never the shell's value.
  expect((await createHost({ XDG_STATE_HOME: state, ISC_HOST_PID: "" }, { dead: (pid) => pid === s.pid }).chain("ses_b", call())).reason).toBe(gone(file, s.pid));
  expect(s.requests).toHaveLength(0);
  // Control: the same registration, its process running.
  const chain = await createHost({ XDG_STATE_HOME: state }, { dead: () => false }).chain("ses_b", call());
  expect(chain.complete).toBe(true);
  expect(s.requests[0]).toMatchObject({ method: "GET", path: "/api/info" });
  expect(s.requests[0]!.headers.authorization).toBe(basic("pw"));
});

test("an agent shell's registration (ISC_HOST_PID matching the file) whose process is gone gets no request; running, it is reached", async () => {
  const s = serve({ password: "pw" }), file = await register(s, join(await home(), "state", "opencode", "service-local.json")); add(s, "ses_b");
  const env = { ISC_HOST_PID: String(s.pid), OPENCODE_SERVICE_FILE: file };
  const r = await createHost(env, { dead: (pid) => pid === s.pid }).chain("ses_b", call());
  expect(r).toEqual({ complete: false, reason: gone(file, s.pid), sessions: [] });
  expect(s.requests).toHaveLength(0);
  expect((await createHost(env, { dead: () => false }).chain("ses_b", call())).complete).toBe(true);
  expect(s.requests[0]!.headers.authorization).toBe(basic("pw"));
});

test("the OS's own answer: a process that has exited is refused with no request; this running test process is reached", async () => {
  const pid = await exitedPid();
  expect(isPositivelyDead(pid)).toBe(true);
  const s = serve({ pid, password: "pw" }), { state, file } = await sourceHome(s); add(s, "ses_b");
  expect((await createHost({ XDG_STATE_HOME: state }).chain("ses_b", call())).reason).toBe(gone(file, pid));
  expect(s.requests).toHaveLength(0);
  const live = serve({ password: "pw" }), home2 = await sourceHome(live); add(live, "ses_b");
  expect(live.pid).toBe(process.pid);
  expect((await createHost({ XDG_STATE_HOME: home2.state }).chain("ses_b", call())).complete).toBe(true);
  expect(live.requests[0]!.headers.authorization).toBe(basic("pw"));
});

/** A delivery whose service process is reported gone from the moment `when` matches a request it has received. */
async function dyingDelivery(s: Service, state: string, when: (method: string, path: string) => boolean) {
  let stopped = false, at = -1;
  const seen = s.on;
  s.on = (q) => { if (!stopped && when(q.method, q.path)) { stopped = true; at = s.requests.length; } return seen?.(q); };
  const outcomes: unknown[] = [], prepared: string[] = [];
  const r = await createHost({ XDG_STATE_HOME: state }, { dead: () => stopped })
    .deliver("ses_b", "one line", "turn", (id) => prepared.push(id), { ...call(), onUnarchive: (u) => { outcomes.push(u); } });
  // `after`: every request the service received once its process was reported gone, /api/info and its password included.
  return { r, outcomes, prepared, patches: s.requests.filter((q) => q.method === "PATCH"), posts: s.requests.filter((q) => q.method === "POST"), after: at < 0 ? [] : s.requests.slice(at) };
}

test("a service that stops after binding and before the unarchive request gets neither the PATCH nor the pointer", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  const d = await dyingDelivery(s, state, (m, p) => m === "GET" && p === "/api/session/ses_b");
  expect(d.r).toEqual({ result: "refused", detail: `${gone(file, s.pid)}; nothing was sent` });
  expect(d.patches).toHaveLength(0); expect(d.posts).toHaveLength(0); expect(d.prepared).toHaveLength(0); expect(d.outcomes).toHaveLength(0); expect(d.after).toHaveLength(0);
  // Control: running throughout, the same delivery sends one PATCH and one POST.
  const t = serve(), h = await sourceHome(t); add(t, "ses_b", ARCHIVED);
  const ok = await dyingDelivery(t, h.state, () => false);
  expect(ok.r).toMatchObject({ result: "delivered" }); expect(ok.patches).toHaveLength(1); expect(ok.posts).toHaveLength(1);
});

test("a service that stops after the unarchive request gets no pointer, and the refusal says the pointer was not sent", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  const d = await dyingDelivery(s, state, (m) => m === "PATCH");
  expect(d.r).toEqual({ result: "refused", detail: `${gone(file, s.pid)}; the pointer was not sent` });
  expect(d.patches).toHaveLength(1); expect(d.posts).toHaveLength(0); expect(d.prepared).toHaveLength(0); expect(d.after).toHaveLength(0);
  expect(d.outcomes).toEqual([{ result: "unknown", archived: true, detail: "no answer before the deadline" }, { result: "done", archived: true }]);
});

/** Stops at the k-th /api/info: the confirming request itself is answered, and the process is gone only afterwards. */
const infoAt = (k: number) => { let n = 0; return (m: string, p: string) => m === "GET" && p === "/api/info" && ++n === k; };

test("confirmation answered, then the process gone: no PATCH, no pointer ID, no POST (the check after the confirming request)", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b", ARCHIVED);
  // /api/info 1 binds; 2 confirms before the PATCH.
  const d = await dyingDelivery(s, state, infoAt(2));
  expect(d.r).toEqual({ result: "refused", detail: `${gone(file, s.pid)}; nothing was sent` });
  expect(d.patches).toHaveLength(0); expect(d.posts).toHaveLength(0); expect(d.prepared).toHaveLength(0); expect(d.outcomes).toHaveLength(0); expect(d.after).toHaveLength(0);
  // After the PATCH: /api/info 3 confirms before the pointer, and the process is gone once it has answered.
  const t = serve(), h = await sourceHome(t); add(t, "ses_b", ARCHIVED);
  const e = await dyingDelivery(t, h.state, infoAt(3));
  expect(e.r).toEqual({ result: "refused", detail: `${gone(h.file, t.pid)}; the pointer was not sent` });
  expect(e.patches).toHaveLength(1); expect(e.posts).toHaveLength(0); expect(e.prepared).toHaveLength(0); expect(e.after).toHaveLength(0);
  // A session that is not archived: /api/info 2 confirms before the pointer.
  const u = serve(), k = await sourceHome(u); add(u, "ses_b");
  const f = await dyingDelivery(u, k.state, infoAt(2));
  expect(f.r).toEqual({ result: "refused", detail: `${gone(k.file, u.pid)}; nothing was sent` });
  expect(f.posts).toHaveLength(0); expect(f.prepared).toHaveLength(0); expect(f.after).toHaveLength(0);
});

test("the process gone while the registration file is re-read: the confirming request, which carries the password, is not sent", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  // The check's calls: 1 at bind; then, before the pointer, 2 before the file is re-read, 3 before the confirming request.
  let calls = 0;
  const r = await createHost({ XDG_STATE_HOME: state }, { dead: () => ++calls >= 3 }).deliver("ses_b", "one line", "turn", () => {}, call());
  expect(r).toEqual({ result: "refused", detail: `${gone(file, s.pid)}; nothing was sent` });
  expect(s.requests.map((q) => `${q.method} ${q.path}`)).toEqual(["GET /api/info", "GET /api/session/ses_b"]);
});

test("only the OS's 'no such process' counts as gone: a process it may not signal, or an undetermined answer, counts as running", () => {
  const answer = (code: string | null) => { const kill = spyOn(process, "kill").mockImplementation((() => { if (code) throw Object.assign(new Error(code), { code }); return true; }) as never);
    try { return isPositivelyDead(123456); } finally { kill.mockRestore(); } };
  expect(answer("ESRCH")).toBe(true);
  expect(answer("EPERM")).toBe(false);
  expect(answer("EINVAL")).toBe(false);
  expect(answer(null)).toBe(false);
});

test("a pointer to a session that is not archived: a service gone before the pointer gets no POST", async () => {
  const s = serve(), { state, file } = await sourceHome(s); add(s, "ses_b");
  const d = await dyingDelivery(s, state, (m, p) => m === "GET" && p === "/api/session/ses_b");
  expect(d.r).toEqual({ result: "refused", detail: `${gone(file, s.pid)}; nothing was sent` });
  expect(d.posts).toHaveLength(0); expect(d.patches).toHaveLength(0); expect(d.after).toHaveLength(0);
});
