/**
 * Append lock, owner liveness, tail repair, and the append path.
 * SPEC-ISC v0.5 §7.1, §7.2. Scoped to trusted-local, cooperating, same-user processes.
 *
 * The three correctness mechanisms are: the append lock prevents interleaving,
 * ownership confirmation prevents displaced writers, and tail repair recovers an
 * interrupted final write. There is no append-size atomicity claim on any platform.
 */
import { open, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { fail, internal } from "./errors.js";
import { type IscEvent, serializeEvent } from "./model.js";
import { type JobState, replay } from "./replay.js";

export type Warn = (message: string) => void;

/** Ordinary contention bounds (§7.1): at most 50 acquisitions over at most two seconds. */
const MAX_ATTEMPTS = 50;
const MAX_ELAPSED_MS = 2000;

/**
 * Age floor for even CONSIDERING a liveness probe. This is a floor, never a timeout:
 * age alone never makes a lock stale, and §7.1 forbids shortening it — a shorter age
 * only makes displacement of a live but delayed writer more likely.
 */
const STALE_AGE_MS = 30_000;

const LF = 0x0a;

export interface AppendResult {
  seq: number;
  /** 1-based physical file line of the appended record. */
  line: number;
}

export interface LockedJob {
  jobDir: string;
  eventsPath: string;
  lockPath: string;
  /** Replay of the log after tail repair; refreshed after each append. */
  state: JobState;
  /** Append records with consecutive sequences under the held lock, then fsync. */
  append(...makers: ((seq: number) => IscEvent)[]): Promise<AppendResult[]>;
}

/** Probe whether the OS positively establishes that a PID does NOT exist. */
function isPositivelyDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false; // alive
  } catch (err) {
    // ESRCH is the only result that positively establishes absence. EPERM means the
    // process exists but is not ours; anything else is indeterminate. All are
    // "not safe to break" (§7.1).
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function lockedError(lockPath: string, owner: string): Error {
  return fail("LOCKED", `append lock is held: ${lockPath} (owner pid ${owner})`, { lock: lockPath, owner });
}

async function readOwner(lockPath: string): Promise<string> {
  try {
    const text = await readFile(lockPath, "utf8");
    const trimmed = text.trim();
    return /^[0-9]+$/.test(trimmed) ? trimmed : "unparseable";
  } catch {
    return "unparseable";
  }
}

/** Acquire `<job>/.lock` by exclusive-create, honouring the §7.1 liveness rules. */
async function acquire(lockPath: string, warn: Warn): Promise<void> {
  const started = Date.now();
  const me = String(process.pid);
  let lastOwner = "unparseable";

  for (let attempt = 0; attempt < MAX_ATTEMPTS && Date.now() - started <= MAX_ELAPSED_MS; attempt++) {
    try {
      const fh = await open(lockPath, "wx");
      try {
        await fh.writeFile(`${me}\n`, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw internal("append-lock acquisition", err);
    }

    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(lockPath)).mtimeMs;
    } catch {
      continue; // the lock vanished between attempts; retry immediately
    }
    lastOwner = await readOwner(lockPath);

    if (Date.now() - mtimeMs > STALE_AGE_MS) {
      if (lastOwner === "unparseable") throw lockedError(lockPath, "unparseable");
      if (!isPositivelyDead(Number(lastOwner))) throw lockedError(lockPath, lastOwner);

      // Re-confirm the SAME dead owner immediately before removing it. A concurrent
      // breaker may already have removed this lock and created its own replacement;
      // an unconditional remove would displace that live owner, which is the failure
      // §7.1 rules out when it requires concurrent breakers to still serialize.
      let stillStale = false;
      try {
        stillStale = (await stat(lockPath)).mtimeMs === mtimeMs && (await readOwner(lockPath)) === lastOwner;
      } catch {
        stillStale = false;
      }
      if (!stillStale) continue; // someone else won the break; re-enter as ordinary contention

      warn(`isc: breaking append lock ${lockPath}; owner pid ${lastOwner} does not exist`);
      await rm(lockPath, { force: true });
      continue; // restart with exclusive-create so concurrent breakers still serialize
    }
    await new Promise((r) => setTimeout(r, Math.min(40, 4 + attempt * 2)));
  }
  throw lockedError(lockPath, lastOwner);
}

/** True when `.lock` still names this process (§7.1). Exported for §10.2 step 4. */
export async function stillMine(lockPath: string): Promise<boolean> {
  try {
    return (await readFile(lockPath, "utf8")).trim() === String(process.pid);
  } catch {
    return false;
  }
}

/**
 * Tail repair (§7.2): under the owned lock and BEFORE sequence allocation, remove the
 * contiguous invalid SUFFIX only.
 *
 * The truncation test is literally "not parseable JSON", so a complete, parseable
 * final line that merely fails shape or replay validation is left in place as
 * evidence with its sequence still reserved (§5.2). Byte offsets are used throughout
 * because UTF-16 string indices would corrupt multi-byte records.
 */
export async function repairTail(eventsPath: string, warn: Warn): Promise<void> {
  let buf: Buffer;
  try {
    buf = await readFile(eventsPath);
  } catch (err) {
    throw internal("reading events.jsonl for tail repair", err);
  }
  const original = buf.length;

  if (buf.length > 0 && buf[buf.length - 1] !== LF) {
    const keep = buf.lastIndexOf(LF) + 1;
    warn(`isc: repaired torn tail in ${eventsPath}: removed ${buf.length - keep} unterminated byte(s)`);
    buf = buf.subarray(0, keep);
  }

  while (buf.length > 0) {
    const endNL = buf.length - 1;
    const prevNL = endNL === 0 ? -1 : buf.lastIndexOf(LF, endNL - 1);
    const start = prevNL + 1;
    if (isParseableJson(buf.toString("utf8", start, endNL))) break;
    warn(`isc: repaired torn tail in ${eventsPath}: removed unparseable final line (${buf.length - start} byte(s))`);
    buf = buf.subarray(0, start);
  }

  if (buf.length !== original) {
    try {
      await truncate(eventsPath, buf.length);
    } catch (err) {
      throw internal("truncating an invalid events.jsonl tail", err);
    }
  }
}

function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Count complete lines by LF BYTE, so multi-byte records cannot skew the count. */
function countLines(raw: Buffer): number {
  let n = 0;
  for (let i = 0; i < raw.length; i++) if (raw[i] === LF) n++;
  return n;
}

/**
 * Run `fn` while holding the job's append lock, with the tail repaired and the log
 * replayed. The lock is held across repair, scan, recheck, allocation, append and
 * fsync — and, for callers that need it, across front-matter replacement and the
 * synchronous Git boundary commit (§7.1).
 */
export async function withJobLock<T>(jobDir: string, warn: Warn, fn: (job: LockedJob) => Promise<T>): Promise<T> {
  const lockPath = join(jobDir, ".lock");
  const eventsPath = join(jobDir, "events.jsonl");
  await acquire(lockPath, warn);
  try {
    // Confirm ownership BEFORE tail repair. Repair truncates bytes, so a process that
    // was displaced between acquisition and this point must never perform it (§7.2
    // scopes repair to "under the owned append lock").
    if (!(await stillMine(lockPath))) {
      throw fail("LOCKED", `append lock ${lockPath} no longer names this process`, { lock: lockPath });
    }
    await repairTail(eventsPath, warn);
    let raw = await readFile(eventsPath);
    let lineCount = countLines(raw);

    const job: LockedJob = {
      jobDir,
      eventsPath,
      lockPath,
      state: replay(raw),
      async append(...makers) {
        if (!(await stillMine(lockPath))) {
          throw fail("LOCKED", `append aborted: ${lockPath} no longer names this process`, { lock: lockPath });
        }
        const results: AppendResult[] = [];
        let payload = "";
        for (let i = 0; i < makers.length; i++) {
          const seq = job.state.highWater + 1 + i;
          if (!Number.isSafeInteger(seq)) {
            throw fail("INTERNAL", `sequence space exhausted for job ${jobDir}`, { job: jobDir });
          }
          payload += `${serializeEvent((makers[i] as (s: number) => IscEvent)(seq))}\n`;
          results.push({ seq, line: lineCount + i + 1 });
        }

        let fh;
        try {
          fh = await open(eventsPath, "a");
        } catch (err) {
          throw internal("opening events.jsonl for append", err);
        }
        try {
          const bytes = Buffer.from(payload, "utf8");
          let off = 0;
          // A low-level write may legally report a partial bytesWritten (§7.2).
          while (off < bytes.length) {
            const { bytesWritten } = await fh.write(bytes, off, bytes.length - off);
            if (bytesWritten <= 0) throw new Error("append made no progress");
            off += bytesWritten;
          }
          await fh.sync();
        } catch (err) {
          throw internal("appending to events.jsonl", err);
        } finally {
          await fh.close();
        }

        raw = await readFile(eventsPath);
        lineCount = countLines(raw);
        job.state = replay(raw);
        return results;
      },
    };

    return await fn(job);
  } finally {
    // A delayed former owner must never remove a replacement lock (§7.1).
    if (await stillMine(lockPath)) await rm(lockPath, { force: true });
  }
}
