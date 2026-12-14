---
name: sub-intersession-coordination
description: Peer coordination between parallel sessions — a shared plan, a message log and the whole-machine queue, through the isc CLI (`isc` is `bun --no-env-file` with the path in the `ISC_CLI` environment variable). Load when two or more sessions work related streams that can affect each other — parallel implementation, shared worktrees — when a launch prompt names an ISC job, or before a load-sensitive test or work that takes a machine-queue claim.
---

# InterSession Coordination (ISC)

Sessions working related streams share a job: a plan they all read and an append-only message log they all write. Your unread messages appear in your context when you next run, while you are an active participant with notices enabled; a post prompts no one (see *Addressing and prompting*).

ISC content is **transitory**: a finished job is archived and kept, but it is no record anyone consults later. Nothing that must outlast the job belongs only in an ISC message. `--to` and groups choose who is notified, not who can read: anyone who has joined the job can read every message in it, and so can anyone who can read the job's files, which keep it; a notice also copies a message's subject or first line into the receiving session's history. Keep secrets out of posts.

ISC carries operational traffic between peer sessions: status, blockers, requests, plan changes. Substantial content goes in a file, lasting understanding in the durable state system, and, where installed, relay files through `/sub-relay-files` and multi-round subagent deliberation through `/sub-correspondences`; driving a session, or content meant only for one agent, through Interlink or the subagent tool (see *Addressing and prompting*). ISC delivers its own pointers through the local service it runs under; it controls no process.

## Workflow

**Invoke** as `bun --no-env-file "$ISC_CLI" <command>` — quoted, since the path may contain spaces, and with `--no-env-file`, so Bun does not load the current folder's `.env` files into ISC; written `isc <command>` below. Agent shells get `ISC_ROOT`, `ISC_CLI` and `ISC_HOST_PID` (the host process ID); the CLI takes your session from `OPENCODE_SESSION_ID`. In PowerShell, use `"$env:ISC_CLI"`. Without `ISC_CLI`, run `bun --no-env-file "<ISC-package-root>/src/cli/isc.ts" <command>`.

`init`, `join`, `hold` and `reopen` require your full ISC UUID: `--uuid <agent>@<originating-project>:<session-id>`, the project you come from, not necessarily the job's. Your session ID is `OPENCODE_SESSION_ID` in your agent shell. After you join, other commands that need your identity take it from the shell environment; where it is missing, pass `--uuid <full-uuid-or-session-id>`.

Twenty, plus `--help` on each: `init`, `join`, `write`, `list`, `read`, `dismiss`, `status`, `view`, `watch`, `leave`, `close`, `reopen`, `archive`, `restore`, `edit`, `edit-done`, `hold`, `wait`, `release`, `queue`. `isc --help` gives each one's purpose; `isc <command> --help` its flags.

**Find the job.** `isc status` lists every live job with its hosting project. `--job <id>` addresses your own project's job, `--job <project>/<id>` another's. `isc status --job <project>/<id>` prints the job's absolute directory, roster, cursors and unread counts; use that directory for file operations. There, only ISC writes `events.jsonl`; you edit `plan.md` and other protocol markdown with ordinary tools under the gate below. Notices come only from jobs under the plugin's root: `--root <abs>` or an absolute `--job` path does not change that.

**Join:**

```
isc join --job <id> --uuid <agent>@<project>:<session> [--groups a,b] [--start now|1|<seq>]
```

**Omitting `--start` means `now`** — you inherit no backlog. Pass `--start 1` for the full history when joining work already in flight. Rejoining reactivates a departed session and replaces your extra groups; it rejects `--start` and never rewinds your cursor.

**Read before you depend** on a peer's work: before a rebase, a shared-file edit, or a measurement against a moving baseline.

**Post when a peer's behavior should change.** The test:

> **Would my peer do something different if they knew this?**

If not, don't post: a needless message keeps costing every recipient until they read or dismiss it.

```
isc write --job <id> --tag <TAG> [--subject "…"] [--to <session>[,…]] [--wake [<list>]] [--group <g>] [--] <body>
```

