/**
 * Native host adapter. The local structural types below describe only the host
 * fields ISC consumes; no SDK package is needed at runtime or for typechecking.
 * Real-host qualification against the release named in README, not these types,
 * establishes compatibility. No request content is edited.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderNotice, scanRoot } from "../plugin/notice.js";
import { initializationArchivePass, resolveConfig } from "../plugin/startup.js";
import { isCovered, noticeKey, noticeSet } from "../plugin/stored-notice.js";
import { acquireMonitor } from "../monitor/holder.js";

interface Marker { producer: string; key: string; kind: "event" }
interface Admission { text: string; stored_notice: Marker }
interface SessionEvents {
  prompt: { readonly sessionID: string; notices: Admission[] };
  context: { readonly sessionID: string };
  compaction: SessionEvents["context"];
}
export interface SkillInfo { id: string; name: string; description: string; path: string; content: string }
export interface SyntheticNotice { sessionID: string; text: string; metadata: { stored_notice: Marker } }
interface Registration { dispose(): Promise<void> }
export interface Context {
  location: { directory: string };
  skill: { transform(callback: (editor: { add(skill: SkillInfo): void }) => void): Promise<Registration> };
  session: {
    hook<K extends keyof SessionEvents>(name: K, callback: (event: SessionEvents[K]) => Promise<void>): Promise<Registration>;
    synthetic(input: SyntheticNotice): Promise<unknown>;
    context(input: { sessionID: string }): Promise<readonly { id: string; type: string; status?: string }[]>;
    /** acf-opencode only: stored rows of one type, newest first, in pages. */
    messages?(input: CompactionPage): Promise<readonly { id: string; type: string; status?: string }[]>;
  };
  shell: {
    hook(name: "create.before", callback: (event: { env: Record<string, string | undefined> }) => Promise<void>): Promise<Registration>;
  };
  event: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<{ type: string; data?: { sessionID?: string } }>;
  };
}

interface CompactionPage {
  sessionID: string; type: "compaction"; order: "desc"; limit: number; cursor?: { id: string; direction: "next" };
}
const PAGE = 8, PAGES = 16;

/**
 * The session's compaction boundary: its latest completed compaction's ID, or "" when it has none. Where the host
 * offers `session.messages`, read only compaction rows, newest first; elsewhere, or when that answer cannot be
 * trusted, read `session.context`, which loads the whole history after the boundary and starts with it. Either way
 * an unfinished compaction is not a boundary, even when it opens a history that has no completed one.
 */
export async function compactionBoundary(ctx: Context, sessionID: string): Promise<string> {
  const whole = async () => {
    const [first] = await ctx.session.context({ sessionID });
    return first?.type === "compaction" && (first.status === undefined || first.status === "completed") ? first.id : "";
  };
  if (typeof ctx.session.messages !== "function") return whole();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const rows = await ctx.session.messages({ sessionID, type: "compaction", order: "desc", limit: PAGE,
      ...(cursor === undefined ? {} : { cursor: { id: cursor, direction: "next" as const } }) });
    // A host that ignores the type filter or the cursor gets the whole read instead: check the page before using it.
    for (const row of rows) {
      if (row?.type !== "compaction" || typeof row.id !== "string" || seen.has(row.id)) return whole();
      seen.add(row.id);
    }
    const completed = rows.find((row) => row.status === "completed");
    if (completed) return completed.id;
    if (rows.length < PAGE) return "";
    cursor = rows[rows.length - 1]!.id;
  }
  return whole();
}

