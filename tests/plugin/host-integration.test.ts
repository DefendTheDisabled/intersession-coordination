/**
 * Pinned-host integration — SPEC-ISC v0.6 §8.1, §8.2, §8.5. Covers AC20, AC21, AC28
 * and the Phase 3 gate's step 1.
 *
 * Signatures verified against OpenCode commit 39cedef22dcee8d00127a3c9a96db2ec9530c1e1
 * (acf-main; v0.5: a818d0ee) at packages/plugin/src/index.ts:267 (event), :334 (shell.env),
 * :408 (messages.transform) and :463 (session.compacting), with trigger sites at
 * session/prompt.ts:1299 and :2824, session/compaction.ts:533-552, tool/shell.ts:472,
 * plugin/pty-environment.ts:18 and plugin/index.ts:276 (event, not awaited).
 * The real host itself is exercised by tests/host/t15-host.ts (CP-int-001 T15).
 *
 * These tests deliberately construct the MINIMAL message shape §8.5 describes —
 * narrower than the declared SDK `Message`/`Part` types — because that narrowness is
 * the actual host dependency and must be exercised rather than asserted away.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCache } from "../../src/plugin/notice.js";

const A = "Principal-Opus@demo:ses_a";
const B = "Principal-GPT@demo:ses_b";
const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

/** The host's ascending message-ID grammar (§8.1 item 2). */
const MSG_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

// Imported, never redeclared: a local copy of the host shapes would drift from the
// §8.1 contract silently.
import type { HostMessage } from "../../src/plugin/index.js";

/** The minimal shape the pinned conversion path actually reads: role, id, text. */
const userMsg = (sessionID: string, text: string, agent?: string): HostMessage => ({
  info: { id: `msg_${"0".repeat(12)}${"a".repeat(14)}`, role: "user", sessionID, ...(agent ? { agent } : {}) },
  parts: [{ type: "text", text }],
});
const syntheticMsg = (sessionID: string, text: string): HostMessage => ({
  info: { id: `msg_${"1".repeat(12)}${"b".repeat(14)}`, role: "user", sessionID },
  parts: [{ type: "text", text, synthetic: true }],
});

let root: string;
let xdg: string;
let prevXdg: string | undefined;

async function makeJob(project: string, id: string, log: string): Promise<void> {
  const dir = join(root, project, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), log, "utf8");
  await writeFile(join(dir, "plan.md"), "", "utf8");
}

const OPENED =
  L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
  L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
  L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 });
const WITH_UNREAD = OPENED + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "STATUS", subject: "baseline green", body: "b" });

/** Load the plugin fresh with an isolated config so the real isc.jsonc is never touched. */
async function loadPlugin(): Promise<Record<string, unknown>> {
  const { iscPlugin } = await import("../../src/plugin/index.js");
  return iscPlugin({ directory: root });
}

beforeEach(async () => {
  resetCache();
  root = await mkdtemp(join(tmpdir(), "isc-host-root-"));
  xdg = await mkdtemp(join(tmpdir(), "isc-host-xdg-"));
  await mkdir(join(xdg, "opencode"), { recursive: true });
  await writeFile(join(xdg, "opencode", "isc.jsonc"), `{ "root": ${JSON.stringify(root)} }\n`, "utf8");
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
});
afterEach(async () => {
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
  await rm(root, { recursive: true, force: true });
  await rm(xdg, { recursive: true, force: true });
});

describe("§8.5 policy functions, tested directly", () => {
  // These were exported with no consumer at all — not even a test. They are the
  // load-bearing seams: a wrong `info.agent` corrupts SAMS's resolveAgentName, which
  // can durably write sessions.primary_agent. Covering them only through the whole
  // transform left the policy itself unasserted.
  test("agentField copies the agent from the latest NON-synthetic user message", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    expect(agentField([userMsg("s", "older", "principal-opus")])).toEqual({ agent: "principal-opus" });
    // The LATEST qualifying base wins.
    expect(agentField([userMsg("s", "a", "first"), userMsg("s", "b", "second")])).toEqual({ agent: "second" });
    // A synthetic message is not a base, so it cannot shadow the real one.
    expect(agentField([userMsg("s", "a", "real"), syntheticMsg("s", "<reminder/>")])).toEqual({ agent: "real" });
  });

  test("agentField OMITS the field rather than emitting a falsy or invented identity", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    for (const input of [[], [syntheticMsg("s", "x")], [userMsg("s", "no agent")]]) {
      const r = agentField(input);
      expect("agent" in r).toBe(false);
      expect(JSON.stringify(r)).toBe("{}"); // never undefined, null, or "isc"
    }
  });

  test("a message with a mix of synthetic and non-synthetic parts still qualifies as a base", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    const mixed: HostMessage = {
      info: { id: "m", role: "user", sessionID: "s", agent: "mixed" },
      parts: [{ type: "text", text: "a", synthetic: true }, { type: "text", text: "b" }],
    };
    expect(agentField([mixed])).toEqual({ agent: "mixed" });
  });

  test("only user-role messages are eligible bases", async () => {
    const { agentField } = await import("../../src/plugin/index.js");
    const assistant: HostMessage = { info: { id: "m", role: "assistant", sessionID: "s", agent: "nope" }, parts: [{ type: "text", text: "x" }] };
    expect(agentField([assistant])).toEqual({});
  });

  test("resolveSessionId requires one consistent session across every record", async () => {
    const { resolveSessionId } = await import("../../src/plugin/index.js");
    expect(resolveSessionId([userMsg("ses_a", "x"), syntheticMsg("ses_a", "y")])).toBe("ses_a");
    expect(resolveSessionId([])).toBeNull();
    expect(resolveSessionId([userMsg("ses_a", "x"), userMsg("ses_b", "y")])).toBeNull();
    expect(resolveSessionId([{ info: { id: "m", role: "user" }, parts: [] }])).toBeNull();
  });

  test("noticeMessageId matches the host grammar, is unique, and ascends", async () => {
    const { noticeMessageId } = await import("../../src/plugin/index.js");
    const ids = Array.from({ length: 200 }, () => noticeMessageId());
    for (const id of ids) expect(MSG_ID.test(id)).toBe(true);
    expect(new Set(ids).size).toBe(200);
    // The 12-hex prefix is the host's ascending component.
    const prefixes = ids.map((i) => i.slice(4, 16));
    expect([...prefixes]).toEqual([...prefixes].sort());
  });
});

