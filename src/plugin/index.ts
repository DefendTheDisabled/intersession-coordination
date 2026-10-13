/**
 * ISC plugin — SPEC-ISC v0.6 §8, §9 (creation side), §10.4.
 *
 * REGISTERS ZERO TOOLS. A requirement, not a default (§8): agents learn ISC by
 * loading the skill, which teaches the CLI, so non-participating sessions incur no
 * ISC tool surface or prompt-token cost.
 *
 * Two notice deliveries. Request-only (§8.2–§8.5): a notice appended to each model
 * request while messages are unread, never saved. Stored (§8.6): when the transform
 * input says the serving model refuses request-only notices, one notice per new
 * unread arrival is stored in session history through the host's notice writer.
 *
 * Host dependency is pinned at OpenCode commit 39cedef22dcee8d00127a3c9a96db2ec9530c1e1
 * (§8.1: acf-main, where CP-ocp-048 merged; v0.5 pinned a818d0ee). The constructed notice message is deliberately NARROWER than the declared
 * SDK `Message`/`Part` types require, because the pinned conversion path reads only
 * role, id, and text. That is a real compatibility fragility and is covered by
 * integration tests — the cast at the push site is not evidence of anything.
 */
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveJob, evaluateEligibility } from "../core/archive.js";
import { configPath, type IscConfig, loadConfig, renderConfigFile } from "../core/config.js";
import { IscError } from "../core/errors.js";
import { tsToInstant } from "../core/model.js";
import { archivePathOf, checkLiveJob, deriveGitRoots, enumerateJobDirs } from "../core/paths.js";
import { installTemplates } from "./installer.js";
import { isCovered, type NoticeStoreRequest, noticeKey, readTransformInput, unreadSet } from "./stored-notice.js";

const exists = async (p: string): Promise<boolean> => {
  try { await access(p); return true; } catch { return false; }
};

/**
 * Minimal structural views of the host shapes ISC actually touches (§8.1).
 * Exported so tests assert against THESE definitions rather than redeclaring them —
 * a second copy would drift from the host contract without anything detecting it.
 */
export interface HostPart { type?: string; synthetic?: boolean; [k: string]: unknown }
export interface HostInfo { role?: string; sessionID?: string; agent?: string; [k: string]: unknown }
export interface HostMessage { info: HostInfo; parts: HostPart[] }
interface PluginInputLike { directory: string; worktree?: string; project?: unknown }

const log = (m: string): void => void process.stderr.write(`${m}\n`);

// ---------------------------------------------------------------------------
// Notice message identity (§8.1)
// ---------------------------------------------------------------------------

let lastMs = 0;
const issued = new Set<string>();
const ALPHANUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `msg_[0-9a-f]{12}[0-9A-Za-z]{14}` — the host's ascending grammar; never reused in-process. */
export function noticeMessageId(): string {
  let ms = Date.now();
  if (ms <= lastMs) ms = lastMs + 1;
  lastMs = ms;
  const hex = ms.toString(16).padStart(12, "0").slice(-12);
  let suffix = "";
  for (let i = 0; i < 14; i++) suffix += ALPHANUM[Math.floor(Math.random() * ALPHANUM.length)];
  const id = `msg_${hex}${suffix}`;
  if (issued.has(id)) return noticeMessageId();
  issued.add(id);
  return id;
}

/**
 * The §8.5 agent-field policy, deliberately single-homed with ONE call site.
 *
 * The base user message is the latest preexisting user-role message with at least one
 * part whose `synthetic` is not `true`. When one exists the field is copied exactly;
 * when none exists the field is OMITTED ENTIRELY — never `undefined`, `null`, or
 * `"isc"`. A distinct truthy identity would corrupt SAMS's `resolveAgentName`, which
 * can durably write `sessions.primary_agent`.
 */
export function agentField(messages: HostMessage[]): { agent?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.info?.role !== "user") continue;
    if (Array.isArray(m.parts) && m.parts.some((p) => p?.synthetic !== true)) {
      return typeof m.info.agent === "string" ? { agent: m.info.agent } : {};
    }
  }
  return {};
}