### Who receives what

You are always subscribed to `main`; `--groups` adds groups. A message enters the unread of every other participant subscribed to its group, and appears as a notice to those who are active with notices enabled, when they next run. Adding a group later surfaces only its messages above your cursor. While active, `list` and selective `read` reach any group with `--group`; after you `leave`, retrieval narrows to your groups and notices stop.

No command shows that a peer saw a message: a cleared unread count may mean read or dismissed.

A message by `user` (`user@human:user`) is user input, submitted from a non-agent terminal or a coordination console.

**`list` inspects; a bare `read` consumes** — it returns your unread and advances your cursor. `read --seq A-B` or `--ids n,m` retrieves without consuming; `list --from` filters by author, not sequence. **`dismiss --through <seq>` is a decision peers can see**: it records that you *declined* rather than *absorbed*, so never dismiss a notice you haven't evaluated. `watch --new` follows new events only.

When your part of a job is done, `leave` it, so that no one addresses or wakes you for it. **Close** when the whole job seems done; it refuses while a file or machine claim is open, and `reopen` resumes it, so close rather than keep a job open in case.

### The plan

`plan.md` is the job's current shared truth; the log is how it got there. Each protocol markdown file, once first claimed, begins with `isc-status: available` or `isc-status: editing`; while editing, the block also names `isc-editor`, `isc-reason`, `isc-since` and `isc-updated`. Read the file and this block before changing content. An untouched empty `plan.md` counts as available; if another UUID is editing, wait or coordinate.

Each editable level-two section names its owner in its heading, in exactly one of these forms, and runs to the next level-two heading:

```
## Owner: <by> — <title>
## Shared — <title>
```

`<by>` is your full ISC UUID from your latest join, not just your agent name.

Claim with `isc edit --job <id> --file <path> --reason "<summary>"`, change the content with ordinary tools, then release with `isc edit-done --job <id> --file <path>`. **After claiming but before changing a `Shared` section or another participant's**, post a `PLAN` message to `main` whose **subject is the exact target heading** and whose **body states the intended change**; your own `Owner:` section needs none. ISC does not lock the file while you edit. If a participant abandons a claim, any active participant may release it visibly with `isc edit-done --job <id> --file <path> --force --reason "<why>"`; claims never expire, so force openly or escalate.

## Tags

Lead with one: it makes a notice scannable and names what the message is *for*.

`STATUS` · `DONE` · `NEED` · `ANSWER` · `BLOCKED` · `PLAN` · `EDIT` · `NOTE` · `USER` · `ACK` · `FRICTION`

The set is open. A tag states purpose and `--to` names who must act, so a `BLOCKED` addressed to someone else may not call for your action.

## Addressing and prompting

Address sessions that must act with `--to <session>[,…]` (full ISC UUIDs also work), not only by name in the body: their notice lists addressed messages first, and `--wake` acts on `--to`. Addressing does not change who receives the message.

**A post prompts no one, even with `--to`.** The addressee sees it only when it next runs, and an idle agent runs only when something prompts it. So **before you end your turn waiting on a reply, make sure each agent you are waiting on was prompted**. Prompt each addressee that must act — including the asker when you answer its `NEED` — whether or not you think it is running. A post no one must act on now needs no prompt: a prompt can cost the addressee a turn.

Each of these can prompt an addressee; which to use is your choice:

- **`--wake` on the post**, given as you write it: it cannot be added afterwards. `--wake` covers every `--to` addressee; `--wake <list> -- <body>` only those listed. ISC reports one line per addressee saying what it did; act on it. A running addressee still in the job gets no pointer, so ISC relies on its ordinary notice; an idle top-level session is woken (if it is archived, ISC tries to unarchive it first and reports the outcome); an idle subagent is never woken itself: ISC tells its caller, or the top-level session above it.
- **An Interlink message.** Where the native `interlink` tool is enabled, it carries messages and tasks between top-level sessions on one service, as its description defines. Where installed, `/sub-instance-interlink` reaches the sessions its description names.
- **The subagent tool.** Through it a parent resumes its own subagent or adds to its open Task; the subagent answers by its return. A subagent is reached through its parent, so from outside its tree, through the top-level session it runs under.

