/** Inert, lock-scoped operations shared by the ISC CLI and the short monitor writer. */
import { fail } from "../../core/errors.js";
import { addressedTo, consoleParticipant, resolveParticipant, USER_UUID } from "../../core/identity.js";
import { nowTs, sessionOf } from "../../core/model.js";
import { ownClaim } from "../../core/replay.js";
import type { LockedJob } from "../../core/store.js";

export async function joinMember(job: LockedJob, canonical: string, uuid: string, groups: string[],
  start: null | "now" | (() => number)) {
  const st = job.state, session = sessionOf(uuid);
  if (st.closed) throw fail("VALIDATION", `job ${canonical} is closed and rejects joins`, { job: canonical });
  const prior = st.bySession.get(session);
  let startAt: number;
  if (prior) {
    if (start !== null) throw fail("VALIDATION", "--start is rejected on a repeat join; the first join's start_at is preserved");
    startAt = prior.firstStartAt;
  } else {
    const n = st.highWater;
    startAt = typeof start === "function" ? start() : n + 1;
    if (startAt > n + 1) throw fail("VALIDATION", `--start ${startAt} exceeds the next sequence ${n + 1}`, { value: startAt, limit: n + 1 });
  }
  const [res] = await job.append((seq) => ({ seq, kind: "join", ts: nowTs(), by: uuid, groups, start_at: startAt }));
  const mode = !prior ? "first join" : prior.active ? "group replacement" : "reactivation";
  return { seq: res!.seq, mode, member: job.state.bySession.get(session)! };
}

interface Actor { user: boolean; uuid?: string | null; envSession?: string; hostSession?: string }
interface Message extends Actor {
  sessions: string[]; to: boolean; group: string; tag: string; subject: string | null; body: string;
}
export async function writeMessage(job: LockedJob, canonical: string, input: Message) {
  if (job.state.closed) throw fail("VALIDATION", `job ${canonical} is closed and rejects writes`, { job: canonical });
  const { user, uuid, envSession, hostSession, sessions, to, group, tag, subject, body } = input;
  const me = user ? consoleParticipant(job.state) ?? { by: USER_UUID, sessionId: "user" }
    : resolveParticipant(job.state, uuid, envSession, true, hostSession);
  const addressees = addressedTo(job.state, sessions, me.sessionId, group);
  const makers: Parameters<LockedJob["append"]> = [];
  if (user && !job.state.bySession.get("user")?.active)
    makers.push((seq) => ({ seq, kind: "join", ts: nowTs(), by: USER_UUID, groups: ["main"], start_at: seq }));
  const messageIndex = makers.length;
  makers.push((seq) => ({ seq, kind: "message", ts: nowTs(), by: me.by, group, tag,
    ...(subject !== null ? { subject } : {}), body, ...(to ? { to: addressees.map((x) => x.by) } : {}) }));
  if (user) makers.push((seq) => ({ seq, kind: "leave", ts: nowTs(), by: USER_UUID }));
  const res = (await job.append(...makers))[messageIndex]!;
  return { res, addressees, sender: me.sessionId, message: job.state.messages.find((m) => m.seq === res.seq)! };
}

export async function leaveMember(job: LockedJob, canonical: string, { user, uuid, envSession, hostSession }: Actor) {
  const me = user ? consoleParticipant(job.state) : resolveParticipant(job.state, uuid, envSession, false, hostSession);
  if (!me) throw fail("NOT_FOUND", "user has never joined this job; no user membership to clear");
  if (ownClaim(job.state, me.sessionId)) throw fail("LOCKED", `open machine claim; run isc release --job ${canonical} before leaving`);
  if (!me.participant.active) return { seq: null, session: me.sessionId };
  const [res] = await job.append((seq) => ({ seq, kind: "leave", ts: nowTs(), by: me.by }));
  return { seq: res!.seq, session: me.sessionId };
}