export async function setup(ctx: Context): Promise<(() => Promise<void>) | void> {
  const log = (m: string): void => void process.stderr.write(`${m}\n`);
  const contained = <T>(name: string, action: (event: T) => void | Promise<void>) => async (event: T): Promise<void> => {
    try { await action(event); }
    catch (err) { log(`isc: ${name} failed: ${(err as Error).message}`); }
  };

  // The owned template has two plain scalar frontmatter fields, not arbitrary YAML.
  // Load before the synchronous editor callback, which may run again on a reload.
  try {
    const path = fileURLToPath(new URL("../templates/skills/sub-intersession-coordination/SKILL.md", import.meta.url));
    const text = await readFile(path, "utf8");
    const match = /^---\r?\nname: ([^\r\n]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]*)$/.exec(text);
    if (!match) throw new Error(`invalid ISC skill frontmatter: ${path}`);
    const skill = { id: "sub-intersession-coordination", name: match[1]!, description: match[2]!, path, content: match[3]! };
    await ctx.skill.transform((editor) => {
      try { editor.add(skill); }
      catch (err) { log(`isc: skill registration failed: ${(err as Error).message}`); }
    });
  } catch (err) { log(`isc: skill registration failed: ${(err as Error).message}`); }

  const cfg = await resolveConfig(log);
  if (!cfg) return;
  if (cfg.archive.enabled) await initializationArchivePass(cfg, log);

  const announced = new Map<string, Set<string>>();
  const boundaries = new Map<string, Promise<string>>();
  const cliPath = fileURLToPath(new URL("../cli/isc.ts", import.meta.url));
  const currentNotice = async (sessionID: string) => {
    if (!cfg.notice.enabled) return;
    const jobs = await scanRoot(cfg.root, sessionID, log);
    const members = noticeSet(jobs);
    if (members.size === 0) return;
    // Cache the read identity too: invalidation must retire an in-flight result.
    let pending = boundaries.get(sessionID), boundary = "";
    try {
      if (!pending) {
        pending = compactionBoundary(ctx, sessionID);
        boundaries.set(sessionID, pending);
      }
      boundary = await pending;
      if (boundaries.get(sessionID) !== pending) return;
    } catch (err) {
      if (boundaries.get(sessionID) === pending) boundaries.delete(sessionID);
      log(`isc: session context read failed, using uncompacted key: ${(err as Error).message}`);
    }
    return {
      boundaryRead: boundaries.get(sessionID),
      members, text: renderNotice(jobs, cfg.notice),
      stored_notice: { producer: "isc", key: noticeKey(members, boundary), kind: "event" as const },
    };
  };

  await ctx.session.hook("prompt", contained<SessionEvents["prompt"]>("prompt", async (event) => {
    const notice = await currentNotice(event.sessionID);
    if (!notice) return;
    event.notices.push({ text: notice.text, stored_notice: notice.stored_notice });
    // Preparation precedes revert commit; delivery-time key dedupe, not old coverage,
    // decides admission. Preparation itself can still fail or be cancelled.
  }));
  await ctx.session.hook("context", contained<SessionEvents["context"]>("context", async (event) => {
    const notice = await currentNotice(event.sessionID);
    if (!notice || isCovered(notice.members, announced.get(event.sessionID))) return;
    await ctx.session.synthetic({
      sessionID: event.sessionID, text: notice.text, metadata: { stored_notice: notice.stored_notice },
    });
    // The receipt can still be waiting; inbox cancellation invalidates this coverage.
    if (boundaries.get(event.sessionID) === notice.boundaryRead) announced.set(event.sessionID, notice.members);
  }));
  await ctx.session.hook("compaction", contained<SessionEvents["compaction"]>("compaction", ({ sessionID }) => {
    announced.delete(sessionID); boundaries.delete(sessionID); }));
  await ctx.shell.hook("create.before", contained<{ env: Record<string, string | undefined> }>("shell", (event) => {
    event.env.ISC_ROOT = cfg.root;
    event.env.ISC_CLI = cliPath;
    event.env.ISC_HOST_PID = String(process.pid);
    // A launcher can leak an identity; the host sets the actual shell session after this hook.
    delete event.env.ISC_SESSION;
  }));

  // The Promise adapter closes its iterator on abort, including a pending next().
  // Await the consumer as well: disposal must leave no activation-owned work running.
  const controller = new AbortController();
  const consumer = (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        if ((event.type === "session.revert.committed" || event.type === "session.inbox.cancelled" ||
             event.type === "session.compaction.ended") &&
             typeof event.data?.sessionID === "string") {
          announced.delete(event.data.sessionID);
          if (event.type !== "session.inbox.cancelled") boundaries.delete(event.data.sessionID);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) log(`isc: session event subscription failed: ${(err as Error).message}`);
    }
  })();
  const stopMonitor = acquireMonitor({ enabled: cfg.queue.memoryMonitor, line: cfg.queue.memoryLineMiB, root: cfg.root }, log);
  return async () => { stopMonitor(); controller.abort(); await consumer; };
}
