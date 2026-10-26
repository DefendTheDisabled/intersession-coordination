---
name: sub-intersession-coordination
description: Peer coordination between parallel sessions through a shared plan and a notified message log. Load when two or more sessions work related streams that can affect each other — parallel implementation, shared worktrees, contended host resources — or when a launch prompt names an ISC job. Provides the isc CLI, the message and plan protocols, and the resource-contention handshake.
---

# InterSession Coordination (ISC)

Two or more sessions working related streams share a job: a plan they both read, and an append-only message log they both write. Unread messages surface in your context automatically — while you are an active participant and notices are enabled.

ISC content is **transitory** — archived, then discarded. Nothing that must survive the job belongs only in an ISC message.

## When ISC, and when not

| Capability | Axis | Between | Use for | Not for |
|---|---|---|---|---|
| **ISC** | operational coordination | **session ↔ session, peer, no mediator** | status, blockers, plan changes, resource contention | analysis, deliverables, durable record |
| `/sub-correspondences` | deliberation | subagent ↔ subagent, orchestrator-mediated | multi-round written argument | peer-to-peer operational traffic |
| `/sub-instance-interlink` | process control | instance ↔ instance, via HTTP and generations | driving a separate instance | message exchange between sessions |
| `/sub-relay-files` | content transfer | agent → agent, via filesystem | substantial content one agent produces for another | transient back-and-forth |
| durable state system | durable understanding | across all sessions, over time | understanding at synthesis boundaries | live status; a message bus |

Route by the **axis**, not by surface resemblance: ISC is the only peer channel with no mediator.

Interlink and ISC compose: interlink can *launch* a peer session, ISC coordinates with it.

## Workflow

**Invoke** as `bun run "$ISC_CLI" <command>` — quoted, since the path may contain spaces. Written `isc <command>` below for brevity. The plugin exports `ISC_CLI`, `ISC_ROOT`, and `ISC_SESSION` on the agent-shell path; on OpenCode v2 it exports `ISC_CLI` and `ISC_ROOT`, and the CLI takes your session from `OPENCODE_SESSION_ID`. After joining, identity-requiring commands normally resolve you with no flag.

`init` and `join` always require your full ISC UUID: `--uuid <agent>@<originating-project>:<session-id>`. The project component identifies where you come from, not necessarily where the job lives. If `ISC_CLI` is unset, invoke `bun run <ISC-package-root>/src/cli/isc.ts <command>` and supply explicit identity where required. Post-join `write`, `list`, **every** `read`, `dismiss`, `leave`, `close`, `edit`, and `edit-done` take `--uuid <full-uuid-or-session-id>`. Only `status`, `view`, `watch`, `archive`, and `restore` never take identity.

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

**Leave** when your part is done, so you stop receiving notices and stop being counted as owing a response. **Close** only when the whole job is done. Close refuses while any file is claimed; after close, writes and plan edits are rejected while reads, dismissals, and departures still work.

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

Fifteen, plus `--help` on any of them (`isc --help` lists them all).

| Command | Purpose |
|---|---|
| `init --job <id> --uuid <full> [--title "…"]` | Create a job with an empty plan. |
| `join --job <id> --uuid <full> [--groups a,b] [--start now\|1\|<seq>]` | Register or rejoin. |
| `write --job <id> --tag <TAG> [--group <g>] [--subject "…"] <body>` | Post. Defaults to `main`. |
| `list --job <id> [--unread] [--group <g>] [--from <s>] [--tag <T>] [--since <ts>] [--limit <n>] [--json]` | See what exists. **Never advances your cursor.** |
| `read --job <id>` | **Consumes** — returns your unread and advances your cursor. |
| `read --job <id> [--seq A-B \| --ids n,m] [--group <g>] [--no-advance] [--json]` | **Retrieval only.** `--seq` and `--ids` are mutually exclusive; `--group` and `--no-advance` compose with either. |
| `dismiss --job <id> --through <seq> [--reason "…"]` | Skip without reading. Visible to peers. |
| `status [--job <id>] [--json]` | With `--job`: absolute directory, roster, cursors, unread, activity. Without: every job under the root. |
| `leave --job <id>` | Depart the roster. |
| `close --job <id> [--note "…"]` | End the job. |
| `view --job <id> [--out <file>]` | Render plan and messages as markdown. |
| `watch --job <id> [--group <g>]` | Follow new messages in the invoking terminal. |
| `archive [--job <id>] [--check]` · `restore --job <id>` | Compress terminal jobs; make one readable again. |
| `edit --job <id> --file <path> --reason "…"` | Claim a protocol markdown file and announce it. |
| `edit-done --job <id> --file <path> [--force --reason "…"]` | Release, announce completion, then recovery-commit; force attributes abandoned-claim recovery. |

