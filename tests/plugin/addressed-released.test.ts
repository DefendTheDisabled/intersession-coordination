import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { idleReleaseReason, hostExitReason, nowTs, type IscEvent } from "../../src/core/model.js";
import { replay, unreadFor } from "../../src/core/replay.js";
import { renderNotice, scanRoot, resetCache } from "../../src/plugin/notice.js";
import { noticeSet, noticeKey } from "../../src/plugin/stored-notice.js";
import { A, B, T, base, claim, encode, message, type Input } from "../helpers/reach-fixtures.js";
const roots: string[] = [];
afterEach(async () => { resetCache(); for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });
async function fixture(rows: Input[]) {
  const root = await mkdtemp(join(tmpdir(), "isc-addressed-notice-")); roots.push(root);
  const put = async (id: string, records: Input[]) => {
    const dir = join(root, "global", id); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plan.md"), ""); await writeFile(join(dir, "events.jsonl"), encode([...base, ...records]));
  };
  await put("host-queue-1", rows); return { root, put, scan: (now = T) => scanRoot(root, "ses_a", () => {}, now) };
}
const forced: Input[] = [claim(A, { host_pid: 42 }), { kind: "start", claim: 6 }, { kind: "release", claim: 6, by: B, reason: "forced\r\n" + "x".repeat(100) }];

test("released holder line survives repeat join, receipts and cached terminal close; hold/leave/24h clear it", async () => {
  const extra: Input[] = [{ kind: "join", groups: ["main"], start_at: 1 }, { kind: "job_close" }];
  const f = await fixture(forced); expect((await f.scan())[0]?.queueLine?.kind).toBe("released");
  await f.put("host-queue-1", [...forced, ...extra]);
  const jobs = await f.scan(); expect(jobs[0]?.closed).toBe(true); expect(jobs[0]?.unread).toEqual([]);
  expect(jobs[0]?.queueLine?.text).not.toMatch(/[\r\n]/); expect(jobs[0]?.queueLine?.text).toContain("stop heavy work");
  expect(noticeSet(jobs)).toEqual(new Set(["global/host-queue-1#released:6"]));
  expect(noticeKey(noticeSet(await f.scan()))).toBe(noticeKey(noticeSet(jobs)));
  expect(await f.scan(T + 24 * 60 * 60_000)).toEqual([]);
  for (const clear of [{ kind: "claim", class: "memory", eta: 1, note: "again" }, { kind: "leave" }] as Input[]) {
    await f.put("host-queue-1", [...forced, clear]); expect((await f.scan()).some((j) => j.queueLine?.kind === "released")).toBe(false);
  }
});

test("open queue released line expires at exactly 24 hours, not 1 ms earlier", async () => {
  const f = await fixture(forced), day = 24 * 60 * 60_000;
  const before = await f.scan(T + day - 1);
  expect(before).toHaveLength(1); expect(before[0]?.closed).toBe(false);
  expect(before[0]?.queueLine?.kind).toBe("released");
  expect(await f.scan(T + day)).toEqual([]);
});

test("new hold in a successor clears the predecessor's released line independent of scan order", async () => {
  const f = await fixture([...forced, { kind: "job_close" }]);
  await f.put("host-queue-2", [claim()]);
  expect((await f.scan()).some((j) => j.canonical === "global/host-queue-1")).toBe(false);
});

test("a read receipt does not acknowledge or clear a released-holder line", async () => {
  const f = await fixture([...forced, { kind: "message", by: B, group: "main", tag: "NOTE", body: "receipt control" }, { kind: "read", by: A, through: 9 }]);
  const jobs = await f.scan(); expect(jobs[0]?.unread).toHaveLength(0); expect(jobs[0]?.queueLine?.kind).toBe("released");
});

