#!/usr/bin/env bun
/**
 * ISC command-line interface and command admission.
 *
 * Single-homed: this file is the only executable form of the CLI. There is no global
 * binary, template copy, generated CLI, or build step (§6, AC31).
 *
 * The governing boundary (§2): the CLI earns its place where a programmatic layer
 * reduces agent burden — supplying timestamps, attributing identity, producing
 * structured records, and arbitrating who wrote what and when. It does NOT
 * reimplement read, write, or edit; the harness already provides those.
 */
import { lstat, mkdir, open, opendir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { archivedMeanwhile, archiveJob, clearLeftover, competingRestore, destinationOccupied, goneWithoutArchive, enumerateArchives, evaluateEligibility, refusedSinceSelection, leftoverLine, physicalJob, readArchive, refusedKeptLive, removeStaleArchive, restoreFrom, restoreJob, withCollision } from "../core/archive.js";
import { type ConfigValues, loadConfig } from "../core/config.js";
import { entryAt, realpathOrAbsent } from "../core/entry.js";
import { EXIT_CODE, type ExitSymbol, fail, internal, IscError } from "../core/errors.js";
import { commitBoundary, headHasCloseSeq, initJobRepo } from "../core/git.js";
import { consoleParticipant, parseAddressees, requireFullUuid, resolveParticipant, USER_UUID } from "../core/identity.js";
import {
  CLAIM_CLASSES, type ClaimClass, cpLength, type IscEvent, isSafeSeq, isValidGroupValue, isValidJobId, isValidSession, isValidTs, isValidUuid, nowTs, sessionOf, tsToInstant,
} from "../core/model.js";
import {
  archivePathOf, checkLiveJob, createResolver, type JobAddress, type Resolver,
} from "../core/paths.js";
import { DIR_MODE, FILE_MODE } from "../core/modes.js";
import { isEligibleName, parseBlock, renderAvailable, renderEditing, replaceSpan, resolveProtocolFile, unsupportedEncoding } from "../core/plan.js";
import { type JobState, ownClaim, replay, type snapshotReplay, unreadFor } from "../core/replay.js";
import { appendQueue, joinQueue, nextQueue, observeQueue, queueActor, queueCanRoll, queueFamily, type QueueIdentity, QueueReach, QUEUE_ID, queueView, quietWindow, waitForTurn } from "../core/queue.js";
import { Reach, routePointers } from "../core/reach.js";
import { starterWatch } from "../core/starter.js";
import { type LockedJob, withJobLock } from "../core/store.js";
import { joinMember, leaveMember, writeMessage } from "../monitor/core/job-actions.js";

// ---------------------------------------------------------------------------
// Command surface — exactly twenty, plus universal --help
// ---------------------------------------------------------------------------

interface CmdSpec {
  purpose: string;
  /** Flag name → required, boolean, or optional argument. */
  flags: Record<string, boolean | "optional">;
  positional?: string;
}

const GLOBAL: Record<string, boolean> = { "--root": true, "--help": false };

const COMMANDS: Record<string, CmdSpec> = {
  init: { purpose: "Create a job with an empty plan.", flags: { "--job": true, "--uuid": true, "--title": true } },
  join: { purpose: "Register or rejoin, choosing your backlog.", flags: { "--job": true, "--uuid": true, "--groups": true, "--start": true } },
  write: { purpose: "Post to main by default; --wake optionally selects addressees; --as-user posts as the user from a non-agent terminal or console, NOTE by default.", flags: { "--job": true, "--uuid": true, "--tag": true, "--group": true, "--subject": true, "--to": true, "--wake": "optional", "--as-user": false }, positional: "<body>" },
  list: { purpose: "Inspect events without advancing your cursor. --from matches an author UUID substring, not a sequence; use read --seq A-B --no-advance for sequence ranges.", flags: { "--job": true, "--uuid": true, "--unread": false, "--group": true, "--from": true, "--tag": true, "--since": true, "--limit": true, "--json": false } },
  read: { purpose: "Consume unread messages, or retrieve selectively.", flags: { "--job": true, "--uuid": true, "--seq": true, "--ids": true, "--group": true, "--no-advance": false, "--json": false } },
  dismiss: { purpose: "Skip messages without reading them; visible to peers.", flags: { "--job": true, "--uuid": true, "--through": true, "--reason": true } },
  leave: { purpose: "Depart the active roster; --as-user, from a non-agent terminal or console, clears user membership left by an interrupted post without retrying it.", flags: { "--job": true, "--uuid": true, "--as-user": false } },
  status: { purpose: "Report one job, every live job, or --archived jobs under the root.", flags: { "--job": true, "--json": false, "--archived": false } },
  view: { purpose: "Render plan/events as markdown; JSON adds roster; --archive reads in place.", flags: { "--job": true, "--out": true, "--json": false, "--archive": false } },
  watch: { purpose: "Follow events; --new skips the existing history. Stops when the process that started it exits, unless --keep-running.", flags: { "--job": true, "--group": true, "--new": false, "--keep-running": false } },
  close: { purpose: "End the job; refuses open file/machine claims or a pending load warning.", flags: { "--job": true, "--uuid": true, "--note": true } },
  reopen: { purpose: "Resume a closed job, restoring its archive if needed; not queue-family jobs.", flags: { "--job": true, "--uuid": true, "--reason": true } },
  archive: { purpose: "Compress closed jobs that have been quiet for the dormancy window.", flags: { "--job": true, "--check": false } },
  restore: { purpose: "Make an archived job readable again.", flags: { "--job": true } },
  edit: { purpose: "Claim a protocol markdown file and announce it.", flags: { "--job": true, "--file": true, "--reason": true, "--uuid": true } },
  "edit-done": { purpose: "Release a claim, announce completion, then recovery-commit.", flags: { "--job": true, "--file": true, "--uuid": true, "--force": false, "--reason": true } },
  hold: { purpose: "Queue work that needs a quiet machine (timing, disk) or must take turns (gpu, memory, load).", flags: { "--job": true, "--uuid": true, "--class": true, "--eta": true, "--director": true, "--json": false }, positional: "<purpose>" },
  wait: { purpose: "Block for your turn; only a grant exits successfully.", flags: { "--job": true, "--uuid": true, "--timeout": true, "--json": false } },
  release: { purpose: "Release your turn, or another claim with --force --reason.", flags: { "--job": true, "--uuid": true, "--claim": true, "--force": false, "--reason": true, "--json": false } },
  queue: { purpose: "Inspect the whole-machine queue without changing it. --gate checks only the default family's current holder; exit 4 if another session's timing or disk claim has the turn.", flags: { "--job": true, "--json": false, "--gate": false, "--uuid": true } },
};

const USAGE_LINES: Record<string, string> = {
  init: "init --job <id|project/id|abs-path> --uuid <agent@project:session> [--title \"…\"]",
  join: "join --job <id|project/id|abs-path> --uuid <agent@project:session> [--groups a,b] [--start now|1|<seq>]",
  write: "write --job <id|project/id|abs-path> [--uuid <uuid|session>] [--tag <TAG>] [--group <g>] [--subject \"…\"] [--to <uuid|session>[,…]] [--wake [<uuid|session>[,…]]] [--as-user] [--] <body> (agents require --tag; --as-user forbids --uuid and non-main groups)",
  list: "list --job <id|project/id|abs-path> [--uuid <uuid|session>] [--unread] [--group <g>] [--from <author>] [--tag <T>] [--since <ts>] [--limit <n>] [--json]",
  read: "read --job <id|project/id|abs-path> [--uuid <uuid|session>] [--seq <a>-<b> | --ids <n,m>] [--group <g>] [--no-advance] [--json]",
  dismiss: "dismiss --job <id|project/id|abs-path> [--uuid <uuid|session>] --through <seq> [--reason \"…\"]",
  leave: "leave --job <id|project/id|abs-path> [--uuid <uuid|session> | --as-user]",
  status: "status [--job <id|project/id|abs-path> | --archived] [--json]",
  view: "view --job <id|project/id|abs-path> [--out <file>] [--json] [--archive]",
  watch: "watch --job <id|project/id|abs-path> [--group <g>] [--new] [--keep-running]",
  close: "close --job <id|project/id|abs-path> [--uuid <uuid|session>] [--note \"…\"]",
  reopen: "reopen --job <id|project/id|abs-path> --uuid <agent@project:session> --reason \"<why>\"",
  archive: "archive [--job <id|project/id|abs-path>] [--check]",
  restore: "restore --job <id|project/id|abs-path>",
  edit: "edit --job <id|project/id|abs-path> --file <path> --reason \"<summary>\" [--uuid <uuid|session>]",
  "edit-done": "edit-done --job <id|project/id|abs-path> --file <path> [--uuid <uuid|session>] [--force --reason \"<why>\"]",
  hold: "hold [--job <addr>] --uuid <agent@project:session> --class gpu|timing|memory|disk|load --eta <minutes> [--director <uuid|session>] [--json] \"<purpose>\"",
  wait: "wait [--job <addr>] [--uuid <uuid|session>] --timeout <minutes> [--json]",
  release: "release [--job <addr>] [--uuid <uuid|session>] [--claim <job-id#seq|seq> --force --reason \"<why>\"] [--json]",
  queue: "queue [--job <addr> | --gate [--uuid <uuid|session>]] [--json]",
};

// ---------------------------------------------------------------------------
// Output buffering — on any nonzero exit, stdout is empty (§6.5)
// ---------------------------------------------------------------------------

const out: string[] = [];
const emit = (s: string): void => void out.push(`${s}\n`);
const warn = (s: string): void => void process.stderr.write(`${s}\n`);
// Read the starting process at load, before it can exit and leave this one re-parented (starter.ts).
const starterGone = starterWatch();

/** Set once the command is known: whether failures render as the §6.5 JSON object. */
let jsonErrors = false;

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface Parsed {
  command: string;
  flags: Map<string, string | true>;
  positionals: string[];
}

function parseArgs(argv: string[]): Parsed {
  let command: string | null = null;
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] as string;
    // Only write transports arbitrary text: keep its body out of flag parsing.
    if (tok === "--" && command === "write") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith("--")) {
      if (command === null && tok in COMMANDS) command = tok;
      else if (command === null) throw fail("USAGE", `unknown command '${tok}'`);
      else positionals.push(tok);
      continue;
    }
    const spec = command === null ? GLOBAL : { ...GLOBAL, ...COMMANDS[command]!.flags };
    if (!(tok in spec)) {
      const hint = command === "write" ? "; put -- before a body that begins with --" : "";
      throw fail("USAGE", `unknown flag '${tok}'${command ? ` for command '${command}'` : ""}${hint}`);
    }
    if (spec[tok] === "optional") {
      if (flags.has(tok)) throw fail("USAGE", "give --wake once; separate selected addressees with commas");
      // Preserve an only body token after old boolean --wake. A delimiter or
      // separate positional distinguishes the new list; flags never become its value.
      let separateBody = positionals.length > 0;
      for (let j = i + 2; !separateBody && j < argv.length; j++) {
        const next = argv[j]!;
        if (next === "--" || !next.startsWith("--")) separateBody = true;
        else if (spec[next] === true) j++;
      }
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith("--") && separateBody) { flags.set(tok, value); i++; }
      else flags.set(tok, true);
    } else if (spec[tok]) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw fail("USAGE", `flag '${tok}' requires an argument`);
      flags.set(tok, v);
      i++;
    } else {
      flags.set(tok, true);
    }
  }
  if (command === null) throw fail("USAGE", "no command supplied; run 'isc --help'");
  // A structurally malformed invocation is USAGE (§6.5). Only `write` takes a
  // positional; silently ignoring stray tokens elsewhere would let a mistyped
  // invocation succeed and create real state.
  if (!COMMANDS[command]!.positional && positionals.length > 0) {
    throw fail("USAGE", `${command} takes no positional argument, but received '${positionals[0]}'`);
  }
  return { command, flags, positionals };
}

