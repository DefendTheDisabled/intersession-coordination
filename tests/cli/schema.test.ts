/**
 * Public machine-interface schema conformance.
 *
 * The package publishes a JSON Schema Draft 2020-12 output contract.
 * Asserting fields one at a time (as the other CLI tests do) cannot establish
 * conformance to it: the schema encodes `unevaluatedProperties: false`, safe-integer
 * bounds, identity grammars, the mandatory `main`, and the `advancing`/`readRecordSeq`
 * pairing — constraints no hand-written assertion set reliably covers.
 *
 * The checked-in schema is loaded directly. Relations the schema cannot express
 * are asserted separately at the bottom.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUN = process.execPath; // subprocesses use the runtime selected for this suite
const CLI = join(import.meta.dir, "..", "..", "src", "cli", "isc.ts");
const SCHEMA = join(import.meta.dir, "..", "..", "schemas", "cli-output.schema.json");
const A = "Writer-Primary@demo:ses_alpha";
const B = "Writer-Second@demo:ses_beta";

let validate: ValidateFunction;
let root: string;
let xdg: string;
let cwd: string;

beforeAll(async () => {
  const schema = JSON.parse(await readFile(SCHEMA, "utf8"));
  validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
});

interface Run { code: number; stdout: string; stderr: string }
function isc(args: string[], script = CLI): Promise<Run> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? "", XDG_CONFIG_HOME: xdg,
  };
  return new Promise((resolve, reject) => {
    const c = spawn(BUN, ["--no-env-file", "run", script, ...args], { cwd, env, windowsHide: true });
    let stdout = ""; let stderr = "";
    c.stdout.on("data", (d) => { stdout += String(d); });
    c.stderr.on("data", (d) => { stderr += String(d); });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Validate against the published schema, surfacing Ajv's errors when it fails. */
function conforms(payload: unknown): void {
  const ok = validate(payload);
  if (!ok) {
    throw new Error(
      `output violates §6.4:\n${(validate.errors ?? []).map((e) => `  ${e.instancePath || "/"} ${e.message}`).join("\n")}\n` +
      `payload: ${JSON.stringify(payload)}`,
    );
  }
}

const R = (...args: string[]): string[] => ["--root", root, ...args];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-schema-root-"));
  xdg = await mkdtemp(join(tmpdir(), "isc-schema-xdg-"));
  cwd = await mkdtemp(join(tmpdir(), "isc-schema-cwd-"));
});
afterEach(async () => {
  for (const d of [root, xdg, cwd]) await rm(d, { recursive: true, force: true });
});

describe("the public schema is loadable and compiles", () => {
  test("it is Draft 2020-12 with the eleven documented output shapes", async () => {
    const schema = JSON.parse(await readFile(SCHEMA, "utf8")) as Record<string, unknown>;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect((schema.oneOf as unknown[])).toHaveLength(11);
  });

  test("it rejects a payload that hand-written assertions would pass", () => {
    // `unevaluatedProperties: false` is exactly the class of constraint an
    // assertion-by-assertion test cannot catch.
    expect(() => conforms({ command: "list", job: "/j", events: [], shown: 0, cursor: 0, unread: 0, extra: 1 })).toThrow();
    expect(() => conforms({ command: "list", job: "/j", events: [], shown: 0, cursor: 0, unread: 0 })).not.toThrow();
  });

  test("queue schemas reject a command token without the required coordination facts", () => {
    for (const command of ["hold", "wait", "release", "queue"]) expect(() => conforms({ command })).toThrow();
  });
});