test("own voluntary release does not show; self exit, self idle and another session's force do", async () => {
  for (const [by, reason, shown] of [[A, "done", false], [A, hostExitReason(42, true), true],
    [A, idleReleaseReason("ses_a", nowTs(new Date(T - 20 * 60_000))), true], [B, "forced", true]] as const) {
    const f = await fixture([claim(A, { host_pid: 42 }), { kind: "start", claim: 6 }, { kind: "release", claim: 6, by, reason }]);
    expect((await f.scan()).some((j) => j.queueLine?.kind === "released")).toBe(shown);
  }
});

test("addressed first within cap, heading and omitted counts; no addresses keeps the default most-recent selection", () => {
  const messages: IscEvent[] = Array.from({ length: 500 }, (_, i) => ({ ...message, seq: i + 1, by: B, to: [A] }));
  const job = { canonical: "demo/j", closed: false, lastActivity: message.ts, unread: messages, sessionID: "ses_a" };
  const rendered = renderNotice([job], DEFAULT_VALUES.notice);
  expect(rendered.match(/→you/g)).toHaveLength(5); expect(rendered).toContain("500 to you"); expect(rendered).toContain("+495 more to you");
  const mixed = renderNotice([{ ...job, unread: [{ ...message, seq: 1, by: B, to: [A] }, ...messages.slice(1, 8).map((m) => ({ ...m, to: ["C@demo:ses_c"] }))] }], DEFAULT_VALUES.notice);
  expect(mixed.indexOf("[1]")).toBeLessThan(mixed.indexOf("[5]")); expect(mixed).toContain("→C");
  const plain = renderNotice([{ ...job, unread: messages.slice(0, 10).map(({ to, ...m }) => m) }], DEFAULT_VALUES.notice);
  expect(plain).not.toContain("to you"); expect(plain).toContain("[6]"); expect(plain).not.toContain("[5]"); expect(plain).toContain("+5 earlier");
});

test("notice other-addressee labels show at most two names then the remaining count", () => {
  for (const count of [1, 2, 3, 16]) {
    const to = Array.from({ length: count }, (_, i) => `agent-${i}@demo:ses_${i}`);
    const job = { canonical: "demo/j", closed: false, lastActivity: message.ts, unread: [{ ...message, to }], sessionID: "ses_viewer" };
    const notice = renderNotice([job], DEFAULT_VALUES.notice);
    const names = count === 1 ? "agent-0" : "agent-0,agent-1";
    expect(notice).toContain(`NEED →${names}${count > 2 ? ` +${count - 2} others` : ""} —`);
    expect(notice).not.toContain("agent-2");
    expect(renderNotice([{ ...job, sessionID: `ses_${count - 1}` }], DEFAULT_VALUES.notice)).toContain("NEED →you —");
  }
});

test("exact idle reason and claimant identity alone pass the warning; start consumes it", () => {
  for (const [reason, warning] of [[idleReleaseReason("ses_a", nowTs(new Date(T))), true], ["idle: holder finished its work", false],
    [idleReleaseReason("ses_b", nowTs(new Date(T))), false], [idleReleaseReason("ses_a", "2026-02-30T00:00:00.000-05:00"), false],
    [idleReleaseReason("ses_a", nowTs(new Date(T))) + " extra", false]] as const) {
    const records: Input[] = [claim(), { kind: "start", claim: 6 }, claim(B), { kind: "release", claim: 6, by: B, reason }];
    const pending = replay(encode([...base, ...records])); expect(!!pending.pendingWarning, reason).toBe(warning);
    const consumed = replay(encode([...base, ...records, { kind: "start", claim: 8, by: B }]));
    expect(consumed.pendingWarning).toBeNull(); expect(!!consumed.claims[0]?.grantWarning).toBe(warning);
  }
});

test("addressing does not change unread or subscription eligibility", () => {
  const st = replay(encode([...base, { ...message, to: [A], by: B, group: "extra" }, { kind: "join", by: "C@demo:ses_c", groups: ["main"], start_at: 1 }]));
  expect(unreadFor(st, st.bySession.get("ses_a")!)).toHaveLength(1);
  expect(unreadFor(st, st.bySession.get("ses_d")!)).toHaveLength(1);
  expect(unreadFor(st, st.bySession.get("ses_c")!)).toHaveLength(0);
});