const need = (p: Parsed, name: string): string => {
  const v = p.flags.get(name);
  if (typeof v !== "string") throw fail("USAGE", `${p.command} requires ${name} <value>`);
  return v;
};
const opt = (p: Parsed, name: string): string | null => {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : null;
};
const has = (p: Parsed, name: string): boolean => p.flags.has(name);

function asConsoleUser(p: Parsed): boolean {
  if (!has(p, "--as-user")) return false;
  if (["ISC_SESSION", "OPENCODE_SESSION_ID", "ICM_SESSION_ID"].some((key) => !!process.env[key]))
    throw fail("VALIDATION", "refused: an agent session is present; --as-user is for the user at a non-agent terminal or console");
  if (opt(p, "--uuid") !== null || (opt(p, "--group") !== null && opt(p, "--group") !== "main"))
    throw fail("VALIDATION", "--as-user forbids --uuid and groups other than main");
  return true;
}

/** Admission of an agent-supplied value under a CURRENT configured limit (§5.2). */
function admit(value: string, limit: number, label: string): string {
  const n = cpLength(value);
  if (n > limit) throw fail("VALIDATION", `${label} is ${n} code points; limit is ${limit}`, { actual: n, limit });
  return value;
}

function intArg(raw: string, label: string, min = 1): number {
  if (!/^[0-9]+$/.test(raw)) throw fail("VALIDATION", `${label} must be a positive integer`, { value: raw });
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw fail("VALIDATION", `${label} must be a safe integer ≥ ${min}`, { value: raw });
  return n;
}

// ---------------------------------------------------------------------------
// Help (§6.3 preamble) — short-circuits before config, resolution, and all I/O
// ---------------------------------------------------------------------------

function printHelp(command: string | null): void {
  if (command === null) {
    emit("isc — InterSession Coordination");
    emit("");
    emit("  isc [--root <abs>] <command> [flags]");
    emit("  isc --help | isc <command> --help");
    emit("");
    emit("Commands:");
    for (const [name, spec] of Object.entries(COMMANDS)) emit(`  ${name.padEnd(10)} ${spec.purpose}`);
    emit("");
    emit("--root <abs> is global and affects only this invocation.");
    return;
  }
  const spec = COMMANDS[command] as CmdSpec;
  emit(`isc ${command} — ${spec.purpose}`);
  emit("");
  emit(`  isc [--root <abs>] ${USAGE_LINES[command]}`);
  emit("");
  emit("Flags:");
  for (const [flag, takesValue] of Object.entries(spec.flags)) emit(`  ${flag}${takesValue === "optional" ? " [<value>]" : takesValue ? " <value>" : ""}`);
  if (spec.positional) emit(`  ${spec.positional}`);
  emit("  --root <abs>");
  emit("  --help");
}

// ---------------------------------------------------------------------------
// Shared job access
// ---------------------------------------------------------------------------

function emitReplayWarnings(state: JobState): void {
  for (const w of state.warnings) warn(`isc: ${w.line}: ${w.message}`);
}

/** Resolve an addressed job and require it to satisfy the live-job predicate (§5). */
async function liveJob(resolver: Resolver, p: Parsed): Promise<{ addr: JobAddress; state: JobState }> {
  const addr = await resolver.job(need(p, "--job"));
  const check = await checkLiveJob(addr.dir);
  if (!check.ok) {
    if (!(await entryAt(addr.dir))) {
      const archived = await entryAt(archivePathOf(addr.dir));
      throw fail(
        "NOT_FOUND",
        `no live job at ${addr.dir}${archived ? `; an archive exists — inspect with 'isc view --job ${addr.canonical} --archive'; resume an ordinary (non-queue) job with 'isc reopen --job ${addr.canonical} --uuid <full> --reason "<why>"'` : ""}`,
        { job: addr.canonical, archived },
      );
    }
    if (check.unknown) throw fail("INTERNAL", `the job at ${addr.dir} could not be read: ${check.reason}`, { job: addr.dir, reason: check.reason });
    throw fail("VALIDATION", `invalid job directory ${addr.dir}: ${check.reason}`, { job: addr.dir, reason: check.reason });
  }
  emitReplayWarnings(check.state);
  return { addr, state: check.state };
}

/** Whether anything, a dangling link included, is at `path`; a path that could not be examined is an error (entry.ts). */
const pathExists = entryAt;

/** Where a folder physically is, links followed; null only when nothing is there (entry.ts). */
const realFolder = realpathOrAbsent;

const activeOthers = (state: JobState, sessionId: string) =>
  state.participants.filter((x) => x.active && x.sessionId !== sessionId);

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function detailOf(e: IscEvent): string {
  switch (e.kind) {
    case "message": return `${e.tag} [${e.group}]${e.to ? ` to ${e.to.map((v) => v.split("@")[0]).join(",")}` : ""}${e.subject ? ` ${e.subject}` : ""}`;
    case "read": return `through ${e.through}`;
    case "dismiss": return `through ${e.through}${e.reason ? ` — ${e.reason}` : ""}`;
    case "join": return `groups ${(e.groups ?? []).join(",")} start_at ${e.start_at}`;
    case "job_open": return e.title ?? "—";
    case "job_close": return e.note ?? "—";
    case "reopen": return e.reason ?? "—";
    case "claim": return `${e.class} ${e.eta}m — ${e.note}${e.director ? `; director ${e.director}` : ""}${e.host_pid ? `; host pid ${e.host_pid}` : ""}`;
    case "wait": return `claim ${e.claim}; waiter pid ${e.pid}`;
    case "start": return `claim ${e.claim}`;
    case "release": return `claim ${e.claim}${e.reason ? ` — ${e.reason}` : ""}`;
    default: return "—";
  }
}

const row = (e: IscEvent): string => `[${e.seq}] ${e.ts} ${e.kind.padEnd(9)} ${e.by}  ${detailOf(e)}`;