`--root <abs>` is global and affects only your invocation — the plugin never sees it. Automatic notices depend on where a job **lives**, not how you address it. A job outside the root the plugin resolved never produces them; residing inside it is necessary but not sufficient, since delivery still needs an active, subscribed peer with notices enabled. Addressing a job by absolute path does not add it to the plugin's scan.

**`list` inspects; a bare `read` consumes.** You can always see what exists without committing to having absorbed it. **`dismiss` is a decision peers can see** — it records that you *declined* rather than *absorbed*, which stops a peer assuming you know something you don't. Never dismiss a notice you haven't evaluated.

## Tags

Lead with one. They make a notice scannable and force you to name what the message is *for*.

`STATUS` · `DONE` · `NEED` · `BLOCKED` · `PLAN` · `EDIT` · `HOLD` · `RELEASE` · `USER` · `ACK` · `FRICTION`

The set is open; unrecognized tags pass through.

**Tags address no one.** Messages have no addressee field — a `BLOCKED` you see may concern someone else entirely. Judge from content before acting or interrupting.

## Contending for the host

You share one machine — heavy tests, large downloads, and GPU work collide.

1. Claim it: `isc write --job <id> --tag HOLD --group main --subject "<resource-key>" "Expected duration: <duration>"`
2. Once your claim has a sequence number, run `isc list --job <id> --group main`. A bare `read` is **not** the recheck — a peer may have been mid-turn when your claim landed.
3. For that exact, case-sensitive key, find any earlier `HOLD` not followed by a matching `RELEASE` **from the same session that posted it**. If a *competing* unresolved hold has a **lower sequence**, yield and wait for its `RELEASE`.
4. Otherwise proceed. When done: `isc write --job <id> --tag RELEASE --group main --subject "<resource-key>" "Released."`

The subject is the **bare resource key and nothing else**, byte-identical across a hold and its release — it is the token peers match on. Duration and detail belong in the body.

Two simultaneous claimants converge on the lower sequence, which the append lock assigns. There is no lease, timer, or blocking wait. **If a holder disappears without releasing, escalate to the user** — do not infer expiry.

## Writing messages

Lead with the tag. Put the decision or blocker in the **subject** — a peer who receives a notice sees subjects in it and decides from them whether to read further, so "update" wastes the one line you are guaranteed. Let the body carry only what a peer needs in order to act, not a narrative of your work.

When a matter genuinely needs depth, write a relay file and post its path (load `/sub-relay-files` first). Do not paste reports into coordination messages, and do not make durable relay artifacts the default path for transient traffic.

Post `--tag FRICTION` when coordination costs you something — a message you missed, something you could not say cleanly, a moment you had to guess. Nothing collects them for you: run `isc list --tag FRICTION` before closing. They are the raw material for revising ISC itself.

**When coordination cannot resolve it**, post `--tag USER` **and tell the user directly in your session return.** Your peer holds no authority you lack, and the log alone will not reach the user in time.

## Archived jobs

Finished jobs compress after a dormancy window. `isc restore --job <id>` makes one readable; it does not reopen it, since writes to closed jobs are rejected. To resume a finished topic, open a new job. Agent tools cannot search inside `.tar.gz`; to inspect without extracting:

```
tar -xzOf $ISC_ROOT/<project>/_archive/<job-id>.tar.gz | grep <pattern>
```

## Context handling

`isc read` output is ordinary tool output and may later be pruned, distilled, or compressed by ICM. The messages themselves remain retrievable with `--seq` or `--ids`, since selective reads never alter your cursor. Act on coordination messages promptly, and record genuinely durable facts in their proper artifact or durable state system rather than relying on transcript retention.
