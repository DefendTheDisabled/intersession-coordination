/**
 * Protocol-markdown front matter — specification §5.3.
 * Covers the AC34 durability/encoding portion and the AC35 shared-predicate portion.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IscError } from "../../src/core/errors.js";
import {
  parseBlock, renderAvailable, renderEditing, replaceSpan, resolveProtocolFile, RESERVED_TMP,
} from "../../src/core/plan.js";

const UUID = "Writer-Primary@sample-work:ses_a";
const TS = "2026-07-28T09:00:00.000-06:00";
const TS2 = "2026-07-28T10:30:00.000-06:00";
const CLAIM = ".lock.isc-tmp-break-2147483647-1700000000";

const dirs: string[] = [];
async function newDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "isc-plan-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return "SUCCESS"; } catch (err) { return (err as IscError).code; }
};

describe("exact block forms (§5.3)", () => {
  test("the available and editing spans are byte-exact and end with the LF after the closing fence", () => {
    expect(renderAvailable(TS)).toBe(`---\nisc-status: available\nisc-updated: "${TS}"\n---\n`);
    expect(renderEditing(UUID, "why", TS, TS2)).toBe(
      `---\nisc-status: editing\nisc-editor: "${UUID}"\nisc-reason: "why"\nisc-since: "${TS}"\nisc-updated: "${TS2}"\n---\n`,
    );
  });

  test("quoted values are exactly JSON.stringify output and decode with JSON.parse", () => {
    for (const reason of ['a: b', "#hash", 'say "hi"', "back\\slash", "café ✓ 𝕏", "trailing "]) {
      const block = renderEditing(UUID, reason, TS, TS);
      const parsed = parseBlock(Buffer.from(block, "utf8"));
      expect(parsed.kind).toBe("editing");
      if (parsed.kind === "editing") expect(parsed.reason).toBe(reason);
    }
  });
});

describe("parsing (§5.3)", () => {
  const P = (s: string) => parseBlock(Buffer.from(s, "utf8"));

  test("an empty file and ordinary markdown have no block", () => {
    expect(P("").kind).toBe("absent");
    expect(P("# Title\n\ntext\n").kind).toBe("absent");
    expect(P("----\nhorizontal rule\n").kind).toBe("absent");
  });

  test("unrelated leading front matter is foreign and is never reinterpreted", () => {
    expect(P("---\ntitle: something\n---\nbody\n").kind).toBe("foreign");
    expect(P("---\nno closing fence\n").kind).toBe("foreign");
  });

  test("a leading fence carrying ISC keys but not conforming is malformed", () => {
    expect(P("---\nisc-status: bogus\n---\n").kind).toBe("malformed");
    expect(P(`---\nisc-status: editing\nisc-editor: "${UUID}"\n---\n`).kind).toBe("malformed");
    expect(P(`---\nisc-status: available\nisc-updated: "not-a-timestamp"\n---\n`).kind).toBe("malformed");
    expect(P(`---\nisc-status: available\nisc-updated: ${TS}\n---\n`).kind).toBe("malformed"); // unquoted
    expect(P(`---\nisc-status: editing\nisc-editor: "not-a-uuid"\nisc-reason: "r"\nisc-since: "${TS}"\nisc-updated: "${TS}"\n---\n`).kind).toBe("malformed");
  });

  test("keys must appear in the specified order", () => {
    const swapped = `---\nisc-status: editing\nisc-reason: "r"\nisc-editor: "${UUID}"\nisc-since: "${TS}"\nisc-updated: "${TS}"\n---\n`;
    expect(P(swapped).kind).toBe("malformed");
  });

  test("the replaceable span is measured in BYTES so non-ASCII reasons do not corrupt the remainder", () => {
    const block = renderEditing(UUID, "café 𝕏", TS, TS);
    const parsed = parseBlock(Buffer.from(`${block}remainder\n`, "utf8"));
    expect(parsed.kind).toBe("editing");
    if (parsed.kind === "editing") expect(parsed.spanEnd).toBe(Buffer.byteLength(block, "utf8"));
  });
});

describe("a file ISC cannot read as UTF-8", () => {
  test("UTF-16 in either byte order, or NUL bytes, is an unsupported encoding, not 'no claim'; UTF-8 with or without a BOM parses", () => {
    const editing = renderEditing(UUID, "why", TS, TS2) + "body\n";
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(editing, "utf16le")]);
    const be = Buffer.from(le); be.swap16();
    for (const buf of [le, be, Buffer.from("plain text\n\u0000more\n")]) expect(parseBlock(buf).kind).toBe("encoding");
    expect(parseBlock(Buffer.from(editing)).kind).toBe("editing");
    expect(parseBlock(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(editing)])).kind).toBe("editing");
    expect(parseBlock(Buffer.from("# Just markdown\n")).kind).toBe("absent");
  });
});

describe("a claim saved by a Windows editor is the same claim", () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const crlf = (s: string) => s.replaceAll("\n", "\r\n");
  const editing = renderEditing(UUID, "why", TS, TS2);
  const old = (b: Buffer) => (b.toString("utf8").startsWith("---\n") ? "block" : "absent"); // what the LF-only parser saw

  test("CRLF, a BOM, or both: still the claim, with its span measured in the file's own bytes", () => {
    for (const [lead, text] of [[Buffer.alloc(0), crlf(editing)], [BOM, editing], [BOM, crlf(editing)]] as const) {
      const buf = Buffer.concat([lead, Buffer.from(text + (text.includes("\r") ? "body\r\n" : "body\n"), "utf8")]);
      expect(old(buf)).toBe("absent"); // calibration: the old parser called each one no claim at all
      const parsed = parseBlock(buf);
      expect(parsed.kind).toBe("editing");
      if (parsed.kind !== "editing") continue;
      expect(parsed.reason).toBe("why");
      expect(parsed.spanStart).toBe(lead.length);
      expect(parsed.eol).toBe(text.includes("\r") ? "\r\n" : "\n");
      expect(parsed.spanEnd).toBe(lead.length + Buffer.byteLength(text, "utf8"));
    }
  });

  test("unrelated CRLF front matter is foreign and plain CRLF markdown has no block; mixed line endings with ISC keys are malformed", () => {
    expect(parseBlock(Buffer.from(crlf("---\ntitle: x\n---\nbody\n"))).kind).toBe("foreign");
    expect(parseBlock(Buffer.from(crlf("# Title\n\ntext\n"))).kind).toBe("absent");
    const mixed = editing.replace("isc-reason: \"why\"\n", "isc-reason: \"why\"\r\n");
    expect(parseBlock(Buffer.from(mixed)).kind).toBe("malformed");
  });

  test("a header whose bytes are not UTF-8 is malformed, never decoded into another reason and accepted", () => {
    const [head, tail] = editing.split('"why"');
    const bad = Buffer.concat([Buffer.from(head + '"wh', "utf8"), Buffer.from([0xff]), Buffer.from('"' + tail, "utf8")]);
    expect(bad.toString("utf8")).toContain("\ufffd"); // calibration: a replacing decode reads it as a different reason
    expect(parseBlock(bad).kind).toBe("malformed");
  });

  test("claiming and releasing a CRLF plan with a BOM keep the BOM, the block's CRLF and every body byte", async () => {
    const d = await newDir(), f = join(d, "plan.md");
    const body = Buffer.from("# Plan\r\n\r\nOne line\r\n", "utf8");
    await writeFile(f, Buffer.concat([BOM, Buffer.from(crlf(renderAvailable(TS))), body]));
    let prior = await readFile(f), block = parseBlock(prior);
    expect(block.kind).toBe("available");
    if (block.kind !== "available") return;
    await replaceSpan(f, renderEditing(UUID, "why", TS2, TS2), block.spanEnd, prior, block);
    prior = await readFile(f);
    expect(prior.subarray(0, 3)).toEqual(BOM);
    expect(prior.subarray(prior.length - body.length)).toEqual(body);
    const claimed = parseBlock(prior);
    expect(claimed.kind).toBe("editing");
    if (claimed.kind !== "editing") return;
    expect(prior.subarray(3, claimed.spanEnd).toString("utf8")).toBe(crlf(renderEditing(UUID, "why", TS2, TS2)));
    await replaceSpan(f, renderAvailable(TS2), claimed.spanEnd, prior, claimed);
    expect(await readFile(f)).toEqual(Buffer.concat([BOM, Buffer.from(crlf(renderAvailable(TS2))), body]));
  });
});

describe("crash-safe transitions (§5.3, AC34)", () => {
  test("a first claim on an empty file writes the block and leaves an empty remainder", async () => {
    const d = await newDir();
    const f = join(d, "plan.md");
    await writeFile(f, "", "utf8");
    await replaceSpan(f, renderEditing(UUID, "r", TS, TS), 0, Buffer.alloc(0));
    expect(await readFile(f, "utf8")).toBe(renderEditing(UUID, "r", TS, TS));
  });

  test("the remainder is byte-identical across repeated claim/release cycles, with no blank-line growth", async () => {
    const d = await newDir();
    const f = join(d, "plan.md");
    const body = "# Plan\n\n## Owner: x — a\n\ncontent\n";
    await writeFile(f, "", "utf8");

    await replaceSpan(f, renderEditing(UUID, "first", TS, TS), 0, Buffer.alloc(0));
    let cur = await readFile(f);
    // Simulate the ordinary content edit an agent performs while holding the claim.
    await writeFile(f, Buffer.concat([cur, Buffer.from(body, "utf8")]));

    for (let i = 0; i < 4; i++) {
      cur = await readFile(f);
      let b = parseBlock(cur);
      expect(b.kind).toBe("editing");
      await replaceSpan(f, renderAvailable(TS2), (b as { spanEnd: number }).spanEnd, cur);
      cur = await readFile(f);
      b = parseBlock(cur);
      expect(b.kind).toBe("available");
      await replaceSpan(f, renderEditing(UUID, `cycle ${i}`, TS, TS2), (b as { spanEnd: number }).spanEnd, cur);
    }

    const final = await readFile(f, "utf8");
    const b = parseBlock(await readFile(f));
    expect(final.slice((b as { spanEnd: number }).spanEnd)).toBe(body);
    expect(final).not.toContain("\n\n---\n");
  });

  test("a plan removed before its replacement is not created again: nothing is written, and the error says why", async () => {
    const d = await newDir();
    const kept = join(d, "plan.md");
    await writeFile(kept, "", "utf8");
    await replaceSpan(kept, renderAvailable(TS), 0, Buffer.alloc(0));
    expect(await readFile(kept, "utf8")).toBe(renderAvailable(TS));

    const gone = join(d, "other.md");
    await writeFile(gone, "", "utf8");
    const prior = await readFile(gone);
    const { unlink, readdir } = await import("node:fs/promises");
    await unlink(gone);
    const e = await replaceSpan(gone, renderAvailable(TS), 0, prior).then(() => null, (err: unknown) => err as Error);
    expect(e?.message).toContain("could not read the mode of");
    expect(e?.message).toContain("nothing was changed");
    expect((await readdir(d)).sort()).toEqual(["plan.md"]);
  });

  test("no ISC temporary survives a successful transition", async () => {
    const d = await newDir();
    const f = join(d, "plan.md");
    await writeFile(f, "", "utf8");
    await replaceSpan(f, renderAvailable(TS), 0, Buffer.alloc(0));
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(d)).filter((n) => RESERVED_TMP.test(n))).toEqual([]);
  });
});

describe("the shared eligible protocol-file predicate (§5.3, §6.3.14)", () => {
  async function job(): Promise<string> {
    const d = await newDir();
    await writeFile(join(d, "plan.md"), "", "utf8");
    await writeFile(join(d, "events.jsonl"), "", "utf8");
    await mkdir(join(d, "notes"), { recursive: true });
    await writeFile(join(d, "notes", "deep.md"), "", "utf8");
    await mkdir(join(d, ".git"), { recursive: true });
    await writeFile(join(d, ".git", "notes.md"), "", "utf8");
    await writeFile(join(d, "readme.txt"), "", "utf8");
    await writeFile(join(d, ".plan.md.isc-tmp-1-abc"), "", "utf8");
    await writeFile(join(d, CLAIM), "", "utf8");
    return d;
  }

  test("events.jsonl is checked first and gets its own directing message", async () => {
    const d = await job();
    try {
      await resolveProtocolFile(d, "events.jsonl");
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as IscError).code).toBe("VALIDATION");
      expect((err as IscError).message).toContain("isc write");
    }
  });

  test("a .git path component is rejected, so .git/notes.md cannot evade the scan", async () => {
    const d = await job();
    expect(await codeOf(() => resolveProtocolFile(d, join(".git", "notes.md")))).toBe("VALIDATION");
  });

  test("reserved temporaries, non-markdown files, directories, and traversal are rejected", async () => {
    const d = await job();
    expect(await codeOf(() => resolveProtocolFile(d, ".plan.md.isc-tmp-1-abc"))).toBe("VALIDATION");
    // The claim has no .md: prove it reaches the reserved-family branch, not merely the extension check.
    expect(RESERVED_TMP.test(CLAIM)).toBe(true);
    const messageOf = async (rel: string): Promise<string> => ((await resolveProtocolFile(d, rel).catch((e: unknown) => e)) as IscError).message;
    expect(await codeOf(() => resolveProtocolFile(d, CLAIM))).toBe("VALIDATION");
    expect(await messageOf(CLAIM)).toContain("ISC-reserved temporary name pattern");
    expect(await messageOf("readme.txt")).toContain("not a markdown file");
    expect(await messageOf("readme.txt")).not.toContain("ISC-reserved");
    expect(await codeOf(() => resolveProtocolFile(d, "readme.txt"))).toBe("VALIDATION");
    expect(await codeOf(() => resolveProtocolFile(d, "notes"))).toBe("VALIDATION");
    expect(await codeOf(() => resolveProtocolFile(d, join("..", "outside.md")))).toBe("NOT_FOUND");
    expect(await codeOf(() => resolveProtocolFile(d, "missing.md"))).toBe("NOT_FOUND");
  });

  test("nested paths render with / on every platform", async () => {
    const d = await job();
    expect((await resolveProtocolFile(d, join("notes", "deep.md"))).rel).toBe("notes/deep.md");
    expect((await resolveProtocolFile(d, "plan.md")).rel).toBe("plan.md");
  });

  test("an absolute path inside the job is accepted; one outside is rejected", async () => {
    const d = await job();
    expect((await resolveProtocolFile(d, join(d, "plan.md"))).rel).toBe("plan.md");
    const other = await newDir();
    await writeFile(join(other, "x.md"), "", "utf8");
    expect(await codeOf(() => resolveProtocolFile(d, join(other, "x.md")))).toBe("VALIDATION");
  });

  test("a symbolic link is rejected", async () => {
    const d = await job();
    const link = join(d, "link.md");
    try {
      await symlink(join(d, "plan.md"), link, "file");
    } catch {
      return; // symlink creation needs privilege on Windows; the predicate is still asserted above
    }
    expect(await codeOf(() => resolveProtocolFile(d, "link.md"))).toBe("VALIDATION");
  });
});