/** Resolve one consistent session ID from message metadata (§8.2). */
export function resolveSessionId(messages: HostMessage[]): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const first = messages[0]?.info?.sessionID;
  if (typeof first !== "string" || first.length === 0) return null;
  return messages.every((m) => m?.info?.sessionID === first) ? first : null;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export const iscPlugin = async (input: PluginInputLike): Promise<Record<string, unknown>> => {
  const { renderNotice, scanRoot } = await import("./notice.js");
  const cliPath = fileURLToPath(new URL("../cli/isc.ts", import.meta.url));

  // Deploy the agent-facing skill first, and deliberately OUTSIDE the configuration
  // block (§13.1). ISC registers zero tools, so the skill is its entire agent-facing
  // surface — a malformed isc.jsonc must not be able to leave it uninstalled.
  for (const r of installTemplates()) {
    if (r.action === "failed") log(`isc: could not install ${r.target}: ${r.error}`);
    else if (r.action !== "skipped") log(`isc: ${r.action} ${r.target}`);
  }

  let cfg: IscConfig | null = null;
  try {
    const loaded = await loadConfig(log);
    // The plugin has no --root; it uses a valid config root when present and
    // otherwise the central default derived from PluginInput.directory (§6.1).
    const root = loaded.explicitRoot ?? (await deriveGitRoots(input.directory)).defaultRoot;
    cfg = { root, ...loaded.values };
    if (!loaded.present) {
      const path = configPath();
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, renderConfigFile(root), "utf8");
      log(`isc: created ${path}`);
    }
  } catch (err) {
    // Fail closed (§9.2): no root scan, notice transform, initialization archive
    // pass, or shell.env export for this invocation. Never guess a root.
    log(`isc: disabled for this invocation: ${(err as Error).message}`);
    cfg = null;
  }

  if (cfg && cfg.archive.enabled) await initializationArchivePass(cfg);

  /** Sessions whose immediately following transform must inject nothing (§8.2). */
  const suppressNextTransform = new Set<string>();
  /** Per session, the unread set ISC's last stored notice covered in this process (§8.6). */
  const announced = new Map<string, Set<string>>();

  return {
    // §8.6 (5): `/undo` deletes messages one by one and publishes `message.removed` for
    // each. A deleted notice frees its key, so forget what was announced and let the
    // key decide. The host neither awaits nor catches this hook: it does its work
    // before any await, and optional chaining keeps it from throwing.
    event: async (hookInput: { event?: { type?: unknown; properties?: { sessionID?: unknown } } }): Promise<void> => {
      const e = hookInput?.event;
      if (e?.type === "message.removed" && typeof e.properties?.sessionID === "string") {
        announced.delete(e.properties.sessionID);
      }
    },

    "shell.env": async (
      hookInput: { cwd: string; sessionID?: string; callID?: string },
      output: { env: Record<string, string> },
    ): Promise<void> => {
      if (!cfg) return;
      output.env.ISC_ROOT = cfg.root;
      // Exactly the session-bearing agent-shell shape gets these; PTY paths do not.
      if (typeof hookInput?.sessionID === "string" && hookInput.sessionID.length > 0) {
        output.env.ISC_SESSION = hookInput.sessionID;
        output.env.ISC_CLI = cliPath;
      }
    },

    "experimental.session.compacting": async (hookInput: { sessionID: string }): Promise<void> => {
      // Used ONLY as a suppression signal; neither output field is mutated.
      if (typeof hookInput?.sessionID === "string") suppressNextTransform.add(hookInput.sessionID);
    },

    "experimental.chat.messages.transform": async (
      hookInput: unknown,
      output: { messages: HostMessage[] },
    ): Promise<void> => {
      // Hook exceptions propagate to the host and can affect the session. Containing
      // everything here is a deliberate implementation safeguard grounded in that
      // source finding — it is NOT a stated SPEC contract.
      try {
        if (!cfg || !cfg.notice.enabled) return;
        const host = readTransformInput(hookInput);
        if (host.refuse) {
          // Stored delivery (§8.6). Never touches output.messages: the host would
          // undo an undeclared addition before the request is sent (CP-ctx-065 H8).
          const sessionID = host.sessionID;
          if (typeof sessionID !== "string" || sessionID.length === 0) {
            log("isc: transform skipped: the transform input carries no session ID");
            return;
          }
          if (suppressNextTransform.has(sessionID)) {
            suppressNextTransform.delete(sessionID);
            return;
          }
          const jobs = await scanRoot(cfg.root, sessionID, log);
          const unread = unreadSet(jobs);
          if (unread.size === 0 || isCovered(unread, announced.get(sessionID))) return;
          // A missing writer throws here and is logged below; only a stored or
          // already-existing notice counts as announced, so anything else leaves
          // the notice due at the next model call. No retry or other handling.
          const result: unknown = await (host.store as (r: NoticeStoreRequest) => Promise<unknown>)({
            producer: "isc", key: noticeKey(unread), text: renderNotice(jobs, cfg.notice),
          });
          if (result === "stored" || result === "existing") announced.set(sessionID, unread);
          return;
        }

        // Request-only delivery, unchanged from v0.5.
        const messages = output?.messages;
        const sessionID = resolveSessionId(messages);
        if (sessionID === null) {
          log("isc: transform skipped: could not resolve one consistent session ID from message metadata");
          return;
        }
        // Compaction runs before the transform, so without this guard a transient
        // notice could influence a DURABLE compaction summary (§2.5, §8.2).
        if (suppressNextTransform.has(sessionID)) {
          suppressNextTransform.delete(sessionID);
          return;
        }
        const jobs = await scanRoot(cfg.root, sessionID, log);
        if (jobs.length === 0) return;

        const notice = {
          info: { id: noticeMessageId(), role: "user", sessionID, ...agentField(messages) },
          parts: [{ type: "text", text: renderNotice(jobs, cfg.notice), synthetic: true }],
        };
        // In-place push only. Never `unshift` — SAMS resolves the session from
        // messages[0].info.sessionID. Never reassign output.messages or return a
        // replacement: the host retains its original reference (§8.5).
        output.messages.push(notice as unknown as HostMessage);
      } catch (err) {
        log(`isc: transform failed, injecting nothing: ${(err as Error).message}`);
      }
    },
  };
};

