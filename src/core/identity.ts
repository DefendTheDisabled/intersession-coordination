/**
 * ISC UUID and participant resolution.
 *
 * Membership comparisons use the session component (§5.2), so a supplied full UUID is
 * CHECKED against the roster rather than used to select from it — which is why a stale
 * full form is a validation failure, not a different participant.
 */
import { fail } from "./errors.js";
import { isValidSession, isValidUuid, sessionOf } from "./model.js";
import type { JobState, Participant } from "./replay.js";

export interface Identity {
  /** The full identity on this session's latest valid join. */
  by: string;
  sessionId: string;
  participant: Participant;
}

export const USER_UUID = "user@human:user";

function requireAgentIdentity(value: string): void {
  if (value === "user" || value.startsWith("user@") || sessionOf(value) === "user")
    throw fail("VALIDATION", "agent name or session 'user' is reserved for user posts (--as-user)");
}

/** Only the validated --as-user paths use this; a historical colliding identity is not an interrupted post. */
export function consoleParticipant(state: JobState): Identity | undefined {
  const participant = state.bySession.get("user");
  if (participant && participant.by !== USER_UUID) throw fail("VALIDATION", "session 'user' has a different stored identity; investigate before posting as the user");
  return participant ? { by: USER_UUID, sessionId: "user", participant } : undefined;
}

export function parseAddressees(raw: string, flag = "--to"): string[] {
  const values = raw.split(",").map((v) => v.trim());
  if (values.length > 16 || values.some((v) => !isValidUuid(v) && !isValidSession(v)))
    throw fail("VALIDATION", `${flag} requires 1..16 full ISC UUIDs or session IDs`);
  return [...new Set(values.map((v) => isValidUuid(v) ? sessionOf(v) : v))];
}

/** Resolve the latest joins immediately before append, never from a pre-lock snapshot. */
export function addressedTo(state: JobState, sessions: string[], author: string, group: string): Participant[] {
  const missing = sessions.filter((s) => !state.bySession.has(s));
  if (missing.length) throw fail("VALIDATION", `addressees must have joined this job: ${missing.join(", ")}; to reach a session outside it, use Interlink; if no addressed session exists, tell the user`);
  return sessions.map((s) => {
    const p = state.bySession.get(s)!;
    if (s === author) throw fail("VALIDATION", "--to cannot address your own session");
    if (!p.groups.includes(group)) throw fail("VALIDATION", `${p.by} is not subscribed to ${group}; post in main or coordinate its subscription`);
    return { ...p };
  });
}

/**
 * `init` and `join` require the explicit FULL form on every path, because `shell.env`
 * supplies only a session ID and cannot infer agent name or originating project (§6.2).
 */
export function requireFullUuid(supplied: string | null | undefined, command: string): string {
  // An ABSENT flag is USAGE; a PRESENT but empty value is a semantically invalid value
  // and is therefore VALIDATION (§6.5). Conflating them hides a real input error.
  if (supplied == null) {
    throw fail("USAGE", `${command} requires --uuid <agent-name@project-name:session-id>`);
  }
  requireAgentIdentity(supplied);
  if (!isValidUuid(supplied)) {
    throw fail("VALIDATION", `${command} requires the full ISC UUID <agent@project:session>, not '${supplied}'`, { uuid: supplied });
  }
  return supplied;
}

/**
 * Resolve `--uuid` (full or session), else ISC_SESSION, else OPENCODE_SESSION_ID.
 * Keep host fallback here so CLI callers cannot disagree on precedence (§8.7).
 */
export function resolveParticipant(
  state: JobState,
  supplied: string | null | undefined,
  envSession: string | null | undefined,
  requireActive: boolean,
  hostSession?: string | null,
): Identity {
  // Explicit --uuid takes precedence over ISC_SESSION whenever it is PRESENT — including
  // when it is empty. Falling through to the environment on an empty explicit value
  // would let a broken invocation silently succeed as a different participant.
  if (supplied != null && supplied.length === 0) {
    throw fail("VALIDATION", "--uuid was supplied with an empty value", { uuid: supplied });
  }
  // A blank ISC_SESSION (empty or only whitespace) is a cleared variable, not a chosen identity: the host's session
  // decides then. Any other value still comes first, and an explicit empty --uuid still refuses (above).
  const raw = supplied != null ? supplied : envSession?.trim() ? envSession : hostSession;
  if (raw == null || raw.length === 0) {
    throw fail("USAGE", "no participant identity: supply --uuid <uuid|session> or set ISC_SESSION or OPENCODE_SESSION_ID");
  }
  requireAgentIdentity(raw);

  const full = isValidUuid(raw);
  let session: string;
  if (full) session = sessionOf(raw);
  else if (isValidSession(raw)) session = raw;
  else throw fail("VALIDATION", `'${raw}' is neither a full ISC UUID nor a session ID`, { uuid: raw });

  const p = state.bySession.get(session);
  if (!p) {
    throw fail("NOT_FOUND", `session '${session}' has never joined this job; run 'isc join' first`, { session });
  }
  requireAgentIdentity(p.by);
  if (full && raw !== p.by) {
    throw fail("VALIDATION", `--uuid '${raw}' is stale: this session's latest join identity is '${p.by}'`, {
      supplied: raw,
      current: p.by,
    });
  }
  if (requireActive && !p.active) {
    throw fail("VALIDATION", `session '${session}' is a known but departed participant; rejoin before mutating`, { session });
  }
  return { by: p.by, sessionId: session, participant: p };
}
