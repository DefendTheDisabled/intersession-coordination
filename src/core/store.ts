/**
 * Append lock, serialized dead-lock breaking, liveness, tail repair, and append.
 * Trusted-local, cooperating, same-user processes.
 *
 * The three correctness mechanisms are: the lock and break claim prevent interleaving,
 * ownership confirmation prevents displaced writers, and tail repair recovers an
 * interrupted final write. There is no append-size atomicity claim on any platform.
 */
import { type FileHandle, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fail, internal } from "./errors.js";
import { type IscEvent, serializeEvent } from "./model.js";
import { FILE_MODE } from "./modes.js";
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
const STALE_AGE_NS = 30_000_000_000n;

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
export function isPositivelyDead(pid: number): boolean {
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
  let lastClaim: string | undefined;
  let lastCreateError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS && Date.now() - started <= MAX_ELAPSED_MS; attempt++) {
    lastClaim = undefined;
    lastCreateError = undefined;
    let fh;
    try {
      fh = await open(lockPath, "wx", FILE_MODE);
      try {
        await fh.writeFile(`${me}\n`, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        const job = dirname(lockPath);
        const present = await stat(job).catch((e) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "") ? null : undefined);
        if (present === null) throw fail("NOT_FOUND", `no live job at ${job}`, { job });
        if (fh || !present?.isDirectory() || !["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw internal("append-lock acquisition", err);
        lastCreateError = err;
      }
    }

    if (lastCreateError === undefined) {
      lastOwner = await readOwner(lockPath);
      let identity;
      try {
        identity = await stat(lockPath, { bigint: true });
      } catch {
        continue; // the lock vanished between attempts; retry immediately
      }

      if (BigInt(Date.now()) * 1_000_000n - identity.mtimeNs > STALE_AGE_NS) {
        if (lastOwner === "unparseable") throw lockedError(lockPath, "unparseable");
        if (!isPositivelyDead(Number(lastOwner))) throw lockedError(lockPath, lastOwner);

        // All writers must use this rule: only the dead instance's claim holder may check/remove it.
        const claim = `${lockPath}.isc-tmp-break-${lastOwner}-${identity.mtimeNs / 1_000_000_000n}`;
        let fh;
        try {
          fh = await open(claim, "wx", FILE_MODE);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") continue;
          if (code === "EEXIST") lastClaim = claim;
          else if (["EPERM", "EACCES"].includes(code ?? "")) lastCreateError = err;
          else throw internal("append-lock break claim", err);
        }
        if (fh) {
          let failure: unknown;
          try {
            try {
              await fh.writeFile(`${me}\n`, "utf8");
              await fh.sync();
            } catch (err) {
              failure = err;
            } finally {
              try {
                await fh.close();
              } catch (err) {
                failure ??= err;
                warn(`isc: could not close break claim ${claim}: ${String(err)}`);
              }
            }
            if (failure !== undefined) throw failure;
            const current = await stat(lockPath, { bigint: true }).catch((err) => {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
              throw err;
            });
            if (current?.mtimeNs === identity.mtimeNs && (await readFile(lockPath, "utf8")).trim() === lastOwner) {
              warn(`isc: breaking append lock ${lockPath}; owner pid ${lastOwner} does not exist`);
              await rm(lockPath, { force: true });
            }
          } catch (err) {
            failure ??= err;
          } finally {
            await rm(claim, { force: true }).catch((err) => {
              warn(`isc: could not remove break claim ${claim}: ${String(err)}`);
            });
          }
          if (failure !== undefined) throw internal("breaking an append lock", failure);
          continue; // ordinary exclusive-create after releasing the claim
        }
      }
    }
    await new Promise((r) => setTimeout(r, Math.min(40, 4 + attempt * 2)));
  }
  if (lastCreateError !== undefined) throw internal("append-lock acquisition", lastCreateError);
  if (lastClaim) {
    const claimant = await readOwner(lastClaim);
    const claimantGone = claimant !== "unparseable" && isPositivelyDead(Number(claimant));
    throw fail(
      "LOCKED", `break claim ${lastClaim} was present for append lock ${lockPath} (owner pid ${lastOwner}; claimant pid ${claimant}; positively gone: ${claimantGone}). ` +
      "Only one recovery actor may delete the claim, when its creator is reported gone or otherwise once no ISC writer is working on this job.",
      { lock: lockPath, owner: lastOwner, claim: lastClaim, claimant, claimantGone },
    );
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
 *
 * The log is read and truncated through one open file, so the bytes cut are the ones
 * judged torn, in the file that was read, even if the job's path leads to another
 * folder by the time the cut is made.
 */
export async function repairTail(eventsPath: string, warn: Warn): Promise<void> {
  let fh: FileHandle;
  try {
    fh = await open(eventsPath, "r+");
  } catch (err) {
    throw internal("reading events.jsonl for tail repair", err);
  }
  try {
    await repairOpenTail(fh, eventsPath, warn);
  } finally {
    await fh.close();
  }
}

async function repairOpenTail(fh: FileHandle, eventsPath: string, warn: Warn): Promise<void> {
  let buf: Buffer;
  try {
    buf = await fh.readFile();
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
      await fh.truncate(buf.length);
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
          fh = await open(eventsPath, "a", FILE_MODE);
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
