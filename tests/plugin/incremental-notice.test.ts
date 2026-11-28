import { afterEach, expect, spyOn, test } from "bun:test";
import type { BigIntStats } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostExitReason } from "../../src/core/model.js";
import { checkLiveJob } from "../../src/core/paths.js";
import { checkNoticeJob, type NoticePrefix, sameEventVersion } from "../../src/plugin/notice-log.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import { noticeSet } from "../../src/plugin/stored-notice.js";

const by = "Writer@sample:ses_writer";
const reader = "Reader@sample:ses_reader";
const ts = "2025-01-01T00:00:00.000+00:00";
const line = (seq: number, kind: string, fields: object = {}) => `${JSON.stringify({ seq, kind, ts, by, ...fields })}\n`;
const opened = line(1, "job_open", { title: "Example" }) + line(2, "join", { groups: ["main"], start_at: 1 }) +
  line(3, "join", { by: reader, groups: ["main"], start_at: 1 });
const message = (seq: number, body = "example") => line(seq, "message", { group: "main", tag: "TEST", body });
const roots: string[] = [];

afterEach(async () => {
  resetCache();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(log = opened) {
  const root = await mkdtemp(join(tmpdir(), "isc-incremental-"));
  roots.push(root);
  const dir = join(root, "sample", "example");
  const events = join(dir, "events.jsonl"), plan = join(dir, "plan.md");
  await mkdir(dir, { recursive: true });
  await writeFile(plan, "");
  await writeFile(events, log);
  const load = async (prior?: NoticePrefix): Promise<NoticePrefix> => {
    const result = await checkNoticeJob(dir, await stat(events, { bigint: true }), prior);
    expect(result.check).toEqual(await checkLiveJob(dir));
    expect(result.prefix).toBeDefined();
    return result.prefix!;
  };
  const scan = (log: (text: string) => void = () => {}) => scanRoot(root, "ses_reader", log, Date.parse(ts));
  return { dir, events, plan, load, scan };
}

test("several appends reuse the accepted prefix and leave its mutable state alone", async () => {
  const f = await fixture(opened + line(4, "claim", { class: "load", note: "work", eta: 5 }));
  const initial = await f.load();
  expect(initial.replay.lines).toBe(4);
  expect(initial.replay.state.claims).toHaveLength(1);
  await appendFile(f.events, message(5, "café 猫"));
  const first = await f.load(initial);
  expect(first.replay.state.openRecord).toBe(initial.replay.state.openRecord);
  const beforeReceipt = first.replay.state.bySession.get("ses_reader")!;
  await appendFile(f.events, line(6, "read", { by: reader, through: 5 }) + line(7, "wait", { claim: 4, pid: 43 }) +
    line(8, "start", { claim: 4 }) + message(9));
  const second = await f.load(first);
  expect(second.replay.state.openRecord).toBe(first.replay.state.openRecord);
  expect(first.replay.state.messages.map((m) => m.seq)).toEqual([5]);
  expect(beforeReceipt.cursor).toBe(0);
  expect(second.replay.state.bySession.get("ses_reader")?.cursor).toBe(5);
  expect(second.replay.state.participants[1]).toBe(second.replay.state.bySession.get("ses_reader"));
  expect(second.replay.state.messages.map((m) => m.seq)).toEqual([5, 9]);
  expect(first.replay.state.claims[0]?.waits).toEqual([]);
  expect(first.replay.state.claims[0]?.start).toBeNull();
  expect(second.replay.state.claims[0]?.waits[0]?.seq).toBe(7);
  expect(second.replay.state.claims[0]?.start?.seq).toBe(8);
});

test("overlapping folds do not share mutable claims and produce the same queue line as a cold scan", async () => {
  const f = await fixture(opened + line(4, "claim", { class: "load", note: "first", eta: 5, host_pid: 42 }) +
    line(5, "claim", { by: reader, class: "load", note: "next", eta: 5 }));
  const before = await f.load();
  const snapshot = structuredClone(before.replay.state);
  expect(await f.scan()).toEqual([]);
  const releasedAt = "2025-01-01T00:01:00.000+00:00";
  await appendFile(f.events, line(6, "wait", { by: reader, claim: 5, pid: 43 }) + line(7, "start", { claim: 4 }) +
    line(8, "release", { claim: 4, reason: hostExitReason(42, true), ts: releasedAt }));
  const [a, b] = await Promise.all([f.load(before), f.load(before)]);
  expect(a.replay.state.openRecord).toBe(before.replay.state.openRecord);
  expect(b.replay.state.openRecord).toBe(before.replay.state.openRecord);
  expect(before.replay.state).toEqual(snapshot);
  const next = a.replay.state.claims[0]!;
  expect(next.record.seq).toBe(5);
  expect(next.becameHolderAt).toBe(releasedAt);
  expect(next.waits.map((w) => w.seq)).toEqual([6]);
  expect(a.replay.state.pendingWarning?.release.seq).toBe(8);
  const warm = await f.scan();
  expect(warm[0]?.queueLine).toMatchObject({ kind: "turn", claim: 5 });
  resetCache();
  expect(await f.scan()).toEqual(warm);
});

test("an otherwise valid trailing record waits for its LF and reserves nothing before that", async () => {
  const f = await fixture();
  const initial = await f.load();
  expect(await f.scan()).toEqual([]);
  const text = message(4, "café 猫");
  await appendFile(f.events, text.slice(0, -1));
  const partial = await f.load(initial);
  expect(partial.replay.state.openRecord).toBe(initial.replay.state.openRecord);
  expect(partial.offset).toBe(initial.offset);
  expect(partial.replay.state.highWater).toBe(3);
  expect(partial.replay.state.warnings.map((w) => w.line)).toEqual([4]);
  expect(await f.scan()).toEqual([]);
  await appendFile(f.events, "\n");
  const finished = await f.load(partial);
  expect(finished.replay.state.openRecord).toBe(initial.replay.state.openRecord);
  expect(finished.replay.state.warnings).toEqual([]);
  expect(partial.replay.state.warnings.map((w) => w.line)).toEqual([4]);
  expect((await f.scan())[0]?.unread.map((m) => m.seq)).toEqual([4]);

  // A writer can repair an incomplete tail and append before the next scan.
  await appendFile(f.events, Buffer.from([0xf0, 0x9f]));
  const torn = await f.load(finished);
  await truncate(f.events, torn.offset);
  await appendFile(f.events, message(5));
  const repaired = await f.load(torn);
  expect(repaired.replay.state.openRecord).toBe(initial.replay.state.openRecord);
  expect(repaired.replay.state.warnings).toEqual([]);
  expect((await f.scan())[0]?.unread.map((m) => m.seq)).toEqual([4, 5]);
});

test("even a shrink entirely within an unaccepted tail forces full replay", async () => {
  const f = await fixture(opened + message(4) + "not a complete line");
  const initial = await f.load();
  expect(initial.replay.state.unterminatedTail).toBe(true);
  await truncate(f.events, initial.offset);
  const shrunk = await f.load(initial);
  expect(shrunk.replay.state.openRecord).not.toBe(initial.replay.state.openRecord);
  expect(shrunk.replay.state.warnings).toEqual([]);
  await truncate(f.events, Buffer.byteLength(opened));
  const smaller = await f.load(shrunk);
  expect(smaller.replay.state.messages).toEqual([]);
});

test("same-file same-size rewrite discards the cached result", async () => {
  const f = await fixture(opened + message(4, "before"));
  const before = await f.load();
  expect((await f.scan())[0]?.unread[0]?.body).toBe("before");
  await writeFile(f.events, opened + message(4, "after!"));
  await utimes(f.events, 1_735_689_601, 1_735_689_601);
  const after = await f.load(before);
  expect(after.stamp.ino).toBe(before.stamp.ino);
  expect(after.stamp.size).toBe(before.stamp.size);
  expect(after.replay.state.openRecord).not.toBe(before.replay.state.openRecord);
  expect((await f.scan())[0]?.unread[0]?.body).toBe("after!");
});

test("replacement with an identical prefix and additional bytes still forces full replay", async () => {
  const f = await fixture();
  const before = await f.load();
  const replacement = join(f.dir, "replacement");
  await writeFile(replacement, opened + message(4));
  await rename(replacement, f.events);
  const after = await f.load(before);
  expect(after.stamp.ino).not.toBe(before.stamp.ino);
  expect(after.replay.state.openRecord).not.toBe(before.replay.state.openRecord);
});

test("a different file invalidates a scan even with identical size and mtime", async () => {
  const f = await fixture(opened + message(4, "before"));
  const time = 1_735_689_601;
  await utimes(f.events, time, time);
  const before = await stat(f.events, { bigint: true });
  const cached = (await f.scan())[0]?.unread[0];
  expect(cached?.body).toBe("before");
  expect((await f.scan())[0]?.unread[0]).toBe(cached); // Untouched file is still a cache hit.
  const replacement = join(f.dir, "replacement");
  await writeFile(replacement, opened + message(4, "after!"));
  await utimes(replacement, time, time);
  await rename(replacement, f.events);
  const after = await stat(f.events, { bigint: true });
  expect(after.ino).not.toBe(before.ino);
  expect(after.size).toBe(before.size);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  const full = await checkLiveJob(f.dir);
  expect(full.ok).toBe(true);
  const current = (await f.scan())[0]?.unread[0];
  expect(current?.body).toBe("after!");
  if (full.ok) expect(current).toEqual(full.state.messages[0]);
});

test("missing or zero file identity falls back to the old metadata key and full replay", async () => {
  const f = await fixture();
  const prior = await f.load();
  await appendFile(f.events, message(4));
  const observed = await stat(f.events, { bigint: true });
  const withoutId = (ino: bigint | undefined): BigIntStats => Object.assign(Object.create(observed), { ino });
  const zero = withoutId(0n), missing = withoutId(undefined);
  expect(sameEventVersion(zero, missing)).toBe(true);
  for (const stamp of [zero, missing]) {
    const result = await checkNoticeJob(f.dir, stamp, prior);
    expect(result.check).toEqual(await checkLiveJob(f.dir));
    expect(result.prefix).toBeUndefined();
    if (result.check.ok) expect(result.check.state.openRecord).not.toBe(prior.replay.state.openRecord);
  }
});

test("boundary mismatch bypasses the whole-prefix check and replays the new file", async () => {
  const f = await fixture(opened + message(4, "before"));
  const before = await f.load();
  await writeFile(f.events, opened + message(4, "after!") + message(5));
  // Checking the whole prefix would also detect this edit; require the cheap rejection first.
  const hash = spyOn(Bun.hash, "xxHash64");
  try {
    const after = await f.load(before);
    expect(after.replay.state.messages.map((m) => m.body)).toEqual(["after!", "example"]);
    expect(after.replay.state.openRecord).not.toBe(before.replay.state.openRecord);
    expect(hash.mock.calls.map(([raw]) => (raw as Buffer).length)).toEqual([after.offset]);
  } finally {
    hash.mockRestore();
  }
});

test("same-inode rewrite well before the boundary plus an append forces full replay", async () => {
  const padding = message(5, "x".repeat(256));
  const f = await fixture(opened + message(4, "before") + padding);
  const before = await f.load();
  await writeFile(f.events, opened + message(4, "after!") + padding + message(6));
  const after = await f.load(before);
  expect(after.stamp.ino).toBe(before.stamp.ino);
  expect(after.replay.state.openRecord).not.toBe(before.replay.state.openRecord);
  expect(after.replay.state.messages[0]?.body).toBe("after!");
});

test("plan-only change stays invisible until the event version changes", async () => {
  const f = await fixture(opened + message(4));
  const logs: string[] = [];
  const note = (m: string) => logs.push(m);
  const before = await f.scan(note);
  await rm(f.plan);
  await mkdir(f.plan);
  expect(await f.scan(note)).toEqual(before);
  expect(logs).toEqual([]);
  await appendFile(f.events, message(5));
  expect(await f.scan(note)).toEqual([]);
  const check = await checkLiveJob(f.dir);
  expect(check.ok).toBe(false);
  if (!check.ok) expect(logs).toEqual([`isc: skipping invalid job directory ${f.dir}: ${check.reason}`]);
  expect(await f.scan(note)).toEqual([]);
  expect(logs).toHaveLength(1);
});

test("corrupt and invalid appended records use canonical warnings and physical line numbers", async () => {
  const f = await fixture(opened + "bad prefix line\n");
  const before = await f.load();
  await appendFile(f.events, Buffer.from([0xff, 0x0a]));
  await appendFile(f.events, line(7, "invalid_kind") + message(7) + message(8));
  const after = await f.load(before);
  expect(after.replay.state.openRecord).not.toBe(before.replay.state.openRecord);
  expect(after.replay.state.warnings.map((w) => w.line)).toEqual([4, 5, 6, 7]);
  expect(after.replay.state.warnings[1]?.message).toBe("skipped: line is not valid UTF-8");
  expect(after.replay.state.warnings[3]?.message).toContain("highest earlier reserved sequence 7");
  expect(after.replay.state.messages.map((m) => m.seq)).toEqual([8]);
});

test("terminal verdict, unread ordering, member keys and rendering match a cold scan after appends", async () => {
  const f = await fixture(opened + message(4));
  expect((await f.scan())[0]?.unread).toHaveLength(1);
  await appendFile(f.events, line(5, "read", { by: reader, through: 4 }) + line(6, "job_close"));
  expect(await f.scan()).toEqual([]);
  await appendFile(f.events, line(7, "reopen", { reason: "continue" }) + message(8) + message(9));
  const warm = await f.scan();
  resetCache();
  const cold = await f.scan();
  const cfg = { enabled: true, maxItems: 10, maxSubjectChars: 50 };
  expect(warm[0]?.unread.map((m) => m.seq)).toEqual([8, 9]);
  expect(warm).toEqual(cold);
  expect([...noticeSet(warm)]).toEqual([...noticeSet(cold)]);
  expect(renderNotice(warm, cfg)).toBe(renderNotice(cold, cfg));
});

test.if(process.platform !== "win32" && process.getuid?.() !== 0)("a log that could not be read once is read again on the next scan, not remembered as an invalid job", async () => {
  const f = await fixture(opened + message(4));
  const logs: string[] = [];
  await chmod(f.events, 0o000);
  expect(await f.scan((t) => logs.push(t))).toEqual([]);
  expect(logs.some((l) => l.includes("events.jsonl could not be read"))).toBe(true);
  await chmod(f.events, 0o600); // readable again, with no append: size and time are unchanged
  const unread = await f.scan();
  expect(unread).toHaveLength(1);
});