/**
 * CP-int-001 T15 - ISC notice delivery against a REAL OpenCode host build, provider-free.
 *
 * Starts `opencode serve` from a host checkout with fully temporary HOME/XDG roots, a local
 * fake OpenAI-compatible model server that records every request body, and a temporary ISC
 * root. Only the ISC plugin under test is configured (no SAMS/ICM). A peer posts through the
 * ISC CLI; the OpenCode session is a participant; prompts drive model calls.
 *
 * Scenarios (expected results are fixed here, before any run):
 *   refuse        converted ISC, model notices.requestOnly "refuse": notice stored during
 *                 request k, absent from k, present at k+1 wrapped as <notice producer="isc">;
 *                 restart with unchanged unread set stores no second record; a new peer
 *                 message stores a second key (control: the writer still works after restart);
 *                 /undo past that notice + a new prompt stores it again (new record id).
 *   undo-control  as refuse, but ISC's message.removed handler is disabled: the re-store after
 *                 /undo must NOT happen (confusable negative for the undo check).
 *                 Storing never consumes: the job log gains no read or dismiss event.
 *   allow         converted ISC, requestOnly "allow" (or "none": an older host's `{}`): today's
 *                 request-only tail on every call; no stored record; the plugin appends nothing
 *                 to the job log. Control: an agent CLI read appends one receipt, after which
 *                 no notice is sent.
 *   preconv       pre-conversion ISC (v0.5) under "refuse": its pushed notice never reaches the
 *                 provider and the host logs the undone addition (H8); no stored record.
 *   addressed     CP-int-005: addressed unread is first, ->you and other addressees render;
 *                 tested under request-only and stored delivery without consuming anything.
 *   released      CP-int-005: an externally released started claim in a closed queue job
 *                 still reaches its holder's actual history/request.
 *   invalid-config D-5: terminal PID blanking survives invalid ISC configuration.
 *
 * Usage: bun run t15-host.ts --host <opencode/packages/opencode> --isc <plugin-entry.ts>
 *          --cli <isc/src/cli/isc.ts> --scenario <name> --requestOnly allow|refuse|none --out <dir>
 *          [--owner-session <id> --workspace-manifest <owned ISC envelope manifest>]
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { encodedEnvProbe, envProbeSource } from "../helpers/t15-env-probe.js";
import { hostEnv as scratchEnv, hostScratch } from "../helpers/host-scratch.js";
import { nowTs } from "../../src/core/model.js";

type Mode = "allow" | "refuse" | "none";
const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string): string => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]!;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
};
const HOST = arg("host");
const ISC = arg("isc");
const CLI = arg("cli");
const SCENARIO = arg("scenario");
const MODE = arg("requestOnly") as Mode;
const OUT = arg("out");

// ---------- temporary roots ----------
const roots = hostScratch(OUT, arg("owner-session", "manual T15 run"), `T15 ${SCENARIO}/${MODE}; host ${HOST}; ISC ${ISC}; CLI ${CLI}`);
const { home, xdg, project, iscRoot } = roots;
writeFileSync(join(xdg.config, "opencode", "isc.jsonc"), JSON.stringify({ root: iscRoot,
  ...(SCENARIO === "invalid-config" ? { notice: { maxItems: "invalid" } } : {}) }, null, 2));
// OpenCode installs @opencode-ai/plugin into each config directory before loading plugins
// (config.ts Npm.install). A present node_modules plus a lock that already lists it skips
// that network install; the ISC entry imports the package for types only.
mkdirSync(join(xdg.config, "opencode", "node_modules"), { recursive: true });
writeFileSync(
  join(xdg.config, "opencode", "package-lock.json"),
  JSON.stringify({ packages: { "": { dependencies: { "@opencode-ai/plugin": "*" } } } }),
);
const logFile = join(OUT, "host-stderr.log");
writeFileSync(logFile, "");

const checks: { name: string; pass: boolean; detail: string }[] = [];
const check = (name: string, pass: boolean, detail: unknown): void => {
  checks.push({ name, pass, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};

const clean = (extra: Record<string, string>): Record<string, string> => scratchEnv(roots, extra);

const run = (cmd: string[], cwd: string, env: Record<string, string>): string => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const out = `${r.stdout.toString()}${r.stderr.toString()}`;
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}: ${out}`);
  return out;
};

// Project directory is a Git repository so snapshot/undo behave as in a live session.
const gitEnv = clean({ HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
run(["git", "init", "-q"], project, gitEnv);
writeFileSync(join(project, "README.md"), "T15\n");
writeFileSync(join(project, ".gitattributes"), "* -text\n");
run(["git", "add", "README.md", ".gitattributes"], project, gitEnv);
run(["git", "-c", "user.email=t15@example.invalid", "-c", "user.name=T15", "commit", "-q", "-m", "init"], project, gitEnv);

// ---------- fake OpenAI-compatible model server ----------
type Req = { title: boolean; messages: { role: string; text: string }[] };
const requests: Req[] = [];
const flatten = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "")).join("\n");
  return "";
};
const llm = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const raw = JSON.stringify(body);
    const title = raw.includes("Generate a title for this conversation") || raw.includes("You are a title generator");
    const messages = Array.isArray(body.messages)
      ? (body.messages as { role?: string; content?: unknown }[]).map((m) => ({ role: String(m.role), text: flatten(m.content) }))
      : [];
    requests.push({ title, messages });
    const text = title ? "T15 title" : "ok";
    const model = typeof body.model === "string" ? body.model : "test-model";
    const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
    if (body.stream !== true) {
      return Response.json({
        id: "chatcmpl-t15", object: "chat.completion", created: 0, model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage,
      });
    }
    const base = { id: "chatcmpl-t15", object: "chat.completion.chunk", created: 0, model };
    const line = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
    const sse =
      line({ ...base, choices: [{ index: 0, delta: { role: "assistant" } }] }) +
      line({ ...base, choices: [{ index: 0, delta: { content: text } }] }) +
      line({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) +
      "data: [DONE]\n\n";
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  },
});
const llmUrl = `http://127.0.0.1:${llm.port}/v1`;

// ---------- OpenCode host ----------
const model: Record<string, unknown> = {
  id: "test-model", name: "Test Model", attachment: false, reasoning: false, temperature: false, tool_call: true,
  release_date: "2025-01-01", limit: { context: 100_000, output: 10_000 }, cost: { input: 0, output: 0 }, options: {},
};
if (MODE !== "none") model.notices = { requestOnly: MODE };
const config = {
  formatter: false,
  lsp: false,
  autoupdate: false,
  model: "test/test-model",
  plugin: [pathToFileURL(ISC).href],
  provider: {
    test: {
      name: "Test", id: "test", env: [], npm: "@ai-sdk/openai-compatible",
      models: { "test-model": model }, options: { apiKey: "test-key", baseURL: llmUrl },
    },
  },
};
const hostEnv = clean({
  OPENCODE_TEST_HOME: home,
  HOME: home,
  XDG_CONFIG_HOME: xdg.config,
  XDG_DATA_HOME: xdg.data,
  XDG_STATE_HOME: xdg.state,
  XDG_CACHE_HOME: xdg.cache,
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_AUTOCOMPACT: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_AUTH_CONTENT: "{}",
});

const freePort = (): number => {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port;
  s.stop(true);
  return p as number;
};

type Host = { url: string; proc: ReturnType<typeof Bun.spawn>; generation: number };
let generation = 0;
const manifestFile = arg("workspace-manifest", "");
const bindWorkspace = (status: "live" | "paused", port: number) => {
  if (!manifestFile) return;
  const m = JSON.parse(readFileSync(manifestFile, "utf8"));
  if (m.owner_session !== roots.marker.owner_session || resolve(m.worktree, "src", "plugin-entry.ts") !== resolve(ISC)
    || resolve(m.worktree, "src", "cli", "isc.ts") !== resolve(CLI))
    throw new Error("workspace manifest does not belong to this owner/ISC entry and CLI");
  m.status = status; m.updated_at = nowTs();
  m.runtime = { launcher: import.meta.path, profile: `T15 ${SCENARIO}/${MODE}`, project_dir: project,
    xdg: { config: xdg.config, data: xdg.data, state: xdg.state, cache: xdg.cache },
    databases: [hostEnv.OPENCODE_DB], state_paths: [iscRoot, roots.out], ports: [port, llm.port],
    process_owner: { mode: "synchronous", supervisor: `${roots.marker.owner_session}; T15 runner ${process.pid}`, pid: null, pid_file: null, started_at: roots.marker.created_at } };
  writeFileSync(manifestFile, JSON.stringify(m, null, 2));
};
async function startHost(): Promise<Host> {
  generation += 1;
  const gen = generation;
  const port = freePort();
  bindWorkspace("live", port);
  let proc: ReturnType<typeof Bun.spawn>;
  try { proc = Bun.spawn(
      [process.execPath, "--no-env-file", "run", "--conditions=browser", join(HOST, "src", "index.ts"), "serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs"],
      { cwd: home, env: hostEnv, stdout: "pipe", stderr: "pipe" },
    );
  } catch (error) { bindWorkspace("paused", port); roots.mark("startup-failed"); throw error; }
  roots.marker.hosts.push({ generation: gen, pid: proc.pid, port, host: HOST, project, xdg, iscRoot });
  roots.mark("running");
  const drain = async (stream: ReadableStream<Uint8Array>, tag: string, onText?: (t: string) => void): Promise<void> => {
    const dec = new TextDecoder();
    for await (const chunk of stream) {
      const t = dec.decode(chunk, { stream: true });
      appendFileSync(logFile, t.split(/\r?\n/).map((l) => (l ? `[gen${gen} ${tag}] ${l}` : l)).join("\n"));
      onText?.(t);
    }
  };
  let stdout = "";
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host did not listen within 180s; see ${logFile}`)), 180_000);
    void drain(proc.stdout as ReadableStream<Uint8Array>, "out", (t) => {
      stdout += t;
      const m = stdout.match(/listening on (http:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]!); }
    });
    void proc.exited.then((code) => { clearTimeout(timer); reject(new Error(`host exited ${code} before listening; see ${logFile}`)); });
  });
  void drain(proc.stderr as ReadableStream<Uint8Array>, "err");
  const url = await ready.catch(async (error) => { proc.kill(); await proc.exited; bindWorkspace("paused", port); roots.mark("startup-failed"); throw error; });
  return { url, proc, generation: gen };
}
async function stopHost(h: Host): Promise<void> {
  h.proc.kill();
  await h.proc.exited;
  bindWorkspace("paused", Number(new URL(h.url).port));
}

let host = await startHost().catch((error) => { llm.stop(true); throw error; });
const api = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const r = await fetch(`${host.url}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-opencode-directory": project },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${t.slice(0, 800)}`);
  return t ? JSON.parse(t) : undefined;
};

// ---------- ISC ----------
const JOB = "t15/j1";
const PEER = "Peer@t15:ses_t15peer";
// XDG_CONFIG_HOME keeps the CLI's isc.jsonc lookup inside the temporary roots (on Windows
// homedir() follows USERPROFILE, not HOME).
const cliEnv = clean({ HOME: home, XDG_CONFIG_HOME: xdg.config });
const isc = (...args: string[]): string => run([process.execPath, "--no-env-file", "run", CLI, "--root", iscRoot, ...args], project, cliEnv);
const messageSeqs = (): number[] =>
  readFileSync(join(iscRoot, "t15", "j1", "events.jsonl"), "utf8").split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string; seq: number }).filter((e) => e.kind === "message").map((e) => e.seq);
const eventKinds = (): string[] =>
  readFileSync(join(iscRoot, "t15", "j1", "events.jsonl"), "utf8").split("\n").filter(Boolean)
    .map((l) => (JSON.parse(l) as { kind: string }).kind);
const logLines = (): number => eventKinds().length;
const key = (seqs: number[]): string =>
  `unread:${createHash("sha256").update(seqs.map((s) => `${JOB}#${s}`).sort().join("\n"), "utf8").digest("hex")}`;

// ---------- observation ----------
const dbFile = (): string => {
  const dir = join(xdg.data, "opencode");
  const f = readdirSync(dir).filter((n) => n.endsWith(".db"));
  if (f.length !== 1) throw new Error(`expected one database in ${dir}, found ${JSON.stringify(f)}`);
  return join(dir, f[0]!);
};
type Rec = { id: string; producer: string; key: string; kind: string; parts: string[] };
const records = (sessionID: string): Rec[] => {
  const db = new Database(dbFile(), { readonly: true });
  try {
    const rows = db.query(
      `select id, json_extract(data,'$.notice.producer') as producer, json_extract(data,'$.notice.key') as key,
              json_extract(data,'$.notice.kind') as kind
         from message where session_id = ? and json_extract(data,'$.notice') is not null order by time_created, id`,
    ).all(sessionID) as Omit<Rec, "parts">[];
    return rows.map((r) => ({
      ...r,
      parts: (db.query(`select json_extract(data,'$.text') as text from part where message_id = ? order by id`).all(r.id) as { text: string | null }[])
        .map((p) => p.text ?? ""),
    }));
  } finally {
    db.close();
  }
};
const iscRecords = (sid: string): Rec[] => records(sid).filter((r) => r.producer === "isc");
const WRAP = '<notice producer="isc">';
const BARE = "<isc:notice>";
const view = (r: Req) => ({
  wrapped: r.messages.filter((m) => m.text.includes(WRAP)).length,
  bare: r.messages.filter((m) => m.text.includes(BARE) && !m.text.includes(WRAP)).length,
  // The request-only notice is the last message; an adapter that merges adjacent user
  // messages would put it at the end of the last message's text instead.
  tail: (r.messages.at(-1)?.text ?? "").includes(BARE),
  last: (r.messages.at(-1)?.text ?? "").slice(0, 40),
});

async function prompt(sid: string, text: string): Promise<Req> {
  const before = requests.length;
  await api("POST", `/session/${sid}/message`, {
    model: { providerID: "test", modelID: "test-model" },
    parts: [{ type: "text", text }],
  });
  const fresh = requests.slice(before).filter((r) => !r.title);
  if (fresh.length !== 1) throw new Error(`prompt "${text}": expected one model request, saw ${fresh.length}`);
  return fresh[0]!;
}
const userMessageId = async (sid: string, text: string): Promise<string> => {
  const all = (await api("GET", `/session/${sid}/message`)) as { info: { id: string; role: string }; parts: { type: string; text?: string }[] }[];
  const hit = all.find((m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text === text));
  if (!hit) throw new Error(`no user message with text "${text}"`);
  return hit.info.id;
};
// Host output: captured stdout/stderr plus any log files the host wrote under its data root.
const stderrText = (): string => {
  let text = readFileSync(logFile, "utf8");
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".log")) text += `\n${readFileSync(p, "utf8")}`;
    }
  };
  walk(join(xdg.data, "opencode", "log"));
  return text;
};

// ---------- scenarios ----------
let failed = false;
try {
  // CP-int-004 C-10. Separate probe session: these shell calls cannot change the
  // notice scenarios' message history or model-request count. Written, not a live gate receipt.
  if (SCENARIO !== "preconv") {
    const probe = (await api("POST", "/session", {})) as { id: string };
    const agentFile = join(OUT, "agent-shell-env.json");
    const script = encodedEnvProbe(agentFile);
    await api("POST", `/session/${probe.id}/shell`, {
      agent: "build", model: { providerID: "test", modelID: "test-model" },
      command: `${process.platform === "win32" ? "& " : ""}"${process.execPath}" --no-env-file -e "${script}"`,
    });
    const observed = async (file: string): Promise<{ host: string | null } | null> => {
      for (let n = 0; n < 400 && !existsSync(file); n++) await Bun.sleep(25);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    };
    const agent = await observed(agentFile);
    check(SCENARIO === "invalid-config" ? "D-5: invalid configuration does not export an agent host PID" : "shell.env: agent receives this OpenCode host's ISC_HOST_PID",
      SCENARIO === "invalid-config" ? agent?.host === null || agent?.host === "" : agent?.host === String(host.proc.pid), { expected: host.proc.pid, observed: agent });
    const terminalFile = join(OUT, "terminal-shell-env.json");
    const pty = await api("POST", "/pty", { command: process.execPath, args: ["--no-env-file", "-e", envProbeSource(terminalFile)],
      cwd: project, env: { ISC_HOST_PID: "424242" }, title: "T15 CP-int-004 PID probe" }) as { id: string; pid: number };
    const terminal = await observed(terminalFile);
    check("shell.env: terminal omits or blanks a deliberately inherited ISC_HOST_PID", terminal !== null && terminal.host !== "424242" && (terminal.host === "" || terminal.host === null), terminal);
    await api("DELETE", `/pty/${pty.id}`).catch((error) => { if (!String(error).includes("-> 404:")) throw error; });
    const alive = () => { try { process.kill(pty.pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; } };
    for (let n = 0; n < 200 && alive(); n++) await Bun.sleep(25);
    check("probe cleanup: the exact PTY child has exited", !alive(), pty);
  }
  if (SCENARIO !== "invalid-config") {
  const session = (await api("POST", "/session", {})) as { id: string };
  const sid = session.id;
  isc("init", "--job", JOB, "--uuid", PEER, "--title", "T15");
  isc("join", "--job", JOB, "--uuid", `Agent@t15:${sid}`, "--start", "1");
  isc("write", "--job", JOB, "--uuid", "ses_t15peer", "--tag", "STATUS", "--subject", "first", "peer message one");
  const [m1] = messageSeqs();
  const K1 = key([m1!]);
  console.log(`session ${sid}; host ${host.url}; m1 seq ${m1}; K1 ${K1}`);

  const hasUser = async (text: string): Promise<boolean> => {
    const all = (await api("GET", `/session/${sid}/message`)) as { info: { role: string }; parts: { type: string; text?: string }[] }[];
    return all.some((m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text === text));
  };
  const carries = (r: Req, text: string): boolean => r.messages.some((m) => m.role === "user" && m.text.split("\n").includes(text));

  if (SCENARIO === "addressed") {
    isc("join", "--job", JOB, "--uuid", "Other@t15:ses_t15other", "--start", "1");
    isc("write", "--job", JOB, "--uuid", "ses_t15peer", "--to", "ses_t15other", "--tag", "NEED", "--subject", "for-other", "other");
    isc("write", "--job", JOB, "--uuid", "ses_t15peer", "--to", sid, "--tag", "NEED", "--subject", "for-you", "you");
    const before = logLines(), seqs = messageSeqs();
    const first = await prompt(sid, "addressed one");
    const text = MODE === "refuse" ? iscRecords(sid).at(-1)?.parts.join("\n") ?? "" : first.messages.map((m) => m.text).find((t) => t.includes(BARE)) ?? "";
    const own = text.split("\n").find((l) => l.includes(`[${seqs[2]}]`)) ?? "";
    const other = text.split("\n").find((l) => l.includes(`[${seqs[1]}]`)) ?? "";
    check("addressed: actual notice renders own ->you and another addressee's name", own.includes("→you") && other.includes("→Other"), { own, other });
    check("addressed: later own message precedes both ordinary messages", text.indexOf(`[${seqs[2]}]`) >= 0 && text.indexOf(`[${seqs[2]}]`) < text.indexOf(`[${seqs[0]}]`) && text.indexOf(`[${seqs[0]}]`) < text.indexOf(`[${seqs[1]}]`), text);
    check("addressed: header reports the addressed unread count", text.includes("3 unread") && text.includes("1 to you"), text);
    const second = await prompt(sid, "addressed two");
    check("addressed: rendered text reaches the next real model request", second.messages.some((m) => m.text.includes(own) && own.includes("→you")), view(second));
    check("addressed: rendering consumed no coordination records", logLines() === before, { before, after: logLines() });
  } else if (SCENARIO === "released") {
    isc("init", "--job", "global/host-queue-1", "--uuid", `Agent@t15:${sid}`, "--title", "T15 isolated machine queue");
    const held = JSON.parse(isc("hold", "--uuid", `Agent@t15:${sid}`, "--class", "memory", "--eta", "1", "T15 fixture, no heavy work", "--json")) as { claim: number; claimRef: string };
    isc("wait", "--uuid", sid, "--timeout", "1", "--json");
    isc("join", "--job", "global/host-queue-1", "--uuid", PEER);
    isc("release", "--uuid", "ses_t15peer", "--claim", held.claimRef, "--force", "--reason", "T15 externally released holder", "--json");
    isc("close", "--job", "global/host-queue-1", "--uuid", "ses_t15peer");
    const queueFile = join(iscRoot, "global", "host-queue-1", "events.jsonl");
    const before = readFileSync(queueFile, "utf8");
    const first = await prompt(sid, "released one");
    const text = MODE === "refuse" ? iscRecords(sid).at(-1)?.parts.join("\n") ?? "" : first.messages.map((m) => m.text).find((t) => t.includes(BARE)) ?? "";
    const line = text.split("\n").find((l) => l.includes(`your started machine claim ${held.claim}`)) ?? "";
    check("released: closed queue still renders the released-holder line", text.includes("global/host-queue-1 · 0 unread · closed") && line.includes("by Peer") && line.includes("stop heavy work and hold again"), text);
    const second = await prompt(sid, "released two");
    check("released: exact holder line reaches the next real model request", line.length > 0 && second.messages.some((m) => m.text.includes(line)), view(second));
    const expected = `unread:${createHash("sha256").update([`${JOB}#${m1}`, `global/host-queue-1#released:${held.claim}`].sort().join("\n"), "utf8").digest("hex")}`;
    const notices = iscRecords(sid);
    check("released: exact released-claim key in stored mode; no stored record otherwise", MODE === "refuse" ? notices.length === 1 && notices[0]!.key === expected : notices.length === 0, { expected, notices });
    check("released: rendering wrote no read/dismiss/queue event", readFileSync(queueFile, "utf8") === before, "queue log byte comparison");
  } else if (SCENARIO === "plumbing") {
    // Harness self-check on any host: restart, revert and the record query behave as T15 needs.
    await prompt(sid, "one");
    const genBefore = host.generation;
    await stopHost(host);
    host = await startHost();
    const r2 = await prompt(sid, "two");
    check("plumbing: session survives a host restart; plugin reloaded and delivers", host.generation === genBefore + 1 && view(r2).tail, view(r2));
    check("plumbing: request carries prior user turns (positive for the revert check)", carries(r2, "one") && carries(r2, "two"), "one,two");
    check("plumbing: notice-record query runs against the host database", Array.isArray(records(sid)), records(sid).length);
    const boundary = await userMessageId(sid, "two");
    await api("POST", `/session/${sid}/revert`, { messageID: boundary });
    const r3 = await prompt(sid, "three");
    check("plumbing: revert + new prompt removes the reverted turn from history", !(await hasUser("two")) && (await hasUser("one")), "two gone, one kept");
    check("plumbing: and from the next model request", !carries(r3, "two") && carries(r3, "one") && carries(r3, "three"), "one,three only");
  } else if (SCENARIO === "allow") {
    const n0 = logLines();
    const r1 = view(await prompt(sid, "one"));
    check("allow: request 1 carries the request-only tail notice", r1.tail && r1.bare === 1 && r1.wrapped === 0, r1);
    const r2 = view(await prompt(sid, "two"));
    check("allow: request 2 carries it again (every model call)", r2.tail && r2.bare === 1 && r2.wrapped === 0, r2);
    check("allow: no ISC notice record stored", iscRecords(sid).length === 0, iscRecords(sid).length);
    check("allow: the plugin appended nothing to the job log (no read, no cursor move)", logLines() === n0, { before: n0, after: logLines() });
    // Consumption stays the agent's CLI read. Control for the log check: a read is visible there.
    isc("read", "--job", JOB, "--uuid", sid);
    const n1 = logLines();
    check("allow: control: an agent CLI read appends one receipt", n1 === n0 + 1, { before: n0, after: n1 });
    const r3 = view(await prompt(sid, "three"));
    check("allow: after the read, no notice is sent", !r3.tail && r3.bare === 0 && r3.wrapped === 0, r3);
    check("allow: and the plugin still appended nothing", logLines() === n1, logLines());
  } else if (SCENARIO === "preconv") {
    const r1 = view(await prompt(sid, "one"));
    check("preconv: pushed notice never reaches the provider", r1.bare === 0 && r1.wrapped === 0 && !r1.tail, r1);
    check("preconv: no ISC notice record stored", iscRecords(sid).length === 0, iscRecords(sid).length);
    const undone = /undeclared changes undone/i.test(stderrText());
    check("preconv: host logged the undone addition (H8)", undone, undone ? "found in host log" : "not found");
  } else if (SCENARIO === "refuse" || SCENARIO === "undo-control") {
    const r1 = view(await prompt(sid, "one"));
    check("k: notice absent from the request it was stored during", r1.bare === 0 && r1.wrapped === 0, r1);
    const after1 = iscRecords(sid);
    check("k: exactly one ISC record, keyed by the unread set", after1.length === 1 && after1[0]!.key === K1, after1.map((r) => r.key));
    check(
      "k: record is an event notice whose one part wraps today's text",
      after1.length === 1 && after1[0]!.kind === "event" && after1[0]!.parts.length === 1 && after1[0]!.parts[0]!.startsWith(`${WRAP}\n${BARE}`),
      after1.map((r) => ({ kind: r.kind, parts: r.parts.map((p) => p.slice(0, 60)) })),
    );
    const r2 = view(await prompt(sid, "two"));
    check("k+1: notice present once, wrapped as <notice producer=\"isc\">", r2.wrapped === 1 && r2.bare === 0, r2);
    check("k+1: no repeat record for an unchanged unread set", iscRecords(sid).length === 1, iscRecords(sid).length);

    await stopHost(host);
    host = await startHost();
    await prompt(sid, "three");
    check("restart: unchanged unread set stores no second record", iscRecords(sid).length === 1, iscRecords(sid).map((r) => r.key));

    isc("write", "--job", JOB, "--uuid", "ses_t15peer", "--tag", "STATUS", "--subject", "second", "peer message two");
    const [, m2] = messageSeqs();
    const K2 = key([m1!, m2!]);
    await prompt(sid, "four");
    const after4 = iscRecords(sid);
    const n2 = after4.find((r) => r.key === K2);
    check("control: after restart a new member stores a second key", after4.length === 2 && n2 !== undefined, after4.map((r) => r.key));

    const boundary = await userMessageId(sid, "four");
    await api("POST", `/session/${sid}/revert`, { messageID: boundary });
    await prompt(sid, "five");
    const after5 = iscRecords(sid);
    const n2b = after5.find((r) => r.key === K2);
    const restored = n2b !== undefined && n2 !== undefined && n2b.id !== n2.id;
    if (SCENARIO === "refuse") {
      check("undo: the removed notice is stored again (new record, same key)", restored && after5.length === 2, after5.map((r) => ({ id: r.id, key: r.key === K1 ? "K1" : r.key === K2 ? "K2" : r.key })));
      const r6 = view(await prompt(sid, "six"));
      check("undo: the re-stored notice reaches the next request", r6.wrapped === 2 && r6.bare === 0, r6);
    } else {
      check("undo-control: without the removal handler nothing is re-stored", n2b === undefined && after5.length === 1, after5.map((r) => r.key === K1 ? "K1" : r.key));
    }
    // Storing a notice never consumes: no read or dismiss event (the allow scenario's CLI read is the control).
    check("no cursor move: the job log holds no read or dismiss event", !eventKinds().some((k) => k === "read" || k === "dismiss"), eventKinds());
    check("no ISC transform failure logged", !/isc: transform failed/.test(stderrText()), "host log scanned");
    // Do-no-harm under the barrier: ISC changes nothing in the message array, so the host
    // undoes nothing. The preconv scenario is this check's positive control.
    check("H8: host undid no change (ISC never touches the array under refuse)", !/undeclared changes undone/i.test(stderrText()), "host log scanned");
    check("H8: history copied without the JSON fallback (no HistoryNotJson)", !/HistoryNotJson|history copied through JSON/i.test(stderrText()), "host log scanned");
  } else {
    throw new Error(`unknown scenario ${SCENARIO}`);
  }
  }
} catch (err) {
  failed = true;
  console.log(`ERROR ${(err as Error).stack ?? String(err)}`);
} finally {
  let cleanupFailed = false;
  await stopHost(host).catch((error) => { cleanupFailed = true; failed = true; console.log(`ERROR host cleanup: ${String(error)}`); });
  llm.stop(true);
  roots.mark(cleanupFailed ? "cleanup-failed" : failed || checks.some((c) => !c.pass) ? "failed-stopped" : "finished-stopped");
}

const report = { scenario: SCENARIO, requestOnly: MODE, host: HOST, isc: ISC, cli: CLI, bun: Bun.version, executable: process.execPath,
  roots, checks, error: failed, requests: requests.length };
writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 2));
// The recorded request bodies (role and flattened text), for comparing runs across hosts or plugin builds.
writeFileSync(join(OUT, "requests.json"), JSON.stringify(requests, null, 2));
const ok = !failed && checks.length > 0 && checks.every((c) => c.pass);
console.log(`${ok ? "SCENARIO PASS" : "SCENARIO FAIL"} ${SCENARIO} (${checks.filter((c) => c.pass).length}/${checks.length} checks)`);
if (existsSync(OUT)) console.log(`artifacts: ${OUT}`);
process.exit(ok ? 0 : 1);
