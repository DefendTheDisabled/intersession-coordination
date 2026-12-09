/** Concurrent notice scans share one refresh per job and file version — specification §8.3. */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCache, scanRoot } from "../../src/plugin/notice.js";

const ts = "2025-01-01T00:00:00.000+00:00";
const line = (seq: number, kind: string, fields: object = {}) =>
  `${JSON.stringify({ seq, kind, ts, by: "writer@sample:ses_writer", ...fields })}\n`;
const readers = Array.from({ length: 12 }, (_, i) => `ses_reader${i}`);
const roots: string[] = [];

afterEach(async () => {
  resetCache();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(jobs: string[]) {
  const root = await mkdtemp(join(tmpdir(), "isc-single-flight-"));
  roots.push(root);
  for (const id of jobs) {
    const dir = join(root, "sample", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plan.md"), "");
    await writeFile(join(dir, "events.jsonl"), line(1, "job_open", { title: id }) +
      line(2, "join", { groups: ["main"], start_at: 1 }) +
      readers.map((r, i) => line(3 + i, "join", { by: `reader@sample:${r}`, groups: ["main"], start_at: 1 })).join("") +
      line(3 + readers.length, "message", { group: "main", tag: "TEST", body: `in ${id}` }));
  }
  return root;
}

/** Event-file opens per job: each refresh reads its job's file once. */
function countOpens() {
  const opens = new Map<string, number>();
  const real = fs.open;
  const spy = spyOn(fs, "open").mockImplementation(((path: string, ...rest: unknown[]) => {
    if (String(path).endsWith("events.jsonl")) opens.set(String(path), (opens.get(String(path)) ?? 0) + 1);
    return (real as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.open);
  return { opens, restore: () => spy.mockRestore() };
}

test("sessions scanning a cold cache together read each job once and all see their unread", async () => {
  const root = await fixture(["a", "b", "c"]);
  const counter = countOpens();
  try {
    const results = await Promise.all(readers.map((r) => scanRoot(root, r, () => {}, Date.parse(ts))));
    // scanRoot returns jobs in directory-listing order: alphabetical on NTFS, hash order on ext4. Notices sort them
    // later (src/plugin/notice.ts), so compare the jobs in a fixed order.
    const byJob = (x: [string, number], y: [string, number]) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0);
    for (const jobs of results) expect(jobs.map((j): [string, number] => [j.canonical, j.unread.length]).sort(byJob)).toEqual([["sample/a", 1], ["sample/b", 1], ["sample/c", 1]]);
    expect([...counter.opens.values()]).toEqual([1, 1, 1]);
  } finally { counter.restore(); }
});

test("after an append they share one refresh of the changed job, and a later version starts its own", async () => {
  const root = await fixture(["a", "b"]);
  await scanRoot(root, readers[0]!, () => {}, Date.parse(ts));
  const events = join(root, "sample", "a", "events.jsonl");
  await appendFile(events, line(3 + readers.length + 1, "message", { group: "main", tag: "TEST", body: "second" }));
  const counter = countOpens();
  try {
    const results = await Promise.all(readers.map((r) => scanRoot(root, r, () => {}, Date.parse(ts))));
    for (const jobs of results) expect(jobs.find((j) => j.canonical === "sample/a")?.unread.length).toBe(2);
    expect([...counter.opens.entries()]).toEqual([[events, 1]]);
    await appendFile(events, line(3 + readers.length + 2, "message", { group: "main", tag: "TEST", body: "third" }));
    const third = await scanRoot(root, readers[1]!, () => {}, Date.parse(ts));
    expect(third.find((j) => j.canonical === "sample/a")?.unread.length).toBe(3);
    expect(counter.opens.get(events)).toBe(2);
  } finally { counter.restore(); }
});

test("a scan that sees a newer file version than a refresh still in flight does not wait on it", async () => {
  const root = await fixture(["a"]);
  const events = join(root, "sample", "a", "events.jsonl");
  const real = fs.open;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const spy = spyOn(fs, "open").mockImplementation((async (path: string, ...rest: unknown[]) => {
    if (first && String(path).endsWith("events.jsonl")) { first = false; await gate; }
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fs.open);
  try {
    const older = scanRoot(root, readers[0]!, () => {}, Date.parse(ts));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await appendFile(events, line(3 + readers.length + 1, "message", { group: "main", tag: "TEST", body: "second" }));
    const newer = await scanRoot(root, readers[1]!, () => {}, Date.parse(ts));
    expect(newer.map((j) => j.unread.length)).toEqual([2]);
    release();
    await older;
  } finally { release(); spy.mockRestore(); }
});

test("refreshes of two versions run side by side; a late scan of the older one joins it, and it never overwrites the newer", async () => {
  const root = await fixture(["a"]);
  const events = join(root, "sample", "a", "events.jsonl");
  const realOpen = fs.open, realStat = fs.stat;
  let opens = 0, scanStats = 0;
  let releaseRead!: () => void, releaseStat!: () => void, readHeld!: () => void, statHeld!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
  const readWaiting = new Promise<void>((resolve) => { readHeld = resolve; });
  const statWaiting = new Promise<void>((resolve) => { statHeld = resolve; });
  // Scan A's refresh of version 1 is held at its read; scan B's own look at version 1 is held before it answers.
  const open = spyOn(fs, "open").mockImplementation((async (path: string, ...rest: unknown[]) => {
    if (String(path) === events && ++opens === 1) { readHeld(); await readGate; }
    return (realOpen as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fs.open);
  const stat = spyOn(fs, "stat").mockImplementation((async (path: string, ...rest: unknown[]) => {
    const value = await (realStat as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    // The scan's own look is the bigint stat of the event file outside a refresh: A's first, then B's.
    if (String(path) === events && (rest[0] as { bigint?: boolean } | undefined)?.bigint && opens <= 1 && ++scanStats === 2) {
      statHeld(); await statGate;
    }
    return value;
  }) as typeof fs.stat);
  try {
    const a = scanRoot(root, readers[0]!, () => {}, Date.parse(ts));
    await readWaiting;
    const b = scanRoot(root, readers[1]!, () => {}, Date.parse(ts));
    await statWaiting;
    await appendFile(events, line(3 + readers.length + 1, "message", { group: "main", tag: "TEST", body: "second" }));
    const c = await scanRoot(root, readers[2]!, () => {}, Date.parse(ts));
    expect(c.map((j) => j.unread.length)).toEqual([2]);
    expect(opens).toBe(2);
    releaseStat();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(opens).toBe(2); // B joined A's refresh of version 1 instead of starting another
    releaseRead();
    await Promise.all([a, b]);
    const after = await scanRoot(root, readers[3]!, () => {}, Date.parse(ts));
    expect(after.map((j) => j.unread.length)).toEqual([2]);
    expect(opens).toBe(2); // the older refresh finished last but left the newer version cached
  } finally { releaseRead(); releaseStat(); open.mockRestore(); stat.mockRestore(); }
});

test("an unreadable job is skipped by every waiter of its one refresh and read again by the next scan", async () => {
  const root = await fixture(["a"]);
  const realOpen = fs.open, realRead = fs.readFile;
  let fail = true;
  const refuse = (path: unknown) => fail && String(path).endsWith("events.jsonl");
  const open = spyOn(fs, "open").mockImplementation(((path: string, ...rest: unknown[]) =>
    refuse(path) ? Promise.reject(new Error("disk unavailable")) : (realOpen as (...a: unknown[]) => unknown)(path, ...rest)) as typeof fs.open);
  const read = spyOn(fs, "readFile").mockImplementation(((path: string, ...rest: unknown[]) =>
    refuse(path) ? Promise.reject(new Error("disk unavailable")) : (realRead as (...a: unknown[]) => unknown)(path, ...rest)) as typeof fs.readFile);
  try {
    const logs: string[] = [];
    const results = await Promise.all(readers.slice(0, 4).map((r) => scanRoot(root, r, (m) => logs.push(m), Date.parse(ts))));
    for (const jobs of results) expect(jobs).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("events.jsonl could not be read");
    fail = false;
    expect((await scanRoot(root, readers[5]!, () => {}, Date.parse(ts))).map((j) => j.unread.length)).toEqual([1]);
  } finally { open.mockRestore(); read.mockRestore(); }
});
