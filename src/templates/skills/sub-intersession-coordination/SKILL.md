---
name: sub-intersession-coordination
description: Peer coordination between parallel sessions through a shared plan and a notified message log. Load when two or more sessions work related streams that can affect each other — parallel implementation, shared worktrees, contended host resources — or when a launch prompt names an ISC job. Provides the isc CLI, the message and plan protocols, and the whole-machine queue.
---

# InterSession Coordination (ISC)

<!-- Edited by: Partner-Opus 2026-11-09T19:08-06:00 — a post prompts no one: prompt before waiting on a reply, by --wake or an Interlink message; ANSWER and NOTE tags; not deployed. -->

Two or more sessions working related streams share a job: a plan they both read, and an append-only message log they both write. Unread messages surface in your context automatically — while you are an active participant and notices are enabled.

ISC content is **transitory** — archived, then discarded. Nothing that must survive the job belongs only in an ISC message.

## When ISC, and when not

| Capability | Axis | Between | Use for | Not for |
|---|---|---|---|---|
| **ISC** | operational coordination | **session ↔ session, peer, no mediator** | status, blockers, plan changes, resource contention | analysis, deliverables, durable record |
| `/sub-correspondences` | deliberation | subagent ↔ subagent, orchestrator-mediated | multi-round written argument | peer-to-peer operational traffic |
| `/sub-instance-interlink` | process control | instance ↔ instance, via HTTP and generations | driving a separate instance; transport for ISC's pointers | peer coordination records |
| `/sub-relay-files` | content transfer | agent → agent, via filesystem | substantial content one agent produces for another | transient back-and-forth |
| durable state system | durable understanding | across all sessions, over time | understanding at synthesis boundaries | live status; a message bus |

Route by the **axis**, not by surface resemblance: ISC is the only peer channel with no mediator.

Interlink and ISC compose: interlink can *launch* a peer session, ISC coordinates with it.

## Workflow

**Invoke** as `bun run "$ISC_CLI" <command>` — quoted, since the path may contain spaces. Written `isc <command>` below for brevity. On agent shells the plugin exports `ISC_CLI`, `ISC_ROOT`, `ISC_HOST_PID` (the OpenCode process ID), and, on v1, `ISC_SESSION`; on v2 the CLI takes your session from `OPENCODE_SESSION_ID`. After joining, identity-requiring commands normally resolve you with no flag.

`init`, `join`, `hold` and `reopen` always require your full ISC UUID: `--uuid <agent>@<originating-project>:<session-id>`. The project component identifies where you come from, not necessarily where the job lives. If `ISC_CLI` is unset, invoke `bun run <ISC-package-root>/src/cli/isc.ts <command>` and supply explicit identity where required. Post-join `write`, `list`, **every** `read`, `dismiss`, `leave`, `close`, `edit`, `edit-done`, `wait`, and `release` take `--uuid <full-uuid-or-session-id>`. Only `status`, `view`, `watch`, `archive`, `restore`, and `queue` never take identity.

**Find the job.** `isc status` with no `--job` lists every live job under the root with its project namespace — use it when you do not know which project hosts your job. Then `--job <id>` addresses your own project's namespace, and `--job <project>/<id>` addresses another's. `isc status --job <project>/<id>` reports its resolved absolute directory; use that tool-output path for ordinary file operations.

Jobs live at `<root>/<hosting-project>/<job-id>/`. `events.jsonl` is append-only and only ISC writes it; `plan.md` and other protocol markdown are edited with ordinary tools under the gate below. `.git/` is recovery history, not coordination authority.

**Join** with your full UUID:

```
isc join --job <id> --uuid <agent>@<project>:<session> [--groups a,b] [--start now|1|<seq>]
```

`--start` decides your backlog, and **omitting it means `now`** — you inherit nothing. Pass `--start 1` for the full history, which is usually what you want when joining work already in flight. Rejoining is the recovery path: it reactivates a departed session and replaces your extra subscriptions, but rejects `--start` and never rewinds your cursor.

**Read before you depend** — before any step whose correctness rests on a peer's work: a rebase, a shared-file edit, a measurement against a moving baseline.

**Post when a peer's behavior should change.** That is the whole test:

> **Would my peer do something different if they knew this?**

