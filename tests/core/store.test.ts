/**
 * Append lock, owner liveness, tail repair, and append durability.
 * Specification §7.1, §7.2. Covers AC7, AC8, AC9, AC32.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IscError } from "../../src/core/errors.js";
import { nowTs } from "../../src/core/model.js";
import { replay } from "../../src/core/replay.js";
import { repairTail, withJobLock } from "../../src/core/store.js";

const BUN = process.execPath; // subprocesses use the runtime selected for this suite
const A = "Writer-Primary@sample-work:ses_a";
const B = "Writer-Second@sample-work:ses_b";
const ts = (i: number): string => `2026-07-28T09:${String(i).padStart(2, "0")}:00.000-06:00`;
const L = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

const SETUP =
  L({ seq: 1, kind: "job_open", ts: ts(0), by: A, title: "t" }) +
  L({ seq: 2, kind: "join", ts: ts(1), by: A, groups: ["main"], start_at: 1 }) +
  L({ seq: 3, kind: "join", ts: ts(2), by: B, groups: ["main"], start_at: 3 });

const dirs: string[] = [];
async function newJob(log = SETUP): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "isc-store-"));
  dirs.push(dir);
  await writeFile(join(dir, "events.jsonl"), log, "utf8");
  return dir;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const noop = () => {};
const collect = (out: string[]) => (m: string) => void out.push(m);

/** Spawn a trivial process and return its PID once it has certainly exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid as number;
  await new Promise((r) => child.on("exit", r));
  await new Promise((r) => setTimeout(r, 150));
  return pid;
}

describe("append and sequence allocation (§7.2)", () => {
  test("append writes one compact record per line, fsyncs, and reports seq and file line", async () => {
    const dir = await newJob();
    const res = await withJobLock(dir, noop, (job) =>
      job.append((seq) => ({ seq, kind: "message", ts: nowTs(), by: A, group: "main", tag: "T", body: "x" })),
    );
    expect(res).toEqual([{ seq: 4, line: 4 }]);
    const raw = await readFile(join(dir, "events.jsonl"), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.trimEnd().split("\n")).toHaveLength(4);
  });

  test("multiple records in one append receive consecutive sequences", async () => {
    const dir = await newJob("");
    const res = await withJobLock(dir, noop, (job) =>
      job.append(
        (seq) => ({ seq, kind: "job_open", ts: nowTs(), by: A, title: "t" }),
        (seq) => ({ seq, kind: "join", ts: nowTs(), by: A, groups: ["main"], start_at: 1 }),
      ),
    );
    expect(res.map((r) => r.seq)).toEqual([1, 2]);
    expect(replay(await readFile(join(dir, "events.jsonl"), "utf8")).events).toHaveLength(2);
  });

  test("allocation uses the greatest RESERVED sequence, not the greatest valid one", async () => {
    // seq 9 is reserved by a record replay rejects; the next append must be 10.
    const dir = await newJob(SETUP + L({ seq: 9, kind: "message", ts: ts(9), by: A, group: "main", tag: "bad", body: "b" }));
    const res = await withJobLock(dir, noop, (job) =>
      job.append((seq) => ({ seq, kind: "message", ts: nowTs(), by: A, group: "main", tag: "T", body: "x" })),
    );
    expect(res[0]!.seq).toBe(10);
  });

  test("sequence exhaustion aborts before write with INTERNAL naming the job", async () => {
    const dir = await newJob(SETUP + L({ seq: Number.MAX_SAFE_INTEGER, kind: "leave", ts: ts(9), by: B }));
    const before = await readFile(join(dir, "events.jsonl"), "utf8");
    const err = (await withJobLock(dir, noop, (job) =>
      job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: A })).catch((e: unknown) => e),
    )) as IscError;
    expect(err).toBeInstanceOf(IscError);
    expect(err.code).toBe("INTERNAL");
    expect(err.message).toContain(dir);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(before);
  });
});

describe("tail repair (§7.2)", () => {
  test("an unterminated suffix is truncated and every earlier byte is preserved", async () => {
    const partial = '{"seq":4,"kind":"mess';
    const dir = await newJob(SETUP + partial);
    const warns: string[] = [];
    await repairTail(join(dir, "events.jsonl"), collect(warns));
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(SETUP);
    expect(warns[0]).toContain(`removed ${Buffer.byteLength(partial)} unterminated byte(s)`);
  });

  test("a complete but unparseable final line is truncated, repeatedly, down the contiguous suffix", async () => {
    const dir = await newJob(`${SETUP}garbage one\ngarbage two\n`);
    const warns: string[] = [];
    await repairTail(join(dir, "events.jsonl"), collect(warns));
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(SETUP);
    expect(warns).toHaveLength(2);
  });

  test("a parseable JSON final line that merely fails validation is NOT truncated", async () => {
    const invalid = L({ seq: 9, kind: "message", ts: ts(9), by: A, group: "main", tag: "lower", body: "b" });
    const dir = await newJob(SETUP + invalid);
    await repairTail(join(dir, "events.jsonl"), noop);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(SETUP + invalid);
  });

  test("a malformed NON-final line is never repaired", async () => {
    const log = `${SETUP}garbage\n${L({ seq: 4, kind: "leave", ts: ts(4), by: B })}`;
    const dir = await newJob(log);
    await repairTail(join(dir, "events.jsonl"), noop);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(log);
  });

  test("a whole-file torn write and a file of only newlines both reduce to empty", async () => {
    const d1 = await newJob("{no newline at all");
    await repairTail(join(d1, "events.jsonl"), noop);
    expect(await readFile(join(d1, "events.jsonl"), "utf8")).toBe("");
    const d2 = await newJob("\n\n\n");
    await repairTail(join(d2, "events.jsonl"), noop);
    expect(await readFile(join(d2, "events.jsonl"), "utf8")).toBe("");
  });

  test("repair happens under the lock and before allocation, so the next append lands correctly", async () => {
    const dir = await newJob(`${SETUP}{"seq":4,"kind":"mess`);
    const res = await withJobLock(dir, noop, (job) =>
      job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: B })),
    );
    expect(res[0]!.seq).toBe(4);
    const st = replay(await readFile(join(dir, "events.jsonl"), "utf8"));
    expect(st.events).toHaveLength(4);
    expect(st.warnings).toHaveLength(0);
  });

  test("queue-reader: locked scan counts retained lines but allocates above reserved sequences, not torn ones", async () => {
    const valid = SETUP + 'bad middle\n{"seq":20}\n';
    const dir = await newJob(valid + 'bad last\n{"seq":90}');
    const warnings: string[] = [];
    await withJobLock(dir, collect(warnings), async (job) => {
      expect(job.state).toEqual(replay(valid));
      expect(await job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: B }))).toEqual([{ seq: 21, line: 6 }]);
      expect(job.state).toEqual(replay(await readFile(job.eventsPath)));
      expect(job.state.warnings.map((w) => w.line)).toEqual([4, 5]);
    });
    expect(warnings).toHaveLength(2);
  });

  test("the bytes cut are cut from the log that was read, even when the job's path leads elsewhere by then", async () => {
    // Two jobs of one name under two folders, and a link that leads to the first. The warning about the
    // torn tail comes after the log is read and before the cut; the link is re-pointed to the second
    // folder there. The torn tail goes from the first job's log; the second job's complete log is kept.
    const LINK = process.platform === "win32" ? "junction" : "dir";
    const base = await mkdtemp(join(tmpdir(), "isc-store-move-"));
    dirs.push(base);
    const [a, b, via] = [join(base, "volume-a"), join(base, "volume-b"), join(base, "linked")];
    for (const v of [a, b]) await mkdir(join(v, "job"), { recursive: true });
    const two = `${SETUP.split("\n").slice(0, 2).join("\n")}\n`;
    await writeFile(join(a, "job", "events.jsonl"), `${two}{"seq":3,"kind":"jo`, "utf8");
    await writeFile(join(b, "job", "events.jsonl"), SETUP, "utf8");
    await symlink(a, via, LINK);
    const repoint = () => {
      if (process.platform === "win32") rmdirSync(via); else unlinkSync(via);
      symlinkSync(b, via, LINK);
    };
    const warns: string[] = [];
    await repairTail(join(via, "job", "events.jsonl"), (m) => { warns.push(m); if (warns.length === 1) repoint(); });
    expect(warns[0]).toContain("unterminated byte(s)");
    expect(await readFile(join(a, "job", "events.jsonl"), "utf8")).toBe(two);
    expect(await readFile(join(b, "job", "events.jsonl"), "utf8")).toBe(SETUP);
    expect(replay(await readFile(join(b, "job", "events.jsonl"), "utf8")).events).toHaveLength(3);
  });

  test("multi-byte records are truncated on byte boundaries, never UTF-16 indices", async () => {
    const wide = L({ seq: 4, kind: "message", ts: ts(4), by: A, group: "main", tag: "T", body: "𝕏".repeat(50) });
    const dir = await newJob(SETUP + wide + '{"seq":5,"partial');
    await repairTail(join(dir, "events.jsonl"), noop);
    expect(await readFile(join(dir, "events.jsonl"), "utf8")).toBe(SETUP + wide);
  });
});

describe("lock ownership and liveness (§7.1)", () => {
  test("a live holder older than 30 seconds is not displaced; the contender exits LOCKED with path and PID", async () => {
    const dir = await newJob();
    const lock = join(dir, ".lock");
    await writeFile(lock, `${process.pid}\n`, "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    const err = (await withJobLock(dir, noop, async () => {}).catch((e: unknown) => e)) as IscError;
    expect(err.code).toBe("LOCKED");
    expect(err.message).toContain(lock);
    expect(err.message).toContain(String(process.pid));
    expect((await stat(lock)).isFile()).toBe(true); // never removed
  });

  test("a lock older than 30 seconds whose PID is positively dead is broken and the write succeeds", async () => {
    const dir = await newJob();
    const lock = join(dir, ".lock");
    await writeFile(lock, `${await deadPid()}\n`, "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    const warns: string[] = [];
    const res = await withJobLock(dir, collect(warns), (job) =>
      job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: B })),
    );
    expect(res[0]!.seq).toBe(4);
    expect(warns.some((w) => w.includes("breaking append lock"))).toBe(true);
  });

  test("an unparseable owner is never safe to break", async () => {
    const dir = await newJob();
    const lock = join(dir, ".lock");
    await writeFile(lock, "not-a-pid\n", "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    const err = (await withJobLock(dir, noop, async () => {}).catch((e: unknown) => e)) as IscError;
    expect(err.code).toBe("LOCKED");
    expect(err.message).toContain("unparseable");
  });

  test("a young lock is ordinary contention: bounded retries, then LOCKED without inspection", async () => {
    const dir = await newJob();
    await writeFile(join(dir, ".lock"), "999999\n", "utf8"); // fresh mtime
    const started = Date.now();
    const err = (await withJobLock(dir, noop, async () => {}).catch((e: unknown) => e)) as IscError;
    expect(err.code).toBe("LOCKED");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("a former owner that finds replacement ownership aborts and never removes the replacement", async () => {
    const dir = await newJob();
    const lock = join(dir, ".lock");
    const err = (await withJobLock(dir, noop, async (job) => {
      await writeFile(lock, "424242\n", "utf8"); // a replacement owner appears
      await job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: B }));
    }).catch((e: unknown) => e)) as IscError;
    expect(err.code).toBe("LOCKED");
    expect(await readFile(lock, "utf8")).toBe("424242\n"); // not removed by the former owner
    expect(replay(await readFile(join(dir, "events.jsonl"), "utf8")).events).toHaveLength(3);
    await rm(lock, { force: true });
  });

  test("the lock is released on the normal path", async () => {
    const dir = await newJob();
    await withJobLock(dir, noop, async () => {});
    expect(await stat(join(dir, ".lock")).catch(() => null)).toBeNull();
  });
});

describe("concurrency (AC7)", () => {
  test(
    "two processes appending 50 messages each yield exactly 100 records with unique bodies and strictly increasing sequences",
    async () => {
      const dir = await newJob();
      const script = join(import.meta.dir, "..", "helpers", "appender.ts");
      const run = (uuid: string, label: string) =>
        new Promise<number>((resolve, reject) => {
          const c = spawn(BUN, ["run", script, dir, uuid, "50", label], { stdio: "inherit" });
          c.on("exit", (code) => resolve(code ?? 1));
          c.on("error", reject);
        });
      const [c1, c2] = await Promise.all([run(A, "alpha"), run(B, "beta")]);
      expect([c1, c2]).toEqual([0, 0]);

      const raw = await readFile(join(dir, "events.jsonl"), "utf8");
      for (const line of raw.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();

      const st = replay(raw);
      expect(st.warnings).toEqual([]);
      const loaded = st.messages.filter((m) => m.tag === "LOAD");
      expect(loaded).toHaveLength(100);
      expect(new Set(loaded.map((m) => m.body)).size).toBe(100);
      const seqs = st.events.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    },
    60_000,
  );
});
