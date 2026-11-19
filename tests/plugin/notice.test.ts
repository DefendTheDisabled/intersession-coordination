/**
 * Plugin scan, cache, and notice rendering — specification §8.3, §8.4.
 * Covers AC19 (scan/terminal-skip/cache) and AC22 (multiple jobs and safe summaries).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoticeConfig } from "../../src/core/config.js";
import type { IscEvent } from "../../src/core/model.js";
import { capSummary, type JobUnread, normalizeLine, renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";

const A = "Writer-Primary@sample-work:ses_a";
const B = "Writer-Second@sample-work:ses_b";
const CFG: NoticeConfig = { enabled: true, maxItems: 5, maxSubjectChars: 80 };

const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const noop = () => {};

const msg = (seq: number, over: Partial<IscEvent> = {}): IscEvent =>
  ({ seq, kind: "message", ts: ts(seq), by: A, group: "main", tag: "STATUS", subject: `s${seq}`, body: "b", ...over }) as IscEvent;

const job = (canonical: string, unread: IscEvent[], over: Partial<JobUnread> = {}): JobUnread =>
  ({ canonical, unread, closed: false, lastActivity: ts(59), ...over });

describe("one-line normalization (§8.4)", () => {
  test("controls, line separators, and whitespace runs collapse to single ASCII spaces", () => {
    expect(normalizeLine("a\r\nb\tc")).toBe("a b c");
    expect(normalizeLine("a\u2028b\u2029c")).toBe("a b c");
    expect(normalizeLine("a\u0000\u0007b")).toBe("a b");
    expect(normalizeLine("  padded  \n ")).toBe("padded");
    expect(normalizeLine("\n\t \r")).toBe("");
    expect(normalizeLine("𝕏 astral 😀")).toBe("𝕏 astral 😀");
  });

  test("truncation reserves the final code point so the result never exceeds the cap", () => {
    expect(capSummary("abcde", 5)).toBe("abcde");
    expect(capSummary("abcdef", 5)).toBe("abcd…");
    expect([...capSummary("abcdef", 5)]).toHaveLength(5);
    // Astral characters are counted as code points, not UTF-16 units.
    expect([...capSummary("𝕏".repeat(10), 4)]).toHaveLength(4);
    expect(capSummary("𝕏".repeat(10), 4).endsWith("…")).toBe(true);
  });
});

describe("notice rendering (§8.4, AC22)", () => {
  test("renders one block with the wrapper and a section per job", () => {
    const text = renderNotice([job("p/one", [msg(1)]), job("p/two", [msg(2)], { lastActivity: ts(58) })], CFG);
    expect(text.startsWith("<isc:notice>\n")).toBe(true);
    expect(text.endsWith("\n</isc:notice>")).toBe(true);
    expect(text).toContain("ISC · 2 jobs with unread");
    expect(text).toContain("p/one · 1 unread · open");
    expect(text).toContain("  isc read --job p/one");
  });

  test("jobs are ordered by most recent activity descending, then canonical address", () => {
    const text = renderNotice([
      job("z/old", [msg(1)], { lastActivity: ts(10) }),
      job("b/new", [msg(2)], { lastActivity: ts(50) }),
      job("a/new", [msg(3)], { lastActivity: ts(50) }),
    ], CFG);
    const order = text.split("\n").filter((l) => l.includes(" unread · ")).map((l) => l.split(" ")[0]);
    expect(order).toEqual(["a/new", "b/new", "z/old"]);
  });

  test("maxItems applies separately to each job, with a correct +K earlier per section", () => {
    const six = Array.from({ length: 6 }, (_, i) => msg(i + 1));
    const three = Array.from({ length: 3 }, (_, i) => msg(i + 20));
    const text = renderNotice([job("p/big", six), job("p/small", three, { lastActivity: ts(58) })], { ...CFG, maxItems: 5 });
    expect(text).toContain("+1 earlier");
    expect(text.match(/\+\d+ earlier/g)).toHaveLength(1);
    // Newest maxItems, rendered in ASCENDING sequence order.
    const shown = text.split("\n").filter((l) => l.trimStart().startsWith("[")).map((l) => Number(/\[(\d+)\]/.exec(l)![1]));
    expect(shown.slice(0, 5)).toEqual([2, 3, 4, 5, 6]);
  });

  test("renders the stored HH:mm exactly, with no host-local conversion", () => {
    const shifted = msg(1, { ts: "2026-07-28T09:58:00.000+05:30" });
    expect(renderNotice([job("p/j", [shifted])], CFG)).toContain("[1] 09:58 ");
  });

  test("renders only the agent-name component of the author identity", () => {
    const text = renderNotice([job("p/j", [msg(1, { by: "Worker-Next@some-project:ses_zzz" })])], CFG);
    expect(text).toContain(" Worker-Next STATUS ");
    expect(text).not.toContain("ses_zzz");
  });

  test("an empty normalized tag renders as an em dash", () => {
    // Tag position becomes "—", then the fixed " — " separator, then the summary.
    expect(renderNotice([job("p/j", [msg(1, { tag: " \t " })])], CFG)).toContain(" Writer-Primary — — s1");
  });

  test("an absent or blank subject falls back to the first nonempty body line", () => {
    const noSubject = msg(1, { subject: undefined, body: "\n\n   \nreal first line\nsecond" });
    expect(renderNotice([job("p/j", [noSubject])], CFG)).toContain("— real first line");
    const blank = msg(2, { subject: "  ", body: "\r\nfallback\r\n" });
    expect(renderNotice([job("p/j", [blank])], CFG)).toContain("— fallback");
  });

  test("a message with no nonempty line anywhere renders an em-dash summary", () => {
    const empty = msg(1, { subject: "", body: "\n \t\n" });
    expect(renderNotice([job("p/j", [empty])], CFG)).toContain("STATUS — —");
  });

  test("summaries stay one line and within the code-point cap", () => {
    const nasty = msg(1, { subject: `first\nsecond\ttab ${"x".repeat(200)}` });
    const line = renderNotice([job("p/j", [nasty])], { ...CFG, maxSubjectChars: 20 })
      .split("\n").find((l) => l.includes("[1]"))!;
    const summary = line.split(" — ")[1] as string;
    expect([...summary]).toHaveLength(20);
    expect(summary.endsWith("…")).toBe(true);
    expect(line.includes("\n")).toBe(false);
  });

  test("the singular header form is used for one job", () => {
    expect(renderNotice([job("p/j", [msg(1)])], CFG)).toContain("ISC · 1 job with unread");
  });
});

describe("root scan and cache (§8.3, AC19)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    resetCache();
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  async function makeRoot(): Promise<string> {
    const r = await mkdtemp(join(tmpdir(), "isc-scan-"));
    roots.push(r);
    return r;
  }
  async function makeJob(root: string, project: string, id: string, log: string): Promise<string> {
    const dir = join(root, project, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "events.jsonl"), log, "utf8");
    await writeFile(join(dir, "plan.md"), "", "utf8");
    return dir;
  }

  const opened =
    L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
    L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
    L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 });

  test("an absent root is an empty successful no-op", async () => {
    const parent = await makeRoot(), absent = join(parent, "absent");
    expect(await scanRoot(absent, "ses_b", noop)).toEqual([]);
    expect(await stat(absent).catch(() => null)).toBeNull();
  });

  test("an active participant with unread is reported; the author is not", async () => {
    const root = await makeRoot();
    await makeJob(root, "sample-work", "j1", opened + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "x" }));
    expect((await scanRoot(root, "ses_b", noop)).map((j) => j.canonical)).toEqual(["sample-work/j1"]);
    resetCache();
    expect(await scanRoot(root, "ses_a", noop)).toEqual([]);
  });

  test("a non-participant and a departed session receive nothing", async () => {
    const root = await makeRoot();
    await makeJob(root, "p", "j1", opened + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "x" }) + L({ seq: 5, kind: "leave", ts: ts(5), by: B }));
    expect(await scanRoot(root, "ses_b", noop)).toEqual([]);
    resetCache();
    expect(await scanRoot(root, "ses_never", noop)).toEqual([]);
  });

  test("a closed job with active unread still notices; a terminal one is skipped", async () => {
    const root = await makeRoot();
    const withUnread = opened + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "x" }) + L({ seq: 5, kind: "job_close", ts: ts(5), by: A });
    await makeJob(root, "p", "open-unread", withUnread);
    const r = await scanRoot(root, "ses_b", noop);
    expect(r[0]!.closed).toBe(true);
    expect(r[0]!.unread).toHaveLength(1);
    expect(renderNotice(r, CFG)).toContain("p/open-unread · 1 unread · closed");

    resetCache();
    const root2 = await makeRoot();
    await makeJob(root2, "p", "terminal", opened + L({ seq: 4, kind: "job_close", ts: ts(4), by: A }) + L({ seq: 5, kind: "leave", ts: ts(5), by: A }) + L({ seq: 6, kind: "leave", ts: ts(6), by: B }));
    expect(await scanRoot(root2, "ses_b", noop)).toEqual([]);
  });

  test("invalid job directories and invalid names are logged and skipped", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "p", "NotAJobId"), { recursive: true });
    await mkdir(join(root, "p", "no-open"), { recursive: true });
    await writeFile(join(root, "p", "no-open", "events.jsonl"), "", "utf8");
    await writeFile(join(root, "p", "no-open", "plan.md"), "", "utf8");
    const logs: string[] = [];
    expect(await scanRoot(root, "ses_b", (m) => void logs.push(m))).toEqual([]);
    expect(logs.some((l) => l.includes("NotAJobId"))).toBe(true);
    expect(logs.some((l) => l.includes("no-open") && l.includes("job_open"))).toBe(true);
  });

  test("a terminal cached job becomes live and notices again after reopen", async () => {
    const root = await makeRoot(), closed = opened + L({ seq: 4, kind: "job_close", ts: ts(4), by: A });
    const dir = await makeJob(root, "p", "revived", closed);
    expect(await scanRoot(root, "ses_b", noop)).toEqual([]);
    await writeFile(join(dir, "events.jsonl"), closed + L({ seq: 5, kind: "reopen", ts: ts(5), by: A, reason: "continue" }) +
      L({ seq: 6, kind: "message", ts: ts(6), by: A, group: "main", tag: "STATUS", body: "resumed" }));
    const jobs = await scanRoot(root, "ses_b", noop);
    expect(jobs.map((j) => j.canonical)).toEqual(["p/revived"]); expect(jobs[0]!.closed).toBe(false);
    expect(jobs[0]!.unread.map((e) => e.seq)).toEqual([6]);
  });

  test("_archive is excluded from enumeration", async () => {
    const root = await makeRoot();
    await mkdir(join(root, "p", "_archive"), { recursive: true });
    await writeFile(join(root, "p", "_archive", "gone.tar.gz"), "x", "utf8");
    const logs: string[] = [];
    expect(await scanRoot(root, "ses_b", (m) => void logs.push(m))).toEqual([]);
    expect(logs.some((l) => l.includes("_archive"))).toBe(false);
  });

  test("a job created after an earlier scan becomes visible on the next scan", async () => {
    const root = await makeRoot();
    expect(await scanRoot(root, "ses_b", noop)).toEqual([]);
    await makeJob(root, "p", "later", opened + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "x" }));
    // No cached per-session "non-participant" verdict may hide it (§8.3).
    expect((await scanRoot(root, "ses_b", noop)).map((j) => j.canonical)).toEqual(["p/later"]);
  });

  test("a write in the same process is visible on the next scan once the event tuple changes", async () => {
    const root = await makeRoot();
    const dir = await makeJob(root, "p", "j1", opened);
    expect(await scanRoot(root, "ses_b", noop)).toEqual([]);
    await writeFile(join(dir, "events.jsonl"), opened + L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "x" }), "utf8");
    expect((await scanRoot(root, "ses_b", noop))[0]!.unread).toHaveLength(1);
  });
});
