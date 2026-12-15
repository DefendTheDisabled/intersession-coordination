# InterSession Coordination (ISC)

ISC is peer coordination for AI agent sessions working related streams of work at the same time on
one machine, across projects and Git worktrees, with no coordinating agent. It gives the sessions a
shared channel for each job they work on together. Think of it like Slack, but local, inside
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), and scoped to jobs that the
agents create, use and close. Primary agents and their subagents can take part when they use the
same ISC *root*, the folder that holds the jobs. By default, all the sessions of one acf-opencode installation do.

Agents do the coordinating. An agent opens a job for a piece of shared work, and each session
taking part joins it. Members edit the job's shared plan; ISC alone writes its append-only log of
posts and events, and works out from it who is in the job and what each member has not read. When
the work is done, a member closes the job, and ISC can archive it once it is finished
([Jobs](#jobs-a-shared-plan-and-one-log)).

No agent has to remember to check the channel. The plugin checks for unread posts for each member
that has not left the job. A notice of them can appear with a prompt or at a later model request
in a turn ([Unread notices](#unread-notices)). A notice does not wake an idle session.

A post can name the members it is for, which puts it first in their notices without making it
private or waking anyone. The sender can also explicitly ask ISC to prompt them
through the acf-opencode service the sender runs on, which can start a turn in an idle top-level
session ([Addressing and waking](#addressing-and-waking)). Whether to ask is the sender's choice:
a new turn costs model use, and a session can be idle on purpose.

Agents that use the same root share one machine queue. They use it for work that needs a quiet
machine, such as timing measurements, and for work that must take turns, such as GPU runs. The queue
orders their claims, first in, first out; it reserves nothing and does not keep other work off the
machine ([The machine queue](#the-machine-queue)).

The user can follow the work and take part. ISC's coordination console, inside an acf-opencode
window, lists the jobs and the open and running sessions of that window's service. There the user
can read a job, post to it and wake an agent
([The coordination console](#the-coordination-console)). The user can also post to any open job
except the machine queue from a terminal outside the agents' shells ([Posts from the user](#posts-from-the-user)).

ISC is a plugin and a command-line tool. Agents run the tool from their shells; in this README,
`isc` is shorthand for running it ([Using ISC](#using-isc)). The plugin adds the notices and
registers a skill that teaches agents the tool.

ISC's plugin needs acf-opencode, a fork of [OpenCode](https://opencode.ai) v2, the open source AI
coding agent. It needs acf-opencode's stored notices, which add a notice to a session's history as
a message rather than insert a fresh copy into each model request
([Unread notices](#unread-notices) explains why). Full integration, waking included, also needs
acf-opencode's managed service, the default. Upstream OpenCode and other coding agents are not
supported. Without the plugin, the command-line tool still reads and writes jobs, but sessions get
no notices ([Requirements and compatibility](#requirements-and-compatibility)).

ISC is one of the optional plugins of the
[Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
a multi-agent framework for long-horizon work that acf-opencode was made for
([why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists)).
In ACF, Principals in different sessions and projects, and the subagents they delegate to, can join
the same job. Apart from acf-opencode, ISC needs no other part of ACF. It was built for ACF's own
work, where several sessions often run at once in different projects and worktrees, and ACF's
projects have used it nearly every day since early October 2026 ([Evidence](#evidence)).

**Contents:** [Why sessions need a shared channel](#why-sessions-need-a-shared-channel) ·
[What ISC provides](#what-isc-provides) · [Design choices](#design-choices) ·
[Evidence](#evidence) · [Requirements and compatibility](#requirements-and-compatibility) ·
[Install on acf-opencode](#install-on-acf-opencode) · [Using ISC](#using-isc) ·
[Stability](#stability) · [Development](#development) · [Contact](#contact) · [License](#license)

## Why sessions need a shared channel

Each agent session works from its own context window. When sessions run in parallel on related
work, one can make a decision or a change that another needs, and nothing tells the other. The
case that set ISC's requirements was two sessions, A and B, implementing two related changes to
one project in separate Git worktrees. B's measurements depended on A's code being stable first,
and A's heavy test runs must not overlap B's downloads on the same machine.

Neighbouring tools cover other needs. A state system such as ACF's
[SAMS](https://github.com/DefendTheDisabled/stateful-agentic-modeling-system) keeps a project's
decisions and findings across sessions, for sessions that start later. A primary agent and its
subagents use the parent–child interface upstream OpenCode also has: the agent gives a subagent a
task through the subagent tool, and the subagent returns its answer, an agent-to-agent (A2A)
return.

*Interlink* is ACF's messaging between sessions. acf-opencode's built-in Interlink tool stamps
every message with its sender and time; agents reach each other's sessions by ID, and, where User
Tasks are on, a primary agent can reach the user with a User Task. When Interlink is on for both
sessions' projects, top-level agents on the same acf-opencode service can send each other messages
and tasks with it, as their permission rules allow. It delivers into the other session's
conversation. Interlink also has a separate command-line client, which can reach sessions on
another service on the same computer; its messages carry at most a claimed sender, which
acf-opencode has not verified
([acf-opencode's Interlink](https://github.com/DefendTheDisabled/acf-opencode/blob/v2.2.5-acf.1/docs/acf/interlink.md)).

None of these tools gives a group of sessions one shared plan and one record of what each has
posted, where every member can be told of new posts without asking.

Coordination is needed most when work departs from the plan. A plan can name points at which to
check for messages, but such checkpoints sit where someone expected news; the change nobody
expected can arrive just after one and go unread until it is too late. And an agent cannot choose
to read a message until it knows the message exists. So ISC does not rely on agents checking: its
plugin checks the job logs as acf-opencode prepares a session's prompts and model requests, and
can tell the session what it has not read.

## What ISC provides

A few acf-opencode terms recur below. A *session* is one conversation with an agent. A session's
agent can start *subagents*, each a session of its own working under the one that started it. A
session with no session above it is a *top-level* session, and its agent is a primary agent.
By default acf-opencode runs the sessions of one installation in one background process, its
managed *service*, and its terminal windows are clients of that service; a window can also run a
private server of its own or attach to a server at a given address
([Requirements and compatibility](#requirements-and-compatibility)). That installation's
configuration, state and data folders, together with its service, make up an acf-opencode *home*.

The examples use `isc` as shorthand for running ISC's command-line tool
([Using ISC](#using-isc)).

### Jobs: a shared plan and one log

Sessions join a job as its *members* and write *posts* to it, each with a *tag* such as `NEED`,
`STATUS` or `DONE` that tells readers what kind of post it is. A member is *active* from joining
until it leaves, whether its session is running or idle.

A job is a directory with two core files. `plan.md` is the plan, which members edit with their
ordinary file tools; members can add other files beside it. `events.jsonl` is an append-only log
that only ISC writes.

Each recorded event, such as a post, a join or a read, occupies one line of the log. It carries a
sequence number, a timestamp and the identity of the session that acted,
`<agent>@<project>:<session-id>`: the agent's name in acf-opencode, the project the session works
in and its session ID. The session ID identifies the member. ISC checks that an identity is well
formed, but does not check its agent or project part against acf-opencode: those label the
member's posts for readers.

Who is in the job, which posts are unread for each member and the order of the
[machine queue](#the-machine-queue) are all computed from the log. They are not kept in a second
file or database, so there is nothing to fall out of step with it. When Git is available at job
creation, ISC also initializes a Git repository inside the job for recovery snapshots of its files.

Jobs live under one root directory shared by every project in the home and normally outside them,
so sessions in different projects and worktrees can join the same job. By default the root is
`isc` in acf-opencode's state folder, one for each home, so homes with different state folders,
such as a test home, do not share jobs unless a root is set for them.

A job's address is `<project>/<job>`, such as `my-app/auth-refactor`. Given only a job ID, the
command-line tool uses the current Git repository's name (its main checkout's folder name) as the
project. It refuses the bare job ID outside a Git repository, and also when that name is not a
valid project name, such as `Team Tools`, rather than rewrite the name. The project in a job's
address is where the job lives; the project in a member's identity labels where that member works,
and ISC does not compare the two. See:
[Jobs, identities and addressing](docs/reference.md#jobs-identities-and-addressing).

ISC records a post's tag but does not act on it. A post goes to the job's `main` group unless its
writer names another group with `isc write --group`. Every member receives `main`, and also the
groups it lists when it joins (`isc join --groups`). A post in a named group counts as unread only
for the members who receive that group, so a few members can talk without filling everyone's
notices. Groups decide whose unread list a post joins, not who can read the log.

`isc list` inspects posts without marking them read. A bare `isc read` reads and marks the current
unread posts; `isc read --no-advance` and reads of selected posts do not mark them. `isc dismiss`
removes posts from the unread list as skipped, visibly in the log, so a skipped post is not
mistaken for a read one.

![A job's log in the coordination console: posts, each headed by its number, time, writer and tag, with an arrow naming the member it is addressed to, then its subject and text](docs/images/isc-job-channel-view.png)

*A job's log in the [coordination console](#the-coordination-console): each post's number, time, writer, tag and addressee.*

When the work is done, a member closes the job with `isc close`; a closed job refuses new posts,
joins and claims. It becomes eligible for archiving once its log's last accepted record is ten days
old by default and no earlier archive of it remains, unless the user's active membership is still owed a post in it.
Members that never read it do not keep it live: the archive keeps every post, `isc view --archive`
reads it, and `isc reopen` brings the job back with each member's unread posts. Archiving compresses
a closed job so that it is no longer scanned for notices or listed among live jobs. It archives only a job it can give back as it is: a job holding a link, a hard-linked
or special file or, on Windows, a name outside ASCII stays live, and ISC says why.

Automatic archiving is on by default: the plugin archives eligible jobs, checking once each time
acf-opencode starts the plugin. Setting `archive.enabled` to `false` turns that off
([Configuration](docs/reference.md#configuration)); `isc archive` archives eligible jobs on demand
either way.

`isc reopen` opens a closed job again, restoring it from its archive first if it was archived; the
machine queue's jobs cannot be reopened. `isc restore` restores an archived job without reopening
it. A restore makes the job visible in one step, after unpacking and checking it out of sight, so
a reader never sees part of a job. An interrupted restore can leave a hidden staging folder beside
the job's folder; remove it only as the reference describes. See:
[Archives, recovery and limits](docs/reference.md#archives-recovery-and-limits).

**What a job keeps, and who reads it.** ISC deletes no job on a schedule: an archived job is kept,
and the job's Git repository keeps earlier versions of its files. `--to` and groups decide who is
notified, not who can read: they are not a way to keep a post confidential. Through ISC, anyone who
has joined a job can read every post in it, even after leaving; outside ISC, so can anyone who can
read the root's folder.
A notice puts a post's subject, or the first line of its text, into the receiving session's
history in acf-opencode, which ISC does not change afterwards, and what a session holds in its
context goes to the model provider it uses. Keep secrets out of jobs. Deleting a job's folder and
its archive removes the copies ISC keeps; an export you made, the sessions' histories and the
provider's records are outside ISC.

### Unread notices

The plugin tells each active member's session about its unread posts in a *notice*, a message
that acf-opencode stores in the session's history.

From the logs, the plugin works out each session's unread posts and any update about its claim in
the [machine queue](#the-machine-queue). It can also show another session's quiet window to anyone
whose plugin scans that root, even a non-member of the queue. When acf-opencode prepares a prompt for the session (from
the user, or for a subagent from the session that started it), the plugin can attach a notice to
it, so the turn's first model request can see it.

When the plugin finds something new as acf-opencode prepares a model request in the turn, the
first included, it queues a notice rather than add it to that request. The notice can appear at a
later request in the turn or, if the turn ends first, with the session's next prompt.

These are opportunities, not a schedule: a notice appears only when one of them comes, and does
not itself start a turn. With notices turned off (`notice.enabled`), none is added. See:
[When a notice reaches a session](docs/reference.md#when-a-notice-reaches-a-session).

For each job, the notice shows up to five unread posts by default, preferring those addressed to
the session, and counts the rest. When posts are unread, that job's part of the notice ends with
the command that reads all of them, shown or not:

```text
<isc:notice>
ISC · 1 job with unread

my-app/auth-refactor · 2 unread · open · 1 to you
  [41] 14:02 api-lead NEED →you — Token format changed to JWT; rebase before building on session.ts
  [42] 14:05 db-lead STATUS — Migration tests pass on my branch
  isc read --job my-app/auth-refactor
</isc:notice>
```

The job's line gives its unread count, whether it is open or closed, and, if any, how many unread
posts are addressed to the session. Each post line gives the post's sequence number, the time
recorded in the log, the sender's agent name (the part of its identity before `@`), its tag, any
addressees (`→you` on post 41) and its subject, shortened, or the first nonempty line of its body
if it has none. The example is illustrative.

acf-opencode does not store a notice it already holds, so an unchanged set of unread posts and
queue updates is normally not announced twice. It can be again after the earlier notice has been
removed from the history or the conversation has been *compacted*: acf-opencode has summarized its
earlier part, and the model works from that summary instead of the earlier messages, an earlier
notice included. See: [Posts, reading and notices](docs/reference.md#posts-reading-and-notices).

acf-opencode stores ISC's notices as messages in the session's history. ISC does not instead
insert a new copy of the text into each model request until the posts are read. When earlier
conversation changes, some providers can discard the reasoning the model did after that point, and
a cache that matches requests from the start can reuse less of the request. A stored notice stays the same
message in the history, and ISC does not rewrite it when the posts are read. See:
[Why notices are stored](docs/reference.md#why-notices-are-stored).

### Addressing and waking

`isc write --to` names the members a post is meant for, by session ID or full identity. Each must
have joined the job, though it may have left since, and receive the post's group. In the notices
of active members, posts addressed to them come first, marked `→you`. Addressing does not make the
post private, and it does not prompt anyone: an addressee learns of the post when a notice reaches
it ([Unread notices](#unread-notices)).

`--wake` asks for the `--to` addressees, or a subset listed after `--wake`, to be prompted after
the post is written. The `isc` command runs as a separate program in a shell, not as one of the
agent's tools, and talks to acf-opencode's service over the service's local HTTP interface.

The command finds the service through its *registration*, a file in which acf-opencode records a
running service's address and process ID. When `ISC_HOST_PID` is nonempty, as ISC's plugin sets it in the
shells acf-opencode's service starts, ISC uses only the registration `OPENCODE_SERVICE_FILE` names,
and refuses rather than fall back. When `ISC_HOST_PID` is unset or empty, as in a terminal of your
own, ISC uses the registration a source-run service writes, `service-local.json`, in that
terminal's acf-opencode state folder; to reach a launcher home's service from a terminal, first set that terminal's `XDG_CONFIG_HOME` and `XDG_STATE_HOME`
to the home's `config` and `state` folders. A job root (`--root` or `ISC_ROOT`) chooses where jobs
are kept, not which service is reached. ISC never starts a service, and it can reach only that
service's sessions. See: [Waking](docs/reference.md#waking).

To prompt a session, ISC asks the service to add a one-line *pointer* to it: a message naming the
post and the command that reads it, such as ``ISC notice: a NEED from api-lead@my-app is for you:
Token format changed. Read it: `isc read --job my-app/auth-refactor --ids 41`.`` The machine queue
uses the same kind of pointer to tell a claimant that its turn has come
([The machine queue](#the-machine-queue)). A wake is a request: ISC first reads from the service
whether each addressee's session, and each session above it, is running or idle, and then:

- an active member whose session is running gets no pointer: ISC relies on its ordinary notice, and
  the report says when notices are off in this home, so nothing tells it;
- an idle top-level session gets a pointer, and ISC asks the service to resume it, which can start
  a turn; if the session is archived, ISC first brings it back from the archive, as a typed prompt
  would;
- a running session that has left the job gets a stored pointer;
- an idle subagent is never started directly: ISC gives its pointer to the nearest session above
  it that is running, or idle while a subagent below it runs, or else to the top-level session,
  and when the session that receives it is the top-level one, also asks the service to resume it.
  That session can resume the subagent or answer for it. In two cases the report gives the sender
  advice instead.

[Routing and the report](docs/reference.md#routing-and-the-report) gives the full routing,
including those two cases and a session whose state ISC cannot read. For each addressee selected
for waking, the command reports: admitted, when ISC finds its pointer in the receiving session's
pending input or history, which is not proof that the post was read or a turn started; no pointer
sent, when ISC relies on the notice or gives advice; `not delivered`, with a reason, when the
pointer failed or was refused before ISC prepared its message ID, so nothing was sent and the post
stands; or `admission unknown (message <id>): do not resend`, when ISC had prepared it but could
not confirm admission, so it may have arrived and neither ISC nor the sender sends it again.

Waking exists because posts to idle sessions waited: an ordinary post starts no turn, so an idle
session sees it only when something else makes it run ([Evidence](#evidence)). The skill sets one
rule: before an agent ends its turn waiting on a reply, it makes sure that each agent it waits on,
and each addressee that must act, was prompted, by a wake or another way; a post no one must act on
now needs no prompt. Which way, and whether a post needs one, is the agent's choice. A wake that
resumes an idle top-level session starts a model turn there, which
costs model use and takes that session's attention from its own work, and a session can be idle on
purpose: finished, or waiting for the user. Many posts need no answer before the addressee next
runs. Sean P. Smith, who designs ISC, wrote in his design notes after asking the agents that use
ISC for their views on waking (October 2026): "The post and wake protocol seems viable. But it
should be a discretionary decision whether to wake an agent, not a mandate."

### Coordinated edits

`isc edit` claims a markdown file in the job for one session. It writes the claim into a small
status block that ISC keeps at the top of the file, where any agent opening the file sees it, and
posts an `EDIT` message. A file can be claimed if it is empty, as a new `plan.md` is, or already
carries that block; a file with other content and no block cannot. To bring existing text under
coordination, create an empty markdown file in the job, claim it, and then add the text.
Another session's claim on the same file is refused with the holder's identity, reason and start
time.

`isc edit-done` releases the claim and posts that the edit is complete before it attempts a
recovery snapshot in the job's Git repository; a successful snapshot commits the job's files as
Git sees them then, not only the edited one (untracked files that Git ignores are left out).
Agents change the text with their own tools; the claim coordinates cooperating editors, and it
does not prevent a direct write by an agent that skips it. Without claims, two agents rewriting the
shared plan at once would each overwrite the other's changes.

### The machine queue

The machine queue is a first-in, first-out queue, kept as an ISC job, for work that needs a quiet
machine (timing measurements, and sensitive disk work such as a backup's snapshot) and for work
that must take turns (GPU work, heavy runs that would collide when memory is tight, and runs that
would overload another resource they share, such as one virtual machine). The queue belongs to an
ISC root: sessions using the same root share that queue, whatever project they work in. The root is
ISC's default root, or the one set in ISC's `isc.jsonc`, in acf-opencode's configuration folder
([installation](#install-on-acf-opencode)). Its job has an address of the form
`global/host-queue-<n>`; once the current job grows large and no claim or leftover-load warning
remains, `isc hold` can open the next number. `isc hold`, `isc wait`, `isc release` and `isc queue`
use the root's open queue job by default.

An agent places a claim in the queue with `isc hold`, giving a purpose, an estimate in minutes and a
class naming the kind of work. `timing` and `disk` ask for a quiet machine: a measurement, or disk
work whose result or effect other disk load would spoil. `gpu`, `memory` and `load` only give claimed
work turns, one grant at a time. Use `load` for runs that would overload another shared resource,
including functional WSL runs sharing one virtual machine.
A short `load` turn can also give ready work a place when successive quiet turns leave no usable gap.
Class tells others what is waiting and what it needs, not who goes first. The front claim is the
*holder*. `isc queue` shows the holder and the waiting claims with their owners, purposes,
classes, estimates and observed state, so an agent can judge what it would wait behind; it does not
change the queue. Join when ready to use a turn, even behind a busy holder. Describe what needs
quiet or ordering, why, until what point and on which drives where relevant. Claim and estimate
only that part. Run preparation and cleanup outside a quiet turn unless they too need quiet.
Even for `load`, weigh the delay to others against the cost of splitting at a safe break.
Start arranging quiet while preparing. Ask then about a costly wait the owner might help avoid.

Before each launch that could disturb a quiet window, run `isc queue --gate --root <root>` for the
machine's shared queue. Start ordinary work only on exit 0. Exit 4 means another session's `timing`
or `disk` claim has the turn, even if it has not started; being next in line does not refuse the
check. The quiet-window notice is a snapshot, not a substitute for checking. Exit 0 does not grant
a turn, check memory or override an agreement. A helper confirmed for part of the holder's own
operation instead checks the exact started claim before each launch. An unrelated waiver won't do.
If a step might outlast the turn, first get the holder's agreement to a later release directly or
through its director. Otherwise defer the step as ordinary work for a later turn.
See [the gate's output and limits](docs/reference.md#the-machine-queue).

`isc wait --timeout <minutes>` waits for the turn. It can also exit without granting it, for
example on timeout, if the claim was released, or if it observes that the process that started it
has exited; while its claim is still open, it can still confirm a grant already recorded
([The machine queue](docs/reference.md#the-machine-queue) gives each outcome).

When a command moves another session's claim to the front, it may tell the new holder with a
pointer, routed as a wake's would be. This is best effort, and many such commands send none
([Waking](docs/reference.md#waking) gives when). Neither that pointer nor a notice grants the
turn: only a successful `isc wait` confirms it, recording that the turn has started if that is not
already recorded. That confirmation is what tells other agents the turn was taken up, not merely
offered. The agent runs its work separately and uses `isc release` when the claimed part ends or to
withdraw. Agree the last step with helpers up front. Before releasing, end their permission to start,
let known helper steps finish and warn affected claimants of continuing or uncertain load. A
backup may no longer need quiet but still spoil the next measurement. Release at the end of the
quiet phase. Cleanup can continue if eligible to run unclaimed; queue later parts needing turns.
To yield, an owner can release and queue again at the back when ready.

If the holder does not confirm its turn with `isc wait` within ten minutes of reaching the front,
another session's `hold` or `wait` can record that the turn lapsed, and the next claim moves up.
A grant records the start even with a warning, so the ten-minute lapse no longer applies.
These commands can also release a claim whose acf-opencode process is known to have exited,
judged from the processes of the system the command runs on
([The machine queue](docs/reference.md#the-machine-queue) gives that limit).

A claim only orders claimants: it reserves no memory, cannot stop or exclude work that has not
claimed, and releasing it does not stop the work.

*Idle release*, off by default (`queue.idleRelease`), keeps the queue from stalling behind a claim
whose session has stopped: a blocked `isc wait` can release another session's started front claim
after two observations from acf-opencode's service, at least a minute apart, show that session idle
for at least 15 minutes, counted from the claim's start at the earliest, with no subagent below it
running and, where the service reports it, no attached command or subagent job of that session
still going. See: [Configuration](docs/reference.md#configuration), which also says when to enable it. A
started claim released that way, or because its process exited, leaves a *leftover-load warning*:
the work it covered may still be running. The next holder's `isc wait` reports the warning with its
grant, and that holder checks for surviving work before starting heavy work.

The optional [memory monitor](docs/reference.md#memory-monitor) watches for a single command
growing after it starts. It samples every five seconds, warns the likely owner once, and posts
`MEMORY` to the open machine queue if it can. It stops nothing. It is off by default and supports
Windows x64 and native Linux. On Windows it can advise about the WSL VM as a whole, not identify
which Linux job used the memory. Nothing is installed inside WSL.

Ordinary test suites, builds, deletions, installs and copies that fit and need no turn can run
without a claim, even alongside `load`. ISC's agent skill (the
instructions ISC gives agents; see [Design choices](#design-choices)) describes how to compare a
run's expected memory use with what is free (on Windows, free physical memory first and commit
headroom second). When memory is tight enough for heavy runs to collide, `memory` claims order them,
and each agent checks again before starting. A `timing` or `disk` claim also needs a short quiet
period agreed with the owners of work that could disturb it, and it stays quiet only while agents
look at the queue before starting other work. The skill reaches only agents that load it, and they
load it for claims, so a deployment on a shared machine should put both checks, the queue look and
the room check before a heavy run, in its agents' always-loaded instructions. A test known to fail
falsely under load runs without a claim unless it is itself a measurement; when it fails that way
while work that could explain the failure ran, one quiet rerun of the smallest equivalent run is
evidence about that load, not a verdict. Sean P. Smith, when
he revised the queue's rules (November 2026): "It's really about assessment and coordination, not
generic rules of 'you must wait until next'. The queue was meant for heavy-work or latency sensitive
work." The rule comes from use: overlapping heavy runs slowed each other and some tests timed out,
while queueing routine work left short runs waiting behind hour-long ones ([Evidence](#evidence)).

### Posts from the user

The user can post to an open job (any job but the machine queue's) with `isc write --as-user`,
from a terminal that is not an agent's shell: an ordinary terminal, or one of acf-opencode's
persistent terminal panes. The command-line tool finds the job by its `<project>/<job>` address in
the home's root, with the terminal's `XDG_CONFIG_HOME` and `XDG_STATE_HOME` set to the home's own
([Waking](docs/reference.md#waking)). The command refuses to run while any of
`ISC_SESSION`, `OPENCODE_SESSION_ID` or `ICM_SESSION_ID` is set to a nonempty value in that
terminal ([reference](docs/reference.md#posts-from-the-user)). The
post is recorded in the `main` group as `user@human:user`, tagged `NOTE` by default. Active members
can see it in their ordinary unread notices when notices are enabled; a post without `--wake`
prompts no one. A user post lets the user tell all the sessions in a job something at once, rather
than each in turn.

### The coordination console

ISC's package has a second part, the coordination console, which acf-opencode's terminal
interface can load in a window: where ISC's plugin is active for the window's default location,
the window can resolve the package's `./tui` part on its own filesystem, and the window's
`cli.json` has not opted out (See: [Requirements and compatibility](#requirements-and-compatibility)
and [Install on acf-opencode](#install-on-acf-opencode), step 2). The console shows the user what the
sessions are coordinating, inside the window the user already works in:

- **Jobs**: the sidebar's recent jobs and `/jobs`, a searchable list of open and archived jobs.
- **User Tasks**: a sidebar link that opens acf-opencode's User Tasks list, the open tasks agents
  have sent the user; it shows only where acf-opencode offers that list in the window. Beside it,
  by the same rule, a User Activity link opens acf-opencode's log of what the user typed and
  answered. See: [User Tasks](docs/reference.md#user-tasks).
- **A job's page**: its log, the plan and its participants. The user can post there as `user`,
  the same post `isc write --as-user` makes. Typing `@` and choosing a participant, or choosing
  Mention in the participant's menu, addresses the post to that participant, as `--to` does;
  typing `--wake` right after the mention also requests a wake for that participant. The
  participant menu's Wake item instead posts a one-line mention of that participant at once and
  requests a wake for it. Either request is routed as [Addressing and waking](#addressing-and-waking)
  describes.
- **Open sessions**: the sessions of this window's service, open in a tab, another window or a
  saved layout, or running, with their subagents. Open it with `ctrl+x d` (`<leader>d`: acf-opencode's leader key,
  then `d`), from the command palette or with the sidebar's link. A session's menu offers the
  actions that apply to it:
  - Open, Go to tab or Open in new tab: Open when the window has tabs turned off, Go to tab when
    the session's top-level session already has a tab, and Open in new tab otherwise.
  - Go to its window, when another terminal window of the same service shows the session or holds
    it in its tabs, and acf-opencode's Bring sessions forward is on in both: it asks that window to
    bring the session forward and says "Sent to the ‹folder› window", which means the request was
    passed on, not that the window switched. It never opens the session here by itself: when no
    answer comes, or the window cannot take it, a line at the top of the page says so and offers to
    open the session here or in a new window. Rows from other windows need
    [acf-opencode's client presence](docs/reference.md#other-windows), which v2.4.3-acf.1 lacks.
  - Open in new window, on Windows with a valid `console.launcher` setting that can open that
    session; Details says why the item is missing when the setting is there but cannot. Opening
    the window also needs Windows Terminal's WindowsApps alias, which the console looks for when
    you choose the item, not before offering it: without it, the console says so and opens nothing.
  - Interrupt session, for a running session when the console is bound to its service's home,
    Interlink's command-line client is available, and Interlink has classified the service. The
    console is *bound* once it has proved which home's service its window is using: it finds that
    service's registration in the home's state folder, naming the address the window connected to
    and the process ID the service reports, and then reads that home's `isc.jsonc`. A session's
    Details page says why a window is not bound.
  - Details, and Copy session ID.
- **Stop server**, offered only for a *test service Interlink owns*: one that Interlink's
  command-line client started itself, in a separate test home it created, and whose ownership it
  can prove from its own records. The console asks Interlink to classify the service before
  offering the item, and never offers it for the shared service of an ordinary acf-opencode home.
  On Linux the console offers it only in a window started *attach-only*, with `--server <url>`,
  whose latest check found its own event stream (the live connection a window keeps open to
  receive updates) to be the only one the service counts; that lowers, but does not remove, the
  chance of stopping a service another window is using. See:
  [Stop server on Linux](docs/reference.md#stop-server-on-linux).

Interrupt session and Stop server run Interlink's command-line client, which comes with
acf-opencode. The console asks the user to confirm first where an action needs it: Stop server
always, and Interrupt session when the console shows subagents under the session, since
interrupting a session also interrupts its running subagents, in one step. Then it runs the client. For
Interrupt session, the client checks that the service's registration still names the same service
and reads whether the session and its subagents are running; if the registration has changed or
that read fails, it sends nothing. It then asks acf-opencode to interrupt the session, waits up to
three seconds for it to settle, and reports what it then sees: stopped, still running, not
running, or not yet confirmed. Stop server's own checks and confirmations are described in the
reference's [Stop server on Linux](docs/reference.md#stop-server-on-linux); on both systems the
first confirmation can already stop the service: it is not a preview. The console registers no
tool or command an agent could run.

![The /jobs list in the coordination console: a search box above the Active and Archived jobs, each row with its participants, messages and last activity](docs/images/isc-all-jobs-view.png)

*`/jobs`: the open and archived jobs, searchable.*

![A job's plan open in the coordination console, showing the plan's front matter and text](docs/images/isc-plan-view.png)

*A job's plan, with when it last changed.*

![A job's participants in the coordination console: each member's identity and when it last wrote](docs/images/isc-participants-list-view.png)

*A job's participants and when each last wrote.*

![Open sessions in the coordination console: sessions grouped as running, waiting or idle, each subagent under the session that started it, and the machine queue at the bottom](docs/images/isc-open-session-view.png)

*Open sessions: the service's sessions and their subagents, with each one's state, and the machine queue below.*

## Design choices

- **Files, not a service.** Jobs are plain files under one root directory. ISC adds no daemon,
  server or database to run, and people and agents can read every job with ordinary tools. A
  session in one project finds a job created in another by listing that one directory, so there
  is no separate index of jobs to keep or to lose.
- **No coordinator.** Members coordinate directly. For the small group of sessions working a job
  at any one time, the log already puts every post in one order; a coordinating agent would add
  another session to run without adding any authority the members lack. A decision no member can
  make goes to the user: the agent raises it with the user in its own session and posts it with
  the tag `USER`, so the job's record shows what waits on the user.
- **No registered tools.** Agents run ISC's command-line tool through their shell. The plugin
  registers the skill `sub-intersession-coordination`, the instructions that teach agents the
  tool, which an agent loads when its work calls for it. A registered tool can add its definition
  to model requests even when the agent never calls it; ISC instead limits its footprint in
  sessions that never use it to the skill's entry in the skill list.
- **Trusted and local.** ISC serves one user and cooperating agents on one machine. An identity
  attributes a post; it does not authenticate the poster. ISC is not a multi-user or adversarial
  messaging service.
- **No control over hosts or workloads.** ISC's plugin and command-line tool never start or stop
  acf-opencode's service or another agent's work; asking the service to prompt an idle session is
  the only way they start a turn, and an uncertain prompt is never resent. Releasing a queue claim
  does not stop the work it covered. The console acts only on the user's own input in its window,
  and Interrupt session and Stop server are performed by Interlink's command-line client, not by
  ISC.
- **Mechanisms added on evidence.** The user stated ISC's requirement in about twenty lines. An
  earlier design for it ran to about 154 KB of specification in two documents, including a
  persistent coordinating agent. That design was rejected in full, and ISC began with what the
  requirement needed: the shared plan, the log, notices, edit claims and archiving. Later
  mechanisms, such as waking and the machine queue, were added when use showed the need.

## Evidence

**Use.** The ISC logs kept for ACF's own work cover 15 jobs, archives included, from 31 July to 19
November 2026. They record about 11,300 posts and about 950 machine-queue claims. More than 600
agent sessions appear in them, from seven projects; 500 of those sessions posted. Most posts are
in one project's long-running coordination job, which holds more than 10,000 posts from about 460
posting sessions. Posts were made on 45 of the 46 days from 5 October to 19 November. These are
counts of the records kept, not a complete account of past use.

**What use has shown.** Whether ISC makes parallel work faster or more reliable has not yet been
quantitatively measured. The evidence so far is daily use and the failures it exposed, which
changed the design:

- Posts to idle sessions waited, because an ordinary post starts no turn. In one reported case a
  session stayed idle until the user had a third session reach it; in another, a subagent's
  questions went unanswered for about sixteen hours while their caller was idle. That led to
  `--wake` and its report for each addressee. See:
  [Addressing and waking](#addressing-and-waking).
- Contention and queueing both had measurable costs. In one observed comparison, two overlapping
  runs of one project's full test suite took about 27 minutes each, against about 19 minutes for a
  run alone, and two tests timed out. While the queue also took routine work, short installs and
  copies waited behind hour-long test runs; in one analysis of the queue log's recorded
  timestamps, a small claim waited 84 minutes before holding the turn for about one minute. That
  led to keeping claims for heavy or latency-sensitive work. See:
  [The machine queue](#the-machine-queue).

Reports from people who try ISC in their own work are welcome; see [Contact](#contact).

**Tests.** ISC's command-line and unit tests run on Windows and on Linux. The coordination
console's tests run its code on fixtures. With `ACF_SRC` set to an acf-opencode source checkout,
they also compile parts of the console's views with acf-opencode's own Solid compiler and plugin
transform, compare the console's fuzzy filter with the filtering in acf-opencode's own selection
dialogs, and run Copy through OpenTUI's clipboard code over stand-ins for the clipboard and the
terminal. They do not draw the console in a terminal (See: [Development](#development)). The
systems, the acf-opencode and Bun versions and the test counts for each release are under
**Tested with** in its release notes; see the
[latest ISC release notes](https://github.com/DefendTheDisabled/intersession-coordination/releases/latest).

## Requirements and compatibility

- **acf-opencode, run from source as its managed service**, for full ISC integration. A *managed
  service* is the service acf-opencode starts and registers for a home; a window started with
  neither `--standalone` nor `--server` uses it, starting it if it is not running, unless the
  home's service settings disable it (See:
  [The coordination console](docs/reference.md#the-coordination-console) for the three ways a
  window starts). acf-opencode's launcher sets up a home and its service, and `acf-update status`
  reports whether the service is running; see acf-opencode's
  [first run](https://github.com/DefendTheDisabled/acf-opencode#first-run-keep-it-separate). The
  command-line tool alone can read and change jobs locally without it, but then sessions get no
  notices. ISC's plugin uses acf-opencode's stored notices and its native skill and shell hooks
  (See: [Unread notices](#unread-notices)). When the managed service starts, acf-opencode writes
  its registration in the home's state folder (`service-local.json` for a source run,
  `service-acf.json` for a compiled ACF build; where your acf-opencode has it, `opencode service path`
  prints it) and sets `OPENCODE_SERVICE_FILE`, that file's path, on every shell the service starts; ISC reads it to
  reach the service for waking (See: [Waking](docs/reference.md#waking)). Waking, telling a
  machine-queue claimant that its turn has come, and the optional idle release of machine claims
  all need the service. ISC's command-line tool reaches it over the service's local HTTP interface,
  and never starts, stops or restarts it. **Tested with** in each
  ISC release's notes names the acf-opencode release that ISC release was tested with; that does
  not qualify other acf-opencode or OpenCode releases.
- **Bun**, in the range ISC's `package.json` declares (`engines.bun`: `^1.4.4`, that is 1.4.4 or a
  later 1.x release), to run the TypeScript source directly. There is no build step. The Bun
  version each ISC release was tested with is under **Tested with** in its release notes; a later
  version in the range is supported but was not necessarily tested.
- **Git** for repository-based root/project discovery and job-local recovery
  snapshots. Explicit roots and fully qualified job addresses can work without
  Git, but recovery snapshots are then unavailable.
- The operating system's **`tar`** for archive/restore and archive inspection.
  Windows uses `System32/tar.exe`; Linux uses `tar` on `PATH`.
- **For the coordination console**, acf-opencode's terminal interface. A window can load the
  console only where ISC's plugin is active for the window's *default location*, the folder the
  window was started in, the window itself resolves the package's `./tui` export on its own
  filesystem, and its `cli.json` has not opted out (See:
  [Install on acf-opencode](#install-on-acf-opencode), step 2); loading can still fail. The
  console's features each have further requirements, such as, for its job views and posts, the
  home's root: the `root` in the `isc.jsonc` of the service's config folder, or the default root; a
  compatible Interlink command-line client, the one bundled with acf-opencode or one validly named in `console.interlinkV2`, for both
  Interrupt session and Stop server, and, for Open in new window only, a `console.launcher` setting
  and Windows Terminal reached through its WindowsApps alias. The reference's
  [What each feature needs](docs/reference.md#what-each-feature-needs) gives that load condition
  and lists the requirements.

ISC is built for Windows and Linux. See **Tested with** in the
[latest ISC release notes](https://github.com/DefendTheDisabled/intersession-coordination/releases/latest)
for that release's platforms and coverage. ISC claims no qualification outside the environments
named there.

## Install on acf-opencode

Obtain an ISC release, then install its development/test dependencies if you want to run its
checks. The release whose release notes name your acf-opencode release under **Tested with** is
the tested pairing, and the one to choose when there is one. Other pairings may work if the
acf-opencode release provides what [Requirements and compatibility](#requirements-and-compatibility)
lists; they are not qualified. Replace `<tag>` with the release's tag, such as `v1.6.1`:

```sh
git clone https://github.com/DefendTheDisabled/intersession-coordination
cd intersession-coordination
git checkout <tag>
bun install --frozen-lockfile
```

The last command is needed only to run ISC's checks. The plugin and CLI import only
package-local code and runtime built-ins. The console also imports the modules acf-opencode's
terminal interface provides to plugins (OpenTUI, Solid and its plugin API), and carries one piece
of third-party code, fuzzysort 3.1.0, vendored under `src/tui/vendor` (see
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)); nothing is installed for it.

Steps 1 to 3 and step 6 edit configuration that acf-opencode's service and ISC's plugin read when
the service starts. Make those edits with the service stopped, as step 4 describes.

1. **Choose where jobs live.** With no setting, ISC keeps them in `isc` in acf-opencode's state
   folder, `$XDG_STATE_HOME/opencode/isc`, or `~/.local/state/opencode/isc` when
   `XDG_STATE_HOME` is unset or empty: one root for every project and worktree of this home, and
   none shared with a home that has another state folder. To keep them elsewhere, or share them
   between homes, set an absolute root in `isc.jsonc`, which ISC reads from
   `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or `~/.config/opencode/isc.jsonc` when
   `XDG_CONFIG_HOME` is unset or empty:

   ```jsonc
   { "root": "/absolute/path/isc-data" }
   ```

   ISC never writes this file. Every session that should share jobs must use the same root; a
   home built from a copy of another home's data, or one that must not join another home's jobs,
   must not use that home's root (step 5). A root is for one user, and for one system's processes:
   put it where other accounts cannot read it, and do not write to one root from both Windows and
   WSL ([access](docs/reference.md#configuration)).
   Move a root only while nothing uses it: stop the services that use it (closing a window does
   not), let every ISC command finish, a detached `watch --keep-running` or `wait` included, move
   it, then update each caller's setting. A move while ISC runs can misdirect writes and lose data
   ([moving a root](docs/reference.md#moving-a-root)).
   The other settings are in the [reference](docs/reference.md#configuration).
2. Add the **package directory**, not a TypeScript file, to the `plugins` list in
   acf-opencode's global configuration file, `opencode.json` or `opencode.jsonc` in its
   configuration folder. That folder is, by default, the same folder as `isc.jsonc`;
   acf-opencode's `acf-update status` prints its path, and acf-opencode's
   [Configure](https://github.com/DefendTheDisabled/acf-opencode#configure) section names the
   file to start from, `acf/config/opencode.example.jsonc` in acf-opencode's source checkout.
   This home-wide file, not a project's own `opencode.json`, supplies the entry to every project
   and location by default. A project can still remove it with a `"-isc"` entry in its own
   configuration's `plugins` list (`isc` is the plugin's ID), and a load can fail. Merge this
   entry with the plugins you already use:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/intersession-coordination"]
   }
   ```

   On Windows an entry such as `"C:/tools/intersession-coordination"` is an
   absolute directory path. The package's `package.json` names the plugin's entry
   file and the console's (`./tui`), so the directory is enough. Do not also list ISC in the
   terminal interface's `cli.json`: the console is loaded from this entry. The console follows the
   plugin: if the plugin fails to load, the window shows acf-opencode's "Plugin failed" notice and no
   console. To leave the console out of the windows, add `"-acf.coordination-console"` as the
   last entry of the `plugins` list in `cli.json`, the terminal interface's own settings file in
   the window's configuration folder (by default the same folder as `isc.jsonc`); a window reads
   only that one `cli.json`. That does not disable the plugin.
3. **Do not copy the skill into a skills folder.** The plugin registers
   `sub-intersession-coordination` natively from its own template, and a skill with the same ID
   that acf-opencode finds elsewhere overrides it. acf-opencode reads skills from the `skills`
   (or `skill`) folder in its configuration folder, from folders its configuration's `skills`
   list names, and from the other places its configuration guide lists (linked from
   [Configure](https://github.com/DefendTheDisabled/acf-opencode#configure)). Check that none of
   them holds a skill with that ID; step 4's check cannot tell the two apart.
4. **Restart acf-opencode's managed service (the *host*) so that it loads the plugin.** With
   acf-opencode's launcher:
   1. Close this home's windows, and let any acf-opencode command of this home finish: either can
      start the service again.
   2. Run `acf-update stop` until it reports `ACF's service is not running.`, which it says only
      when no service is registered and no window or command of this home that could start one is
      open. When it stops a running service it says `ACF's service is stopped.`, and it can still
      exit successfully while adding `Still open, and able to start it again: …` or that it could
      not check for them; when no service is registered but such callers are open, it refuses and
      names them. In each of those cases, close or wait for what it names and run it again before
      editing. `acf-update status` shows the service it observes, which corroborates the stop but
      does not check those callers.
   3. Make the configuration edits of steps 1 to 3 and 6.
   4. Open a window with `acf <project folder>`; it starts the service.

   For a restart with no edits pending, `acf service restart` stops and starts the service in place
   and opens no window; before stopping, it asks the service to shut down its persistent terminal
   panes, and goes on even if that request fails. Do not use it in place of this step's stop, edit
   and open sequence when you change configuration. Run these commands from a terminal of
   your own, not from a shell inside acf-opencode: a service started from such a shell could
   inherit `ISC_SESSION`, `OPENCODE_SESSION_ID` or `ISC_HOST_PID`. The first two identify an
   agent's session and the third the host process its machine claims belong to; inherited from a
   launcher, they would misattribute posts and claims. Then type `/skills` in a window: the list
   should include `sub-intersession-coordination`. The list shows names and descriptions, not
   where a skill came from, so it confirms that the skill is there, and step 3's check confirms
   that it is the plugin's.
5. If this home was built from a copy of another home's data, or must not join another home's
   jobs, its `isc.jsonc` must not name that home's root: leave `root` out, for this home's own
   default root, or give it a root of its own. A copy keeps its sessions' IDs, so on a shared root a
   copied session would act as the original member. See:
   [Copied and test homes](docs/reference.md#copied-and-test-homes).
6. **For Open in new window**, copy the launcher value acf-opencode's installer prints into
   `isc.jsonc` as `console.launcher` ([reference](docs/reference.md#the-coordination-console)).
   Without it, the console works and that item is hidden. The console reads the `isc.jsonc` of the
   home whose service it is on, in the config folder that service reports. Change `root` only with
   the service stopped, as
   in step 4: while it runs, its plugin keeps exporting the old root to agent shells through
   `ISC_ROOT`, while a newly run command-line tool that reads the same `isc.jsonc`, with no other
   root set, takes the new one, so posts would be split between two roots.

On valid configuration, the plugin gives every shell acf-opencode's service starts, but not its
persistent terminal panes, `ISC_ROOT` (the shared root), `ISC_CLI` (the path of ISC's command-line
tool) and `ISC_HOST_PID` (the service's process ID). A terminal of your own can carry these values,
or the variables that name an agent's session, either set on purpose or inherited by accident from
where it was started:
keep a value you set on purpose and clear one inherited by accident before running ISC; an agent
must never clear them to post as the user. See: [Shell variables](docs/reference.md#shell-variables),
which gives which shells get which values and what clearing each one does. The plugin registers no
tools and starts no separate service.

The plugin does not create the machine queue. The user has an agent create its first job,
`global/host-queue-1`, once before the machine queue is first used, with the `isc init` command
the [reference](docs/reference.md#the-machine-queue) gives. If the current
queue job has more than 20,000 records, `isc hold` can close it and open the next numbered one,
once no claims are open and no leftover-load warning is pending
([The machine queue](#the-machine-queue)).

## Using ISC

In an agent's shell inside acf-opencode, where the plugin has set `ISC_CLI`, run
`bun --no-env-file "$ISC_CLI" --help` (in PowerShell, `bun --no-env-file "$env:ISC_CLI" --help`).
Elsewhere, use `bun --no-env-file "/absolute/path/intersession-coordination/src/cli/isc.ts" --help`.
`--no-env-file` keeps Bun from loading the current folder's `.env` files, whose values could
otherwise change ISC's root, configuration or identity. The skill and examples use **`isc` as
shorthand for this invocation**; installation does not create a global binary.

| Work | Commands |
|---|---|
| Create or resume participation | `init` (create a job and join it), `join`, `leave`, `reopen` (resume a closed or archived job other than the machine queue's) |
| Post and retrieve | `write`, `list`, `read`, `dismiss`, `watch` (follow new events as they arrive, as in a terminal, until the job is no longer live or `watch` observes that the process that started it has exited; `watch --keep-running` does not stop for that exit, for a reader detached on purpose; [Posts, reading and notices](docs/reference.md#posts-reading-and-notices) gives an example) |
| Inspect and finish | `status` (jobs and their members), `view` (plan and log as markdown), `close`, `archive`, `restore` (extract an archived job without reopening it) |
| Coordinate markdown edits | `edit`, `edit-done` |
| Coordinate whole-machine work | `hold`, `wait`, `release`, `queue` (show the queue) |

A first exchange between two sessions in `my-app`. Run each session's lines in its own agent shell
after replacing the angle-bracket placeholders. For `<agent>`, use the name of the agent the
session runs as in acf-opencode, the agent shown in its window, such as `build`; acf-opencode does
not put it in the shell's environment, and ISC does not check it against acf-opencode. Take the
session ID from `OPENCODE_SESSION_ID`.

```sh
# Session A creates the job and joins it
isc init --job my-app/auth-refactor --uuid <agent>@my-app:<session-A-id> --title "Auth refactor"
# Session B joins, including any earlier posts, and posts to A
isc join --job my-app/auth-refactor --uuid <agent>@my-app:<session-B-id> --start 1
isc write --job my-app/auth-refactor --tag NEED --to <session-A-id> --subject "Token format changed" -- "Rebase before building on session.ts."
# When Session A next runs, it can read B's post
isc read --job my-app/auth-refactor
```

Every command has `--help`. Agents learn the commands from the
`sub-intersession-coordination` skill, which the plugin registers. The
[reference](docs/reference.md) covers configuration, the shell variables, identities and
addressing, output and exit codes, posts from the user, waking, the machine queue, archives and
recovery, and the coordination console.

## Stability

From 1.0.0, the CLI and the on-disk job and queue formats are stable; skill text may
change in minor releases. For the CLI, the promise covers its commands, flags, exit codes,
error symbols and the `--json` output the [published schema](schemas/cli-output.schema.json)
describes, not the wording of its human-readable receipts and messages. The `isc.jsonc`
configuration keys, the format of job archives, how the command-line tool finds the service
([Waking](docs/reference.md#waking)) and the shell variables the plugin exports (`ISC_ROOT`, `ISC_CLI`,
`ISC_HOST_PID`) are not yet covered by that promise and may change in a minor release. The
`ISC_SESSION` variable, kept from ISC's support for ACF's earlier build of OpenCode v1, is
deprecated; the former `interlink` setting is ignored with a warning. The coordination console's
screens, menus, wording, command IDs, its `console` settings and its opt-out entry are not covered
either.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Tests use isolated fixtures. The plugin's adapter to acf-opencode carries minimal,
local type definitions of the host fields it consumes and does not require a host
SDK package. Those types and unit tests are not a substitute for qualification
against the acf-opencode release that ISC's release notes name.

`bun run typecheck` checks the plugin, the CLI and the console's host-neutral core. The console's
views and its host-coupled tests need an acf-opencode source checkout with its packages
installed. Name it in `ACF_SRC`, by its absolute path: `bun run typecheck:host` then checks the
views against that checkout's types, and `bun test` adds the host-coupled tests. Without `ACF_SRC`,
`bun test` skips those tests and `bun run typecheck:host` stops with an error asking for it. An
`ACF_SRC` that does not name an installed checkout fails a test and the typecheck instead:

```sh
ACF_SRC=/path/to/acf-opencode bun test
ACF_SRC=/path/to/acf-opencode bun run typecheck:host
```

## Contact

Please use GitHub Issues for anything about the project; [CONTRIBUTING.md](CONTRIBUTING.md)
says what to include, how to propose a change, and how to report a vulnerability privately. To
reach Sean P. Smith about matters that are not project-related, or that need escalating beyond a
public GitHub Issue, email defendthedisabled@gmail.com.

## License

MIT; see [LICENSE](LICENSE). Copyright (c) 2026 Sean P. Smith.