describe("real CLI --json output conforms to §6.4", () => {
  beforeEach(async () => {
    await isc(R("init", "--job", "demo/j", "--uuid", A, "--title", "T"));
    await isc(R("join", "--job", "demo/j", "--uuid", B, "--start", "1"));
  });

  test("listOutput, including every event kind", async () => {
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "status", "--subject", "s", "body"));
    await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta"));
    await isc(R("dismiss", "--job", "demo/j", "--uuid", "ses_beta", "--through", "5", "--reason", "late"));
    await isc(R("leave", "--job", "demo/j", "--uuid", "ses_beta"));
    await isc(R("close", "--job", "demo/j", "--uuid", "ses_alpha", "--note", "done"));
    expect((await isc(R("reopen", "--job", "demo/j", "--uuid", A, "--reason", "resume"))).code).toBe(0);

    const r = await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--json"));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { events: { kind: string }[] };
    conforms(out);
    expect(out.events.some((e) => e.kind === "reopen")).toBe(true);
    expect(() => conforms({ ...out, events: [{ seq: 1, kind: "reopen", ts: "2026-10-30T00:00:00.000+00:00", by: A }] })).toThrow();
    // job_open, join, join, message, read, dismiss, leave, job_close
    expect(new Set(out.events.map((e) => e.kind)).size).toBeGreaterThanOrEqual(6);
  });

  test("readOutput in both the advancing and non-advancing forms", async () => {
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "T", "hello"));

    const peek = JSON.parse((await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--no-advance", "--json"))).stdout);
    conforms(peek);
    expect(peek.advancing).toBe(false);
    expect(peek.readRecordSeq).toBeNull();

    const consume = JSON.parse((await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--json"))).stdout);
    conforms(consume);
    expect(consume.advancing).toBe(true);
    // A prose-level relation the schema cannot express (§6.4 closing paragraph).
    expect(consume.cursorAfter).toBeGreaterThan(consume.cursorBefore);
  });

  test("statusJobOutput and statusRootOutput", async () => {
    conforms(JSON.parse((await isc(R("status", "--job", "demo/j", "--json"))).stdout));
    conforms(JSON.parse((await isc(R("status", "--json"))).stdout));
  });

  test("viewOutput and statusArchivedOutput use real output and closed source-specific shapes", async () => {
    const live = JSON.parse((await isc(R("view", "--job", "demo/j", "--json"))).stdout); conforms(live);
    expect(live.planChanged).toMatchObject({ source: "file", format: "iso" }); conforms({ ...live, planChanged: null });
    expect(() => conforms({ ...live, planChanged: { source: "edit", ts: live.planChanged.ts, by: A } })).toThrow();
    expect(() => conforms({ ...live, planChanged: { ...live.planChanged, by: A } })).toThrow();
    expect((await isc(R("edit", "--job", "demo/j", "--uuid", A, "--file", "plan.md", "--reason", "plan"))).code).toBe(0);
    expect((await isc(R("edit-done", "--job", "demo/j", "--uuid", A, "--file", "plan.md"))).code).toBe(0);
    const edited = JSON.parse((await isc(R("view", "--job", "demo/j", "--json"))).stdout); conforms(edited);
    expect(edited.planChanged).toMatchObject({ source: "edit", by: A });
    const file = join(root, "demo", "j", "plan.md"), later = new Date(Date.parse(edited.planChanged.ts) + 1000);
    await (await import("node:fs/promises")).utimes(file, later, later);
    const newer = JSON.parse((await isc(R("view", "--job", "demo/j", "--json"))).stdout); conforms(newer);
    expect(newer.planChanged.fileTime).toMatchObject({ source: "file", format: "iso" });
    expect(() => conforms({ ...live, archive: "/not-live" })).toThrow();
    expect(() => conforms({ ...live, participants: [{ ...live.participants[0], lastRecordTs: undefined }] })).toThrow();
    await isc(R("leave", "--job", "demo/j", "--uuid", "ses_beta"));
    await isc(R("close", "--job", "demo/j", "--uuid", "ses_alpha"));
    const log = join(root, "demo", "j", "events.jsonl");
    const old = (await readFile(log, "utf8")).replace(/"ts":"[^"]+"/g, '"ts":"2026-01-01T00:00:00.000-06:00"');
    const { writeFile } = await import("node:fs/promises"); await writeFile(log, old);
    expect((await isc(R("archive", "--job", "demo/j"))).code).toBe(0);
    const archived = await isc(R("view", "--job", "demo/j", "--archive", "--json")); expect(archived.code).toBe(0);
    const doc = JSON.parse(archived.stdout); conforms(doc);
    expect(doc.planChanged.fileTime).toMatchObject({ source: "file", format: "tar-listing" });
    const missing = { ...doc }; delete missing.archive; expect(() => conforms(missing)).toThrow();
    expect(() => conforms({ ...doc, job: { ...doc.job, status: "open" } })).toThrow();
    await writeFile(join(root, "demo", "_archive", "bad.tar.gz"), "broken");
    const status = await isc(R("status", "--archived", "--json")); expect(status.code).toBe(0);
    const result = JSON.parse(status.stdout); conforms(result); expect(result.unreadable).toHaveLength(1);
    expect(() => conforms({ ...result, unreadable: [{ archive: "/a" }] })).toThrow();
    expect(() => conforms({ ...result, jobs: [{ ...result.jobs[0], extra: true }] })).toThrow();
  });

  test("queue outputs and all four queue event alternatives conform to the same published schema", async () => {
    const args = (command: string, session?: string, ...rest: string[]) => R(command, "--job", "demo/j", ...(session ? ["--uuid", session] : []), "--json", ...rest);
    for (const session of ["ses_alpha", "ses_beta"]) {
      const h = await isc(args("hold", session === "ses_alpha" ? A : B, "--class", "timing", "--eta", "10", "--director", A, "schema work"));
      expect(h.code).toBe(0); conforms(JSON.parse(h.stdout));
    }
    const queued = await isc(args("wait", "ses_beta", "--timeout", "1"), join(import.meta.dir, "../helpers/queue-fast-cli.ts"));
    expect(queued.code).toBe(4); expect(queued.stdout).toBe("");
    const start = await isc(args("wait", "ses_alpha", "--timeout", "1")); expect(start.code).toBe(0); conforms(JSON.parse(start.stdout));
    const queue = await isc(args("queue")); expect(queue.code).toBe(0); conforms(JSON.parse(queue.stdout));
    const release = await isc(args("release", "ses_alpha")); expect(release.code).toBe(0); conforms(JSON.parse(release.stdout));
    const listed = await isc(args("list", "ses_beta")); expect(listed.code).toBe(0);
    const payload = JSON.parse(listed.stdout); conforms(payload);
    for (const kind of ["claim", "wait", "start", "release"]) expect(payload.events.some((e: { kind: string }) => e.kind === kind)).toBe(true);
  });

  test("the queue gate's success is a separate shape, with no holder if there is no job", async () => {
    const gate = async () => {
      const r = await isc(R("queue", "--gate", "--json"));
      expect(r.code).toBe(0); const out = JSON.parse(r.stdout); conforms(out); return out;
    };
    const absent = await gate(); expect(absent).toMatchObject({ job: null, holder: null });
    expect((await isc(R("init", "--job", "global/host-queue-1", "--uuid", A))).code).toBe(0);
    const empty = await gate(); expect(empty.holder).toBeNull(); expect(empty.job).not.toBeNull();
    expect((await isc(R("hold", "--class", "load", "--eta", "10", "--uuid", A, "schema gate"))).code).toBe(0);
    const held = await gate(); expect(held.holder).not.toBeNull();
    expect(() => conforms({ ...held, job: null })).toThrow();
    expect(() => conforms({ ...held, gate: "locked" })).toThrow();
    expect(() => conforms({ ...held, holder: { ...held.holder, purpose: "not in the gate shape" } })).toThrow();
  });

  test("releaseOutput pairs started with its timestamp for own and forced release", async () => {
    for (const forced of [false, true]) for (const started of [false, true]) {
      const h = await isc(R("hold", "--job", "demo/j", "--uuid", A, "--class", "timing", "--eta", "1", "--json", "schema work"));
      expect(h.code).toBe(0);
      const claim = JSON.parse(h.stdout).claim;
      if (started) expect((await isc(R("wait", "--job", "demo/j", "--uuid", "ses_alpha", "--timeout", "1", "--json"))).code).toBe(0);
      const identity = forced ? ["--uuid", "ses_beta", "--claim", String(claim), "--force", "--reason", "schema release"] : ["--uuid", "ses_alpha"];
      const r = await isc(R("release", "--job", "demo/j", ...identity, "--json"));
      expect(r.code).toBe(0);
      const payload = JSON.parse(r.stdout);
      conforms(payload); expect(payload.started).toBe(started);
      expect(payload.startedAt === null).toBe(!started);
      expect(() => conforms({ ...payload, started: !started })).toThrow();
      const missing = { ...payload }; delete missing.startedAt;
      expect(() => conforms(missing)).toThrow();
    }
  });

  test("an empty selection still conforms", async () => {
    conforms(JSON.parse((await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--unread", "--json"))).stdout));
    conforms(JSON.parse((await isc(R("read", "--job", "demo/j", "--uuid", "ses_beta", "--no-advance", "--json"))).stdout));
  });

  test("boundary content — astral text, a 16-group join, and a 32-code-point tag", async () => {
    const groups = ["main", ...Array.from({ length: 15 }, (_, i) => `g${i}`)].join(",");
    await isc(R("join", "--job", "demo/j", "--uuid", "Wide@demo:ses_wide", "--groups", groups, "--start", "1"));
    await isc(R("write", "--job", "demo/j", "--uuid", "ses_alpha", "--tag", "\u{1D54F}".repeat(32),
      "--subject", "\u{1D54F} astral \u0001control", "\u{1D54F}".repeat(50)));

    const out = JSON.parse((await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--json"))).stdout);
    conforms(out);
    const wide = (out.events as { kind: string; groups?: string[] }[]).find((e) => e.groups?.length === 16);
    expect(wide).toBeTruthy();

    const st = JSON.parse((await isc(R("status", "--job", "demo/j", "--json"))).stdout);
    conforms(st);
  });

  test("success writes JSON only to stdout, and JSON-capable errors leave stdout empty", async () => {
    const ok = await isc(R("status", "--job", "demo/j", "--json"));
    expect(() => JSON.parse(ok.stdout)).not.toThrow();
    expect(ok.stdout.endsWith("\n")).toBe(true);
    expect(ok.stdout.trimEnd().split("\n")).toHaveLength(1); // exactly one JSON value

    const bad = await isc(R("status", "--job", "demo/absent", "--json"));
    expect(bad.code).not.toBe(0);
    expect(bad.stdout).toBe("");
    const err = JSON.parse(bad.stderr.trimEnd().split("\n").pop() as string);
    expect(err).toMatchObject({ ok: false });
    expect(err.error.code).toBe("NOT_FOUND");
  });

  test("job paths are normalized absolute regardless of how the job was addressed", async () => {
    const dir = join(root, "demo", "j");
    for (const token of ["demo/j", dir]) {
      const out = JSON.parse((await isc(R("list", "--job", token, "--uuid", "ses_alpha", "--json"))).stdout);
      conforms(out);
      expect(out.job).toBe(dir);
    }
  });
});