function messageBlock(e: IscEvent): string[] {
  const head = `[${e.seq}] ${e.ts} ${e.by} ${e.tag} [${e.group}]${e.to ? ` to ${e.to.map((v) => v.split("@")[0]).join(",")}` : ""}`;
  const lines = [head];
  if (e.subject) lines.push(`  ${e.subject}`);
  if (e.body) for (const l of (e.body as string).split("\n")) lines.push(`  ${l}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdInit(p: Parsed, resolver: Resolver, cfg: ConfigValues, quiet = false): Promise<void> {
  const uuid = requireFullUuid(opt(p, "--uuid"), "init");
  const title = opt(p, "--title");
  if (title !== null) {
    if (title.length === 0) throw fail("VALIDATION", "--title must be nonempty when supplied");
    admit(title, cfg.message.maxSubjectChars, "title");
  }
  const addr = await resolver.job(need(p, "--job"));

  // Only a positively empty name is free: a dangling link occupies it, and a name that could not be examined
  // is an error rather than free (entry.ts).
  if (await entryAt(addr.dir)) throw fail("VALIDATION", `destination already exists: ${addr.dir}`, { job: addr.canonical });
  if (await entryAt(archivePathOf(addr.dir))) {
    throw fail("VALIDATION", `job id '${addr.id}' collides with an existing archive in ${addr.project}`, { job: addr.canonical });
  }

  // The root and namespace folders this creates are private like the job's (src/core/modes.ts).
  await mkdir(dirname(addr.dir), { recursive: true, mode: DIR_MODE });
  try {
    await mkdir(addr.dir, { mode: DIR_MODE }); // exclusive: never reuse, merge, clean, or overwrite
  } catch (err) {
    throw fail("VALIDATION", `could not exclusively create ${addr.dir}: ${(err as Error).message}`, { job: addr.canonical });
  }
  // Everything below is written where the folder just made physically is, and each file is created exclusively:
  // a root or namespace moved while init runs can make it fail, but never write into a job already there.
  const here = await physicalJob(addr.dir);
  if (here === null) throw fail("INTERNAL", `the job folder ${addr.dir} could not be found after init created it`, { job: addr.canonical });
  const own = { encoding: "utf8", mode: FILE_MODE, flag: "wx" } as const;
  for (const [name, bytes] of [["events.jsonl", ""], ["plan.md", ""], [".gitignore", ".lock\n.*.isc-tmp-*\n"]] as const) {
    try {
      await writeFile(join(here, name), bytes, own);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw fail("VALIDATION", `init created ${addr.dir}, but ${join(here, name)} is already there: the root or namespace moved while init ran, so nothing more was written; check both places`,
          { job: addr.canonical, path: here });
      }
      throw fail("INTERNAL", `writing ${join(here, name)}: ${(err as Error).message}`, { job: addr.canonical });
    }
  }
  await initJobRepo(here, warn);

  const res = await withJobLock(here, warn, (job) =>
    job.append(
      (seq) => ({ seq, kind: "job_open", ts: nowTs(), by: uuid, ...(title !== null ? { title } : {}) }),
      (seq) => ({ seq, kind: "join", ts: nowTs(), by: uuid, groups: ["main"], start_at: 1 }),
    ),
  );
  if (!quiet) {
    emit(`created ${addr.canonical} at ${addr.dir}`);
    emit(`job_open seq ${res[0]!.seq}, join seq ${res[1]!.seq}`);
  }
}

async function cmdJoin(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const uuid = requireFullUuid(opt(p, "--uuid"), "join");
  const groupsRaw = opt(p, "--groups");
  const startRaw = opt(p, "--start");
  const { addr } = await liveJob(resolver, p);

  // `main` is mandatory: prepended when absent, left in place when supplied (§6.3.2).
  let groups = ["main"];
  if (groupsRaw !== null) {
    const parts = groupsRaw.split(",").map((s) => s.trim());
    for (const g of parts) {
      if (!isValidGroupValue(g)) throw fail("VALIDATION", `'${g}' is not a valid group value`, { group: g });
    }
    if (new Set(parts).size !== parts.length) throw fail("VALIDATION", "--groups contains duplicate values");
    groups = parts.includes("main") ? parts : ["main", ...parts];
    if (groups.length > 16) throw fail("VALIDATION", `stored groups would be ${groups.length}; the cap is 16`, { actual: groups.length, limit: 16 });
  }

  await withJobLock(addr.dir, warn, async (job) => {
    const { seq, mode, member: now } = await joinMember(job, addr.canonical, uuid, groups,
      startRaw === null || startRaw === "now" ? startRaw : () => intArg(startRaw, "--start"));
    emit(`joined ${addr.canonical} (${mode}) at seq ${seq}`);
    emit(`groups: ${now.groups.join(", ")}`);
    emit(`cursor: ${now.cursor}, unread: ${unreadFor(job.state, now).length}`);
  });
}

/** Receipt text read at the moment of posting, including by agents whose loaded skill is older (SPEC §6.3.3). It names no
 * channel: which ones a sender holds varies by sender and host, and the skill defines them. */
const PROMPT_TARGET = "(for a subagent, its caller)";
const UNPROMPTED_POST = `this post prompted no one; before waiting on a reply, prompt the recipient ${PROMPT_TARGET}`;

async function cmdWrite(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const user = asConsoleUser(p);
  const to = opt(p, "--to"), sessions = to === null ? [] : parseAddressees(to);
  if (has(p, "--wake") && to === null) throw fail("USAGE", "--wake requires --to");
  const wakeList = opt(p, "--wake"), waking = wakeList === null ? sessions : parseAddressees(wakeList, "--wake");
  if (waking.some((s) => !sessions.includes(s))) throw fail("USAGE", "every --wake entry must also be in --to; separate the list from the body with --");
  const tagRaw = opt(p, "--tag") ?? (user ? "NOTE" : need(p, "--tag"));
  const group = opt(p, "--group") ?? "main";
  const subject = opt(p, "--subject");
  const body = p.positionals.join(" ");
  if (p.positionals.length === 0) throw fail("USAGE", "write requires a body argument");

  const tag = tagRaw.toUpperCase();
  if (tag.length === 0 || cpLength(tag) > 32) throw fail("VALIDATION", `tag is ${cpLength(tag)} code points; the fixed cap is 32`, { actual: cpLength(tag), limit: 32 });
  if (!isValidGroupValue(group)) throw fail("VALIDATION", `'${group}' is not a valid group value`, { group });
  admit(body, cfg.message.maxBodyChars, "body");
  if (subject !== null) admit(subject, cfg.message.maxSubjectChars, "subject");
  if (body.length === 0 && !(subject !== null && subject.length > 0)) {
    throw fail("VALIDATION", "an empty body requires a nonempty --subject");
  }

  const { addr } = await liveJob(resolver, p);
  if (user && addr.project === "global" && QUEUE_ID.test(addr.id)) throw fail("VALIDATION", "--as-user cannot post to queue-family jobs");
  const written = await withJobLock(addr.dir, warn, async (job) => {
    const result = (await writeMessage(job, addr.canonical, { user, sessions, to: to !== null, group, tag, subject, body,
      uuid: opt(p, "--uuid"), envSession: process.env.ISC_SESSION, hostSession: process.env.OPENCODE_SESSION_ID }))!;
    const { res, addressees, sender } = result;
    const recipients = activeOthers(job.state, sender).filter((x) => x.groups.includes(group)).length;
    emit(`wrote seq ${res!.seq} (file line ${res!.line}) to ${addr.canonical}`);
    // An unaddressed agent post gets no per-addressee line, so the prompting fact rides on the count.
    const unprompted = !user && !has(p, "--wake") && addressees.length === 0 ? `; ${UNPROMPTED_POST}` : "";
    emit(`unread for ${recipients} other active participant(s)${unprompted}`);
    return result;
  });
  const selected = written.addressees.filter((x) => waking.includes(sessionOf(x.by)));
  if (user) for (const x of written.addressees)
    emit(`${x.by}: ${x.active ? "in job" : `left at ${x.lastRecordTs}`}; last ISC record ${x.lastRecordTs.slice(11, 16)}; ${has(p, "--wake") && selected.includes(x) ? "wake requested" : "host state not checked (wake not requested)"}`);
  let outcomes: string[] = [];
  if (has(p, "--wake")) {
    process.stdout.write(out.splice(0).join("")); // The committed write survives a later shell timeout.
    try { outcomes = await routePointers(new Reach(), selected, written.sender, { kind: "message", job: addr.canonical, message: written.message }, Infinity, cfg.notice.enabled); }
    // The catch spans the whole routing call, so an earlier delivery cannot be excluded.
    catch (e) { outcomes = selected.map((x) => `${x.by}: wake failed: ${String(e)}; it may have arrived, so do not resend${user ? "" : "; if this blocks you, tell the user (--tag USER)"}`); }
  }
  if (user) { for (const outcome of outcomes) emit(outcome); return; }
  for (const x of written.addressees) {
    const state = has(p, "--wake") && selected.includes(x) ? outcomes.filter((s) => s.startsWith(`${x.by}: `)).map((s) => s.slice(x.by.length + 2)).join("; ")
      : has(p, "--wake") ? `not prompted by this post (not selected for wake); before waiting on its reply, prompt it ${PROMPT_TARGET}`
      : x.by === USER_UUID ? "host state not checked (console user; no agent to wake)"
      : x.active ? `not prompted by this post: it sees this only when it next runs; before waiting on its reply, prompt it ${PROMPT_TARGET}`
      : "not prompted by this post, and gets no notice since it left";
    emit(`${x.by}: ${x.active ? "in job" : `left at ${x.lastRecordTs}`}; last ISC record ${x.lastRecordTs.slice(11, 16)}; ${state}`);
  }
}

async function cmdList(p: Parsed, resolver: Resolver): Promise<void> {
  const { addr, state } = await liveJob(resolver, p);
  const me = resolveParticipant(state, opt(p, "--uuid"), process.env.ISC_SESSION, false, process.env.OPENCODE_SESSION_ID);
  const group = opt(p, "--group");
  const from = opt(p, "--from");
  const tag = opt(p, "--tag");
  const since = opt(p, "--since");
  const limitRaw = opt(p, "--limit");

  if (group !== null && !isValidGroupValue(group)) throw fail("VALIDATION", `'${group}' is not a valid group value`, { group });
  if (since !== null && !isValidTs(since)) throw fail("VALIDATION", "--since must use the event timestamp grammar YYYY-MM-DDTHH:mm:ss.sss±HH:MM", { since });

  let events = has(p, "--unread") ? unreadFor(state, me.participant) : state.events;
  if (group !== null) {
    events = events.filter((e) => e.kind === "message" && e.group === group);
    // A departed participant's group-selective retrieval is bounded by its latest-join
    // groups (§5.4); selecting an unsubscribed group returns nothing rather than
    // bypassing the departed-access boundary.
    if (!me.participant.active) events = events.filter((e) => me.participant.groups.includes(e.group as string));
  }
  if (tag !== null) { const t = tag.toUpperCase(); events = events.filter((e) => e.kind === "message" && e.tag === t); }
  if (from !== null) events = events.filter((e) => e.by.includes(from));
  if (since !== null) { const cut = tsToInstant(since); events = events.filter((e) => tsToInstant(e.ts) >= cut); }
  if (limitRaw !== null) events = events.slice(-intArg(limitRaw, "--limit"));

  if (from !== null && /^[0-9]+$/.test(from)) warn("isc: note: --from filters authors, not sequence numbers; for a range use: read --seq A-B --no-advance");
  const unread = unreadFor(state, me.participant).length;
  if (has(p, "--json")) {
    emit(JSON.stringify({ command: "list", job: addr.dir, events, shown: events.length, cursor: me.participant.cursor, unread }));
    return;
  }
  for (const e of events) emit(row(e));
  emit(`shown ${events.length}, cursor ${me.participant.cursor}, unread ${unread}`);
}

async function cmdRead(p: Parsed, resolver: Resolver): Promise<void> {
  const seqRaw = opt(p, "--seq");
  const idsRaw = opt(p, "--ids");
  const group = opt(p, "--group");
  const noAdvance = has(p, "--no-advance");
  const json = has(p, "--json");
  if (seqRaw !== null && idsRaw !== null) throw fail("USAGE", "--seq and --ids are mutually exclusive");
  if (group !== null && !isValidGroupValue(group)) throw fail("VALIDATION", `'${group}' is not a valid group value`, { group });

  const { addr, state } = await liveJob(resolver, p);
  const selective = seqRaw !== null || idsRaw !== null || group !== null;
  const consuming = !selective && !noAdvance;
  const me = resolveParticipant(state, opt(p, "--uuid"), process.env.ISC_SESSION, consuming, process.env.OPENCODE_SESSION_ID);
  // Provisional: for a consuming read this is re-captured under the append lock, so
  // the reported value is the true pre-receipt cursor even when another process
  // sharing this session advanced it in between.
  let cursorBefore = me.participant.cursor;

  let messages: IscEvent[];
  if (selective) {
    if (idsRaw !== null) {
      const ids = idsRaw.split(",").map((s) => intArg(s.trim(), "--ids"));
      if (new Set(ids).size !== ids.length) throw fail("VALIDATION", "--ids contains duplicate sequences", { ids });
      messages = ids.map((n) => {
        const e = state.events.find((x) => x.seq === n);
        if (!e) throw fail("NOT_FOUND", `sequence ${n} does not exist`, { seq: n });
        if (e.kind !== "message") throw fail("VALIDATION", `sequence ${n} is a ${e.kind}, not a message`, { seq: n, kind: e.kind });
        return e;
      });
    } else if (seqRaw !== null) {
      const m = /^([0-9]+)-([0-9]+)$/.exec(seqRaw);
      if (!m) throw fail("VALIDATION", "--seq must be <a>-<b>", { seq: seqRaw });
      const a = intArg(m[1] as string, "--seq start");
      const b = intArg(m[2] as string, "--seq end");
      if (a > b) throw fail("VALIDATION", "--seq start exceeds end", { from: a, to: b });
      if (b > state.highWater) throw fail("VALIDATION", `--seq end ${b} exceeds the event high-water mark ${state.highWater}`, { to: b, highWater: state.highWater });
      messages = state.messages.filter((e) => e.seq >= a && e.seq <= b);
    } else {
      messages = state.messages;
    }
    if (group !== null) messages = messages.filter((e) => e.group === group);
    // A departed participant's selective retrieval is bounded by its latest-join
    // groups; the cursor is NOT a selection boundary for these forms (§5.4).
    if (!me.participant.active) messages = messages.filter((e) => me.participant.groups.includes(e.group as string));
  } else {
    messages = unreadFor(state, me.participant);
  }
  messages = [...messages].sort((x, y) => x.seq - y.seq);

  let readSeq: number | null = null;
  let cursorAfter = cursorBefore;
  // Retrieval never alters the cursor, so unread remaining is simply the current set.
  let remaining = selective ? unreadFor(state, me.participant).length : messages.length;

  if (consuming && messages.length > 0) {
    // Re-derive the unread set under the lock: the receipt's `through` must equal the
    // highest THEN-CURRENT unread message, and a peer may have appended since replay.
    await withJobLock(addr.dir, warn, async (job) => {
      const live = resolveParticipant(job.state, opt(p, "--uuid"), process.env.ISC_SESSION, true, process.env.OPENCODE_SESSION_ID);
      // The authoritative pre-receipt cursor is the one observed under the lock.
      cursorBefore = live.participant.cursor;
      cursorAfter = cursorBefore;
      const fresh = unreadFor(job.state, live.participant);
      if (fresh.length === 0) { messages = []; remaining = 0; return; }
      const top = (fresh[fresh.length - 1] as IscEvent).seq;
      const [res] = await job.append((seq) => ({ seq, kind: "read", ts: nowTs(), by: live.by, through: top }));
      readSeq = res!.seq;
      cursorAfter = top;
      messages = fresh;
      remaining = unreadFor(job.state, job.state.bySession.get(live.sessionId)!).length;
    });
  }

  if (json) {
    emit(JSON.stringify({
      command: "read", job: addr.dir, messages, advancing: readSeq !== null,
      readRecordSeq: readSeq, cursorBefore, cursorAfter, unreadRemaining: remaining,
    }));
    return;
  }
  for (const e of messages) for (const l of messageBlock(e)) emit(l);
  emit(`${messages.length} message(s); receipt ${readSeq === null ? "not appended" : `appended at seq ${readSeq}`}`);
  emit(`cursor ${cursorBefore} → ${cursorAfter}, unread remaining ${remaining}`);
}

async function cmdDismiss(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const through = intArg(need(p, "--through"), "--through");
  const reason = opt(p, "--reason");
  if (reason !== null) {
    if (reason.length === 0) throw fail("VALIDATION", "--reason must be nonempty when supplied");
    admit(reason, cfg.message.maxSubjectChars, "reason");
  }
  const { addr } = await liveJob(resolver, p);
  await withJobLock(addr.dir, warn, async (job) => {
    const me = resolveParticipant(job.state, opt(p, "--uuid"), process.env.ISC_SESSION, true, process.env.OPENCODE_SESSION_ID);
    const before = me.participant.cursor;
    if (through > job.state.highWater) {
      throw fail("VALIDATION", `--through ${through} exceeds the event high-water mark ${job.state.highWater}`, { value: through, highWater: job.state.highWater });
    }
    if (through < before) throw fail("VALIDATION", `--through ${through} is below the current cursor ${before}`, { value: through, cursor: before });
    if (through === before) {
      emit(`cursor unchanged at ${before}; nothing appended`);
      emit(`unread remaining ${unreadFor(job.state, me.participant).length}`);
      return;
    }
    const [res] = await job.append((seq) => ({
      seq, kind: "dismiss", ts: nowTs(), by: me.by, through, ...(reason !== null ? { reason } : {}),
    }));
    const now = job.state.bySession.get(me.sessionId)!;
    emit(`dismissed through ${through} at seq ${res!.seq}`);
    emit(`cursor ${before} → ${now.cursor}, unread remaining ${unreadFor(job.state, now).length}`);
  });
}

async function cmdLeave(p: Parsed, resolver: Resolver): Promise<void> {
  const user = asConsoleUser(p);
  const { addr } = await liveJob(resolver, p);
  await withJobLock(addr.dir, warn, async (job) => {
    const { seq, session } = await leaveMember(job, addr.canonical, { user, uuid: opt(p, "--uuid"),
      envSession: process.env.ISC_SESSION, hostSession: process.env.OPENCODE_SESSION_ID });
    if (seq === null) {
      emit(`already departed; nothing appended`);
      emit(`${activeOthers(job.state, session).length} active participant(s) remain`);
      return;
    }
    emit(`left ${addr.canonical} at seq ${seq}`);
    emit(`${job.state.participants.filter((x) => x.active).length} active participant(s) remain`);
  });
}

function jobSummary(addr: JobAddress, state: JobState): Record<string, unknown> {
  return {
    id: addr.canonical,
    path: addr.dir,
    status: state.closed ? "closed" : "open",
    participantCount: state.participants.filter((x) => x.active).length,
    eventCount: state.events.length,
    messageCount: state.messages.length,
    lastActivity: state.lastActivityTs,
  };
}

async function cmdStatus(p: Parsed, resolver: Resolver): Promise<void> {
  const json = has(p, "--json");
  const jobArg = opt(p, "--job");
  const archived = has(p, "--archived");
  if (archived && jobArg !== null) throw fail("VALIDATION", "status --archived cannot be combined with --job");

  if (jobArg !== null) {
    const { addr, state } = await liveJob(resolver, p);
    const summary = jobSummary(addr, state);
    const participants = participantSummary(state);
    if (json) { emit(JSON.stringify({ command: "status", scope: "job", job: summary, participants })); return; }
    emit(`${addr.canonical}  ${summary.status}`);
    emit(`path: ${addr.dir}`);
    emit(`last activity: ${state.lastActivityTs}`);
    emit(`events: ${state.events.length}, messages: ${state.messages.length}`);
    for (const x of participants) emit(`  ${x.by}  groups ${x.groups.join(",")}  cursor ${x.cursor}  unread ${x.unread}  last ISC record ${x.lastRecordTs}`);
    return;
  }

  const root = await resolver.root();
  const { enumerateJobDirs } = await import("../core/paths.js");
  const refs = archived ? await enumerateArchives(root, warn) : await enumerateJobDirs(root, warn);
  const jobs: Record<string, unknown>[] = [];
  const unreadable: { archive: string; reason: string }[] = [];
  for (const ref of refs) {
    if (archived) {
      const archivePath = "archive" in ref && typeof ref.archive === "string" ? ref.archive : archivePathOf(ref.dir);
      try {
        if (!isValidJobId(ref.id)) throw fail("VALIDATION", `invalid archive job ID '${ref.id}'`);
        const { state, archive } = await readArchive(ref.dir);
        for (const w of state.warnings) warn(`isc: ${archive}:${w.line}: ${w.message}`);
        jobs.push({ ...jobSummary({ ...ref, canonical: `${ref.project}/${ref.id}` }, state), source: "archive", archive });
      } catch (err) {
        const reason = (err as Error).message;
        warn(`isc: excluding ${archivePath}: ${reason}`);
        unreadable.push({ archive: archivePath, reason });
      }
      continue;
    }
    const check = await checkLiveJob(ref.dir);
    if (!check.ok) { warn(`isc: excluding ${ref.dir}: ${check.reason}`); continue; }
    jobs.push(jobSummary({ dir: ref.dir, project: ref.project, id: ref.id, canonical: `${ref.project}/${ref.id}` }, check.state));
  }
  // §5.4 defines Last activity as the INSTANT represented by `ts`. Timestamps carry
  // explicit offsets, so lexical order is not chronological order.
  jobs.sort((a, b) => {
    const d = tsToInstant(String(b.lastActivity)) - tsToInstant(String(a.lastActivity));
    return d !== 0 ? d : String(a.id).localeCompare(String(b.id));
  });
  if (json) { emit(JSON.stringify({ command: "status", scope: archived ? "archived" : "root", root, jobs, jobCount: jobs.length, ...(archived ? { unreadable } : {}) })); return; }
  emit(`root: ${root}`);
  for (const j of jobs) emit(`  ${j.id}  ${j.status}  participants ${j.participantCount}  events ${j.eventCount}  messages ${j.messageCount}  ${j.lastActivity}${archived ? `  ${j.archive}` : ""}`);
  emit(`${jobs.length} job(s)`);
}

function participantSummary(state: JobState) {
  return state.participants.filter((x) => x.active).map((x) => ({
    by: x.by, sessionId: x.sessionId, groups: x.groups, cursor: x.cursor, unread: unreadFor(state, x).length, lastRecordTs: x.lastRecordTs,
  }));
}

type PlanFileTime = { source: "file"; ts: string; format: "iso" | "tar-listing" };
function planChanged(state: JobState, fileTime: PlanFileTime | null) {
  const edit = [...state.messages].reverse().find((e) => e.tag === "EDIT" && e.group === "main" && e.subject === "Editing complete: plan.md");
  if (!edit) return fileTime;
  // Tar display precision can hide ordering; carry that evidence without guessing an instant.
  const includeFile = fileTime && (fileTime.format === "tar-listing" || tsToInstant(fileTime.ts) > tsToInstant(edit.ts));
  return { source: "edit", ts: edit.ts, by: edit.by, seq: edit.seq, ...(includeFile ? { fileTime } : {}) };
}

async function cmdView(p: Parsed, resolver: Resolver): Promise<void> {
  const archived = has(p, "--archive");
  const addr = await resolver.job(need(p, "--job"));
  const contents = archived ? await readArchive(addr.dir) : { ...(await liveJob(resolver, p)), plan: await readFile(join(addr.dir, "plan.md"), "utf8") };
  const { state, plan } = contents;
  if (archived) emitReplayWarnings(state);
  const outPath = opt(p, "--out");
  const lines = [`# ISC job ${addr.canonical}`, "", "## Plan", "", plan.length > 0 ? plan.trimEnd() : "_(empty)_", "", "## Events", ""];
  // §6.3.9 leaves layout unspecified but requires FULL MESSAGE CONTENT to be preserved,
  // so messages render with their bodies rather than the one-line list row.
  for (const e of state.events) {
    if (e.kind === "message") { for (const l of messageBlock(e)) lines.push(l); lines.push(""); }
    else lines.push(`- ${row(e)}`);
  }
  const fileTime: PlanFileTime | null = !has(p, "--json") ? null : "planFileTime" in contents
    ? contents.planFileTime === null ? null : { source: "file", ts: contents.planFileTime, format: "tar-listing" }
    : await stat(join(addr.dir, "plan.md")).then((s) => ({ source: "file" as const, ts: nowTs(s.mtime), format: "iso" as const })).catch(() => null);
  const doc = has(p, "--json") ? `${JSON.stringify({ command: "view", source: archived ? "archive" : "live", ...(archived ? { archive: archivePathOf(addr.dir) } : {}),
    job: jobSummary(addr, state), participants: participantSummary(state), plan, planChanged: planChanged(state, fileTime), events: state.events })}\n` : `${lines.join("\n")}\n`;

  if (outPath === null) { out.push(doc); return; }
  const parent = dirname(outPath);
  try { if (!(await stat(parent)).isDirectory()) throw new Error("not a directory"); }
  catch { throw fail("NOT_FOUND", `--out parent directory does not exist: ${parent}`, { out: outPath }); }
  // Exclusive create, not check-then-write: a plain write would overwrite a file
  // created between the check and the write, and §6.3.9 says it never overwrites.
  try {
    const fh = await open(outPath, "wx", FILE_MODE); // an export carries the job's messages: private like the job
    try { await fh.writeFile(doc, "utf8"); } finally { await fh.close(); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw fail("VALIDATION", `--out file already exists: ${outPath}`, { out: outPath });
    }
    throw fail("INTERNAL", `could not write ${outPath}: ${(err as Error).message}`, { out: outPath });
  }
  if (!has(p, "--json")) emit(`wrote ${outPath}`);
}

async function cmdWatch(p: Parsed, resolver: Resolver): Promise<void> {
  const group = opt(p, "--group");
  if (group !== null && !isValidGroupValue(group)) throw fail("VALIDATION", `'${group}' is not a valid group value`, { group });
  const { addr } = await liveJob(resolver, p);
  const eventsPath = join(addr.dir, "events.jsonl");
  let metadata = await stat(eventsPath);
  const state = replay(await readFile(eventsPath));

  const show = (e: IscEvent) => {
    if (group !== null && !(e.kind === "message" && e.group === group)) return;
    process.stdout.write(`${row(e)}\n`);
  };
  if (!has(p, "--new")) for (const e of state.events) show(e);
  // --keep-running: a reader detached on purpose (nohup, a log file) outlives the shell that started it.
  const keep = has(p, "--keep-running");

  let seen = state.events.length;
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    // With its starter gone nobody reads this follow; it would otherwise run until the job leaves.
    const gone = keep ? null : starterGone();
    if (gone) { warn(`isc: watch stopped: ${gone}`); return; }
    try {
      const nextMeta = await stat(eventsPath);
      if (nextMeta.size === metadata.size && nextMeta.mtimeMs === metadata.mtimeMs) continue;
      metadata = nextMeta;
    } catch {
      // The job went away mid-follow. Overwhelmingly the cause is archival, so say
      // where it went rather than only that it is gone: the operator's next action is
      // to inspect or restore that archive, and a bare not-found leaves them hunting.
      // (Rare by construction — a job must be closed AND dormant for
      // archive.minDormantDays, default 10, before automatic archival selects it.)
      const archived = archivePathOf(addr.dir);
      const exists = await pathExists(archived);
      throw fail(
        "NOT_FOUND",
        exists
          ? `job ${addr.canonical} was archived to ${archived} and can no longer be streamed`
          : `job ${addr.canonical} is no longer live`,
        exists ? { job: addr.canonical, archive: archived } : { job: addr.canonical },
      );
    }
    const next = replay(await readFile(eventsPath));
    for (let i = seen; i < next.events.length; i++) show(next.events[i] as IscEvent);
    seen = Math.max(seen, next.events.length);
  }
}

