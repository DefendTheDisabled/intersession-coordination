/** CP-int-002 §8.2–8.3 / CP-int-003 T-H12 / CP-int-004 T-H13. PowerShell owns the private service. */
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { envProbeSource } from "../../helpers/t15-env-probe.js";
import { bashQuote, nativeEnvironmentProbe } from "../../helpers/v2-native-env-probe.js";

const [home, out, casesText] = process.argv.slice(2) as [string, string, string];
const packet = process.env.ISC_HOST_PACKET!, root = process.env.ISC_HOST_ROOT!;
const url = process.env.ISC_HOST_URL!, provider = process.env.ISC_HOST_PROVIDER!;
const headers = { authorization: `Basic ${Buffer.from(`opencode:${process.env.ISC_HOST_PASSWORD}`).toString("base64")}` };
const projects = [join(home, "project-a"), join(home, "project-b")];
const result: any = { started: new Date().toISOString(), packet, root, cases: [], pass: false };
const save = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n");
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
const jsonLines = (name: string): any[] => existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s)) : [];
async function api(method: string, path: string, body?: unknown, directory?: string): Promise<any> {
  const route = path + (directory ? `?location[directory]=${encodeURIComponent(directory)}` : "");
  const response = await fetch(url + route, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000) });
  const raw = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${raw}`);
  return raw ? JSON.parse(raw) : undefined;
}
async function until<T>(label: string, action: () => Promise<T | undefined | false>, seconds = 45): Promise<T> {
  const end = Date.now() + seconds * 1000;
  do { const answer = await action(); if (answer) return answer; await Bun.sleep(50); } while (Date.now() < end);
  throw new Error(`timeout: ${label}`);
}
async function plan(label: string, calls: any[] = [], extra: any = {}) {
  const r = await fetch(provider + "/__plan", { method: "POST", body: JSON.stringify({ label, calls, ...extra }) });
  assert(r.ok, "fake provider plan failed");
}
const requestIndex = () => jsonLines("provider/index.jsonl");
const requests = (label: string) => requestIndex().filter((r) => r.label === label && r.primary > 0).map((r) => ({ ...r,
  body: JSON.parse(readFileSync(join(out, "provider", `req-${String(r.id).padStart(3, "0")}.json`), "utf8")) }));
function snapshot(sid: string, name: string): any {
  const db = new Database(process.env.OPENCODE_DB!, { readonly: true });
  try {
    const stored = (db.query("SELECT id,type,seq,data FROM session_message WHERE session_id=? ORDER BY seq").all(sid) as any[])
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
    const waiting = (db.query("SELECT id,type,delivery,enqueued_seq,payload FROM session_inbox WHERE session_id=? ORDER BY enqueued_seq").all(sid) as any[])
      .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
    const data = { sessionID: sid, stored, waiting };
    save(name + ".json", data); return data;
  } finally { db.close(); }
}
const notices = (s: any) => s.stored.filter((r: any) => r.type === "synthetic" && r.data.metadata?.stored_notice?.producer === "isc");
const waitingNotices = (s: any) => s.waiting.filter((r: any) => r.type === "synthetic" && r.payload.metadata?.stored_notice?.producer === "isc");
const messageText = (m: any): string => typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p.text ?? "").join("\n");
const visible = (request: any, text: string): boolean => request.body.messages.some((m: any) => messageText(m).includes(text));
async function session(title: string, project = projects[0]!) {
  return (await api("POST", "/api/session", { title, location: { directory: project }, model: { providerID: "acf-fake", id: "fake" } })).data.id as string;
}
async function idle(sid: string, inputID?: string) {
  return until("idle " + sid, async () => {
    const c = (await api("GET", `/api/session/${sid}/context`)).data;
    return c.at(-1)?.type === "idle" && (!inputID || c.some((r: any) => r.id === inputID)) ? c : false;
  });
}
async function prompt(sid: string, text: string) {
  const admitted = (await api("POST", `/api/session/${sid}/prompt`, { text })).data;
  const c = await idle(sid, admitted.id); assert(c.at(-1).outcome === "succeeded", `prompt did not succeed: ${JSON.stringify(c.at(-1))}`); return c;
}
function cli(...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, ISC_ROOT: root };
  for (const key of ["ISC_SESSION", "OPENCODE_SESSION_ID", "ISC_HOST_PID", "ISC_HOST_PASSWORD"]) delete env[key];
  const r = Bun.spawnSync([process.execPath, "--no-env-file", "run", join(packet, "src", "cli", "isc.ts"), ...args], { env, cwd: projects[0], stdout: "pipe", stderr: "pipe" });
  appendFileSync(join(out, "cli.jsonl"), JSON.stringify({ args, exit: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }) + "\n");
  assert(r.exitCode === 0, `CLI failed: ${args.join(" ")} ${r.stderr.toString()}`); return r.stdout.toString();
}
async function pair(number: number, secondProject = projects[0]!) {
  const a = await session(`ISC host C${number} A`), b = await session(`ISC host C${number} B`, secondProject);
  const job = `host/c${number}`, peer = `peer@host:${b}`, me = `agent@host:${a}`;
  cli("init", "--job", job, "--uuid", peer, "--title", `C${number} synthetic`);
  cli("join", "--job", job, "--uuid", me);
  return { a, b, job, peer, me };
}
function post(p: any, subject: string) { cli("write", "--job", p.job, "--uuid", p.peer, "--tag", "STATUS", "--subject", subject, "synthetic peer body"); }
const step = (p?: any, subject?: string) => ({ name: "isc_host_step", args: p && subject ? { job: p.job, peer: p.peer, subject } : {} });
async function synthetic(sid: string, text: string) {
  const item = (await api("POST", `/api/session/${sid}/synthetic`, { text })).data;
  await idle(sid, item.id);
}
async function compact(sid: string, label: string, invalid = false) {
  await plan(label, [], { compaction: invalid ? "invalid" : "success" });
  await api("POST", `/api/session/${sid}/compact`, {});
  await until("compaction model request", async () => requestIndex().some((r) => r.label === label && r.kind === "compaction"));
  await api("POST", `/api/experimental/session/${sid}/wait`);
  await idle(sid);
}
const toolText = (label: string) => requests(label).flatMap((r) => r.body.messages.filter((m: any) => m.role === "tool").map(messageText)).join("\n");

const cases: Record<number, () => Promise<any>> = {
  1: async () => {
    const p = await pair(1), label = "c1";
    await plan(label, [step(p, "C1ARRIVAL"), step()]); await prompt(p.a, "ISC-HOST-C1");
    const s = snapshot(p.a, "c1-final"), rows = notices(s), calls = requests(label);
    assert(rows.length === 1, `C1 expected one stored ISC row, got ${rows.length}`);
    assert(calls.length === 3, `C1 expected three primary calls, got ${calls.length}`);
    assert(!visible(calls[1], rows[0].data.text), "C1 notice leaked into the request that wrote it");
    assert(visible(calls[2], rows[0].data.text), "C1 next request lacks the stored notice");
    const hooks = jsonLines("hooks.jsonl").filter((h) => h.sessionID === p.a);
    assert(hooks.some((h) => h.waiting.some((r: any) => JSON.parse(r.payload).metadata?.stored_notice?.producer === "isc")), "C1 no waiting-row witness");
    return { ...p, requests: calls.map((r) => r.id), stored: rows.map((r: any) => r.id), receipt: "c1-final.json" };
  },
  2: async () => {
    const p = await pair(2), label = "c2"; post(p, "C2IDLEARRIVAL");
    await plan(label); await prompt(p.a, "ISC-HOST-C2");
    const s = snapshot(p.a, "c2-final"), rows = notices(s), calls = requests(label);
    assert(rows.length === 1, `C2 expected one stored ISC row, got ${rows.length}`);
    assert(calls.length === 1 && visible(calls[0], rows[0].data.text), "C2 first request lacks admission notice");
    return { ...p, request: calls[0].id, stored: rows[0].id, receipt: "c2-final.json" };
  },
  3: async () => {
    const p = await pair(3); post(p, "C3RELOAD"); await plan("c3-before"); await prompt(p.a, "ISC-HOST-C3");
    const before = notices(snapshot(p.a, "c3-before")); assert(before.length === 1, "C3 missing initial stored notice");
    await api("POST", "/api/location/reload"); await api("GET", "/api/model", undefined, projects[0]);
    await plan("c3-after"); await prompt(p.a, "ISC-HOST-C3-AFTER");
    const after = notices(snapshot(p.a, "c3-after"));
    assert(after.length === 1 && after[0].id === before[0].id, "C3 reload duplicated the stored key");
    return { ...p, stored: after[0].id, receipts: ["c3-before.json", "c3-after.json"] };
  },
  4: async () => {
    const p = await pair(4); post(p, "C4UNDO"); await plan("c4-before"); await prompt(p.a, "ISC-HOST-C4");
    const original = notices(snapshot(p.a, "c4-before"))[0]; assert(original, "C4 no initial notice");
    await api("POST", `/api/session/${p.a}/revert/stage`, { messageID: original.id, files: false });
    await api("DELETE", `/api/session/${p.a}/revert`);
    assert(notices(snapshot(p.a, "c4-cleared"))[0]?.id === original.id, "C4 stage/clear deleted history");
    await api("POST", `/api/session/${p.a}/revert/stage`, { messageID: original.id, files: false });
    await plan("c4-auto", [step(), step()]); await prompt(p.a, "ISC-HOST-C4-AUTO");
    const auto = notices(snapshot(p.a, "c4-auto"));
    assert(auto.length === 1 && auto[0].id !== original.id, "C4 auto-commit did not recreate exactly one notice");
    assert(visible(requests("c4-auto")[0], auto[0].data.text), "C4 first post-undo prompt lacks admission");
    // Admission intentionally ignores announced. A second, explicit commit resumed
    // by ordinary synthetic input isolates the revert consumer from that safeguard.
    await api("POST", `/api/session/${p.a}/revert/stage`, { messageID: auto[0].id, files: false });
    await api("POST", `/api/session/${p.a}/revert/commit`);
    assert(notices(snapshot(p.a, "c4-committed")).length === 0, "C4 explicit commit retained the target notice");
    await plan("c4-explicit", [step(), step(), step()]); await synthetic(p.a, "ISC-HOST-C4-EXPLICIT");
    const after = notices(snapshot(p.a, "c4-final"));
    assert(after.length === 1 && after[0].id !== auto[0].id, "C4 revert consumer did not reannounce without a prompt hook");
    assert(requests("c4-explicit").some((r) => visible(r, after[0].data.text)), "C4 explicit continuation never saw the notice");
    return { ...p, original: original.id, auto: auto[0].id, explicit: after[0].id, receipt: "c4-final.json" };
  },
  5: async () => {
    const p = await pair(5); await plan("c5", [step(p, "C5CANCEL"), step(), step()], { block: [2] });
    const input = (await api("POST", `/api/session/${p.a}/prompt`, { text: "ISC-HOST-C5" })).data;
    await until("C5 second request gate", async () => { const s: any = await (await fetch(provider + "/__state")).json(); return s.blocked.length ? s : false; });
    const before = snapshot(p.a, "c5-waiting"), waiting = waitingNotices(before);
    assert(waiting.length === 1 && notices(before).length === 0, "C5 did not isolate a waiting, not stored, notice");
    await api("DELETE", `/api/session/${p.a}/inbox/${waiting[0].id}`);
    assert(waitingNotices(snapshot(p.a, "c5-cancelled")).length === 0, "C5 hidden waiting row was not cancelled");
    await fetch(provider + "/__release", { method: "POST" }); await idle(p.a, input.id);
    const after = notices(snapshot(p.a, "c5-final"));
    assert(after.length === 1 && after[0].id !== waiting[0].id, "C5 cancellation handling did not rewrite the notice");
    assert(requests("c5").some((r) => visible(r, after[0].data.text)), "C5 rewritten notice never reached a request");
    return { ...p, cancelled: waiting[0].id, stored: after[0].id, receipt: "c5-final.json" };
  },
  6: async () => {
    const p = await pair(6); post(p, "C6COMPACTION"); await plan("c6-before"); await prompt(p.a, "ISC-HOST-C6");
    const old = notices(snapshot(p.a, "c6-before")); assert(old.length === 1, "C6 no initial notice");
    await compact(p.a, "c6-success");
    const successContext = (await api("GET", `/api/session/${p.a}/context`)).data;
    save("c6-success-context.json", successContext);
    assert(successContext[0]?.type === "compaction", "C6 context does not begin at completed compaction");
    await plan("c6-after", [step(), step()]); await synthetic(p.a, "ISC-HOST-C6-AFTER");
    const success = notices(snapshot(p.a, "c6-success"));
    assert(success.length === 2, `C6 expected one new stored notice after compaction, got ${success.length - 1}`);
    const newer = success.find((r: any) => r.id !== old[0].id)!;
    assert(newer.data.metadata.stored_notice.key !== old[0].data.metadata.stored_notice.key, "C6 boundary did not change the key");
    const calls = requests("c6-after");
    assert(calls.length === 3 && !visible(calls[0], newer.data.text) && visible(calls[1], newer.data.text), "C6 reannouncement did not arrive in the next, not current, request");
    const hooks = jsonLines("hooks.jsonl").filter((h) => h.sessionID === p.a && h.kind === "compaction");
    assert(hooks.length && hooks.every((h) => h.equal), "C6 compaction hook mutated request content");
    await compact(p.a, "c6-failed", true);
    const failed = notices(snapshot(p.a, "c6-failed"));
    assert(failed.length === 2, "C6 failed compaction itself wrote another ISC row");
    const context = (await api("GET", `/api/session/${p.a}/context`)).data;
    assert(context[0]?.id === successContext[0].id, "C6 failed compaction changed the active boundary");
    await plan("c6-after-failure", [step()]); await synthetic(p.a, "ISC-HOST-C6-FAILED-AFTER");
    assert(notices(snapshot(p.a, "c6-final")).length === 2, "C6 failed compaction caused a duplicate row");
    return { ...p, boundary: successContext[0].id, keys: success.map((r: any) => r.data.metadata.stored_notice.key), receipt: "c6-final.json" };
  },
  7: async () => {
    const p = await pair(7); await plan("c7-final", [step(p, "C7FINALARRIVAL")]); await prompt(p.a, "ISC-HOST-C7");
    const before = snapshot(p.a, "c7-idle"), waiting = waitingNotices(before), calls = requests("c7-final");
    assert(notices(before).length === 0 && waiting.length === 1, "C7 final-call notice was not left waiting");
    assert(calls.length === 2 && !visible(calls[1], waiting[0].payload.text), "C7 final call already contained the new notice");
    await plan("c7-next"); await prompt(p.a, "ISC-HOST-C7-NEXT");
    const after = notices(snapshot(p.a, "c7-final"));
    assert(after.length === 1 && visible(requests("c7-next")[0], after[0].data.text), "C7 next input did not deliver the notice");
    assert(after[0].id === waiting[0].id, "C7 admission masked a lost waiting row instead of delivering it");
    return { ...p, finalRequest: calls[1].id, nextRequest: requests("c7-next")[0].id, waiting: waiting[0].id, stored: after[0].id, receipt: "c7-final.json" };
  },
  8: async () => {
    const p = await pair(8); post(p, "C8PROVENANCE"); await plan("c8", [step()]); await prompt(p.a, "ISC-HOST-C8");
    const rows = notices(snapshot(p.a, "c8-final")), hooks = jsonLines("hooks.jsonl").filter((h) => h.sessionID === p.a);
    assert(rows.length === 1 && hooks.length && hooks.every((h) => h.equal), "C8 ISC changed model-request fields");
    let provenBlocks = 0;
    for (const r of requests("c8")) for (const m of r.body.messages) {
      const texts = messageText(m).match(/<isc:notice>[\s\S]*?<\/isc:notice>/g) ?? [];
      for (const t of texts) { assert(rows.some((row: any) => row.data.text.includes(t)), "C8 request notice has no stored-row provenance"); provenBlocks++; }
    }
    assert(provenBlocks > 0, "C8 stored-row provenance was never exercised");
    return { ...p, hookPairs: hooks.length, provenBlocks, stored: rows[0].id, receipt: "c8-final.json" };
  },
  9: async () => {
    const p = await pair(9), launcher = "launcher@host:ses_isc_v1_launcher";
    cli("join", "--job", p.job, "--uuid", launcher); post(p, "C9IDENTITY");
    const command = `printf 'ISC_CLI=%s\\nISC_ROOT=%s\\nOPENCODE_SESSION_ID=%s\\nISC_SESSION_PRESENT=%s\\n' "$ISC_CLI" "$ISC_ROOT" "$OPENCODE_SESSION_ID" "\${ISC_SESSION+x}"; bun run "$ISC_CLI" read --job ${p.job} --json`;
    await plan("c9", [{ name: "shell", args: { command } }]); await prompt(p.a, "ISC-HOST-C9");
    const output = toolText("c9"); save("c9-shell-output.json", { output, nativeTool: "shell", selectedShell: "Git Bash" });
    const line = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(output)?.[1]?.trim();
    assert(line("ISC_CLI")?.replaceAll("\\", "/").toLowerCase() === join(packet, "src/cli/isc.ts").replaceAll("\\", "/").toLowerCase(), "C9 CLI is not the installed packet CLI");
    assert(line("ISC_ROOT") === root && line("OPENCODE_SESSION_ID") === p.a, "C9 shell root or session is wrong");
    assert(line("ISC_SESSION_PRESENT") === "", "C9 inherited launcher identity survived");
    const mine = JSON.parse(cli("read", "--job", p.job, "--uuid", p.me, "--no-advance", "--json"));
    const theirs = JSON.parse(cli("read", "--job", p.job, "--uuid", launcher, "--no-advance", "--json"));
    assert(mine.messages.length === 0 && theirs.messages.length === 1, "C9 flagless native shell read consumed the wrong participant cursor");
    return { ...p, launcher, receipt: "c9-shell-output.json" };
  },
  10: async () => {
    const sid = await session("ISC host C10 skill"), list = (await api("GET", "/api/skill", undefined, projects[0])).data;
    const native = list.find((s: any) => s.id === "sub-intersession-coordination");
    assert(native?.path.startsWith(packet), "C10 native skill not listed from packet");
    await plan("c10-native", [{ name: "skill", args: { id: native.id } }]); await prompt(sid, "ISC-HOST-C10-NATIVE");
    assert(toolText("c10-native").includes(native.content.trim()), "C10 native skill not loadable by real skill tool");
    const dir = join(home, "config/opencode/skills/sub-intersession-coordination"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: sub-intersession-coordination\ndescription: Private collision sentinel\n---\nISC_HOST_SKILL_SENTINEL\n");
    await api("POST", "/api/location/reload"); await api("GET", "/api/model", undefined, projects[0]);
    const copied = (await api("GET", "/api/skill", undefined, projects[0])).data.find((s: any) => s.id === native.id);
    assert(copied?.content.includes("ISC_HOST_SKILL_SENTINEL"), "C10 config copy did not override native registration");
    await plan("c10-copy", [{ name: "skill", args: { id: native.id } }]); await prompt(sid, "ISC-HOST-C10-COPY");
    assert(toolText("c10-copy").includes("ISC_HOST_SKILL_SENTINEL"), "C10 overridden skill is not loadable");
    save("c10-skills.json", { native, copied }); return { sid, receipt: "c10-skills.json" };
  },
  11: async () => {
    const p = await pair(11, projects[1]), nonparticipant = await session("ISC C11 nonparticipant", projects[1]);
    const external = "external@host:ses_synthetic_v1_peer"; cli("join", "--job", p.job, "--uuid", external);
    cli("write", "--job", p.job, "--uuid", external, "--tag", "STATUS", "--subject", "C11FIRST", "synthetic peer body");
    await plan("c11"); await prompt(p.a, "ISC-HOST-C11-A"); await prompt(p.b, "ISC-HOST-C11-B"); await prompt(nonparticipant, "ISC-HOST-C11-N");
    await prompt(p.a, "ISC-HOST-C11-A-UNCHANGED"); await prompt(p.b, "ISC-HOST-C11-B-UNCHANGED");
    assert(notices(snapshot(p.a, "c11-a-first")).length === 1 && notices(snapshot(p.b, "c11-b-first")).length === 1, "C11 unchanged unread repeated across locations");
    cli("write", "--job", p.job, "--uuid", external, "--tag", "STATUS", "--subject", "C11SECOND", "synthetic peer body");
    await prompt(p.a, "ISC-HOST-C11-A-NEW"); await prompt(p.b, "ISC-HOST-C11-B-NEW"); await prompt(nonparticipant, "ISC-HOST-C11-N-NEW");
    assert(notices(snapshot(p.a, "c11-a-final")).length === 2 && notices(snapshot(p.b, "c11-b-final")).length === 2, "C11 new arrival is not one new row each");
    assert(notices(snapshot(nonparticipant, "c11-n-final")).length === 0, "C11 nonparticipant received a notice");
    const inventory = [];
    for (const dir of projects) inventory.push((await api("GET", "/api/plugin", undefined, dir)).data.filter((x: any) => x.id === "isc"));
    assert(inventory.every((x) => x.length === 1) && inventory[0][0].source.path === inventory[1][0].source.path, "C11 did not use the identical installed packet path");
    save("c11-inventory.json", inventory);
    return { ...p, nonparticipant, external, packetPath: inventory[0][0].source.path,
      moduleSharing: "Not inferred from path: each Location's source cache can re-evaluate the module (f4570e46c9). Unit T-12 covers one actual shared module.", receipt: "c11-inventory.json" };
  },
  12: async () => {
    const alive = process.env.ISC_HOST_VARIANT === "live-owner";
    const ended = alive ? undefined : Bun.spawnSync([process.execPath, "--no-env-file", "-e", "process.stdout.write(String(process.pid))"], {
      stdout: "pipe", stderr: "pipe", env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        HOME: home, USERPROFILE: home, TEMP: join(home, "tmp"), TMP: join(home, "tmp"), TMPDIR: join(home, "tmp") },
    });
    assert(!ended || ended.exitCode === 0, "C12 natural-exit PID fixture failed");
    const owner = alive ? process.pid : Number(ended!.stdout.toString().trim());
    assert(Number.isSafeInteger(owner) && owner > 0, "C12 fixture PID is invalid");
    let gone = false;
    try { process.kill(owner, 0); }
    catch (error) { assert((error as NodeJS.ErrnoException).code === "ESRCH", `C12 indeterminate fixture PID: ${String(error)}`); gone = true; }
    assert(gone !== alive, "C12 fixture PID does not have the required OS-confirmed state");
    assert(result.cases.length === 1 && readdirSync(root).length === 0, "C12 must run first against an empty private ISC root");
    const prior = jsonLines("activations.jsonl").filter((r) => projects.includes(r.directory));
    assert(prior.length === 0, "C12 project Locations activated before crash residue was seeded");
    const { nowTs } = await import(pathToFileURL(join(packet, "src/core/model.ts")).href);
    const ts = nowTs(new Date(Date.now() - 30 * 86_400_000)), old = new Date(Date.now() - 120_000);
    const a = "a@restart:ses_fixture_a", b = "b@restart:ses_fixture_b";
    const fixtures = ["terminal-a", "terminal-b"].map((id) => {
      const dir = join(root, "restart", id), lock = join(dir, ".lock"), archive = join(root, "restart", "_archive", `${id}.tar.gz`);
      const text = [
        { seq: 1, kind: "job_open", by: a, title: `private restart ${id}` },
        { seq: 2, kind: "join", by: a, groups: ["main"], start_at: 1 },
        { seq: 3, kind: "join", by: b, groups: ["main"], start_at: 3 },
        { seq: 4, kind: "job_close", by: a }, { seq: 5, kind: "leave", by: a }, { seq: 6, kind: "leave", by: b },
      ].map((e) => JSON.stringify({ ts, ...e }) + "\n").join("");
      mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "events.jsonl"), text); writeFileSync(join(dir, "plan.md"), "");
      writeFileSync(lock, `${owner}\n`); utimesSync(lock, old, old);
      const mtimeNs = statSync(lock, { bigint: true }).mtimeNs;
      assert(BigInt(Date.now()) * 1_000_000n - mtimeNs > 30_000_000_000n, "C12 fixture lock is not old enough");
      return { id, dir, lock, archive, owner, mtimeNs: String(mtimeNs), logSha256: createHash("sha256").update(text).digest("hex") };
    });
    save("c12-seeded.json", { alive, owner, positivelyGone: gone, fixtures });
    // Creating a session does not activate its Location at f457. These scoped
    // requests start both graphs; their 5s activation wait may return 503 while
    // the real setup continues. The trailing observers are the completion proof.
    await Promise.all(projects.map(async (dir) => {
      try { await api("GET", "/api/model", undefined, dir); }
      catch (error) { if (!(error as Error).message.startsWith("GET /api/model: 503 ")) throw error; }
    }));
    await until("C12 both archive passes completed", async () => {
      const after = jsonLines("activations.jsonl").filter((r) => r.position === "after");
      return projects.every((dir) => after.some((r) => r.directory === dir));
    }, 60);
    const barrier = jsonLines("c12-barrier.jsonl"), activations = jsonLines("activations.jsonl").filter((r) => projects.includes(r.directory));
    assert(barrier.length === 2 && new Set(barrier.map((r) => r.directory)).size === 2, "C12 did not activate both Locations through the concurrent barrier");
    for (const dir of projects) {
      const records = activations.filter((r) => r.directory === dir);
      assert(records.some((r) => r.position === "before") && records.some((r) => r.position === "after"), "C12 missing native Location activation");
      assert(records.every((r) => r.config.root === root && r.config.archive.enabled === true), "C12 archive/root configuration was not active");
    }
    const archiveDir = join(root, "restart", "_archive"), archiveNames = existsSync(archiveDir) ? readdirSync(archiveDir).sort() : [];
    assert(JSON.stringify(archiveNames) === JSON.stringify(alive ? [] : fixtures.map((f) => `${f.id}.tar.gz`).sort()), "C12 archive set is not exactly the expected set");
    for (const f of fixtures) {
      if (alive) {
        assert(existsSync(f.dir) && !existsSync(f.archive), "C12 live owner was archived");
        assert(readFileSync(f.lock, "utf8") === `${owner}\n` && String(statSync(f.lock, { bigint: true }).mtimeNs) === f.mtimeNs, "C12 live lock was removed/replaced");
        assert(createHash("sha256").update(readFileSync(join(f.dir, "events.jsonl"))).digest("hex") === f.logSha256, "C12 live-owner log changed");
        assert(!readdirSync(f.dir).some((name) => name.includes(".isc-tmp-")), "C12 live-owner path left a claim");
      } else assert(existsSync(f.archive) && !existsSync(f.dir) && !existsSync(f.lock), "C12 left live data, a lock or claim after archival");
    }
    const [sa, sb] = await Promise.all([session("ISC restart C12 A", projects[0]), session("ISC restart C12 B", projects[1])]);
    await plan(alive ? "c12-live" : "c12-dead");
    await prompt(sa, "ISC-HOST-C12-A-RESPONDS"); await prompt(sb, "ISC-HOST-C12-B-RESPONDS");
    const evidence = { alive, owner, positivelyGone: gone, fixtures, sessions: [sa, sb], barrier, activations, archiveNames,
      logAssertions: "PowerShell owner checks captured service stderr after owned shutdown; see c12-log-check.json" };
    save("c12-final.json", evidence); return { ...evidence, receipt: "c12-final.json" };
  },
  13: async () => {
    const servicePID = Number(process.env.ISC_HOST_SERVICE_PID);
    assert(Number.isSafeInteger(servicePID) && servicePID > 0, "C13 missing owner-recorded service PID");
    for (const key of ["ISC_HOST_PID", "ISC_SESSION", "OPENCODE_SESSION_ID"]) assert(process.env[key] === undefined, `C13 controller inherited ${key}`);
    const a = await session("ISC C13 queue A", projects[0]), b = await session("ISC C13 queue B", projects[1]);
    const job = "global/host-queue-1", byA = `alpha@project-a:${a}`, byB = `beta@project-b:${b}`;
    cli("init", "--job", job, "--uuid", "installer@global:ses_c13_installer");
    const { replay, unreadFor } = await import(pathToFileURL(join(packet, "src/core/replay.ts")).href);
    const logPath = join(root, "global", "host-queue-1", "events.jsonl");
    const state = () => replay(readFileSync(logPath));
    const quote = bashQuote;
    // The real shell tool supplies session identity and the service PID; direct CLI calls must not fake either.
    async function native(sid: string, directory: string, label: string, args: string[]) {
      const marker = `ISC_${label.toUpperCase().replaceAll("-", "_")}_`, key = (name: string) => marker + name + "=";
      const executable = quote(process.execPath.replaceAll("\\", "/")); // a Bash command name, not a Windows filesystem argument
      const env = `${nativeEnvironmentProbe(process.execPath, root, marker)} || exit $?; `;
      const command = env + `payload=$(${executable} --no-env-file run "$ISC_CLI" ${args.map(quote).join(" ")}); code=$?; printf '${key("EXIT")}%s\\n${key("JSON")}%s\\n' "$code" "$payload"; exit "$code"`;
      await plan(label, [{ name: "shell", args: { command, workdir: directory, timeout: 120000 } }]); await prompt(sid, label);
      const output = toolText(label), take = (name: string) => {
        const values = new Set(output.split(/\r?\n/).filter((line) => line.startsWith(key(name))).map((line) => line.slice(key(name).length)));
        assert(values.size === 1, `C13 missing or inconsistent ${label} ${name}: ${output}`); return [...values][0]!;
      };
      assert(take("EXIT") === "0", `C13 native CLI failed: ${output}`);
      const data = JSON.parse(take("JSON")), environment = JSON.parse(take("ENV"));
      assert(environment.root === root && environment.host === String(servicePID) && environment.session === sid && environment.legacy === null, `C13 wrong agent shell environment: ${JSON.stringify(environment)}`);
      save(`${label}-shell.json`, { sessionID: sid, directory, nativeTool: "shell", output, data, environment });
      return data;
    }
    const heldA = await native(a, projects[0]!, "c13-a-hold", ["hold", "--uuid", byA, "--class", "gpu", "--eta", "1", "--json", "TH13 synthetic A; no heavy work"]);
    const startedA = await native(a, projects[0]!, "c13-a-start", ["wait", "--job", job, "--timeout", "1", "--json"]);
    assert(startedA.result === "granted" && !startedA.alreadyStarted && startedA.claim === heldA.claim && startedA.warning === null, "C13 A was not granted its own new claim");
    const heldB = await native(b, projects[1]!, "c13-b-hold", ["hold", "--uuid", byB, "--class", "gpu", "--eta", "1", "--json", "TH13 synthetic B; no heavy work"]);
    assert(heldB.place === 2 && heldB.holder.claim === heldA.claim, "C13 B did not queue behind started A");
    const queued = state(); assert(queued.claims.length === 2 && queued.claims[0].start && !queued.claims[1].start, "C13 queue/start state is wrong");
    for (const c of queued.claims) assert(c.record.host_pid === servicePID, "C13 claim does not name the one service PID");
    await plan("c13-b-working"); await prompt(b, "C13 B continues ordinary work without waiting or polling the queue");
    const before = snapshot(b, "c13-b-queued");
    assert(!notices(before).length && !waitingNotices(before).length, "C13 queued B got a premature turn notice");
    const releasedA = await native(a, projects[0]!, "c13-a-release", ["release", "--job", job, "--json"]);
    assert(releasedA.claim === heldA.claim && releasedA.started && releasedA.by === byA, "C13 A release lost ownership/start facts");
    const noWake = snapshot(b, "c13-b-before-request");
    assert(!notices(noWake).length && !waitingNotices(noWake).length, "C13 idle B was notified before its request");
    const afterRelease = state(), releaseRecord = afterRelease.events.find((e: any) => e.seq === releasedA.seq);
    assert(releaseRecord?.kind === "release" && afterRelease.claims[0]?.becameHolderAt === releaseRecord.ts, "C13 B did not become holder at A's release");
    const turnLog = readFileSync(logPath);
    const deadline = new Date(Date.parse(releaseRecord.ts) + 600_000), hhmm = `${String(deadline.getHours()).padStart(2, "0")}:${String(deadline.getMinutes()).padStart(2, "0")}`;
    const line = `your machine turn has come (claim ${heldB.claim}, ${job}): run isc wait --job ${job} --timeout 1 by ${hhmm} or it passes to the next claim`;
    await plan("c13-b-turn"); await prompt(b, "C13 B's next ordinary request after A released");
    const first = notices(snapshot(b, "c13-b-turn")), firstCalls = requests("c13-b-turn");
    assert(first.length === 1 && first[0].data.text.includes(line), `C13 next request lacks the exact stored turn/deadline: ${JSON.stringify(first)}`);
    assert(firstCalls.length === 1 && visible(firstCalls[0], first[0].data.text), "C13 first request did not receive its stored notice");
    await plan("c13-b-unchanged"); await prompt(b, "C13 unchanged turn is not stored twice");
    const repeated = snapshot(b, "c13-b-unchanged"), again = notices(repeated);
    assert(again.length === 1 && again[0].id === first[0].id && again[0].data.metadata.stored_notice.key === first[0].data.metadata.stored_notice.key, "C13 unchanged turn duplicated its stored row/key");
    assert(!waitingNotices(repeated).length, "C13 unchanged turn left a duplicate waiting notice");
    const other = snapshot(a, "c13-a-after-b-turn"), wrongTarget = `your machine turn has come (claim ${heldB.claim},`;
    assert(!notices(other).some((r: any) => r.data.text.includes(wrongTarget)) && !waitingNotices(other).some((r: any) => r.payload.text.includes(wrongTarget)), "C13 B's turn notice reached A");
    assert(readFileSync(logPath).equals(turnLog) && !state().claims[0]?.start, "C13 notice wrote to the queue or auto-started B");
    const grantedB = await native(b, projects[1]!, "c13-b-start", ["wait", "--job", job, "--timeout", "1", "--json"]);
    assert(grantedB.result === "granted" && !grantedB.alreadyStarted && grantedB.claim === heldB.claim && grantedB.claimRef === heldB.claimRef && grantedB.warning === null, "C13 B did not receive its own new clean grant");
    assert(state().claims[0]?.start?.seq === grantedB.start, "C13 B's reported start is not accepted");
    const releasedB = await native(b, projects[1]!, "c13-b-release", ["release", "--job", job, "--json"]);
    assert(releasedB.claim === heldB.claim && releasedB.started && releasedB.by === byB, "C13 B release lost ownership/start facts");
    const final = state();
    assert(!final.claims.length && !final.pendingWarning && !final.messages.length && !final.warnings.length, "C13 final queue is not clean/non-message state");
    for (const p of final.participants) assert(!unreadFor(final, p).length, "C13 queue records entered unread");
    save("c13-events.json", final.events);
    const probeFile = join(home, "c13-terminal-env.json"); let terminal: any, terminalError: unknown;
    try {
      terminal = (await api("POST", "/api/pty", { command: process.execPath, args: ["--no-env-file", "-e", envProbeSource(probeFile)], cwd: projects[1], title: "ISC C13 own environment probe" }, projects[1])).data;
      assert(terminal?.id && terminal.pid > 0, "C13 terminal was not created");
      const exited = await until("C13 terminal exit", async () => {
        const info = (await api("GET", `/api/pty/${terminal.id}`, undefined, projects[1])).data;
        return info.status === "exited" ? info : false;
      });
      const environment = existsSync(probeFile) ? JSON.parse(readFileSync(probeFile, "utf8")) : null;
      save("c13-terminal.json", { created: terminal, exited, environment, servicePID });
      assert(exited.exitCode === 0 && environment !== null, "C13 terminal probe did not settle and write its result");
      assert(environment.host === null, "C13 terminal inherited ISC_HOST_PID");
    } catch (error) { terminalError = error; throw error; }
    finally {
      if (terminal?.id) try { await api("DELETE", `/api/pty/${terminal.id}`, undefined, projects[1]); }
      catch (error) { save("c13-terminal-cleanup-error.json", { id: terminal.id, error: String(error) }); if (!terminalError) throw error; }
    }
    const inventory = await Promise.all(projects.map(async (dir) => (await api("GET", "/api/plugin", undefined, dir)).data.filter((p: any) => p.id === "isc")));
    save("c13-inventory.json", inventory);
    assert(inventory.every((p) => p.length === 1 && resolve(p[0].source.path).toLowerCase() === resolve(packet, "server.ts").toLowerCase()), "C13 Locations did not load the one candidate packet entry");
    return { a, b, locations: projects, servicePID, job, heldA, startedA, heldB, releasedA, grantedB, releasedB,
      stored: first[0].id, key: first[0].data.metadata.stored_notice.key, turnLine: line, becameHolderAt: releaseRecord.ts,
      timeoutUnit: "milliseconds: host8408 tool/plugin/shell.ts:59–61 and shell.ts:392; 2100000=35min (source, not a 35min wait)",
      terminal: "c13-terminal.json", receipts: ["c13-events.json", "c13-b-before-request.json", "c13-b-turn.json", "c13-b-unchanged.json", "c13-a-after-b-turn.json", "c13-inventory.json"] };
  },
};

try {
  const delta = relative(resolve(home), resolve(root));
  assert(delta && !delta.startsWith("..") && !delta.includes(":"), "ISC root escapes the scratch home");
  const { resolveConfig } = await import(pathToFileURL(join(packet, "src", "plugin", "startup.ts")).href);
  const cfg = await resolveConfig(projects[0], (m: string) => appendFileSync(join(out, "config-check.txt"), m + "\n"));
  assert(cfg?.root === root, "packet resolver did not resolve the preseeded scratch ISC root");
  if (casesText.split(",").map(Number).includes(12)) assert(cfg.archive.enabled, "C12 automatic archive pass is disabled");
  result.resolvedRoot = cfg.root;
  for (const id of casesText.split(",").map(Number)) {
    const entry: any = { id, began: new Date().toISOString(), pass: false }; result.cases.push(entry);
    try { assert(cases[id], `case ${id} not yet implemented`); entry.evidence = await cases[id]!(); entry.pass = true; }
    catch (error) { entry.error = String(error); entry.stack = (error as Error).stack; throw error; }
    finally { entry.finished = new Date().toISOString(); save("walk.json", result); }
  }
  // Functional scale fixture only. Unasked timing measurements would require host admission under ruling11568.
  const bench = join(home, "scan-root"), jobDir = join(bench, "scale", "fixture"); mkdirSync(jobDir, { recursive: true });
  const { nowTs } = await import(pathToFileURL(join(packet, "src/core/model.ts")).href);
  const ts = nowTs(), by = "p0@scale:ses_scale0";
  const events: any[] = [{ seq: 1, kind: "job_open", ts, by, title: "synthetic scan scale" }];
  for (let n = 0; n < 58; n++) events.push({ seq: n + 2, kind: "join", ts, by: `p${n}@scale:ses_scale${n}`, groups: ["main"], start_at: 1 });
  while (events.length < 6700) events.push({ seq: events.length + 1, kind: "message", ts, by, group: "main", tag: "STATUS", subject: "synthetic", body: "private fixture" });
  const log = events.map((e) => JSON.stringify(e) + "\n").join("");
  writeFileSync(join(jobDir, "events.jsonl"), log); writeFileSync(join(jobDir, "plan.md"), "");
  const { scanRoot, resetCache } = await import(pathToFileURL(join(packet, "src/plugin/notice.ts")).href); resetCache();
  const jobs = await scanRoot(bench, "ses_scale1", () => {}); assert(jobs.length === 1, "synthetic scan fixture not recognized");
  result.scan = { synthetic: true, events: 6700, participants: 58, bytes: Buffer.byteLength(log), jobs: jobs.length, timingMeasured: false };
  save("scan-functional.json", result.scan);
  const hooks = jsonLines("hooks.jsonl");
  assert(hooks.length && hooks.every((h) => h.equal), "hook-entry/exit fields differ across ISC");
  assert(!jsonLines("observer-errors.jsonl").length, "observer failed");
  result.pass = true;
} catch (error) { result.error = String(error); process.exitCode = 1; }
finally { await fetch(provider + "/__release", { method: "POST" }).catch(() => {}); result.finished = new Date().toISOString(); save("walk.json", result); }
console.log(JSON.stringify({ pass: result.pass, cases: result.cases.map((c: any) => ({ id: c.id, pass: c.pass, error: c.error })) }));