describe("plugin surface (§8)", () => {
  test("registers ZERO tools and exposes exactly the four §8.1 hooks", async () => {
    const hooks = await loadPlugin();
    expect(Object.keys(hooks).sort()).toEqual([
      "event", "experimental.chat.messages.transform", "experimental.session.compacting", "shell.env",
    ]);
    expect("tool" in hooks).toBe(false);
    for (const k of Object.keys(hooks)) expect(typeof hooks[k]).toBe("function");
  });
});

describe("shell.env qualification (§8.2, AC28)", () => {
  test("D5 terminal host PID is blanked even when configuration is invalid", async () => {
    await writeFile(join(xdg, "opencode", "isc.jsonc"), "{invalid}");
    const hooks = await loadPlugin(), output = { env: { ISC_HOST_PID: "inherited" } };
    await (hooks["shell.env"] as (i: unknown, o: unknown) => Promise<void>)({ cwd: root }, output);
    expect(output.env).toEqual({ ISC_HOST_PID: "" });
  });
  test("the session-bearing agent-shell shape receives ISC_ROOT, ISC_SESSION, ISC_HOST_PID and absolute ISC_CLI", async () => {
    const hooks = await loadPlugin();
    const out = { env: {} as Record<string, string> };
    await (hooks["shell.env"] as (i: unknown, o: unknown) => Promise<void>)(
      { cwd: root, sessionID: "ses_b", callID: "call_1" }, out,
    );
    expect(out.env.ISC_ROOT).toBe(root);
    expect(out.env.ISC_SESSION).toBe("ses_b");
    expect(out.env.ISC_HOST_PID).toBe(String(process.pid));
    expect(out.env.ISC_CLI?.endsWith(join("src", "cli", "isc.ts"))).toBe(true);
    expect(out.env.ISC_CLI?.startsWith("/") || /^[A-Za-z]:/.test(out.env.ISC_CLI as string)).toBe(true);
  });

  test("both PTY shapes receive ISC_ROOT and blank even an inherited ISC_HOST_PID", async () => {
    const hooks = await loadPlugin();
    for (const input of [{ cwd: root }, { cwd: root, callID: "c" }]) {
      const out = { env: { ISC_HOST_PID: "424242" } as Record<string, string> };
      await (hooks["shell.env"] as (i: unknown, o: unknown) => Promise<void>)(input, out);
      expect(out.env.ISC_ROOT).toBe(root);
      expect("ISC_SESSION" in out.env).toBe(false);
      expect("ISC_CLI" in out.env).toBe(false);
      expect(out.env.ISC_HOST_PID).toBe("");
    }
  });
});

