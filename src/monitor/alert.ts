/** Internal child entry, never loaded by the plugin or registered as an ISC CLI command. */
import { read } from "node:fs";
import { createHost } from "../core/host.js";
import { classification, Reach } from "../core/reach.js";
import { queueFamily } from "../core/queue.js";
import { fullyQualified } from "../core/service-location.js";
import { withJobLock } from "../core/store.js";
import { dispatchRecord, displayCommand, instanceID, json, type Crossing, type Dispatch } from "./core/facts.js";
import { joinMember, leaveMember, writeMessage } from "./core/job-actions.js";
import { MIB, RECORD_BYTES } from "./core/limits.js";

const ignore = () => {};
const EFFECT_MS = 60_000;
const place = { windows: "Windows", linux: "Linux" };
const memory = (bytes: number) => `${(bytes / MIB / 1024).toFixed(2)} GiB`;
const processes = (c: Crossing) => c.processes.map((p) => {
  const start = c.source === "linux" ? `boot tick ${p.start}`
    : new Date(Number((BigInt(p.start) - 116444736000000000n) / 10000n)).toISOString();
  return `"${p.name}" (PID ${p.pid}, start ${start})`;
}).join(", ");
const facts = (c: Crossing) =>
  c.source === "wsl"
    ? `The process selected as likely WSL's machine uses ${memory(c.bytes)} private commit. If it is WSL, this includes Linux file cache. ` +
      `Host line ${memory(c.line)}; Windows RAM available ${memory(c.available)}. Sampled ${new Date(c.sampledAt).toISOString()}. ${processes(c)}.`
    : `${place[c.source]}: ${memory(c.bytes)} private; line ${memory(c.line)}; free RAM ${memory(c.available)}. ${processes(c)}.`;

export function memoryNotice(c: Crossing, caller: boolean, child: boolean): string {
  const o = c.owner!;
  const who = caller ? `command ${displayCommand(o.command)} of subagent ${o.session}` : `your command ${displayCommand(o.command)}`;
  const mark = child ? " (not from your director; no reply)" : " (automated; no reply needed)";
  if (c.source === "wsl") return `ISC memory monitor${mark}: WSL advisory. ${facts(c)} ` +
    `At that sample, ${who} was the only qualifying labelled agent command with a live WSL launcher. ` +
    "It may be unrelated to the rise. Check only your own known, still-running WSL work. " +
    "Do not start WSL or inspect or act on others' work in response. No new authority.";
  return `ISC memory monitor${mark}: Labels point to ${who}. ${facts(c)} ` +
    "Check your history for work you own or direct. If it matches, is this size expected? No new authority.";
}

const EXPIRED = "not sent (expired)";
type Outcome = "stored" | "turn admitted" | "caller notified" | "unknown" |
  "not sent (owner or target unavailable)" | "not sent (archived or archive state unknown)" |
  "not sent (route unknown)" | "not sent (refused)" | typeof EXPIRED | "not sent (registration not bound)" |
  "not sent (another home)" | "not sent (no command owner)";

export async function routeMemory(reach: Reach, c: Crossing, deadline: number): Promise<Outcome> {
  const expired = () => Date.now() >= deadline;
  if (expired()) return EXPIRED;
  const owner = c.owner!.session;
  const route = await reach.chain(owner, deadline, true);
  if (expired()) return EXPIRED;
  const first = route.sessions[0];
  if (!route.complete || !first) return "not sent (owner or target unavailable)";
  if (first.archived !== false) return "not sent (archived or archive state unknown)";
  let target = first, state = classification(first);
  if (!first.isRoot && state === "stopped") {
    for (const candidate of route.sessions.slice(1)) {
      target = candidate;
      state = classification(target);
      if (target.isRoot || state !== "stopped") break;
    }
  }
  if (state === "unknown" || (state === "stopped" && !target.isRoot)) return "not sent (route unknown)";
  if (target.archived !== false) return "not sent (archived or archive state unknown)";
  const turn = state === "stopped";
  const line = memoryNotice(c, first !== target, !target.isRoot);
  if (line.length > 800) return "not sent (refused)";
  if (expired()) return EXPIRED;
  // Host reads this exact target anew inside the same-incarnation check; no unarchive request.
  const delivered = await reach.deliver(target.session, line, turn ? "turn" : "store", deadline,
    c.source === "wsl" ? "ISC memory monitor · WSL advisory" : "ISC memory monitor · command above the memory line",
    route.incarnation, false, true);
  if (delivered.result === "unknown") return "unknown";
  if (delivered.result !== "delivered") return expired() ? EXPIRED : "not sent (refused)";
  return turn ? "turn admitted" : first === target ? "stored" : "caller notified";
}

