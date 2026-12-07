/**
 * acf-opencode's activity read (CP-ocp-130), as the in-test service answers it. The record's shape is a live answer from
 * the service at 4828b549 for a session whose turn had ended while its attached background command still ran; only the
 * IDs, times and the counts a case names differ.
 */
import { json, type Seen, type Service } from "./fake-service.js";

export const ACTIVITY = "/api/experimental/acf/activity/sessions";
export interface Counts { open?: boolean; commands?: number; owedSubagents?: number; running?: number; background?: number }

export function activityRecord(session: string, counts: Counts = {}): Record<string, unknown> {
  const { open = false, commands = 0, owedSubagents = 0, running = 0, background = 0 } = counts;
  const waits = commands + owedSubagents + running > 0;
  return {
    run: { open, stopping: false },
    asks: { own: { permissions: 0, questions: 0 }, descendants: { permissions: 0, questions: 0 } },
    userTasks: 0,
    subagents: { running },
    owed: { subagents: owedSubagents, commands },
    tasksSent: 0, tasksHeld: 0, queued: 0, background,
    lastRun: { endedAt: 1796664963464, outcome: "succeeded" },
    updatedAt: 1796664963448,
    archived: false,
    coverage: { asks: "complete", interlink: "available" },
    sessionID: session,
    projectID: "34684adfb610c5400dae3ba1eb1e9047b11e2353",
    title: "holder",
    agent: "build",
    label: `build:m1@34684adfb610c5400dae3ba1eb1e9047b11e2353:${session}`,
    state: open ? "run-open" : waits ? "waiting" : background > 0 ? "background" : "idle",
  };
}
/** The route's whole answer for the named sessions, as the service sends it: no `data` wrapper. */
export const activityPage = (sessions: Record<string, unknown>[], missing: string[] = []) =>
  ({ sessions, missing, coverage: { unresolvedInstances: 0, complete: true } });

/**
 * Answer the activity read on `s`: `answer` gets the requested session IDs and returns a Response (or a page to send as
 * JSON). Every other request goes to the service's ordinary handling.
 */
export function answerActivity(s: Service, answer: (ids: string[], r: Seen) => Response | object | Promise<Response | object>): void {
  s.on = async (r) => {
    if (r.path !== ACTIVITY) return;
    const value = await answer(new URLSearchParams(r.search).get("sessionID")?.split(",") ?? [], r);
    return value instanceof Response ? value : json(value);
  };
}