describe("transform injection shape (§8.1, §8.5, AC21)", () => {
  test("mutates the host's OWN array in place by push, never replacing the reference", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [userMsg("ses_b", "do the thing")];
    const output = { messages };
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, output);

    expect(output.messages).toBe(messages); // the host retains its original reference
    expect(messages).toHaveLength(2);
    expect(messages[0]!.parts[0]!.text).toBe("do the thing"); // never unshift
    const notice = messages[1] as HostMessage;
    expect(notice.info.role).toBe("user");
    expect(notice.info.sessionID).toBe("ses_b");
    expect(MSG_ID.test(notice.info.id as string)).toBe(true);
    expect(notice.parts).toHaveLength(1);
    expect(notice.parts[0]!.synthetic).toBe(true);
    expect(notice.parts[0]!.type).toBe("text");
    expect(notice.parts[0]!.text).toContain("<isc:notice>");
    expect(notice.parts[0]!.text).toContain("demo/j1");
  });

  test("info.agent is inherited from the base user message", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [userMsg("ses_b", "older", "principal-opus"), syntheticMsg("ses_b", "<reminder/>")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    expect((messages[2] as HostMessage).info.agent).toBe("principal-opus");
  });

  test("with an ALL-SYNTHETIC input the agent field is OMITTED, not undefined, null, or 'isc'", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [syntheticMsg("ses_b", "<reminder/>")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    const info = (messages[1] as HostMessage).info;
    expect("agent" in info).toBe(false);
    expect(JSON.stringify(info)).not.toContain("isc");
  });

  test("a base message whose own agent is absent yields an omitted field", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [userMsg("ses_b", "no agent field")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    expect("agent" in (messages[1] as HostMessage).info).toBe(false);
  });

  test("generated notice IDs are unique across many injections", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const ids = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const messages: HostMessage[] = [userMsg("ses_b", `turn ${i}`)];
      await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
      const id = (messages[1] as HostMessage).info.id as string;
      expect(MSG_ID.test(id)).toBe(true);
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }
    expect(ids.size).toBe(40);
  });

  test("a non-participant, and a session with no unread, receive nothing", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    for (const s of ["ses_never", "ses_a"]) {
      const messages: HostMessage[] = [userMsg(s, "hello")];
      await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
      expect(messages).toHaveLength(1);
    }
  });

  test("an empty array, a missing first session ID, and a mixed-session array are no-ops", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const transform = hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>;

    const empty: HostMessage[] = [];
    await transform({}, { messages: empty });
    expect(empty).toHaveLength(0);

    const noSession: HostMessage[] = [{ info: { id: "x", role: "user" }, parts: [{ type: "text", text: "t" }] }];
    await transform({}, { messages: noSession });
    expect(noSession).toHaveLength(1);

    const mixed: HostMessage[] = [userMsg("ses_b", "a"), userMsg("ses_other", "b")];
    await transform({}, { messages: mixed });
    expect(mixed).toHaveLength(2);
  });
});

describe("compaction suppression (§8.2, AC20)", () => {
  test("exactly the immediately following transform is suppressed, and it consumes the marker", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const transform = hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>;
    const compacting = hooks["experimental.session.compacting"] as (i: unknown, o: unknown) => Promise<void>;

    const before: HostMessage[] = [userMsg("ses_b", "t")];
    await transform({}, { messages: before });
    expect(before).toHaveLength(2); // notices work normally

    const out = { context: [] as string[] };
    await compacting({ sessionID: "ses_b" }, out);
    expect(out.context).toEqual([]); // neither output field is mutated
    expect("prompt" in out).toBe(false);

    const during: HostMessage[] = [userMsg("ses_b", "t")];
    await transform({}, { messages: during });
    expect(during).toHaveLength(1); // suppressed

    const after: HostMessage[] = [userMsg("ses_b", "t")];
    await transform({}, { messages: after });
    expect(after).toHaveLength(2); // marker consumed; notices resume
  });

  test("suppression is per session and does not leak to another session", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    const hooks = await loadPlugin();
    const transform = hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>;
    await (hooks["experimental.session.compacting"] as (i: unknown, o: unknown) => Promise<void>)({ sessionID: "ses_b" }, { context: [] });

    const other: HostMessage[] = [userMsg("ses_a", "t")];
    await transform({}, { messages: other }); // ses_a is the author, so no notice regardless
    const target: HostMessage[] = [userMsg("ses_b", "t")];
    await transform({}, { messages: target });
    expect(target).toHaveLength(1); // ses_b's marker survived the other session's turn
  });
});

describe("closed jobs and fail-closed configuration (§8.3, §9.2, AC20)", () => {
  test("a closed job that still has unread produces a notice", async () => {
    await makeJob("demo", "closed", WITH_UNREAD + L({ seq: 5, kind: "job_close", ts: ts(5), by: A }));
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [userMsg("ses_b", "t")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    expect((messages[1] as HostMessage).parts[0]!.text).toContain("· closed");
  });

  test("invalid configuration disables the scan, the transform, and every shell.env export", async () => {
    await makeJob("demo", "j1", WITH_UNREAD);
    await writeFile(join(xdg, "opencode", "isc.jsonc"), '{ "root": "relative/not/absolute" }', "utf8");
    const hooks = await loadPlugin();

    const out = { env: {} as Record<string, string> };
    await (hooks["shell.env"] as (i: unknown, o: unknown) => Promise<void>)({ cwd: root, sessionID: "ses_b" }, out);
    expect(out.env).toEqual({}); // never guesses a root

    const messages: HostMessage[] = [userMsg("ses_b", "t")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    expect(messages).toHaveLength(1);
  });

  test("an absent root makes the scan an empty successful no-op that creates nothing", async () => {
    const missing = join(tmpdir(), "isc-absent-root-zzz");
    await writeFile(join(xdg, "opencode", "isc.jsonc"), `{ "root": ${JSON.stringify(missing)} }`, "utf8");
    const hooks = await loadPlugin();
    const messages: HostMessage[] = [userMsg("ses_b", "t")];
    await (hooks["experimental.chat.messages.transform"] as (i: unknown, o: unknown) => Promise<void>)({}, { messages });
    expect(messages).toHaveLength(1);
    expect(await Bun.file(missing).exists()).toBe(false);
  });
});