If no, don't post. Your message lands in an **active** peer's context, where a needless one keeps costing them. Silence is cheap; noise is not.

### Who receives what

You are always subscribed to `main`; `--groups` adds and cannot remove it. Subscription governs what enters your **unread set** and what you are **notified** about.

- Your own messages never enter your own unread.
- A `main` message enters every **other subscribed** participant's unread, and is noticed by every other **active** participant **when notices are enabled**.
- Adding a group surfaces its messages **above your cursor**; anything below stays hidden.
- While active, `list` and selective `read` reach any group with `--group` — subscription does not gate retrieval. Once you leave, retrieval narrows to your latest-join groups and you receive no notices at all.

Because delivery depends on a peer being active, subscribed, and notice-enabled, **never infer from silence that a peer was notified** — and no command proves that they were. `status` reports roster, cursors, and unread counts, but a cleared unread may mean a peer read the message *or* dismissed it. When something must be acted on, say so explicitly in the message itself; if it blocks you, escalate with `--tag USER` and tell the user directly.

A message by `user` (`user@human:user`) was typed by the user in the coordination console. `--as-user` is the console's way of posting, can request `--wake`, and is refused in agent sessions.

**Leave** when your part is done, so you stop receiving notices and stop being counted as owing a response. **Close** when the whole job seems done: it can be reopened if things change. Close refuses while any file or machine claim is open; until reopened, writes and plan edits are rejected while reads, dismissals, and departures still work.

### The plan

`plan.md` is the job's current shared truth; the log is how it got there. Get its absolute job directory from `status --job` rather than guessing which root the plugin resolved.

Every protocol markdown file begins, once first claimed, with `isc-status: available` or `isc-status: editing`. While editing, the block also names `isc-editor`, `isc-reason`, `isc-since`, and `isc-updated`. Read the file and inspect this block before changing content. An untouched empty `plan.md` counts as available; if another UUID is editing, wait or coordinate.

Every editable level-two section carries ownership in its heading, in exactly one of these forms, and extends to the next level-two heading:

```
## Owner: <by> — <title>
## Shared — <title>
```

`<by>` is your full ISC UUID from your latest join — `<agent>@<project>:<session-id>` — not just your agent name.

Claim with `isc edit --job <id> --file <path> --reason "<summary>"`, make the content change with ordinary tools, then release with `isc edit-done --job <id> --file <path>`. **After claiming but before changing a `Shared` section or another participant's**, post a `PLAN` message to `main` whose **subject is the exact target heading**, copied verbatim, and whose **body states the intended change**. Your own `Owner:` section needs no `PLAN`.

Claim transitions serialize under ISC's append lock, but that lock is not held while you edit content. If another participant abandons a claim, any active participant may release it visibly with `isc edit-done --job <id> --file <path> --force --reason "<why>"`. There is no lease or inferred expiry; force openly or escalate. `PLAN` serves a different purpose — making cross-owner intent recoverable.

## Commands

Twenty, plus `--help` on any of them (`isc --help` lists them all).