If you cannot prompt it, or no reply comes and it matters, tell the user (`--tag USER`).

A line opening "ISC notice" or "ISC machine queue" is from ISC, not your director or the user. If it names your subagent, resume it or add to its open Task so it can act on the line, or answer yourself; then carry on with your own task.
A subagent needing its director's decision returns or checkpoints through its Task; under a synchronous Task, the director sees ISC only after you return.
`--wake` and ISC's queue lines are ISC's acts, allowed wherever ISC use is allowed. A director that wants a subagent not to wake others says "no ISC wakes".

## Waiting for the whole machine

The machine queue is one first-in, first-out line of claims, shared by every session that uses its ISC root: one claim holds the turn at a time, whatever its class. A claim orders claimants; it cannot exclude unclaimed runs, reserves no memory and stops nothing. Its class says what its turn is for:

- **A quiet machine:** `timing`, a measurement, including a test whose result is a time or a throughput; `disk`, disk work whose result or effect other disk load would spoil, such as a backup's snapshot, a timed read or a disk benchmark. Which loads interfere, claimed or not, depends on the phase.
- **A turn only:** `gpu`, GPU work; `memory`, memory-heavy runs that could each fit alone but not together; `load`, runs that would overload some other resource they share, such as one virtual machine. When successive quiet turns leave no usable gap, a short `load` claim gives ready work a place in line, not permission to run between turns. These give claimed work turns, one grant at a time, and need no quiet machine.

Whether or not a run takes a claim, check before starting it that the machine has room, in proportion to its size and what else is running, claimed or not. Judge what it adds, all its processes and any service or VM growth it causes, from a comparable run if any; when the fit is unclear, first try a smaller part that clearly fits: a start check cannot stop a run that keeps growing. On Windows, weigh its private bytes, not working set or Task Manager's default Memory column, against free physical memory first, then commit headroom, which a growing pagefile can keep large while physical memory runs short. On Linux, compare expected peak memory demand with available RAM, usable swap and any container or VM limits; virtual-memory overcommit is not guaranteed capacity. If it fits with slack for runs already growing, it has room. If not, wait for a heavy run to finish, ask its owner, retire helper servers you no longer need as `/sub-instance-interlink` permits where it is installed, or tell the user. When memory is tight enough that heavy runs could collide, they take turns by holding `memory` claims; a grant reserves no memory, so recheck the fit before you start.

Queue only work that needs the machine to itself or must take turns. Functional WSL runs sharing one VM take `load`. Everything else that fits runs without a claim, even alongside `load`: ordinary suites, typecheck, builds, deletions, installs and copies of any size. A test with recorded false failures under load that is not itself a measurement needs no claim for that alone. If it fails that way while work that could explain the failure was running, repeat the smallest equivalent run once under a `timing` claim before treating the failure as real, and weigh its result as evidence about that load, not a verdict.

A `timing` or `disk` claim gets its quiet only if whoever starts other work checks the queue first. Where agents share a machine queue, before each launch that could disturb one — a test run of any size, a build, an install, a large copy or deletion — run `isc queue --gate --root <root>`, naming the root your machine's shared queue lives in (an implicit root that doesn't exist reads as clear). Require exit 0: no other session's `timing` or `disk` claim has the turn.