/** Recursively collect eligible protocol files and their byte-zero claim state (§5.3, §6.3.11). */
async function scanClaims(jobDir: string): Promise<{ rel: string; editor: string }[]> {
  const claims: { rel: string; editor: string }[] = [];
  let entries: string[];
  try {
    entries = await readdir(jobDir, { recursive: true });
  } catch (err) {
    // Never report "no claims" because the scan itself failed — `close` would then
    // proceed without having established that nothing is claimed (§6.3.11).
    throw fail("INTERNAL", `could not scan ${jobDir} for outstanding claims: ${(err as Error).message}`, { job: jobDir });
  }
  for (const relRaw of entries) {
    const parts = String(relRaw).split(sep);
    if (!isEligibleName(parts)) continue;
    const abs = join(jobDir, String(relRaw));
    let s;
    try {
      // lstat, not stat: the shared predicate excludes symlinks, and following one
      // here would let an outside target be treated as an eligible protocol file.
      s = await lstat(abs);
    } catch (err) {
      throw fail("INTERNAL", `could not inspect ${parts.join("/")} during the claim scan: ${(err as Error).message}`, { file: parts.join("/") });
    }
    if (!s.isFile()) continue;
    const block = parseBlock(await readFile(abs));
    if (block.kind === "editing") claims.push({ rel: parts.join("/"), editor: block.editor });
    else if (block.kind === "encoding") throw unsupportedEncoding(parts.join("/"));
    else if (block.kind === "malformed") {
      throw fail("VALIDATION", `malformed ISC front matter in ${parts.join("/")}`, { file: parts.join("/") });
    }
  }
  return claims.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function cmdReopen(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const by = requireFullUuid(opt(p, "--uuid"), "reopen");
  const reason = need(p, "--reason");
  if (!reason.length) throw fail("VALIDATION", "--reason must be nonempty");
  admit(reason, cfg.message.maxSubjectChars, "reason");
  const addr = await resolver.job(need(p, "--job"));
  if (addr.project === "global" && QUEUE_ID.test(addr.id)) throw fail("VALIDATION", "queue-family jobs cannot be reopened");
  // Where the job belongs physically, found once and handed to the restore: the restore, the append and the archive
  // cleanup all use it, so a root moved meanwhile never makes this reopen restore, append to or clean up after another job.
  // A project folder that cannot be found holds neither the job nor its archive; one that cannot be examined stops the
  // reopen here, rather than letting the restore look again for wherever the job's address may lead by then.
  const target = await physicalJob(addr.dir);
  if (target === null) {
    await liveJob(resolver, p); // reports why there is no job here
    throw fail("NOT_FOUND", `no live job at ${addr.dir}`, { job: addr.canonical });
  }
  let restored: { dest: string; archive: string } | null = null; // what this invocation restored, and from where
  if (!(await entryAt(target))) {
    try {
      restored = await restoreFrom(addr.dir, warn, target);
    } catch (err) {
      // Only what a competing restore/reopen leaves, seen by the restore itself (the job already in place, or its archive
      // already gone) at this same physical destination, lets this reopen go on with the job found there.
      const competing = competingRestore(err) && (await physicalJob(addr.dir)) === target && (await checkLiveJob(target)).ok;
      if (!competing) throw err;
    }
  }
  // The job's own folder, a link at its name followed: the append and cleanup go there, and nowhere it leads later.
  const here = restored?.dest ?? await realFolder(target);
  if (here === null) {
    await liveJob(resolver, p); // reports why there is no job here
    throw fail("NOT_FOUND", `no live job at ${addr.dir}`, { job: addr.canonical });
  }
  const moved = async (): Promise<void> => {
    const now = await realFolder(addr.dir);
    if (now !== here) {
      throw fail("VALIDATION", `reopen of ${addr.canonical} stopped: ${addr.dir} now leads to ${now ?? "nothing"}, not to ${here}${restored ? ", where this reopen restored the job" : ""}; nothing was appended${restored ? ` and the archive ${restored.archive} is kept` : ""}`,
        { job: addr.canonical });
    }
  };
  await moved();
  const live = await checkLiveJob(here);
  if (!live.ok) throw fail("VALIDATION", `invalid job directory ${here}: ${live.reason}`, { job: here, reason: live.reason });
  emitReplayWarnings(live.state);
  if (!live.state.closed) throw fail("VALIDATION", `job ${addr.canonical} is already open`);
  await withJobLock(here, warn, async (job) => {
    await moved();
    if (!job.state.closed) throw fail("VALIDATION", `job ${addr.canonical} is already open`);
    const makers: ((seq: number) => IscEvent)[] = [(seq) => ({ seq, kind: "reopen", ts: nowTs(), by, reason })];
    if (!job.state.bySession.get(sessionOf(by))?.active) makers.push((seq) => ({ seq, kind: "join", ts: nowTs(), by, groups: ["main"], start_at: seq }));
    const [res] = await job.append(...makers);
    // An existing live copy can be an incomplete archive-removal failure, not a full restore.
    if (restored) await removeStaleArchive(restored.archive, warn);
    else {
      // The reopen is recorded by now; whether an archive remains only adds a warning, so a check that cannot be made
      // says so rather than fail a command that has already done its work.
      const remains = await pathExists(archivePathOf(here)).catch((err: Error) => err);
      if (remains instanceof Error) warn(`isc: could not check whether an archive remains at ${archivePathOf(here)} (${remains.message}); the reopen is recorded`);
      else if (remains) warn(`isc: retained existing archive ${archivePathOf(here)}; this invocation did not establish a complete restore; archive refuses overwrite and automatic batches skip this job while the final archive remains; investigate the retained copies before cleanup`);
    }
    emit(`reopened ${addr.canonical} at seq ${res!.seq}`);
  });
}

async function cmdClose(p: Parsed, resolver: Resolver, cfg: ConfigValues, held?: LockedJob, quiet = false): Promise<void> {
  const note = opt(p, "--note");
  if (note !== null) admit(note, cfg.message.maxSubjectChars, "note");
  const { addr } = await liveJob(resolver, p);

  const say = quiet ? (_text: string) => {} : emit;
  const close = async (job: LockedJob) => {
    const me = resolveParticipant(job.state, opt(p, "--uuid"), process.env.ISC_SESSION, true, process.env.OPENCODE_SESSION_ID);

    if (job.state.closed) {
      const closeSeq = job.state.closeSeq;
      // headHasCloseSeq gives §10.5's one stderr warning for this invocation when Git is unavailable.
      const head = await headHasCloseSeq(addr.dir, closeSeq, warn);
      if (head === "unavailable") {
        say(`already closed at seq ${closeSeq}; git unavailable`);
        return;
      }
      if (head === "present") { say(`already closed at seq ${closeSeq}; git already-committed`); return; }
      // Report the outcome the commit ACTUALLY produced: Git or <job>/.git can become
      // unavailable between inspection and commit, and claiming a snapshot that was
      // never created would misreport recovery state.
      const outcome = await commitBoundary(addr.dir, `ISC close: ${addr.canonical}`, [`ISC-UUID: ${me.by}`], warn);
      say(`already closed at seq ${closeSeq}; git ${outcome === "committed" ? "committed-recovery" : "unavailable"}`);
      return;
    }

    if (job.state.claims.length) {
      const claims = job.state.claims.map((c) => ({ claim: c.record.seq, by: c.record.by }));
      throw fail("LOCKED", `open machine claims: ${claims.map((c) => `${c.claim} by ${c.by}`).join(", ")}`, { claims });
    }
    if (job.state.pendingWarning) {
      throw fail("LOCKED", "pending leftover-load warning: a claimant must start and release first", { warning: job.state.pendingWarning });
    }
    const claims = await scanClaims(addr.dir);
    if (claims.length > 0) {
      for (const c of claims) warn(`isc: claimed: ${c.rel} by ${c.editor}`);
      throw fail("LOCKED", `${claims.length} outstanding edit claim(s) in ${addr.canonical}`, { claims });
    }

    const [res] = await job.append((seq) => ({
      seq, kind: "job_close", ts: nowTs(), by: me.by, ...(note !== null ? { note } : {}),
    }));
    const git = await commitBoundary(addr.dir, `ISC close: ${addr.canonical}`, [`ISC-UUID: ${me.by}`], warn);
    say(`closed ${addr.canonical} at seq ${res!.seq}`);
    if (note !== null) say(`note: ${note}`);
    say(`git: ${git}`);
  };
  if (held) await close(held); else await withJobLock(addr.dir, warn, close);
}

async function cmdArchive(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const check = has(p, "--check");
  const jobArg = opt(p, "--job");
  const days = cfg.archive.minDormantDays;

  if (jobArg !== null) {
    const addr = await resolver.job(jobArg);
    const live = await checkLiveJob(addr.dir);
    if (!live.ok) {
      if (!(await entryAt(addr.dir))) throw fail("NOT_FOUND", `no live job at ${addr.dir}`, { job: addr.canonical });
      // An archived job's leftover folder: finish removing it, or say why it is kept.
      const left = live.unknown ? null : await clearLeftover(addr.dir, !check);
      if (left?.kind === "removed") {
        emit(check ? `${addr.canonical}: ineligible - ${addr.dir} is the leftover folder of its archive ${left.archive}; a run removes it`
          : `removed the leftover folder ${addr.dir} of archived job ${addr.canonical}; its archive is ${left.archive}`);
        return;
      }
      if (left) throw fail("VALIDATION", `${addr.dir} is the leftover folder of the archive ${left.archive}, and it is kept: ${left.why}`, { job: addr.canonical });
      throw fail("VALIDATION", `invalid job directory ${addr.dir}: ${live.reason}`, { job: addr.canonical });
    }
    const verdict = await withCollision(addr.dir, evaluateEligibility(live.state, days));
    if (check) { emit(`${addr.canonical}: ${verdict.eligible ? "eligible" : "ineligible"} — ${verdict.reason}`); return; }
    if (!verdict.eligible) throw fail("VALIDATION", `${addr.canonical} is not eligible for archival: ${verdict.reason}`, { job: addr.canonical });
    emit(`archived ${addr.canonical} to ${await archiveJob(addr.dir, days, warn)}`);
    return;
  }

  const root = await resolver.root();
  const { enumerateJobDirs } = await import("../core/paths.js");
  const refs = await enumerateJobDirs(root, warn);
  const candidates: { canonical: string; dir: string; ts: string }[] = [];
  for (const ref of refs) {
    const live = await checkLiveJob(ref.dir);
    if (!live.ok) {
      const left = live.unknown ? null : await clearLeftover(ref.dir, !check);
      if (left && check) emit(`${ref.project}/${ref.id}: ineligible - ${left.kind === "removed" ? `${ref.dir} is the leftover folder of its archive ${left.archive}; a run removes it` : `${ref.dir} is the leftover folder of its archive ${left.archive}, and a run keeps it: ${left.why}`}`);
      else warn(left ? leftoverLine(`${ref.project}/${ref.id}`, ref.dir, left) : `isc: skipping ${ref.dir}: ${live.reason}`);
      continue;
    }
    const verdict = await withCollision(ref.dir, evaluateEligibility(live.state, days));
    if (check) { emit(`${ref.project}/${ref.id}: ${verdict.eligible ? "eligible" : "ineligible"} — ${verdict.reason}`); continue; }
    if (verdict.eligible) candidates.push({ canonical: `${ref.project}/${ref.id}`, dir: ref.dir, ts: live.state.lastActivityTs ?? "" });
  }
  if (check) return;
  // Oldest activity first, then canonical address (§6.3.12) — by instant, not text.
  candidates.sort((a, b) => {
    const d = tsToInstant(a.ts) - tsToInstant(b.ts);
    return d !== 0 ? d : a.canonical.localeCompare(b.canonical);
  });

  const done: string[] = [];
  for (const c of candidates) {
    try {
      done.push(await archiveJob(c.dir, days, warn));
    } catch (err) {
      // A concurrent initialization-time archiver may have completed this
      // transition first. Once it has, the job is no longer live, and §10.2 makes
      // that a SUCCESSFUL SKIP rather than an error that aborts the batch.
      // Treat NOT_FOUND as §10.2's successful skip only when the final archive is
      // actually present. A source that vanished WITHOUT a completed transition is a
      // real failure and must not be reported as a successful skip.
      if (archivedMeanwhile(err)) {
        warn(`isc: skipping ${c.canonical}: already archived by a concurrent pass`);
        continue;
      }
      // Gone, with something that is not its archive at the archive's name: named, and not counted as archived.
      if (goneWithoutArchive(err)) { warn(`isc: skipping ${c.canonical}: ${(err as Error).message}`); continue; }
      // A job whose tree cannot be preserved as it is stays live; the batch names it and goes on.
      if (refusedKeptLive(err)) { warn(`isc: skipping ${c.canonical}: ${(err as Error).message}`); continue; }
      // A job selection would now skip (no longer a valid job, as an archived job's leftover is, or its archive already
      // published by another process): skipped as selection would have skipped it.
      if (refusedSinceSelection(err)) {
        const left = destinationOccupied(err) ? null : await clearLeftover(c.dir);
        warn(left ? leftoverLine(c.canonical, c.dir, left) : `isc: skipping ${c.canonical}: ${(err as Error).message}`);
        continue;
      }
      // Earlier successes remain committed and are named on stderr; the buffered
      // stdout is discarded by the nonzero exit path (§6.3.12).
      for (const d of done) warn(`isc: archived ${d}`);
      throw err;
    }
  }
  for (const d of done) emit(`archived ${d}`);
  if (done.length === 0) emit("no eligible jobs");
}

async function cmdRestore(p: Parsed, resolver: Resolver): Promise<void> {
  const addr = await resolver.job(need(p, "--job"));
  emit(`restored to ${await restoreJob(addr.dir, warn)}`);
}

async function cmdEdit(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const reason = admit(need(p, "--reason"), cfg.message.maxSubjectChars, "reason");
  if (reason.length === 0 || /[\r\n]/.test(reason)) throw fail("VALIDATION", "--reason must be one nonempty line");
  const { addr } = await liveJob(resolver, p);
  const target = await resolveProtocolFile(addr.dir, need(p, "--file"));

  await withJobLock(addr.dir, warn, async (job) => {
    if (job.state.closed) throw fail("VALIDATION", `job ${addr.canonical} is closed; no new claim is permitted`, { job: addr.canonical });
    const me = resolveParticipant(job.state, opt(p, "--uuid"), process.env.ISC_SESSION, true, process.env.OPENCODE_SESSION_ID);
    // §6.3.14 requires rechecking that the TARGET is unchanged under the lock, not
    // just re-reading its bytes: it may have been replaced since validation, including
    // by a symlink the predicate would have rejected.
    const locked = await resolveProtocolFile(addr.dir, need(p, "--file"));
    if (locked.abs !== target.abs) {
      throw fail("VALIDATION", `edit target changed between validation and lock acquisition: ${locked.rel}`, { file: locked.rel });
    }
    const prior = await readFile(target.abs);
    const block = parseBlock(prior);
    if (block.kind === "encoding") throw unsupportedEncoding(target.rel);

    if (block.kind === "editing") {
      if (sessionOf(block.editor) === me.sessionId) {
        emit(`already claimed by you since ${block.since}; nothing changed`);
        emit(`file: ${target.abs}`);
        return;
      }
      throw fail("LOCKED", `${target.rel} is claimed by ${block.editor} since ${block.since}: ${block.reason}`, {
        file: target.rel, editor: block.editor, since: block.since, reason: block.reason,
      });
    }
    if (block.kind === "malformed" || block.kind === "foreign") {
      throw fail("VALIDATION", `${target.rel} has a leading '---' block that is not a well-formed ISC status block`, { file: target.rel });
    }
    if (block.kind === "absent" && prior.length > 0) {
      throw fail("VALIDATION", `${target.rel} has no ISC status block and is not empty`, { file: target.rel });
    }

    const ts = nowTs();
    const spanEnd = block.kind === "available" ? block.spanEnd : 0;
    await replaceSpan(target.abs, renderEditing(me.by, reason, ts, ts), spanEnd, prior, block.kind === "available" ? block : undefined);
    const [res] = await job.append((seq) => ({
      seq, kind: "message", ts: nowTs(), by: me.by, group: "main", tag: "EDIT",
      subject: `Editing ${target.rel}`, body: reason,
    }));
    emit(`claimed ${target.rel} at ${ts}`);
    emit(`file: ${target.abs}`);
    emit(`editor: ${me.by}, announced at seq ${res!.seq}`);
  });
}

async function cmdEditDone(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const force = has(p, "--force");
  const reason = opt(p, "--reason");
  if (force && reason === null) throw fail("USAGE", "edit-done --force requires --reason");
  if (!force && reason !== null) throw fail("USAGE", "edit-done --reason requires --force");
  if (reason !== null) {
    if (reason.length === 0 || /[\r\n]/.test(reason)) throw fail("VALIDATION", "--reason must be one nonempty line");
    admit(reason, cfg.message.maxSubjectChars, "reason");
  }
  const { addr } = await liveJob(resolver, p);
  const target = await resolveProtocolFile(addr.dir, need(p, "--file"));

  await withJobLock(addr.dir, warn, async (job) => {
    if (job.state.closed) throw fail("VALIDATION", `job ${addr.canonical} is closed; no release is permitted`, { job: addr.canonical });
    const me = resolveParticipant(job.state, opt(p, "--uuid"), process.env.ISC_SESSION, true, process.env.OPENCODE_SESSION_ID);
    // Recheck the target under the lock (§6.3.15), for the same reason as `edit`.
    const locked = await resolveProtocolFile(addr.dir, need(p, "--file"));
    if (locked.abs !== target.abs) {
      throw fail("VALIDATION", `edit target changed between validation and lock acquisition: ${locked.rel}`, { file: locked.rel });
    }
    const prior = await readFile(target.abs);
    const block = parseBlock(prior);
    if (block.kind === "encoding") throw unsupportedEncoding(target.rel);
    if (block.kind !== "editing") {
      throw fail("VALIDATION", `${target.rel} is not currently claimed`, { file: target.rel, state: block.kind });
    }
    const sameSession = sessionOf(block.editor) === me.sessionId;
    if (force && sameSession) throw fail("VALIDATION", "--force releases another session's claim; use the normal form for your own", { file: target.rel });
    if (!force && !sameSession) throw fail("VALIDATION", `${target.rel} is claimed by ${block.editor}, not by you; use --force --reason`, { file: target.rel, editor: block.editor });

    const ts = nowTs();
    await replaceSpan(target.abs, renderAvailable(ts), block.spanEnd, prior, block);
    const [res] = await job.append((seq) => ({
      seq, kind: "message", ts: nowTs(), by: me.by, group: "main", tag: "EDIT",
      subject: force ? `Forced edit release: ${target.rel}` : `Editing complete: ${target.rel}`,
      body: force ? `Claimed by: ${block.editor}\nReleased by: ${me.by}\nReason: ${reason}` : "Released.",
    }));
    const git = await commitBoundary(
      addr.dir,
      force ? `ISC edit-done --force: ${target.rel}` : `ISC edit-done: ${target.rel}`,
      force
        ? [`ISC-UUID: ${me.by}`, `Claimed-By: ${block.editor}`, `Reason: ${reason}`]
        : [`ISC-UUID: ${me.by}`, `Reason: ${block.reason}`],
      warn,
    );
    emit(`released ${target.rel} at ${ts}${force ? " (forced)" : ""}`);
    emit(`file: ${target.abs}`);
    emit(`claim: ${block.editor}, acting: ${me.by}`);
    emit(`completion seq ${res!.seq}, git: ${git}`);
  });
}

// ---------------------------------------------------------------------------
// Whole-machine queue commands
// ---------------------------------------------------------------------------

async function cmdQueueGate(p: Parsed, resolver: Resolver, { supplied, envSession, hostSession }: QueueIdentity) {
  if (has(p, "--job")) throw fail("USAGE", "queue --gate uses the default machine queue; omit --job");
  // §6.2 order, but a read-only comparison needs no roster identity.
  const raw = supplied ?? (envSession?.trim() ? envSession : hostSession || undefined);
  if (raw !== undefined && !isValidUuid(raw) && !isValidSession(raw))
    throw fail("VALIDATION", "queue --gate identity must be a full ISC UUID or session ID");
  const session = raw === undefined ? undefined : sessionOf(raw);
  const root = await resolver.root();
  const clear = (line: string, job: string | null = null, holder: { claimRef: string; class: ClaimClass; by: string } | null = null) =>
    emit(has(p, "--json") ? JSON.stringify({ command: "queue", gate: "clear", job, holder }) : line);
  try {
    await (await opendir(root)).close();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") throw fail("VALIDATION", `ISC root is not a directory: ${root}`, { root });
    if (code === "ENOENT" && !(await entryAt(root))) {
      if (has(p, "--root")) throw fail("NOT_FOUND", `ISC root does not exist: ${root}`, { root });
      return clear("no machine queue");
    }
    throw internal(`reading ISC root ${root}`, err);
  }
  const { current, pending, existed } = await queueFamily(root);
  if (!current) {
    if (pending) throw fail("NOT_FOUND", "machine queue is being created or is incomplete", { job: pending.dir });
    return clear(existed ? "no open machine queue" : "no machine queue");
  }
  const quiet = quietWindow(current.state, session);
  if (quiet) {
    const { seq, class: category, by, eta } = quiet.record;
    const claimRef = `${current.id}#${seq}`, becameHolderAt = quiet.becameHolderAt!;
    throw fail("LOCKED", `quiet window: ${category} claim ${claimRef} (${by}) has had the queue turn since ${becameHolderAt}, estimate ${eta}m`,
      { job: current.dir, claimRef, class: category, by, becameHolderAt, eta, started: quiet.start !== null });
  }
  const head = current.state.claims[0]?.record;
  const holder = head ? { claimRef: `${current.id}#${head.seq}`, class: head.class!, by: head.by } : null;
  clear(holder ? `clear: ${holder.class} claim ${holder.claimRef} (${holder.by})` : "clear", current.dir, holder);
}

async function cmdQueue(p: Parsed, resolver: Resolver, cfg: ConfigValues): Promise<void> {
  const identity = { supplied: opt(p, "--uuid"), envSession: process.env.ISC_SESSION, hostSession: process.env.OPENCODE_SESSION_ID };
  if (p.command === "queue") {
    if (has(p, "--gate")) return cmdQueueGate(p, resolver, identity);
    if (identity.supplied !== null) throw fail("USAGE", "queue accepts --uuid only with --gate");
  }
  const limit = cfg.message.maxSubjectChars;
  let fields: Partial<IscEvent> = {};
  let timeout = 0;
  const target = opt(p, "--claim");
  const force = has(p, "--force");
  const reason = opt(p, "--reason");
  if (p.command === "hold") {
    requireFullUuid(identity.supplied, "hold");
    const category = need(p, "--class") as ClaimClass;
    const eta = intArg(need(p, "--eta"), "--eta");
    if (!CLAIM_CLASSES.includes(category) || eta > 1440) throw fail("VALIDATION", "hold requires a valid class and --eta in 1..1440 minutes");
    if (!p.positionals.length) throw fail("USAGE", "hold requires a purpose");
    const note = admit(p.positionals.join(" "), limit, "purpose");
    if (!note.length) throw fail("VALIDATION", "purpose must be nonempty");
    const director = opt(p, "--director");
    if (director !== null && !isValidUuid(director) && !isValidSession(director)) throw fail("VALIDATION", "director must be a full UUID or session ID");
    const host = process.env.ISC_HOST_PID ?? "";
    fields = { class: category, eta, note, ...(director !== null ? { director } : {}),
      ...(/^[0-9]+$/.test(host) && isSafeSeq(Number(host)) ? { host_pid: Number(host) } : {}) };
  } else if (p.command === "wait") {
    timeout = intArg(need(p, "--timeout"), "--timeout");
    if (timeout > 240) throw fail("VALIDATION", "--timeout must be in 1..240 minutes");
  } else if (p.command === "release") {
    if ((target !== null) !== force || force !== (reason !== null)) throw fail("USAGE", "--claim, --force and --reason must be supplied together");
    if (reason !== null) {
      if (!reason.length) throw fail("VALIDATION", "release reason must be nonempty");
      admit(reason, limit, "reason");
    }
    if (target !== null) {
      const parts = target.split("#");
      if (parts.length > 2) throw fail("VALIDATION", "claim must be job-id#seq or a sequence");
      if (parts.length === 2) {
        const addressed = opt(p, "--job");
        if (addressed && (await resolver.job(addressed)).id !== parts[0]) throw fail("VALIDATION", "qualified claim does not match --job");
        if (!addressed) p.flags.set("--job", `global/${parts[0]}`);
      }
      fields.claim = intArg(parts.at(-1)!, "--claim");
    }
  }
  let addr = opt(p, "--job") ? await resolver.job(opt(p, "--job")!) : undefined;
  const root = addr ? dirname(dirname(addr.dir)) : await resolver.root();
  // Between rollover and archival each locked wait check still visits the predecessors.
  // Keep their folds private to this invocation, separate from the job being waited on.
  const others = p.command === "wait" ? new Map<string, ReturnType<typeof snapshotReplay>>() : undefined;
  const check = (locked?: LockedJob) => queueFamily(root, locked, locked && others);
  const create = (id: string) => cmdInit({ command: "init", positionals: [], flags: new Map([["--job", join(root, "global", id)], ["--uuid", identity.supplied!]]) }, resolver, cfg, true);
  let { current, existed } = await check();
  if (!addr) {
    if (!current && p.command === "hold") current = await nextQueue(root, create);
    if (!current) throw fail("NOT_FOUND", existed ? "machine queue has no open job" : "machine queue not open yet");
    addr = await resolver.job(current.dir);
  }
  const followsFamily = addr.project === "global" && QUEUE_ID.test(addr.id);
  const effects = new QueueReach(new Reach(), cfg.queue.idleRelease, warn, undefined, cfg.notice.enabled);
  let result: Record<string, unknown> | null;
  for (;;) {
    p.flags.set("--job", addr.dir);
    // The family scan already validated its open job. Other explicit addresses (including
    // closed predecessors) still need ordinary live-job resolution and diagnostics.
    let state: JobState;
    if (current?.dir === addr.dir) {
      state = current.state;
      emitReplayWarnings(state);
    } else ({ state } = await liveJob(resolver, p));
    if (state.closed && p.command !== "hold" && p.command !== "queue") throw fail("NOT_FOUND", `machine queue job is closed: ${addr.canonical}`);
    if (p.command === "queue") result = queueView(state);
    else if (p.command === "wait") result = await waitForTurn(addr.dir, identity, timeout * 60_000, warn, undefined, check, effects, starterGone);
    else {
      let before: number | undefined, after: number | undefined, actor = "";
      try { result = await withJobLock(addr.dir, warn, async (job) => {
      await check(job);
      if (job.state.closed) return null;
      before = job.state.claims[0]?.record.seq;
      if (p.command === "hold") await joinQueue(job, identity.supplied!);
      if (p.command === "hold" && job.state.bySession.get(sessionOf(identity.supplied!))?.by !== identity.supplied)
        throw fail("VALIDATION", `identity changed; run isc join --job ${addr!.canonical} --uuid ${identity.supplied}`);
      const me = queueActor(job.state, identity);
      actor = me.by;
      try {
      if (p.command === "hold") {
        await observeQueue(job, me.by);
        if (followsFamily && queueCanRoll(job.state)) { await cmdClose(p, resolver, cfg, job, true); return null; }
        const event = await appendQueue(job, me.by, "claim", fields);
        const view = queueView(job.state);
        return { claim: event.seq, place: view.claims.findIndex((c) => c.claim === event.seq) + 1,
          holder: view.claims[0] ?? null, next: `run isc wait --job ${addr!.canonical} --timeout <minutes>` };
      }
      const c = target === null ? ownClaim(job.state, me.sessionId) : job.state.claims.find((c) => c.record.seq === fields.claim);
      if (!c) throw fail("NOT_FOUND", "no open claim to release");
      if (force && sessionOf(c.record.by) === me.sessionId) throw fail("VALIDATION", "release your own claim without --claim --force --reason");
      const event = await appendQueue(job, me.by, "release", { claim: c.record.seq, ...(reason !== null ? { reason } : {}) });
      return { claim: c.record.seq, seq: event.seq, by: event.by, reason: event.reason ?? null,
        started: c.start !== null, startedAt: c.start?.ts ?? null };
      } finally { after = job.state.claims[0]?.record.seq; }
      }); } finally { await effects.turn(addr.dir, before, after, actor); }
    }
    if (result) break;
    if (!followsFamily || p.command !== "hold") throw fail(p.command === "hold" ? "VALIDATION" : "NOT_FOUND", `machine queue job is closed: ${addr.canonical}`);
    current = await nextQueue(root, create);
    addr = await resolver.job(current.dir);
  }
  const ref = (seq: number) => `${addr.id}#${seq}`;
  if (typeof result.claim === "number") result.claimRef = ref(result.claim);
  for (const c of (result.claims ?? []) as { claim: number; claimRef?: string }[]) c.claimRef = ref(c.claim);
  if (result.holder) { const c = result.holder as { claim: number; claimRef?: string }; c.claimRef = ref(c.claim); }
  if (has(p, "--json")) { emit(JSON.stringify({ command: p.command, job: addr.dir, ...result })); return; }
  if (p.command === "queue") {
    const view = result as ReturnType<typeof queueView>;
    for (const c of view.claims) emit(`[${ref(c.claim)}] ${c.by}; director ${c.director ?? "unspecified"}; ${c.class} ${c.eta}m — ${c.note}; ${c.state}; ${c.waiting}; process ${c.process}${c.pending ? `; pending: ${c.pending}` : ""}`);
    emit(`${view.recordCount} records${view.rolloverDue ? "; rollover due" : ""}`);
  } else emit(`${p.command}: ${JSON.stringify(result)}`);
  if (p.command === "release" && result.started) emit(`claim ${result.claimRef} was running since ${result.startedAt}${force ? "; releasing does not stop its work" : ""}`);
  if (result.warning) emit(`WARNING: check for leftover load — ${JSON.stringify(result.warning)}`);
}

// Entry point
const HANDLERS: Record<string, (p: Parsed, r: Resolver, c: ConfigValues) => Promise<void>> = {
  init: cmdInit, join: cmdJoin, write: cmdWrite, list: (p, r) => cmdList(p, r),
  read: (p, r) => cmdRead(p, r), dismiss: cmdDismiss, leave: (p, r) => cmdLeave(p, r),
  status: (p, r) => cmdStatus(p, r), view: (p, r) => cmdView(p, r), watch: (p, r) => cmdWatch(p, r),
  close: cmdClose, reopen: cmdReopen, archive: cmdArchive, restore: (p, r) => cmdRestore(p, r), edit: cmdEdit, "edit-done": cmdEditDone,
  hold: cmdQueue, wait: cmdQueue, release: cmdQueue, queue: cmdQueue,
};

async function main(argv: string[]): Promise<number> {
  // --help is universal and non-operational: it short-circuits before configuration
  // loading, root/job resolution, identity lookup, and every filesystem access, and
  // other operational arguments supplied alongside it are neither validated nor run.
  const token = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--root");
  // A write body may spell --help; every other command keeps universal help.
  const separator = token === "write" ? argv.indexOf("--") : -1;
  const controlArgs = separator < 0 ? argv : argv.slice(0, separator);
  if (controlArgs.includes("--help")) {
    // §6.3 exempts operational arguments only for a RECOGNIZED command's help form.
    // An unknown command is still an unknown command.
    if (token !== undefined && !(token in COMMANDS)) throw fail("USAGE", `unknown command '${token}'`);
    printHelp(token ?? null);
    return 0;
  }

  const p = parseArgs(argv);
  // The JSON error form is used only when the command genuinely accepts --json;
  // otherwise `--json` is an unknown flag and its failure is an ordinary human error.
  jsonErrors = "--json" in COMMANDS[p.command]!.flags && has(p, "--json");
  const cfg = await loadConfig(warn);
  const resolver = createResolver({
    cwd: process.cwd(),
    rootFlag: opt(p, "--root"),
    envRoot: process.env.ISC_ROOT ?? null,
    configRoot: cfg.explicitRoot,
  });
  await (HANDLERS[p.command] as (p: Parsed, r: Resolver, c: ConfigValues) => Promise<void>)(p, resolver, cfg.values);
  return 0;
}

const argv = process.argv.slice(2);
try {
  const code = await main(argv);
  process.stdout.write(out.join(""));
  process.exit(code);
} catch (err) {
  const e = err instanceof IscError ? err : fail("INTERNAL", err instanceof Error ? err.message : String(err));
  const symbol: ExitSymbol = e.code;
  if (jsonErrors) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code: symbol, message: e.message, ...(e.details ? { details: e.details } : {}) } })}\n`);
  } else {
    process.stderr.write(`isc: ${symbol}: ${e.message}\n`);
  }
  process.exit(EXIT_CODE[symbol]);
}