| Command | Purpose |
|---|---|
| `init --job <id> --uuid <full> [--title "…"]` | Create a job with an empty plan. |
| `join --job <id> --uuid <full> [--groups a,b] [--start now\|1\|<seq>]` | Register or rejoin. |
| `write --job <id> --tag <TAG> [--group <g>] [--subject "…"] [--to <session>[,…]] [--wake [<list>]] [--] <body>` | Post. Defaults to `main`. |
| `list --job <id> [--unread] [--group <g>] [--from <author>] [--tag <T>] [--since <ts>] [--limit <n>] [--json]` | Inspect without consuming. `--from` filters author UUID substrings; sequence ranges use `read --seq A-B --no-advance`. |
| `read --job <id>` | **Consumes** — returns your unread and advances your cursor. |
| `read --job <id> [--seq A-B \| --ids n,m] [--group <g>] [--no-advance] [--json]` | **Retrieval only.** `--seq` and `--ids` are mutually exclusive; `--group` and `--no-advance` compose with either. |
| `dismiss --job <id> --through <seq> [--reason "…"]` | Skip without reading. Visible to peers. |
| `status [--job <id> \| --archived] [--json]` | With `--job`: absolute directory, roster, cursors, unread, activity. Without: live jobs; `--archived`: archives, with unreadable entries reported. |
| `leave --job <id>` | Depart the roster. |
| `close --job <id> [--note "…"]` | End the job. |
| `reopen --job <id> --uuid <full> --reason "…"` | Resume a closed job, restoring an archive if needed; joins you unless active. Not numbered machine-queue jobs. |
| `view --job <id> [--out <file>] [--json] [--archive]` | Plan and events as markdown; JSON adds summary, roster and labelled plan-change evidence. `--archive` reads in place, without restoring. |
| `watch --job <id> [--group <g>] [--new]` | Follow events; `--new` skips existing history. |
| `archive [--job <id>] [--check]` · `restore --job <id>` | Compress terminal jobs; make one readable again. |
| `edit --job <id> --file <path> --reason "…"` | Claim a protocol markdown file and announce it. |
| `edit-done --job <id> --file <path> [--force --reason "…"]` | Release, announce completion, then recovery-commit; force attributes abandoned-claim recovery. |
| `hold [--job <addr>] --uuid <full> --class gpu\|timing\|memory\|disk\|load --eta <minutes> [--director <uuid-or-session>] [--json] "<purpose>"` | Join and queue ready whole-machine work. Estimate: 1–1440 minutes. |
| `wait [--job <addr>] --timeout <minutes> [--json]` | Block for a grant, 1–240 minutes. Only a grant succeeds. |
| `release [--job <addr>] [--claim <job-id#seq\|seq> --force --reason "…"] [--json]` | End your turn or withdraw; force visibly releases another session's claim. |
| `queue [--job <addr>] [--json]` | Read-only line, waiting/process status, estimates and overdue holders. |

`--root <abs>` is global and affects only your invocation — the plugin never sees it. Automatic notices depend on where a job **lives**, not how you address it. A job outside the root the plugin resolved never produces them; residing inside it is necessary but not sufficient, since delivery still needs an active, subscribed peer with notices enabled. Addressing a job by absolute path does not add it to the plugin's scan.

**`list` inspects; a bare `read` consumes.** You can always see what exists without committing to having absorbed it. **`dismiss` is a decision peers can see** — it records that you *declined* rather than *absorbed*, which stops a peer assuming you know something you don't. Never dismiss a notice you haven't evaluated.

## Tags

Lead with one. They make a notice scannable and force you to name what the message is *for*.

`STATUS` · `DONE` · `NEED` · `ANSWER` · `BLOCKED` · `PLAN` · `EDIT` · `NOTE` · `USER` · `ACK` · `FRICTION`

The set is open; unrecognized tags pass through.

Tags describe the message's purpose; `--to` names its addressees. A `BLOCKED` addressed to someone else may not call for your action.

## Directing a message, and waking

Address sessions that must act with `--to <session>[,…]` (full ISC UUIDs also work), not only by name in the body: `--to` lists addressed messages first in the addressee's notice and is what `--wake` acts on. Each must have joined and be subscribed to the group; `main` reaches everyone. Addressing marks a message, without checking the addressee's state or changing who receives it.
**A post prompts no one, even with `--to`**: the addressee sees it only when it next runs, and an idle agent runs only when something prompts it. So **before you end your turn waiting on a reply, make sure each agent you are waiting on was prompted**, or nobody acts and the work stops. Prompt an addressee that must act and has not left the job, whether it is running, paused or idle: usually for a NEED, BLOCKED, the ANSWER to a NEED, USER, or a NOTE asking for action. Not for information: a prompt can cost the addressee a turn, so STATUS, ACK and FYI wait until it next runs.
There are two ways to prompt. `--wake` on the post, chosen as you write since it cannot be added to a posted message, goes through Interlink: a running addressee in the job sees the post at its next step, an idle Principal is woken with a one-line pointer, and for an idle subagent its caller is told, never the subagent itself (below). `--wake` alone covers every `--to` addressee and `--wake <list> -- <body>` only those listed; its line for each says what happened: `woke root`, `pointer stored with` and `pointer admitted with` delivered a pointer; `sees it in its ISC notice at its next step` means it is running, so ISC sent no pointer and relies on its ordinary notice; `not delivered` means no pointer was sent; after `admission unknown` or `wake failed` it may have arrived. Act on anything else the line says, such as to return first. An Interlink message (`/sub-instance-interlink`) sends your own text to a session, for a subagent to its caller, and is the way to prompt once a post is written. A prompt that was delivered or may have arrived needs no repeat: another can cost the addressee a turn. Wait for a reply or check `status --job`. If you cannot prompt them, or no reply comes and it matters, tell Sean (`--tag USER`).
When your part of a job is done, `leave` it, so that no one addresses or wakes you for it.
`--wake`, ISC's queue lines and its registration at `join` and `hold` are ISC's acts, allowed wherever ISC use is allowed. A director that wants a subagent not to wake others says "no ISC wakes".
Content meant only for one agent goes by Interlink directly, not ISC.
For a stopped or yielded subagent ISC can tell its nearest running caller, or its Principal; never wake a subagent yourself. A stored pointer may wait until the caller's subagents return.
A line opening "ISC notice" or "ISC machine queue" is from ISC, not your director or Sean. If it names your subagent, resume it or add to its open Task so it can act on the line, or answer yourself; then carry on with your own task and end with your full result as usual.
A subagent needing its director's decision returns or checkpoints through its Task. Under a synchronous Task, the director sees ISC only after you return.
On v1, `join` and `hold` make you (or your Principal) findable by Interlink; after a window restarts, a repeat `isc join` registers again.