function queueText(record: Dispatch, outcome: Outcome): string {
  const c = record.crossing;
  if (!c) return "ISC memory monitor: the service's 1,000-key alert set is full. New memory crossings will not be reported until the service restarts.";
  if (c.source === "wsl") {
    const possible = c.owner?.home === record.home
      ? `Only qualifying labelled agent command with a live WSL launcher: ${c.owner.session}, command ${displayCommand(c.owner.command)}. Not a causal attribution. `
      : "No unique qualifying labelled command of this home to notify. ";
    return `ISC memory monitor: WSL advisory. ${facts(c)} ${possible}Alert ${outcome}.`;
  }
  const who = c.owner ? c.owner.home === record.home ? `Session ${c.owner.session}, command ${displayCommand(c.owner.command)}. ` : "Command from another home. "
    : `No command owner (${c.reason}). `;
  return `ISC memory monitor: ${who}${facts(c)} Alert ${outcome}.`;
}

/** A deadline stops new effects. An admitted join's leave is owed even if the write is now out of time. */
export async function postMemory(root: string, record: Dispatch, body: string, end: number, now = Date.now): Promise<boolean> {
  const open = () => now() < end;
  if (!open()) return false; // The body is generated from bounded facts, not caller input.
  const queue = (await queueFamily(root)).current;
  if (!queue || !open()) return false;
  const canonical = `global/${queue.id}`, uuid = `memory-monitor@isc:memory-monitor-${record.home}`;
  const author = { user: false, uuid };
  await withJobLock(queue.dir, ignore, (job) => joinMember(job, canonical, uuid, ["main"], null));
  try {
    if (!open()) return false;
    await withJobLock(queue.dir, ignore, (job) => writeMessage(job, canonical,
      { ...author, sessions: [], to: false, group: "main", tag: "MEMORY", subject: null, body }));
    return true;
  } finally {
    await withJobLock(queue.dir, ignore, (job) => leaveMember(job, canonical, author)).catch(ignore);
  }
}

async function readDispatch(): Promise<Dispatch | undefined> {
  const buffer = Buffer.allocUnsafe(RECORD_BYTES + 1);
  let used = 0;
  // Request only our remaining byte allowance from the pipe, not a stream's read-ahead chunk.
  while (used < buffer.length) {
    const n = await new Promise<number>((resolve, reject) => {
      read(0, buffer, used, buffer.length - used, null, (err, bytes) => err ? reject(err) : resolve(bytes));
    });
    if (n === 0) return dispatchRecord(json(buffer.subarray(0, used)));
    used += n;
  }
}

/** The reading's age limits only the wake; the child budget still governs its post and owed leave. */
export async function dispatchMemory(root: string, record: Dispatch, end: number, env = process.env): Promise<number> {
  if (Date.now() >= end) return 4;
  const c = record.crossing;
  const cutoff = c?.source === "wsl" ? Math.min(end, c.sampledAt + EFFECT_MS) : end;
  let unbound = false;
  let outcome: Outcome = "not sent (no command owner)";
  if (c?.owner) {
    if (c.owner.home !== record.home) outcome = "not sent (another home)";
    else if (Date.now() >= cutoff) outcome = EXPIRED;
    else {
      let bound = false;
      const expectedInstance = env.ISC_MONITOR_INSTANCE;
      if (instanceID(expectedInstance)) {
        const reach = new Reach(createHost(env, { expectedInstance, onBound: () => { bound = true; } }),
          { chain: 10_000, deliver: 30_000 });
        outcome = await routeMemory(reach, c, cutoff);
      }
      if (!bound && outcome !== EXPIRED) {
        if (Date.now() >= cutoff) outcome = EXPIRED;
        else { unbound = true; outcome = "not sent (registration not bound)"; }
      }
    }
  }
  if (Date.now() >= end) return 4;
  const posted = await postMemory(root, record, queueText(record, outcome), end);
  return unbound ? 3 : posted ? 0 : Date.now() >= end ? 4 : 5;
}

async function main(): Promise<number> {
  if (process.env.OPENCODE_SESSION_ID !== undefined) return 2;
  const end = Date.now() + EFFECT_MS;
  const record = await readDispatch();
  const root = process.env.ISC_ROOT;
  if (!record || !root || !fullyQualified(root)) return 2;
  return dispatchMemory(root, record, end);
}

if (import.meta.main) process.exitCode = await main().catch(() => 5);