/** One root-wide automatic pass per plugin-service initialization (§10.4). */
async function initializationArchivePass(cfg: IscConfig): Promise<void> {
  try {
    await access(cfg.root);
  } catch {
    return; // an absent root is an empty successful no-op that creates nothing
  }
  try {
    // §10.4: "The factory uses exactly the CLI transition and batch-failure rules."
    // That includes selecting the whole finite batch FIRST and processing it oldest
    // activity first, then canonical address — not raw enumeration order.
    const refs = await enumerateJobDirs(cfg.root, log);
    const candidates: { canonical: string; dir: string; ts: string }[] = [];
    for (const ref of refs) {
      const live = await checkLiveJob(ref.dir);
      if (!live.ok) { log(`isc: skipping invalid job directory ${ref.dir}: ${live.reason}`); continue; }
      if (!evaluateEligibility(live.state, cfg.archive.minDormantDays).eligible) continue;
      candidates.push({ canonical: `${ref.project}/${ref.id}`, dir: ref.dir, ts: live.state.lastActivityTs ?? "" });
    }
    candidates.sort((a, b) => {
      const d = tsToInstant(a.ts) - tsToInstant(b.ts);
      return d !== 0 ? d : a.canonical.localeCompare(b.canonical);
    });

    for (const c of candidates) {
      try {
        log(`isc: archived ${await archiveJob(c.dir, cfg.archive.minDormantDays, log)}`);
      } catch (err) {
        // Two initializations may race. Once one transition completes, the other
        // observes the job is no longer live and skips it as a SUCCESSFUL no-op
        // (§10.2) — confirmed by the final archive actually being present. Any other
        // failure aborts the batch without disturbing the host.
        if (err instanceof IscError && err.code === "NOT_FOUND" && (await exists(archivePathOf(c.dir)))) {
          log(`isc: skipping ${c.canonical}: already archived by a concurrent pass`);
          continue;
        }
        log(`isc: archive pass stopped at ${c.dir}: ${(err as Error).message}`);
        return;
      }
    }
  } catch (err) {
    log(`isc: initialization archive pass failed: ${(err as Error).message}`);
  }
}
