/** Full unread coverage and deterministic native stored-notice keys. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VALUES } from "../../src/core/config.js";
import { renderNotice, resetCache, scanRoot } from "../../src/plugin/notice.js";
import { isCovered, noticeKey, noticeSet, unreadSet } from "../../src/plugin/stored-notice.js";

const A = "A@demo:ses_a", B = "B@demo:ses_b";
const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (value: object): string => JSON.stringify(value) + "\n";
const msg = (seq: number, over: object = {}) => L({ seq, kind: "message", ts: ts(seq), by: A,
  group: "main", tag: "STATUS", subject: `s${seq}`, body: "b", ...over });
const OPENED = L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" })
  + L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 })
  + L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 });
let root: string, file: string;
beforeEach(async () => {
  resetCache(); root = await mkdtemp(join(tmpdir(), "isc-stored-key-"));
  const dir = join(root, "demo", "j1"); await mkdir(dir, { recursive: true });
  file = join(dir, "events.jsonl"); await writeFile(join(dir, "plan.md"), "");
  await writeFile(file, OPENED + msg(4, { group: "side" }) + [5, 6, 7, 8, 9, 10].map((seq) => msg(seq)).join(""));
});
afterEach(async () => { resetCache(); await rm(root, { recursive: true, force: true }); });

test("repeat join exposes an older message outside the shown five and changes coverage and key", async () => {
  const first = await scanRoot(root, "ses_b", () => {}), covered = noticeSet(first);
  const shown = (text: string) => text.split("\n").filter((line) => line.trimStart().startsWith("["));
  await appendFile(file, L({ seq: 11, kind: "join", ts: ts(11), by: B, groups: ["main", "side"], start_at: 3 }));
  const next = await scanRoot(root, "ses_b", () => {}), members = noticeSet(next);
  expect(isCovered(members, covered)).toBe(false);
  expect(noticeKey(members)).not.toBe(noticeKey(covered));
  expect(noticeKey(members)).toBe(noticeKey(new Set([4, 5, 6, 7, 8, 9, 10].map((seq) => `demo/j1#${seq}`))));
  expect(shown(renderNotice(next, DEFAULT_VALUES.notice))).toEqual(shown(renderNotice(first, DEFAULT_VALUES.notice)));
  expect(renderNotice(next, DEFAULT_VALUES.notice)).toContain("+2 earlier");
});

test("confusable repeat join with the same groups changes neither coverage nor key", async () => {
  const covered = noticeSet(await scanRoot(root, "ses_b", () => {}));
  await appendFile(file, L({ seq: 11, kind: "join", ts: ts(11), by: B, groups: ["main"], start_at: 3 }));
  const members = noticeSet(await scanRoot(root, "ses_b", () => {}));
  expect(isCovered(members, covered)).toBe(true);
  expect(members).toEqual(covered); expect(noticeKey(members)).toBe(noticeKey(covered));
});

describe("key determinism", () => {
  const ev = (seq: number) => ({ seq }) as never;
  const j1 = { canonical: "demo/j1", unread: [ev(9), ev(10)], closed: false, lastActivity: ts(1) };
  const j2 = { canonical: "alpha/j2", unread: [ev(3)], closed: false, lastActivity: ts(2) };
  test("a fixed fixture gives a fixed key, pinning the member format and the code-unit sort", () => {
    // SHA-256 of "alpha/j2#3\ndemo/j1#10\ndemo/j1#9" (UTF-8); numeric sorting would differ.
    expect(noticeKey(unreadSet([j1, j2]))).toBe("unread:bebd22695f88f8e16bc19010eddce9abe73013c55f336f18f6745f12f1a743ee");
  });
  test("mixed-case project names pin code-unit order, not locale collation", () => {
    const zeta = { canonical: "Zeta/j1", unread: [ev(4)], closed: false, lastActivity: ts(1) };
    const alpha = { canonical: "alpha/j2", unread: [ev(10)], closed: false, lastActivity: ts(2) };
    const expected = "unread:da5ff5515fd4219711979b7dc24904ad61846169691cbf99d0583df51fb1ff5f";
    expect(noticeKey(unreadSet([alpha, zeta]))).toBe(expected);
    expect(noticeKey(unreadSet([zeta, alpha]))).toBe(expected);
  });
  test("scan order does not matter; one changed sequence does", () => {
    expect(noticeKey(unreadSet([j2, j1]))).toBe(noticeKey(unreadSet([j1, j2])));
    const changed = { ...j1, unread: [ev(9), ev(11)] };
    expect(noticeKey(unreadSet([changed, j2]))).not.toBe(noticeKey(unreadSet([j1, j2])));
  });
});
