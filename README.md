# InterSession Coordination (ISC)

ISC is peer coordination for AI agent sessions working related streams of work at the same time on
one machine, across projects and Git worktrees, with no coordinating agent. It is a plugin for
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a fork of
[OpenCode](https://opencode.ai) v2, the open source AI coding agent, together with a command-line
tool that agents run from their shells. In this README, `isc` is shorthand for running that tool;
see [Using ISC](#using-isc).

A few acf-opencode terms recur below. A *session* is one conversation with an agent; a session's
agent can start *subagents*, each a session of its own working under the one that started it, and
a session with no session above it is a *top-level* session. acf-opencode runs the sessions of one
installation in one background process, its *service*, and its terminal windows are clients of
that service. That installation's configuration, state and data folders, together with its
service, make up an acf-opencode *home*.

- **Jobs.** A *job* is a directory under one shared ISC root, set at installation: a *plan*
  (`plan.md`) that its members edit, and an append-only *log* (`events.jsonl`) that only ISC
  writes and from which it computes who is in the job and which posts are unread for each member.
  Sessions join as *members* and write *posts*, each with a *tag*: a label such as `NEED`,
  `STATUS` or `DONE` that tells readers what kind of post it is. ISC records a post's tag but does
  not act on it. `isc edit` claims a markdown file in the job, such as the plan, so cooperating
  agents do not overwrite each other's changes.
- **Unread notices.** A member is *active* from joining until it leaves, whether its session is
  running or idle. The plugin tells each active member's session about its unread posts in a
  *notice*, a message that acf-opencode stores in the session's history, so no agent has to
  remember to check. A notice can reach a session with a prompt, or during a turn at a later
  model request ([Unread notices](#unread-notices) gives when). A notice does not wake an idle
  session: it can be seen with the session's next prompt.
- **Addressing and waking.** `isc write --to` names the members a post is for, without making it
  private. Those members' notices list it first, marked `→you`; a notice shows at most five posts
  per job by default, and counts the rest. `--wake` asks ISC to prompt the named addressees, or a
  subset of them. ISC's command-line tool requests that prompt itself, through the acf-opencode
  service the sender's session runs on, so it can reach only sessions of that service. For an idle
  top-level session the request can start a turn; other sessions get a stored pointer or rely on
  their notice; and for some subagents the report gives the sender advice instead of sending
  anything. Without `--wake`, a post prompts no one. See:
  [Addressing and waking](#addressing-and-waking).
- **The machine queue.** A first-in, first-out queue for work that needs the machine to itself:
  GPU runs, timing measurements, load-sensitive tests and heavy runs that would collide when
  memory is tight. It is kept as an ISC job whose address has the form `global/host-queue-<n>`,
  which ISC treats as the queue's: `global` is a project name meant for no project, so sessions of
  every project find the same queue, and `<n>` numbers the queue's successive jobs, a new one
  opening when the current one grows large (see:
  [Install on acf-opencode](#install-on-acf-opencode)). An agent places a *claim* with `isc hold`,
  waits for and confirms its turn with `isc wait`, and ends it with `isc release`. The queue orders
  claimants; it does not keep other work off the machine.
- **User posts.** The user can post to an open job, other than the machine queue's, with
  `isc write --as-user` from a terminal that is not an agent's shell.

ISC needs acf-opencode's stored notices, which add a notice to a session's history as a message
rather than inserting a fresh copy into each model request ([Unread notices](#unread-notices)
explains why); stock OpenCode and other coding agents are not supported. Without the plugin, the
command-line tool still reads and writes jobs, but sessions get no notices.

Basic ISC needs no other part of the
[Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
the framework for long, complex work by teams of AI agents that acf-opencode was made for
([why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists)).
Three features talk to the acf-opencode service over its local HTTP interface: waking, telling a
machine-queue claimant that its turn has come, and the optional idle release of machine claims.
For them ISC's command-line tool reads which sessions are running or idle, and asks the service to
add a one-line *pointer* to a session: a message naming the post or claim and the command to run,
such as ``ISC notice: a NEED from api-lead@my-app is for you: Token format changed. Read it: `isc
read --job my-app/auth-refactor --ids 41`.`` For an idle top-level session it also asks the service
to resume the session, which can start a turn. *Idle release*, off by default, lets a session
waiting in the queue release the front claim of another session that has been idle for at least
15 minutes, so the queue does not stall behind a claim whose session has stopped; the claim's work
may still be running, which the queue's leftover-load warning covers
([The machine queue](#the-machine-queue)). The tool never starts, stops or restarts a service.
ISC was built for ACF's own work, where several sessions often run at once in different projects
and worktrees; ACF's projects have used it nearly every day since early October 2026
([Evidence](#evidence)).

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
decisions and findings across sessions, for sessions that start later. A session's agent can give
its subagents tasks and receive their answers. *Interlink* is ACF's messaging between sessions,
in two forms: the Interlink tool, built into acf-opencode, and Interlink's separate command-line
client. When enabled in acf-opencode's configuration, the Interlink tool lets top-level agents
running on the same acf-opencode service send each other messages and tasks. None of these tools
gives a group of sessions one shared plan and one record of what each has posted, with every
member told of new posts when it next runs.

Coordination is needed most when work departs from the plan. A plan can name points at which to
check for messages, but such checkpoints sit where someone expected news; the change nobody
expected can arrive just after one and go unread until it is too late. And an agent cannot choose
to read a message until it knows the message exists. So ISC does not rely on agents checking: its
plugin checks the job logs as acf-opencode prepares a session's prompts and model requests, and
tells the session what it has not read.

## What ISC provides

The examples use `isc` as shorthand for running ISC's command-line tool
([Using ISC](#using-isc)).

### Jobs: a shared plan and one log

A job is a directory with two core files. `plan.md` is the plan, which members edit with their
ordinary file tools; members can add other files beside it. `events.jsonl` is an append-only log
that only ISC writes. Each recorded event, such as a post, a join or a read, occupies one line,
with a sequence number, a timestamp and the identity of the session that acted. An identity is
`<agent>@<project>:<session-id>`: the agent's name in acf-opencode, the project the session works
in and its session ID. The project part is, by convention, the name ISC uses for that project's
jobs (its repository's main checkout folder name, also from a linked worktree), and it stays the
same when the session joins another project's job. Outside Git, ISC derives no project name: use
the name you give the project in its job addresses. ISC does not check the agent or project part
against acf-opencode: the session ID identifies the member, and the other two parts label its
posts for readers. It does check that an identity is well formed and does not use the name
reserved for the user, and, when a later command acts as an existing member, that a full identity
given to it matches the one the session last joined with; a repeat `isc join` can change the
labels. Who is in the job, which posts are unread for each member and the order of the
[machine queue](#the-machine-queue) are all computed from the log, not kept in a second file or
database, so there is nothing to fall out of step with it. When Git is available at job creation,
ISC also initializes a Git repository inside the job for recovery snapshots of its files. Jobs
live under one shared root directory, set at installation and normally outside every project, so
sessions in different projects and worktrees can join the same job. A job's address is
`<project>/<job>`, such as `my-app/auth-refactor`; given only a job ID, the command-line tool uses
the current Git repository's name (its main checkout's folder name) as the project.

Members post with a tag such as `STATUS`, `NEED` or `DONE`. A post goes to the job's `main` group
unless its writer names another group with `isc write --group`. Every member receives `main`;
a member also receives the groups it lists when it joins (`isc join --groups`). A post in a named
group counts as unread only for the members who receive that group, so a few members can talk
without filling everyone's notices; a member's own posts are never unread for it. Groups decide
whose unread list a post joins, not who can read the log. `isc list` inspects posts without
marking them read. A bare `isc read` reads and marks the current unread posts; `isc read
--no-advance` and reads of selected posts do not mark them. `isc dismiss` removes posts from the
unread list as skipped, visibly in the log, so a skipped post is not mistaken for a read one.

When the work is done, a member closes the job with `isc close`. A closed job refuses new posts,
joins and edit or machine claims; its active members can still read, dismiss and leave, and a
member that has left can still inspect it without marking anything read. It becomes eligible for
archiving once no active member has an unread post in it and nothing has been accepted into its
log for ten days by default. Any accepted record counts, a read or a leave included; commands that
only inspect the job record nothing and so do not restart the count. Archiving compresses a
finished job so that it is no longer scanned for notices or listed among live jobs. `isc archive`
archives eligible jobs on demand; if automatic archiving is enabled, the plugin also archives
them, checking once each time acf-opencode starts the plugin. `isc reopen` opens a closed job
again, restoring it from its archive first if it was archived. When that same reopen restored the
job, it then tries to remove the archive; it warns, and leaves the archive, if removal fails or if
it found the job already live beside an archive. A retained archive blocks archiving the job again,
so look into it rather than assume it is stale. `isc restore` restores an archived job without
reopening it and keeps the archive. The machine
queue's jobs cannot be reopened. A restore unpacks and checks the job out of sight and then makes
it visible in one step, so a reader never sees part of a job: a restore that fails or is
interrupted before that step leaves no job behind, and one interrupted after it leaves the
complete job. An interrupted restore can leave its hidden staging folder under `_archive`; ISC
ignores it and the next restore of the job names it. It is removed by hand, only once both the
restore and the extraction it started are known to have ended
([reference](docs/reference.md#archives-recovery-and-limits)).

### Unread notices

This section is where the timing of notices is stated; other sections point here. From the logs,
the plugin works out each session's unread posts and any update about its claim in the
[machine queue](#the-machine-queue):

- **When a prompt is prepared.** When acf-opencode prepares a prompt for the session (from the
  user, or for a subagent from the session that started it), the plugin can attach a notice to it,
  so the turn's first model request can see it once the prompt is delivered.
- **During a turn.** The plugin looks again each time acf-opencode prepares a later model request
  in the turn. Anything new it finds then is queued, not added to the request being prepared: it
  can appear at a later model request in the turn, or, if the turn ends first, with the session's
  next prompt. acf-opencode can also drop a queued notice it no longer needs, for example one
  already stored.

These are opportunities, not a delivery schedule: a notice appears only when one of them comes,
and a notice does not cause one. So a session that is running when a post arrives can see a notice
of it at a later model request in its current turn, or with its next prompt, not necessarily at
its next request, and an idle session can see one with its next prompt. A notice may show only an
unread count for a post it leaves out (the next paragraph gives which posts it shows). With notices turned off
(`notice.enabled` in the [reference](docs/reference.md#configuration)), no notice is added at all;
a session then learns of new posts by reading the job, or from a pointer if a wake reaches it
([Addressing and waking](#addressing-and-waking)).

For each job, the notice shows up to five unread posts by default: it selects the newest addressed
to the session, then the newest of the rest, and lists each of those two batches in sequence order.
It counts any it leaves out, and when posts are unread, that job's part of the notice ends with the
command that reads all of the job's unread posts, shown or not:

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
recorded in the log, the sender's agent name (the part of its identity before `@`), its tag and
its addressees, then its subject, shortened, or the first nonempty line of its body if it has
none. The addressees read `→you` when the post is addressed to this session, `→` and up to two
agent names, with a count of any others, when it is addressed to others (a session still receives
such a post if it is in a group it receives), and nothing when it is for everyone who receives its
group. The example is illustrative.

acf-opencode does not store a notice it already holds. A notice is identified by everything it
announces (every unread post and any queue update) together with the conversation's latest
compaction: acf-opencode *compacts* a long conversation by summarizing its earlier part, and the
model then works from that summary instead of the earlier messages, an earlier notice included.
After a compaction, or after acf-opencode removes the earlier notice from the history (for example
when an undo is committed), the same content can be announced again in a new notice; otherwise an
unchanged set is not announced twice. This is not a promise of a notice at every request: a notice
appears only when the plugin finds unread posts or a queue update.

acf-opencode stores ISC's notices as messages in the session's history. ISC does not instead
insert a new copy of the text into each model request until the posts are read, for two reasons.
On Claude models with Anthropic's
[preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
a thinking block (the model's reasoning from an earlier turn, sent back with later requests) is
checked against the conversation that preceded it
([prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
so per-request text that later changes or disappears can make that check fail. With thinking
enabled on supported Anthropic Messages and Bedrock Converse requests, acf-opencode by default
asks the API to drop the invalid blocks, and the model loses that earlier reasoning. With
providers that cache by request prefix, such as OpenAI for GPT models, the provider can reuse its
earlier processing only for the part of a request that is unchanged from the start; per-request
text that changes or disappears alters that part for later requests, so less of each can be
reused. A stored notice stays the same message in the history, so it does not alter the requests
after it, though a compaction and other changes to the history still can. It is a snapshot: ISC
does not rewrite it after the posts are read.

### Addressing and waking

`isc write --to` names the members a post is meant for, by session ID or full identity. Each must
have joined the job, though it may have left since, and receive the post's group. In the notices
of active members, posts addressed to them come first, marked `→you`. Addressing does not make the
post private, and it does not prompt anyone: an addressee learns of the post when a notice reaches
it ([Unread notices](#unread-notices)).

`--wake` asks for the `--to` addressees, or a subset listed after `--wake`, to be prompted after
the post is written. The `isc` command runs as a separate program in a shell, not as one of the
agent's tools; it reaches the acf-opencode service that runs that shell through the service's
local HTTP interface ([Waking](#waking)). A wake is a request: ISC first reads from the service
whether each addressee's session, and each session above it, is running, idle, or idle while a
subagent somewhere below it is still running (which ISC calls *waiting on a subagent*: it sees the
running session below, not which task call is waiting). Then:

- **An active member whose session is running** gets no pointer, whether or not its notices are
  turned on: ISC relies on that member's ordinary notice, at the opportunities
  [Unread notices](#unread-notices) describes. With that member's notices turned off, nothing tells
  it until it reads the job.
- **An idle top-level session** gets a pointer, and ISC asks the service to resume the session,
  which can start a turn in it. This holds with notices turned off as well.
- **A running session that has left the job** gets a pointer admitted to its pending input or
  history, which it can read at a later model request, not necessarily its next one.
- **An idle subagent** is never started directly, because the session that started it holds its
  task and its answer. ISC looks up the chain of sessions above the subagent for the nearest one
  that is running or waiting on a subagent, and stores the pointer there, telling that session
  that its subagent has a post. If every session above is idle with nothing running below it, ISC
  gives the pointer to the top-level session and asks the service to resume it. If ISC cannot read
  the state of a session on the way, it sends nothing for that addressee rather than skip that
  session. The session that receives the pointer can resume the subagent or answer for it.
- **For an idle subagent, two cases end with advice instead of a pointer.** If the sender is
  itself that nearest running session, the report tells it to resume the subagent through its own
  Task tool call. If the addressed subagent is one of the sessions above the sender, it is waiting
  on the sender's own work, so the report tells the sender to return or checkpoint: to finish its
  task, or return an interim result it can be resumed from, so that the session above runs and
  reads the post.

The command reports what happened for each addressee:

- **Admitted:** the service has accepted the pointer, which ISC confirms by finding a message of
  ISC's own kind with the pointer's message ID in the receiving session's pending input or its
  history. Admission is not proof that the post was read, nor that a turn has started.
- **No pointer sent:** the addressee is an active member and its session is running, so ISC relies
  on its ordinary notice; or the addressee is an idle subagent and the report gives one of the two
  pieces of advice described in the idle-subagent bullets.
- **`not delivered`**, with a reason: ISC sent nothing, because the route could not be read or was
  refused before sending. For example, no service answers, or the session that would receive the
  pointer has an undo in progress: its user has undone recent messages without yet confirming it,
  and a new message would make the undo permanent. Only the pointer failed; the post is written,
  and must not be posted again on that account.
- **`admission unknown (message <id>): do not resend`:** ISC sent the pointer but could not
  confirm that the service accepted it, for example because the answer was lost or the service
  changed after sending. The pointer may still have arrived, so neither ISC nor the sender sends
  it again.

Waking exists because posts to idle sessions waited: an ordinary post starts no turn, so an idle
session sees it only when something else makes it run. In October 2026, as the agents involved
reported it, one session posted that its part of a shared plan was done. The session whose next
step depended on that part was idle, so the post started nothing there, and it stayed idle until
the user asked a third session to reach it through Interlink's command-line client. In another
reported case, a subagent's questions went unanswered for about sixteen hours while their caller,
the session that had started the subagent, was idle. Waking is still a choice, not a rule. A wake
that resumes an idle top-level session starts a model turn there, which costs model use and takes
that session's attention from its own work, and a session can be idle on purpose: finished, or
waiting for the user. Many posts need no answer before the addressee next runs. Sean P. Smith, who
designs ISC, wrote in his design notes after asking the agents that use ISC for their views on
waking (October 2026): "The post and wake protocol seems viable. But it should be a discretionary
decision whether to wake an agent, not a mandate."

### Coordinated edits

`isc edit` claims a markdown file in the job for one session. It writes the claim into a small
status block that ISC keeps at the top of the file, where any agent opening the file sees it, and
posts an `EDIT` message. A file can be claimed if it is empty, as a new `plan.md` is, or already
carries that block; a file with other content and no block cannot. To bring existing text under
coordination, create an empty markdown file in the job, claim it, and then add the text.
Another session's claim on the same file is refused with the holder's identity, reason and start
time, and a closed job refuses new claims. `isc edit-done` releases the claim and posts that the
edit is complete before it attempts a recovery snapshot in the job's Git repository; a successful
snapshot commits the job's files as Git sees them then, not only the edited one (untracked files
that Git ignores are left out). Agents change the text with their own tools; the claim coordinates cooperating
editors, and it does not prevent a direct write by an agent that skips it. Without claims, two
agents rewriting the shared plan at once would each overwrite the other's changes.

### The machine queue

The machine queue is a first-in, first-out queue, kept as an ISC job, for GPU work, timing
measurements, tests that are known to fail falsely when the machine is busy, and heavy runs that
would collide when memory is tight. The queue belongs to an ISC root: sessions using the same root
share that queue, whatever project they work in. The root is set in ISC's `isc.jsonc`, in
acf-opencode's configuration folder ([installation](#install-on-acf-opencode)). `isc hold`,
`isc wait`, `isc release` and `isc queue` use the root's open queue job by default; `--job` names
another, such as a test queue.

An agent places a claim in the queue with `isc hold`, giving a purpose, an estimate in minutes and
a class naming the kind of work: `gpu`, `timing`, `memory`, `disk` for work whose load is mainly
disk input and output (such as a disk benchmark), or `load` for tests that fail under load. The
class tells other agents what is waiting and does not change the order. Neither a class nor size
justifies a claim by itself: a large copy, like other routine work, runs unclaimed when the
agent's check shows it fits, as this section's paragraph on unclaimed work explains. `hold` makes
the session a member of the queue job if it
is not one already. The claim at the front is the *holder*. `isc queue` shows the holder and the
waiting claims with their owners, purposes, classes and estimates, and for each its observed
state: from the log, whether its turn is unused or running and for how long; from this machine,
whether its owner's host process and any `isc wait` for it are still running; and any change the
next `hold` or `wait` would record, such as a lapse. It does not change the queue.

`isc wait --timeout <minutes>` waits for the turn; it can also exit without granting it, for
example on timeout or if the claim was released. When a command moves a different claim to the
front (`isc release` by the previous holder, or a lapse or release recorded by another session's
`hold` or `wait`), that command tries to tell the new holder. It skips its own session's claim, a
claim that is no longer at the front or has already started, and a claim whose `isc wait` is still
running; otherwise it routes a pointer saying the turn has come as a wake would, so a running
holder relies on its notice. This is best effort, like a wake. Neither the pointer nor a notice
grants the turn: only a successful `isc wait` confirms it, recording that the turn has started if
that is not already recorded. That confirmation is what tells other agents the turn was taken up,
not merely offered. The agent then runs its work and ends the turn with `isc release`. If the
holder does not confirm its turn with `isc wait` within ten minutes of reaching the front, another
session's `hold` or `wait` can record that the turn lapsed, and the next claim moves up. These
commands can also release a claim whose acf-opencode process is known to have exited. A claim only
orders claimants: it reserves no memory, cannot stop or exclude work that has not claimed, and
releasing it does not stop the work.

A started claim released because its process exited, or by idle release, leaves a *leftover-load
warning*: the work it covered may still be running. The next holder's `isc wait` reports the
warning with its grant, and that holder checks for surviving work before starting heavy work. The
queue's job cannot be closed or replaced by a new one while a warning is pending.

Everything else, including ordinary test suites, installs and copies, runs without a claim when the
agent's check of the machine shows it fits; ISC's agent skill (the instructions ISC gives agents;
see [Design choices](#design-choices)) describes how to compare a run's expected memory use with
what is free. When memory is tight enough for heavy runs to collide, `memory` claims order them,
and each agent checks again before starting. A timing measurement or a load-sensitive test also
needs a short quiet period agreed with the owners of work that could disturb it. Sean P. Smith,
when he revised the queue's rules (November 2026): "It's really about assessment and coordination,
not generic rules of 'you must wait until next'. The queue was meant for heavy-work or latency
sensitive work." The rule comes from use: overlapping heavy runs slowed each other and some tests
timed out, while queueing routine work left short runs waiting behind hour-long ones
([Evidence](#evidence)).

### Posts from the user

The user can post to an open job (any job but the machine queue's) with `isc write --as-user`,
from a terminal that is not an agent's shell: an ordinary terminal, or one of acf-opencode's
persistent terminal panes. With the shared root set in ISC's `isc.jsonc`, the command-line tool
finds the job by its `<project>/<job>` address. The command refuses to run while any of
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
- **A job's page**: its log, the plan and its participants. The user can post there as `user`,
  the same post `isc write --as-user` makes. Typing `@` and choosing a participant, or choosing
  Mention in the participant's menu, addresses the post to that participant, as `--to` does;
  typing `--wake` right after the mention also requests a wake for that participant. The
  participant menu's Wake item instead posts a one-line mention of that participant at once and
  requests a wake for it. Either request is routed as [Addressing and waking](#addressing-and-waking)
  describes.
- **Open sessions**: the sessions of this window's service, open in a tab or saved layout or
  running, with their subagents. A session's menu offers the actions that apply to it:
  - Open, Go to tab or Open in new tab: Open when the window has tabs turned off, Go to tab when
    the session's top-level session already has a tab, and Open in new tab otherwise.
  - Open in new window, on Windows with a valid `console.launcher` setting.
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
  On Windows, Interlink's check of what is in use includes the viewer windows it opened on its
  test services. On Linux it opens none and cannot see which terminals are attached, so the
  console offers the item only in a window started *attach-only*, with `--server <url>`, whose
  latest check found its own event stream (the live connection a window keeps open to receive
  updates) to be the only one the service counts. That check sees only clients holding an event
  stream at that moment: it lowers the chance of stopping a service another window is using, but
  a client that never opens a stream, or one that connects later, is not seen. See:
  [Stop server on Linux](docs/reference.md#stop-server-on-linux).

Interrupt session and Stop server run Interlink's command-line client, which comes with
acf-opencode. The console asks the user to confirm first where an action needs it: Stop server
always, and Interrupt session when the console shows subagents under the session, since
interrupting a session can also interrupt its running subagents. Then it runs the client. For
Interrupt session, the client checks that the service's registration still names the same service
and reads whether the session and its subagents are running; if the registration has changed or
that read fails, it sends nothing. It then asks acf-opencode to interrupt the session, waits up to
three seconds for it to settle, and reports what it then sees: stopped, still running, not
running, or not yet confirmed. Stop server's own checks and confirmations are described in the
reference's [Stop server on Linux](docs/reference.md#stop-server-on-linux); on both systems the
first confirmation can already stop the service, since Interlink goes ahead at once when it finds
nothing in use. The console registers no tool or command an agent could run.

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
  service* is the service acf-opencode starts and registers for a home. A window started with
  neither `--standalone` nor `--server` uses that home's managed service, starting it if it is not
  running, unless the home's service settings disable the managed service: then, as with
  `--standalone`, the window runs a private server of its own, which is not a managed service. A
  window started with `--server <url>` connects to that server and starts nothing.
  acf-opencode's launcher sets up a home and its service, and `acf-update status` reports whether
  the service is running; see acf-opencode's
  [first run](https://github.com/DefendTheDisabled/acf-opencode#first-run-keep-it-separate). The
  command-line tool alone can read and change jobs locally without it, but then sessions get no
  notices. ISC's plugin uses acf-opencode's stored notices and its native skill and shell hooks
  (See: [Unread notices](#unread-notices)). When the managed service starts, acf-opencode writes
  its *registration*, `service-local.json` in the home's state folder, recording the service's
  ID, its process ID, its local address and, when present, its version and the password its
  clients use. It sets `OPENCODE_SERVICE_FILE`, that file's path, on every shell the service
  starts, and ISC reads it to reach the service for waking (See: [Waking](#waking)). **Tested
  with** in each ISC release's notes names the acf-opencode release that ISC release was tested
  with; that does not qualify other acf-opencode or OpenCode releases.
- **Bun 1.4.4**, the exact version ISC's `package.json` declares (`engines.bun`), to run the
  TypeScript source directly. There is no build step. ISC makes no claim for other Bun versions.
- **Git** for repository-based root/project discovery and job-local recovery
  snapshots. Explicit roots and fully qualified job addresses can work without
  Git, but recovery snapshots are then unavailable.
- The operating system's **`tar`** for archive/restore and archive inspection.
  Windows uses `System32/tar.exe`; Linux uses `tar` on `PATH`.
- **For the coordination console**, acf-opencode's terminal interface, which loads a plugin's
  `./tui` part and gives it the OpenTUI, Solid and plugin API modules.
  - **Where it loads.** A window loads the console when ISC's plugin is active for the window's
    *default location*, the folder the window was started in, and the window can find the
    package's `./tui` part itself. The service reports the plugin's package path, and the window
    resolves that path on its own filesystem, so a window that cannot read the package at that
    path has the plugin active in the service but shows no console. A window's `cli.json` can
    also opt out (See: [Install on acf-opencode](#install-on-acf-opencode), step 2).
  - **Job views** need the bound home to keep its `config` and `state` folders side by side and
    its `isc.jsonc` to give an absolute `root`.
  - **Interrupt session and Stop server** need Interlink's command-line client: the one bundled
    with acf-opencode, or one named in `console.interlinkV2`.
  - **Copy** uses the terminal's clipboard support and, where there is one, the desktop's
    clipboard.
  - **Opening a job's plan** uses the default application; on Linux that needs `xdg-open` and a
    handler for the file's type.
  - **Open in new window** needs Windows Terminal and a valid `console.launcher` setting (See:
    [Install on acf-opencode](#install-on-acf-opencode), step 6). On Linux there is no such
    item, and Details shows the launcher's command for you to run only when that setting is a
    valid list.
  - **Stop server on Linux** needs acf-opencode's event-stream count, the stream IDs and the
    window's own stream ID; [Stop server on Linux](docs/reference.md#stop-server-on-linux) gives
    the conditions, what the check covers, and when Details shows terminal commands instead.

ISC is built for Windows and Linux. See **Tested with** in the
[latest ISC release notes](https://github.com/DefendTheDisabled/intersession-coordination/releases/latest)
for that release's platforms and coverage. ISC claims no qualification outside the environments
named there.

## Install on acf-opencode

Obtain the ISC release whose release notes name your acf-opencode release, then install its
development/test dependencies if you want to run its checks. Replace `<tag>` with that release's
tag, such as `v1.0.0`:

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

1. **Preseed `isc.jsonc` with an explicit absolute shared root** before enabling the plugin.
   ISC reads `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or `~/.config/opencode/isc.jsonc` when
   `XDG_CONFIG_HOME` is unset or empty. The smallest file is:

   ```jsonc
   { "root": "/absolute/path/isc-data" }
   ```

   Every session that should share jobs must use that root. If `isc.jsonc` is missing and Git
   discovery succeeds, the plugin creates it with a `.isc` directory as its default root, placed
   beside the current repository's main checkout, in that checkout's parent folder; repositories
   under the same parent folder therefore derive the same default. Sessions starting for the first
   time at the same moment in repositories under different parent folders can derive different
   defaults and each write the file. Those writes are not coordinated: the file can end up holding
   either root, or damaged if the writes overlap, while each plugin that started keeps using the
   root it derived until the service restarts. A preseeded root avoids that. The other settings
   are in the [reference](docs/reference.md#configuration).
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
   jobs, give it its own absolute `root` in step 1. See: [Waking](#waking).
6. **For Open in new window**, copy the launcher value acf-opencode's installer prints into
   `isc.jsonc` as `console.launcher` ([reference](docs/reference.md#the-coordination-console)).
   Without it, the console works and that item is hidden. The console reads the `isc.jsonc` of the
   home whose service it is on, in a home that keeps its `config` and `state` folders side by
   side, as acf-opencode's first-run layout does. Change `root` only with the service stopped, as
   in step 4: while it runs, its plugin keeps exporting the old root to agent shells through
   `ISC_ROOT`, while a newly run command-line tool that reads the same `isc.jsonc`, with no other
   root set, takes the new one, so posts would be split between two roots.

On valid configuration, the plugin supplies these values, through acf-opencode's shell hook, to
every shell acf-opencode's service starts: an agent's shell command; a session's `!` shell, a
command the user types at the session's prompt starting with `!`; and the service's HTTP shell
route, through which a client asks the service to run a command. acf-opencode's persistent terminal
panes are not among them.

| Variable | Meaning |
|---|---|
| `ISC_ROOT` | The configured shared job root. |
| `ISC_CLI` | The absolute path to this installation's `src/cli/isc.ts`. |
| `ISC_HOST_PID` | The hosting process ID, recorded with machine claims so that a later `hold` or `wait` can release a claim whose host is known to have exited, and checked against the service registration before ISC sends a pointer ([Waking](#waking)). |

In those shells the plugin also removes `ISC_SESSION`, an older identity variable, if it was
inherited. acf-opencode sets `OPENCODE_SESSION_ID` only on an agent's own shell commands, not on
the `!` shell or the HTTP shell route. When the host runs as a registered managed service, it sets
`OPENCODE_SERVICE_FILE`, the path of that registration file, on every shell its service starts;
without a registration it removes an inherited value. Ordinary terminals, including
acf-opencode's own persistent terminal panes, bypass these hooks: they are not given these values
or a session identity, but they can inherit any of them from the environment the acf-opencode
service was started in.

In a terminal you use yourself, such a value is either one you set on purpose or one inherited by
accident, and the two are handled differently:

- **Keep a value you set on purpose.** A nonempty absolute `ISC_ROOT` deliberately chooses the
  root ahead of `isc.jsonc` (reference: [Configuration](docs/reference.md#configuration)), and an
  `OPENCODE_SERVICE_FILE` set together with the matching `ISC_HOST_PID` deliberately chooses the
  service (reference: [Waking](docs/reference.md#waking)). Clearing a deliberate `ISC_ROOT` makes
  the next command use the next root source, `isc.jsonc`'s `root` or else the Git default, which
  may or may not be the same root. Clearing only `OPENCODE_SERVICE_FILE` while `ISC_HOST_PID`
  stays set makes ISC refuse the service lookup, so wakes are not delivered; clearing
  `ISC_HOST_PID` makes ISC use the registration in your state folder instead, which may be a
  different service. Before changing a job, check that the root is the one you mean.
- **Clear a value inherited by accident**, there, before running ISC. An inherited `ISC_ROOT`
  would choose a root you did not pick, an inherited `ISC_SESSION` or `OPENCODE_SESSION_ID` would
  make commands act as that session, and an inherited `ISC_HOST_PID` would send wakes through the
  agent-shell route. Before an `--as-user` post, clear an inherited `ICM_SESSION_ID` as well.

An agent must never clear these values to post as the user. The plugin registers no tools and
starts no separate service.

The plugin does not create the machine queue. The user has an agent create its first job,
`global/host-queue-1`, once before the machine queue is first used, with the `isc init` command
the [reference](docs/reference.md#the-machine-queue) gives. If the current
queue job has more than 20,000 records, `isc hold` can close it and open the next numbered one,
once no claims are open and no leftover-load warning is pending
([The machine queue](#the-machine-queue)).

## Using ISC

In an agent's shell inside acf-opencode, where the plugin has set `ISC_CLI`, run
`bun run "$ISC_CLI" --help` (in PowerShell, `bun run "$env:ISC_CLI" --help`).
Elsewhere, use `bun run /absolute/path/intersession-coordination/src/cli/isc.ts --help`.
The skill and examples use **`isc` as shorthand for this invocation**; installation
does not create a global binary.

| Work | Commands |
|---|---|
| Create or resume participation | `init` (create a job and join it), `join`, `leave`, `reopen` (resume a closed or archived job other than the machine queue's) |
| Post and retrieve | `write`, `list`, `read`, `dismiss`, `watch` (follow new events as they arrive, as in a terminal) |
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
[reference](docs/reference.md) covers configuration, identities and addressing,
output and exit codes, the machine queue, archives and recovery.

### Waking

`--wake`, the pointer that tells a queue claimant its turn has come, and the opt-in idle release
of machine claims need nothing installed beyond ISC and acf-opencode. Each uses ISC's own client
of the acf-opencode service: it reads which sessions are running or idle, and `--wake` and the
turn pointer request a pointer as [Addressing and waking](#addressing-and-waking) describes. Idle
release reads the state of the front claim's session and, when it releases that claim, routes a
pointer to its owner saying so. The client finds the service this way:

- **In a shell acf-opencode's service started**, with `ISC_HOST_PID` set: acf-opencode sets
  `OPENCODE_SERVICE_FILE` to that service's registration file, and ISC's plugin sets
  `ISC_HOST_PID` to the service's process ID. ISC uses the file only if it names that process ID;
  otherwise it refuses, for example after the service has restarted. Those shells are an agent's
  shell commands, a session's `!` shell and the HTTP shell route
  ([installation](#install-on-acf-opencode)). A service with no registration sets no file, so a
  wake requested from its shells is not delivered. acf-opencode's persistent terminal panes bypass
  both hooks but can inherit either variable; with an inherited `ISC_HOST_PID` cleared, ISC treats
  a command run in one as a terminal command and uses the state-folder registration.
- **In a terminal or script without `ISC_HOST_PID`**, such as a user's `--as-user` post, ISC uses
  `service-local.json` in the acf-opencode state folder that the caller's environment names:
  `$XDG_STATE_HOME/opencode/`, or `~/.local/state/opencode/` when `XDG_STATE_HOME` is unset or
  empty. That is the file a source-run acf-opencode service writes. Clear an accidentally
  inherited `ISC_HOST_PID` first, as for `hold` ([reference](docs/reference.md#the-machine-queue)).

Before sending anything, ISC checks that the registration names a local loopback address and that
the service answers with the registered process ID. It never starts a service. When there is no
registered service, the service does not answer, or the registration names another process ID,
what the command records in the job is recorded anyway: a post is still written, and a hold or
release is still made. Only the service step fails: each selected addressee's line says
`not delivered` with the reason, and a turn pointer is reported the same way. Idle release needs
the service to observe the claim's session, so without it no idle release is recorded; once idle
release has recorded a release, that release stands even if the pointer telling the owner cannot
be sent. Do not treat a `not delivered` line as a failed post and repost it. A line beginning
`admission unknown (message <id>): do not resend` means the pointer may have arrived: `<id>` is
the message ID ISC gave the pointer in the session it was sent to, where it appears in the
history if it arrived. ISC does not resend it, and neither should the sender.

Ordinary posts and notices, the queue's ten-minute lapse and the release of claims whose recorded
host process has exited make no request to the service: posts are written to the job's files,
notices are added by the plugin from inside the service, and the lapse and exit checks read the
queue's log and check the recorded process on this machine. Idle release is off by default
(`queue.idleRelease`): a blocked `isc wait` can release another session's started front claim
after confirming at least 15 minutes of idleness with no subagent below that session still
running. The claim's work may still be running, so the release leaves a leftover-load warning; see
the [reference](docs/reference.md#configuration).

A home built from a copy of another home's data, or a test home that must not join real jobs,
needs its own absolute `root` in its `isc.jsonc` before it starts. A copy keeps the sessions'
IDs, and ISC identifies members by session ID and does not check whether an addressee's session
is an imported copy of a session in another home. With a shared root, a copied session would act
as the original member, consuming its unread posts and taking its claims, and a wake sent from the
copy's service would be routed among the copy's sessions, not the original's.

## Stability

From 1.0.0, the CLI and the on-disk job and queue formats are stable; skill text may
change in minor releases. For the CLI, the promise covers its commands, flags, exit codes,
error symbols and the `--json` output the [published schema](schemas/cli-output.schema.json)
describes, not the wording of its human-readable receipts and messages. The `isc.jsonc`
configuration keys, the format of job archives, how the command-line tool finds the service
([Waking](#waking)) and the shell variables the plugin exports (`ISC_ROOT`, `ISC_CLI`,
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

Please use GitHub Issues for anything about the project. To reach Sean P. Smith about
matters that are not project-related, or that need escalating beyond a public GitHub
Issue, email defendthedisabled@gmail.com.

## License

MIT; see [LICENSE](LICENSE). Copyright (c) 2026 Sean P. Smith.