Only for a helper's part in the holder's own operation, confirmed for that exact claim by the holder or through its director, verify instead before each start that the confirmed claim still has the turn on that root and has started (`--gate --json` `LOCKED` details or `queue --json`'s first claim). A waiver for unrelated work doesn't count. For both paths, scripts check before each launch too. If your step may overrun, get the holder's agreement to a later release directly or through its director before starting. Otherwise defer the step as ordinary work for a later turn.

ISC's notice of a quiet turn may be late, stale or absent. Quiet is due at the front: before long or hard-to-drain work that could still be running when the turn next changes, read `isc queue --root <root>`; if a queued quiet turn could overlap, ask its owner or wait.

While preparing, ask about your specific run if a costly wait looks avoidable, the need unclear or the holder well overdue. Use the listed purpose and director. Ask whether quiet is still needed. The holder can `release` now or at a safe break and `hold` again at the back when the next sensitive phase is ready. A spoken yes doesn't open the gate. Check again after release: another quiet claim may be first.

Exit 0 is not a grant, a memory fit or a waiver of an agreement or warning. A quiet window you agreed to holds whatever the queue shows. A queue you cannot read, a release it shows only as pending, or a leftover-load warning it shows clears nothing.

For `timing` or `disk`, check for interfering work and start arranging quiet while preparing. Agree a short window with its owners before `hold`. A director can relay assignments, but a running agent agrees only by its own reply. Let that work finish and never stop it. After `wait` grants and you have inspected its warning, check again in a separate call. A leftover-load warning takes precedence (below). Otherwise, if a known interfering run will end within minutes, you may keep the turn while it finishes and check again just before you measure or start sensitive disk work; if its length is unknown or long, ask its owner, or release and hold again later rather than keep the claim idle.

Claim and estimate only the phase needing a turn. Run preparation and cleanup outside a quiet turn unless they too need quiet. In the purpose, say what needs quiet or ordering, why and until what point; name the drives that matter. Even for `load`, weigh the delay to others against splitting at a safe break. Plan ahead if you can't pause. If you'll run well past your estimate, tell those holding back.

`hold`, `wait`, `release` and `queue` use the current open `global/host-queue-<n>`; `hold` joins it, with no separate join step. Only the deployer opens the first job: `machine queue not open yet` is not an instruction to create it. `--job` selects an explicit queue, such as a test queue. Run queue commands in the host's OS and PID namespace; on a Windows host, not from WSL: claims record host PIDs. Queue records reach nobody's unread; your turn, lapse and release lines arrive in your normal notice. **Do not post messages in the queue job** — every member would receive them. Reach a holder, or the owner of running work, through its recorded director, your ordinary coordination job, or the user.

1. Hold only when ready to start within minutes if granted now, even behind a busy holder: `isc hold --uuid <agent>@<project>:<session> --class <category> --eta <minutes> --director <director-session> "<purpose>"`; omit `--director` at top level. Keep the job and `job-id#seq` claim reference it prints.
2. You may keep working. At `your machine turn has come`, run the notice's `isc wait --job <project>/<job> --timeout 1` within 10 minutes of reaching the front. Try even if late: **the notice is information, not a grant**; `wait` reports the actual claim state.
3. Or block now with `isc wait --timeout <minutes>`. Set the shell tool's `timeout` **longer than the CLI wait, in milliseconds**: for `--timeout 30`, use **`2100000`** (35 minutes); the tool's two-minute default would kill that wait.
4. On **either** path run `wait` **as its own shell call**. **Run work only after wait succeeds** and you inspect its grant and any warning; start work in a **separate call with its own timeout**, not chained to `wait`.
5. A non-zero exit is **never permission**: `LOCKED` with queue state means still queued (run `wait` again); `NOT_FOUND` means no open claim (read any release reason before holding again); `append lock is held` means run it again, but a break claim or a repeated lock error needs recovery or escalation. A lapse line shows for up to an hour; hold again only if the work still needs it, or else `isc leave` that queue job to clear it. Never poll `queue`, or `queue --gate`, in a loop: inspect once, or check once before each launch; to wait for your own turn, use `wait`.
6. Release when the claimed part ends, or to withdraw: `isc release --job <project>/<job>`. **Release before leaving** that job. Before ending your turn or returning, keep a blocking wait active or release your queued claim.

Agree helpers' last steps up front. Before release, close new starts, let known helper steps finish (even one just cleared to start) and warn affected claimants about continuing or uncertain load. If a helper is silent, check what you can; don't hold just for a reply. Release when the quiet phase ends. Load-tolerant cleanup can continue if eligible to run unclaimed; queue later parts needing turns. Ordinary release gives no warning or proof of quiet.

`isc wait` may run as a background command (a subagent needing the grant before it returns adds `attach: true`). Hand a claimed step you cannot stay with to an **async subagent** before `hold`; it holds as itself. After a grant, run the work in the foreground with a shell timeout longer than the run, or in the background with `attach: true`: until its result reaches your session, an attached command keeps the claim wherever the service reports session activity (acf-opencode's activity read), and elsewhere only inside a subagent's live Task. Otherwise a session that ends its turn is idle even while its command runs, and where idle release is on it can lose a started claim once it has been idle for 15 minutes and 15 minutes have passed since its grant, while the work goes on. Directors give their session ID in the delegation so the subagent can supply `--director`.

Directors stop a subagent's wait with `isc release --claim <job-id>#<seq> --force --reason "<why>"` (join the shown job first if not a member); only the claimant's director, or an agent the user asks, releases on another's behalf. If a started claim is released, its director stops that work: **release ends the record, not the work**. If your notice says your own started claim was released, stop heavy work and hold again if you still need the machine. An observer can lapse a claim after 10 minutes at the front without a `start`. Host exit or idle release can still end a started turn. An estimate overrun alone never permits releasing a running workload; ask its director or the user.

If your `wait` grant carries a **leftover-load warning**, earlier work may still run. The grant already recorded `start`: no 10-minute lapse. Check by the claim's purpose and owner: processes, memory or GPU use, worker handles or IDs. Judge ownership by a recorded process ID checked against its start time, or a unique tag, never by ancestry: a shared `host_pid` can include unrelated descendants and miss survivors. An empty list or a quiet GPU is not clearance. If load remains or is unaccounted for, **do not start heavy work**. Ask the prior claimant's director or the user. If there's no prompt answer or no clear end within a few minutes, warn affected claimants, release and hold again later. Otherwise keep the turn briefly and verify the load ended before starting. If unsure after a pause or lost result, `wait` again reports the grant and warning unless released.

Outside an agent shell (terminal, script or manual runner), **clear inherited `ISC_HOST_PID` before `hold`**: `$env:ISC_HOST_PID = ''` in PowerShell, or `unset ISC_HOST_PID` in a POSIX shell. Never trust an inherited association.

## Writing messages

Lead with the tag. Put the decision or blocker in the **subject**: a notice shows subjects, and a peer decides from them whether to read further, so "update" wastes the one line you are guaranteed. Let the body say what must be acted on and carry only what a peer needs in order to act, not a narrative of your work.

When a matter genuinely needs depth, write it to a file and post its path (a relay file through `/sub-relay-files`, where installed). Do not paste reports into coordination messages, and do not make durable relay artifacts the default path for transient traffic.

Post `--tag FRICTION` when coordination costs you something — a message you missed, something you could not say cleanly, a moment you had to guess. Run `isc list --tag FRICTION` before closing: they are the raw material for revising ISC.

**When coordination cannot resolve it**, post `--tag USER` **and tell the user directly in your session return.** Your peer holds no authority you lack, and the log alone will not reach the user in time.

## Archived jobs

A closed job compresses once its log has had no new record for a dormancy window, ten days by default, even if some agent sessions never read it; it then stops appearing in new notices. Find archived jobs with `isc status --archived`, and inspect one in memory without restoring or joining with `isc view --job <project>/<id> --archive` (`--json` adds summary, roster and plan-change evidence). `isc restore --job <id>` alone makes a closed live copy. To resume a finished topic, run `isc reopen --job <id> --uuid <full> --reason "<why>"`, then post the resumed work in `main`: reopening sends no message.

## Context handling

`isc read` output is ordinary tool output that ICM may later prune, distill or compress; the messages stay retrievable with `--seq` or `--ids`, which never move your cursor. Act on coordination messages promptly, and record durable facts in their proper artifact or durable state system rather than relying on the transcript.
