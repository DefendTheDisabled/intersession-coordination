import type { BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { checkLiveJob } from "../core/paths.js";
import { replayChunk, replayFile, type ReplayPrefix } from "../core/replay.js";

const BOUNDARY_BYTES = 64;

export interface NoticePrefix {
  stamp: BigIntStats;
  offset: number;
  boundary: Buffer;
  hash: bigint;
  replay: ReplayPrefix;
}

function hasFileIdentity(s: BigIntStats): boolean {
  return typeof s.dev === "bigint" && typeof s.ino === "bigint" && s.ino > 0n;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return hasFileIdentity(a) && hasFileIdentity(b) && a.dev === b.dev && a.ino === b.ino;
}

function sameMetadata(a: BigIntStats, b: BigIntStats): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs;
}

export function sameEventVersion(a: BigIntStats, b: BigIntStats): boolean {
  // A missing or zero file ID preserves the old size/mtime cache behavior:
  // no same-metadata replacement detection, and no incremental replay.
  return sameMetadata(a, b) && (!hasFileIdentity(a) || !hasFileIdentity(b) || sameFile(a, b));
}

async function readSnapshot(path: string, observed: BigIntStats): Promise<Buffer | undefined> {
  if (!observed.isFile() || !hasFileIdentity(observed)) return;
  const matches = (s: BigIntStats) => sameFile(s, observed) && sameMetadata(s, observed) && s.ctimeNs === observed.ctimeNs;
  try {
    const file = await open(path, "r");
    try {
      if (!matches(await file.stat({ bigint: true }))) return;
      const raw = await file.readFile();
      if (BigInt(raw.length) !== observed.size || !matches(await file.stat({ bigint: true }))) return;
      // An open handle can outlive a rename/replacement at the job path.
      if (matches(await stat(path, { bigint: true }))) return raw;
    } finally {
      await file.close();
    }
  } catch {
    // Uncertain reads go through the same tolerant reader as a cold scan.
  }
}

function boundaryAt(raw: Buffer, offset: number): Buffer {
  return raw.subarray(Math.max(0, offset - BOUNDARY_BYTES), offset);
}

function extend(raw: Buffer, stamp: BigIntStats, prior: NoticePrefix): ReplayPrefix | undefined {
  if (stamp.size <= prior.stamp.size || !sameFile(stamp, prior.stamp)) return;
  if (!boundaryAt(raw, prior.offset).equals(prior.boundary)) return;
  // An edit before the boundary can look like an append; verify the entire prefix.
  if (Bun.hash.xxHash64(raw.subarray(0, prior.offset)) !== prior.hash) return;
  const next = replayChunk(raw.subarray(prior.offset), prior.replay);
  // The full reader owns diagnostics on new malformed complete lines. A torn
  // remainder may wait without discarding a verified prefix.
  const completeWarnings = (p: ReplayPrefix) => p.state.warnings.length - Number(p.state.unterminatedTail);
  if (completeWarnings(next) === completeWarnings(prior.replay)) return next;
}

/** Keep the shared live-job predicate, including the plan check, on every refresh. */
export async function checkNoticeJob(dir: string, stamp: BigIntStats, prior?: NoticePrefix) {
  let prefix: NoticePrefix | undefined;
  const check = await checkLiveJob(dir, async (path) => {
    const raw = await readSnapshot(path, stamp);
    if (raw === undefined) return replayFile(path);
    const replay = (prior && extend(raw, stamp, prior)) ?? replayChunk(raw);
    const offset = raw.lastIndexOf(0x0a) + 1;
    prefix = { stamp, offset, replay, boundary: Buffer.from(boundaryAt(raw, offset)),
      hash: Bun.hash.xxHash64(raw.subarray(0, offset)) };
    return replay.state;
  });
  return { check, prefix: check.ok ? prefix : undefined };
}