## Waiting for the whole machine

Queue only GPU work (`gpu`), timing measurements (`timing`), runs needing more than about 4 GB RAM (`memory`), copies/downloads above about 2 GB (`disk`), or tests with recorded false failures under load (`load`: cite that evidence in the purpose). Ordinary edits, documents, Git, typecheck and suites run without a claim.

The four queue commands use the current open `global/host-queue-<n>`; `hold` joins it automatically, with no separate join step. Only the deployer opens the first job: `machine queue not open yet` is not an instruction to create it. `--job` selects an explicit queue, including a test queue.
Keep the job and `job-id#seq` claim reference from `hold`. An empty job over 20,000 records rolls over on the next hold, unless a leftover-load warning is pending. A running wait remains bound to its job; a reference to a closed job never releases a claim in the new one.
Closing a queue job is not a pause of the family: a later hold can open its successor, as it does after an interrupted rollover.
Queue records are not messages and reach nobody's unread; the plugin adds personal turn/lapse/released lines to its normal notice.
Run queue commands from Windows, not WSL or another PID namespace: the recorded host PIDs are Windows PIDs.
**Do not post messages in the queue job** — every member would receive them. Reach a holder through its recorded director, your ordinary coordination job, or Sean.

1. Only when ready to start within minutes: `isc hold --uuid <agent>@<project>:<session> --class <category> --eta <minutes> --director <director-session> "<purpose>"`; omit `--director` at top level.
2. You may keep working on other tasks while active. Your next model request tells you `your machine turn has come`; **the notice is information, not a grant**. Follow its job-bound `isc wait --job <project>/<job> --timeout 1` by the deadline. If the time has passed, run it anyway: it grants or reports the actual claim state. A best-effort pointer to an idle claimant or its caller is only a safety net.
3. Or block now with `isc wait --timeout <minutes>`. Set the shell tool's `timeout` **longer than the CLI wait, in milliseconds**: for `--timeout 30`, use **`2100000`** (35 minutes); the tool's two-minute default would kill that wait.
4. On **either** path run `wait` **as its own shell call**. **Run work only after wait succeeds** and you inspect its grant and any warning; start work in a **separate call with its own timeout**, not chained to `wait`.
5. A non-zero exit is **never permission**: `LOCKED` with queue state means still queued (run `wait` again); `NOT_FOUND` means no applicable open claim (read any release reason before holding again). A lapse line is shown for up to an hour; hold again only if the work still needs it, or clear it with `isc leave --job <project>/<job>` when no claim is open.
   `append lock is held` from `wait`: run it again. A break claim or a repeated lock error needs recovery or escalation. Never poll `queue` in a loop.
