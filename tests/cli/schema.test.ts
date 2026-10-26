/**
 * §6.4 machine-interface schema oracle — AC24.
 *
 * The SPEC publishes a JSON Schema Draft 2020-12 as "the public output contract".
 * Asserting fields one at a time (as the other CLI tests do) cannot establish
 * conformance to it: the schema encodes `unevaluatedProperties: false`, safe-integer
 * bounds, identity grammars, the mandatory `main`, and the `advancing`/`readRecordSeq`
 * pairing — constraints no hand-written assertion set reliably covers.
 *
 * The schema is EXTRACTED FROM THE SPEC rather than copied, so it cannot drift from
 * the contract it is supposed to enforce. AC24 also names relations the schema cannot
 * express; those are asserted separately at the bottom.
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
const SPEC = process.env.ISC_SPEC_PATH ?? join(import.meta.dir, "..", "..", "..", "Artifacts_Agents", "SPEC", "SPEC-ISC.md");
const A = "Principal-Opus@demo:ses_alpha";
const B = "Principal-GPT@demo:ses_beta";

/** Pull the §6.4 schema out of the SPEC so it can never drift from the contract. */
export function extractSchema(specText: string): object {
  const marker = "The public output contract is JSON Schema Draft 2020-12:";
  const at = specText.indexOf(marker);
  if (at < 0) throw new Error("SPEC no longer contains the §6.4 schema marker");
  const open = specText.indexOf("```json", at);
  const start = specText.indexOf("\n", open) + 1;
  const end = specText.indexOf("```", start);
  return JSON.parse(specText.slice(start, end)) as object;
}

let validate: ValidateFunction;
let root: string;
let xdg: string;
let cwd: string;

beforeAll(async () => {
  const schema = extractSchema(await readFile(SPEC, "utf8"));
  validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
});

interface Run { code: number; stdout: string; stderr: string }
function isc(args: string[]): Promise<Run> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? "", XDG_CONFIG_HOME: xdg,
  };
  return new Promise((resolve, reject) => {
    const c = spawn(BUN, ["run", CLI, ...args], { cwd, env, windowsHide: true });
    let stdout = ""; let stderr = "";
    c.stdout.on("data", (d) => { stdout += String(d); });
    c.stderr.on("data", (d) => { stderr += String(d); });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Validate against the SPEC schema, surfacing Ajv's errors when it fails. */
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

describe("the SPEC schema is extractable and compiles", () => {
  test("it is Draft 2020-12 with the four documented output shapes", async () => {
    const schema = extractSchema(await readFile(SPEC, "utf8")) as Record<string, unknown>;
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect((schema.oneOf as unknown[])).toHaveLength(4);
  });

  test("it rejects a payload that hand-written assertions would pass", () => {
    // `unevaluatedProperties: false` is exactly the class of constraint an
    // assertion-by-assertion test cannot catch.
    expect(() => conforms({ command: "list", job: "/j", events: [], shown: 0, cursor: 0, unread: 0, extra: 1 })).toThrow();
    expect(() => conforms({ command: "list", job: "/j", events: [], shown: 0, cursor: 0, unread: 0 })).not.toThrow();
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

    const r = await isc(R("list", "--job", "demo/j", "--uuid", "ses_alpha", "--json"));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { events: { kind: string }[] };
    conforms(out);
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
