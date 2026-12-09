// Which registration the CLI's service client binds when one state folder holds two build channels' files side by
// side: a source run's `service-local.json` and a compiled ACF build's `service-acf.json`, each naming its own service.
// An agent shell is told its own service's file (OPENCODE_SERVICE_FILE) and binds that file alone; a shell that is not
// told refuses rather than guess; a caller without a PID keeps the source-run rule (6.7.0), so the other channel's
// service is reached only through the file it is given.
import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHost, type HostFiles } from "../../src/core/host.js";
import { add, register, serve, type Service, stopServices, tempHome } from "../helpers/fake-service.js";

// 1111 and 2222 stand for running services: without this, the host's liveness check (6.7.0) would find them gone and
// refuse before any of the channel rules these tests are about.
const ALIVE = { dead: () => false };

afterEach(stopServices);
const call = (ms = 10_000) => ({ signal: new AbortController().signal, deadline: Date.now() + ms });
function counting(): { files: HostFiles; read: string[] } {
  const read: string[] = [];
  return { read, files: {
    readFile: async (p) => { read.push(p); return readFile(p, "utf8"); },
    realpath: async (p) => { read.push(p); const { realpath } = await import("node:fs/promises"); return realpath(p); },
  } };
}
/** A state folder with both channels' registrations, each naming its own running service. */
async function twoChannels(): Promise<{ state: string; local: string; acf: string; sLocal: Service; sAcf: Service }> {
  const sLocal = serve({ pid: 1111 }), sAcf = serve({ pid: 2222 }), state = join(await tempHome(), "state");
  const local = await register(sLocal, join(state, "opencode", "service-local.json"), { id: "native_local" });
  const acf = await register(sAcf, join(state, "opencode", "service-acf.json"), { id: "native_acf" });
  add(sLocal, "ses_b"); add(sAcf, "ses_b");
  return { state, local, acf, sLocal, sAcf };
}

test("an agent shell of the compiled build reaches its own service through service-acf.json; the source run's service gets no request", async () => {
  const x = await twoChannels();
  const chain = await createHost({ XDG_STATE_HOME: x.state, ISC_HOST_PID: String(x.sAcf.pid), OPENCODE_SERVICE_FILE: x.acf }, ALIVE).chain("ses_b", call());
  expect(chain.complete).toBe(true);
  expect(x.sAcf.requests.length).toBeGreaterThan(0);
  expect(x.sLocal.requests).toHaveLength(0);
});

test("an agent shell of the source run reaches its own service through service-local.json; the compiled build's service gets no request", async () => {
  const x = await twoChannels();
  const chain = await createHost({ XDG_STATE_HOME: x.state, ISC_HOST_PID: String(x.sLocal.pid), OPENCODE_SERVICE_FILE: x.local }, ALIVE).chain("ses_b", call());
  expect(chain.complete).toBe(true);
  expect(x.sLocal.requests.length).toBeGreaterThan(0);
  expect(x.sAcf.requests).toHaveLength(0);
});

test("an agent shell whose service did not say where it registers refuses before any read, though a source-run file sits in its state folder", async () => {
  const x = await twoChannels(), c = counting();
  const chain = await createHost({ XDG_STATE_HOME: x.state, ISC_HOST_PID: String(x.sAcf.pid) }, { files: c.files, ...ALIVE }).chain("ses_b", call());
  expect(chain.complete).toBe(false);
  expect(chain.reason).toBe("this shell's service did not say where it registers");
  expect(c.read).toHaveLength(0);
  expect([x.sLocal.requests.length, x.sAcf.requests.length]).toEqual([0, 0]);
});

test("an agent shell told the other channel's file refuses on the PID: neither service gets a request", async () => {
  const x = await twoChannels();
  const chain = await createHost({ XDG_STATE_HOME: x.state, ISC_HOST_PID: String(x.sAcf.pid), OPENCODE_SERVICE_FILE: x.local }, ALIVE).chain("ses_b", call());
  expect(chain.complete).toBe(false);
  expect(chain.reason).toContain("is not this shell's service (PID 2222)");
  expect([x.sLocal.requests.length, x.sAcf.requests.length]).toEqual([0, 0]);
});

test("a caller without a PID keeps the source-run rule: service-local.json is used, an inherited service-acf.json is ignored", async () => {
  const x = await twoChannels();
  const chain = await createHost({ XDG_STATE_HOME: x.state, OPENCODE_SERVICE_FILE: x.acf }, ALIVE).chain("ses_b", call());
  expect(chain.complete).toBe(true);
  expect(x.sLocal.requests.length).toBeGreaterThan(0);
  expect(x.sAcf.requests).toHaveLength(0);
});

test("a wake from the compiled build's agent shell posts its pointer to that service only", async () => {
  const x = await twoChannels();
  const host = createHost({ XDG_STATE_HOME: x.state, ISC_HOST_PID: String(x.sAcf.pid), OPENCODE_SERVICE_FILE: x.acf }, ALIVE);
  const result = await host.deliver("ses_b", "ISC test pointer", "store", () => {}, call());
  expect(result.result).not.toBe("refused");
  expect(x.sAcf.requests.some((r) => r.method === "POST" && r.path === "/api/session/ses_b/synthetic")).toBe(true);
  expect(x.sLocal.requests).toHaveLength(0);
});