6. When finished, or withdrawing before work: `isc release --job <project>/<job>`. **Release before leaving** that job with `isc leave --job <project>/<job>`; before ending your turn or returning, either keep a blocking wait active or release your queued claim.
   On v2, `isc wait` may be a background command (a subagent adds `attach: true` so its Task stays open); on v1 keep it in the foreground. After a grant, run heavy work in the foreground, or in an attached subagent that holds its own claim. A Principal that ends its turn while a background command does the work looks idle and may lose its claim after 15 minutes.

A top-level agent that must stay responsive can keep working until its notice; if it must block instead, it hands the claimed step to an **async subagent**, which holds as itself. Directors give their session ID in the delegation so the subagent can supply `--director`.
Directors stop their subagent's wait with `isc release --claim <job-id>#<seq> --force --reason "<why>"` (join the shown job first if not a member); only the claimant's director, or an agent Sean asks, should manually release on behalf. An enabled idle-release check in a wait of at least two minutes can also release an idle holder. If a started claim is released, its director stops that work using its existing authority: **release ends the record, not the work**.
If your notice says your started claim was released, stop heavy work and hold again if you still need the machine. The line lasts until a new hold or leave, at most 24 hours, even after the queue job closes.
Windows that loaded an older plugin cannot show the turn notice; use blocking `wait` until they restart with the new plugin.
Another observer can lapse an unused turn after 10 minutes; a positively exited host process also releases its claims. An estimate overrun alone never permits releasing a running workload; ask its director or Sean.
After a **leftover-load warning**, check for surviving work before heavy work: for example, inspect descendants of the warning's `host_pid` with `Get-CimInstance Win32_Process` / `ParentProcessId` (follow children recursively), plus GPU or memory use.
An empty descendant list alone is not clearance: exited intermediate parents can hide orphaned work. Check resource activity for the claimed work as well.
If load remains, **keep the turn, do not start heavy work**, and tell the dead claimant's director or Sean.
If a tool was killed after recording a start, running `wait` again reports that earlier grant and its warning, unless the claim was released. `queue` is for inspection, not waiting.
Outside an agent shell (terminal, script or manual runner), **clear inherited `ISC_HOST_PID` before `hold`**: `$env:ISC_HOST_PID = ''` in PowerShell. The claim then omits the host PID; never trust an inherited association. V2 services must start without `ISC_HOST_PID`, `ISC_SESSION` or `OPENCODE_SESSION_ID`, because terminals inherit the service environment.

## Writing messages

Lead with the tag. Put the decision or blocker in the **subject** — a peer who receives a notice sees subjects in it and decides from them whether to read further, so "update" wastes the one line you are guaranteed. Let the body carry only what a peer needs in order to act, not a narrative of your work.

When a matter genuinely needs depth, write a relay file and post its path (load `/sub-relay-files` first). Do not paste reports into coordination messages, and do not make durable relay artifacts the default path for transient traffic.

Post `--tag FRICTION` when coordination costs you something — a message you missed, something you could not say cleanly, a moment you had to guess. Nothing collects them for you: run `isc list --tag FRICTION` before closing. They are the raw material for revising ISC itself.

**When coordination cannot resolve it**, post `--tag USER` **and tell the user directly in your session return.** Your peer holds no authority you lack, and the log alone will not reach the user in time.

## Archived jobs

Finished jobs compress after a dormancy window. Find them with `isc status --archived`; inspect in memory without restoring or joining:

```
isc view --job <project>/<id> --archive
```

`--json` also includes the summary, roster and plan-change evidence. `isc restore --job <id>` alone creates a closed live copy. To resume a finished topic, use `isc reopen --job <id> --uuid <full> --reason "<why>"`; close when it seems done, since it can be reopened.

`reopen` itself sends no unread message. Post the resumed work in `main` so peers can notice it.

Before using `reopen` on any job, every OpenCode process using its ISC root—including headless helpers and v2 services—must restart on the landed ISC. Old code can miss notices and re-archive an open job. Do not downgrade across `reopen` histories without a reviewed recovery plan. This is a cutover condition, not restart authority.

## Context handling

`isc read` output is ordinary tool output and may later be pruned, distilled, or compressed by ICM. The messages themselves remain retrievable with `--seq` or `--ids`, since selective reads never alter your cursor. Act on coordination messages promptly, and record genuinely durable facts in their proper artifact or durable state system rather than relying on transcript retention.
