# InterSession Coordination (ISC)

ISC is peer coordination for AI agent sessions working related streams of work at the same time,
across projects and Git worktrees, with no coordinator. It is a plugin for
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode), a fork of
[OpenCode](https://opencode.ai) v2, the open source AI coding agent, together with a command-line
tool that agents run from their shells. In this README, `isc` is shorthand for running that tool;
see [Using ISC](#using-isc).

- **Jobs.** A *job* is a directory under one shared ISC root, set at installation: a *plan*
  (`plan.md`) that its members edit, and an append-only *log* (`events.jsonl`) that only ISC
  writes and from which it computes who is in the job and which posts are unread for each member.
  Sessions join as *members* and write tagged *posts* (`NEED`, `STATUS`, `DONE` and others).
  `isc edit` claims a markdown file in the job, such as the plan, so cooperating agents do not
  overwrite each other's changes.
- **Unread notices.** The plugin tells each active member about its unread posts in a *notice* that
  acf-opencode stores in the session's history, when a prompt reaches the session and while it
  works, so no agent has to remember to check. A notice does not wake an idle session.
- **Addressing and waking.** `isc write --to` names the members a post is for, without making it
  private; their notices give it priority within the job, marking it `→you` if shown. `--wake`
  asks ISC to prompt the named addressees, or a specified subset. ISC sends that prompt itself,
  through the acf-opencode service its sessions run on. Without `--wake`, a post prompts no one.
  See: [Waking](#waking).
- **The machine queue.** A first-in, first-out queue, kept in the current `global/host-queue-<n>`
  job, for work that needs the machine to itself: GPU runs, timing measurements, load-sensitive
  tests and heavy runs that would collide when memory is tight. An agent places a *claim* with
  `isc hold`, waits for and confirms its turn with `isc wait`, and ends it with `isc release`. The
  queue orders claimants; it does not keep other work off the machine.
- **User posts.** A person can post to an open job, other than the machine queue's, from a
  non-agent terminal with `isc write --as-user`.

ISC needs acf-opencode's stored notices, which add a notice to a session's history as a message
rather than inserting a fresh copy into each model request ([Unread notices](#unread-notices)
explains why); stock OpenCode and other coding agents are not supported. Without the plugin, the
command-line tool still reads and writes jobs, but sessions get no notices.

Basic ISC needs no other part of the
[Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework),
the framework for long, complex work by teams of AI agents that acf-opencode was made for
([why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists)).
For [waking](#addressing-and-waking), prompting a machine-queue claimant when its turn comes, and
the optional [idle release](docs/reference.md#configuration) of machine claims, ISC's command-line
tool talks to the acf-opencode service its sessions run on, over that service's local HTTP
interface: it reads session state and asks the service to admit a one-line pointer
([Waking](#waking)). It never starts, stops or restarts a service. ISC was built for ACF's own work, where several sessions often run at once in different
projects and worktrees; ACF's projects have used it nearly every day since early October 2026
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
running on the same acf-opencode service (the background process that runs its sessions) send
each other messages and tasks. None of these tools gives a group of sessions one shared plan and
one record of what each has posted, with every member told of new posts when it next runs.

Coordination is needed most when work departs from the plan. A plan can name points at which to
check for messages, but such checkpoints sit where someone expected news; the change nobody
expected can arrive just after one and go unread until it is too late. And an agent cannot choose
to read a message until it knows the message exists. So ISC does not rely on agents checking: its
plugin checks the job logs when acf-opencode prepares a prompt and while it prepares ordinary model
requests, and tells the session what it has not read.

## What ISC provides

The examples use `isc` as shorthand for running ISC's command-line tool
([Using ISC](#using-isc)).

### Jobs: a shared plan and one log

A job is a directory with two core files. `plan.md` is the plan, which members edit with their
ordinary file tools; members can add other files beside it. `events.jsonl` is an append-only log
that only ISC writes. Each recorded event, such as a post, a join or a read, occupies one line,
with a sequence number, a timestamp and the identity of the session that acted
(`<agent>@<project>:<session-id>`: the agent's name in acf-opencode, the project it started in and
its session ID). Who is in the job, which posts are unread for each member and the order of the
[machine queue](#the-machine-queue) are all computed from the log, not kept in a second file or
database, so there is nothing to fall out of step with it. When Git is available at job creation, ISC also
initializes a Git repository inside the job for recovery snapshots of its files. Jobs live under
one shared root directory, set at installation and normally outside every project, so sessions in
different projects and worktrees can join the same job. A job's address is `<project>/<job>`, such
as `my-app/auth-refactor`; given only a job ID, the command-line tool uses the current Git
repository's name (its main checkout's folder name) as the project.

A member is *active* from joining until it leaves. Members post with a tag such as `STATUS`,
`NEED` or `DONE`. Every member subscribes to the job's `main` group; a post sent to a named group
counts as unread only for members who chose that group when joining, so a few members can talk
without filling everyone's notices. Groups decide whose
unread list a post joins, not who can read the log. `isc list` inspects posts without marking them
read. A bare `isc read` reads and marks the current unread posts; `isc read --no-advance` and reads
of selected posts do not mark them. `isc dismiss` removes posts from the unread list as skipped,
visibly in the log, so a skipped post is not mistaken for a read one.

When the work is done, a member closes the job. A closed job becomes eligible for archiving once
no active member has an unread post in it and the job has been inactive for ten days by default.
Archiving compresses a finished job so that it is no longer scanned for notices or listed among
live jobs. `isc archive` archives eligible jobs on demand; if automatic archiving is enabled, the
plugin also archives them, checking once each time acf-opencode starts the plugin. Any job other
than the machine queue's can be reopened later, restored from its archive first if needed. A
restore unpacks and checks the job out of sight and then makes it visible in one step, so a reader
never sees part of a job, and a failed or interrupted restore leaves no partial job behind. An
interrupted restore can leave its hidden staging folder under `_archive`; ISC ignores it, and the next restore
names it as possibly still in use, for you to remove once no restore is running ([reference](docs/reference.md#archives-recovery-and-limits)).

### Unread notices

From the logs, the plugin works out each session's unread posts and any update about its claim in
the [machine queue](#the-machine-queue). When acf-opencode prepares a prompt for the session (from
the user, or for a subagent from the session that started it), the plugin can attach a notice to
it, so the first model request sees it. When the plugin finds something new while a later model
request is being prepared, it queues a notice that appears in a following request, not that one;
if the turn ends first, the notice waits for the session's next input. acf-opencode does not store
the same notice twice, though after acf-opencode compacts a conversation ISC can announce the same
unread posts again. For each job, the notice selects up to five unread posts by default,
preferring the newest addressed to the session and then the newest of the rest, and when posts are
unread it ends with the command that reads all of them:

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
recorded in the log, the sender's agent name (the part of its identity before `@`), its tag, the
addressee (`→you` here; none means the post is for everyone who receives its group) and its
subject, shortened, or the first nonempty line of its body if it has none. The example is
illustrative.

acf-opencode stores ISC's notices as messages in the session's history. ISC does not instead
insert a new copy of the text into each model request until the posts are read, for two reasons.
On Claude models with Anthropic's
[preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
a thinking block (the model's reasoning from an earlier turn, sent back with later requests) is
checked against the conversation that preceded it
([prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
so per-request text that later changes or disappears can make that check fail. With thinking
enabled on supported Anthropic Messages and Bedrock Converse requests, acf-opencode by default
asks the API to drop the invalid blocks, and the model loses that earlier reasoning. On GPT
models, per-request text can reduce prompt-cache reuse. A stored notice is a snapshot: ISC does
not rewrite it after the posts are read.

### Addressing and waking

`isc write --to` names the members a post is meant for, by session ID or full identity. Each must
have joined the job and be subscribed to the post's group. In the notices of active members, posts
addressed to them come first, marked `→you`. Addressing does not make the post private, and it
does not prompt anyone; an idle session sees the post when it next runs.

`--wake` asks for the `--to` addressees, or a subset listed after `--wake`, to be prompted after
the post is written. The `isc` command runs as a separate program in a shell, not as one of the
agent's tools; it reaches the acf-opencode service that runs that shell through the service's
local HTTP interface ([Waking](#waking)). ISC can ask that service to start a turn in an idle
top-level session, beginning with a one-line pointer to the post. For an
active member whose session is running, ISC sends no separate pointer; it relies on the member's
ordinary notice. ISC never starts a subagent directly: for a subagent that is not running, it may
give the pointer to a session higher in the chain that started it, as far up as the top-level
session, which can resume the subagent or answer. The command reports, for each addressee, what
happened: a pointer accepted by acf-opencode, no pointer sent because ISC relies on the ordinary
notice, `not delivered` because routing or delivery could not be completed, or acceptance
uncertain. An accepted pointer is not proof that the post was read. An uncertain one may still
have arrived, so the sender must not resend it.

Waking exists because posts to idle sessions waited: an ordinary post starts no turn, so an idle
session sees it only when something else makes it run. In October 2026, as the agents involved
reported it, one session posted that its part of a shared plan was done. The session whose next
step depended on that part was idle, so the post started nothing there, and it stayed idle until
the user asked a third session to reach it through Interlink's command-line client. In another
reported case, a subagent's questions went unanswered for about sixteen hours while their caller,
the session that had started the subagent, was idle. Waking is still a choice, not a rule. Sean P.
Smith, who designs ISC, wrote in his design notes after asking the agents that use ISC for their
views on waking (October 2026): "The post and wake protocol seems viable. But it should be a
discretionary decision whether to wake an agent, not a mandate."

### Coordinated edits

`isc edit` claims a markdown file in the job for one session. It writes the claim into a small
status block that ISC keeps at the top of the file, where any agent opening the file sees it, and
posts an `EDIT` message. A file can be claimed if it is empty, as a new `plan.md` is, or already
carries that block; a file with other content and no block cannot.
Another session's claim on the same file is refused with the holder's identity, reason and start
time. `isc edit-done` releases the claim and posts that the edit is complete before it attempts a
recovery snapshot in the job's Git repository; a successful snapshot preserves the plan as it was
at that commit. Agents change the text with their own tools; the claim coordinates cooperating
editors, and it does not prevent a direct write by an agent that skips it. Without
claims, two agents rewriting the shared plan at once would each overwrite the other's changes.

### The machine queue

The machine queue is a first-in, first-out queue, kept as an ISC job, for GPU work, timing
measurements, tests that are known to fail falsely when the machine is busy, and heavy runs that
would collide when memory is tight. The queue belongs to an ISC root: sessions using the same root
share that queue, whatever project they work in. The root is set in ISC's `isc.jsonc`, in
acf-opencode's configuration folder ([installation](#install-on-acf-opencode)).

An agent places a claim in the queue with `isc hold`, giving a purpose, an estimate in minutes and
a class naming the kind of work (`gpu`, `timing`, `memory`, `disk`, or `load` for tests that fail
under load); the class tells other agents what is waiting and does not change the order. The claim
at the front is the *holder*. `isc queue` shows the holder and the waiting claims with their
owners, purposes, classes, estimates and observed state, so an agent can judge what it would wait
behind; it does not change the queue. `isc wait --timeout <minutes>` waits for the turn; it can
also exit without granting it, for example on timeout or if the claim was released. A notice can
tell the holder that its turn has come, but only a successful `isc wait` confirms the turn,
recording that it has started if that is not already recorded. That confirmation is what tells
other agents the turn was taken up, not merely offered. The agent then runs its work and ends the
turn with `isc release`. If the holder does not confirm its turn with `isc wait` within ten
minutes of reaching the front, another session's `hold` or `wait` can record that the turn lapsed,
and the next claim moves up. These commands can also release a claim whose acf-opencode process is
known to have exited. A claim only orders claimants: it reserves no memory, cannot stop or exclude
work that has not claimed, and releasing it does not stop the work.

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

A person can post to an open job (any job but the machine queue's) from an ordinary terminal with
`isc write --as-user`; with the shared root set in ISC's `isc.jsonc`, the command-line tool finds
the job by its `<project>/<job>` address. The post is recorded in the
`main` group as `user@human:user`, tagged `NOTE` by default. Active members can see it in their
ordinary unread notices when notices are enabled; a post without `--wake` prompts no one. A user
post lets the user tell all the sessions in a job something at once, rather than each in turn.

### The coordination console

ISC's package has a second part, the coordination console, which acf-opencode's terminal
interface loads in a window where ISC's plugin is active (See:
[Install on acf-opencode](#install-on-acf-opencode), step 2). The console shows the user what the
sessions are coordinating, inside the window the user already works in:

- **Jobs**: the sidebar's recent jobs and `/jobs`, a searchable list of open and archived jobs.
- **A job's page**: its log, the plan and its participants. The user can post there as `user`,
  mention a participant with `@` and wake one, the same post `isc write --as-user` makes.
- **Open sessions**: the sessions of this window's service, open in a tab or saved layout or
  running, with their subagents. A session's menu offers the actions that apply to it: Open, Go
  to tab or Open in new tab, following the window's tabs; Open in new window, on Windows with a
  valid `console.launcher` setting; Interrupt session, for a running session when the window is
  bound to its service's home and Interlink's command-line client is available; Details; and
  Copy session ID.
- **Stop server**, offered only for a test service Interlink started and owns, never for the
  shared service of an acf-opencode *home* (one installation's configuration, state and data
  folders, with the one service that runs its sessions). On Linux it also needs a window started
  attach-only whose fresh check shows its own event stream is the only one the service counts.
  See: [Stop server on Linux](docs/reference.md#stop-server-on-linux).

Interrupt session and Stop server run Interlink's command-line client, which comes with
acf-opencode. The console asks the user to confirm first where an action needs it (Stop server
always, Interrupt session when the session has subagents), then runs the client, which rechecks
the service and performs the action. The console registers no tool or command an agent could run.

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
console's tests run its code on fixtures and, with `ACF_SRC` set, against acf-opencode's own Solid
build, transform and dialogs; they do not test its rendering in a terminal (See:
[Development](#development)). The systems, the acf-opencode and Bun versions and the test counts
for each release are under **Tested with** in its release notes; see the
[latest ISC release notes](https://github.com/DefendTheDisabled/intersession-coordination/releases/latest).

## Requirements and compatibility

- **acf-opencode, run from source as its managed service**, for full ISC integration. The
  command-line tool alone can read and change jobs locally without it, but then sessions get no
  notices. ISC's plugin uses acf-opencode's stored notices and its native skill and shell hooks (See:
  [Unread notices](#unread-notices)). Waking from an agent shell relies on the managed service's
  registration: acf-opencode sets `OPENCODE_SERVICE_FILE`, the path of that registration, on the
  service's shells, and ISC reads it to reach the service (See: [Waking](#waking)). **Tested with** in each ISC release's notes names
  the acf-opencode release that ISC release was tested with; that does not qualify other
  acf-opencode or OpenCode releases.
- **Bun 1.4.4**, the exact version ISC's `package.json` declares (`engines.bun`), to run the
  TypeScript source directly. There is no build step. ISC makes no claim for other Bun versions.
- **Git** for repository-based root/project discovery and job-local recovery
  snapshots. Explicit roots and fully qualified job addresses can work without
  Git, but recovery snapshots are then unavailable.
- The operating system's **`tar`** for archive/restore and archive inspection.
  Windows uses `System32/tar.exe`; Linux uses `tar` on `PATH`.
- **For the coordination console**, acf-opencode's terminal interface, which loads a plugin's
  `./tui` part and gives it the OpenTUI, Solid and plugin API modules. The console loads where
  ISC's plugin is active for the window's default location and its `./tui` part resolves locally,
  unless the window's `cli.json` opts out (See: [Install on acf-opencode](#install-on-acf-opencode),
  step 2). Its job views need the bound home to keep its `config` and `state` folders side by side
  and its `isc.jsonc` to give an absolute `root`. Interrupt session and Stop server also need
  Interlink's command-line client: the one bundled with acf-opencode, or one named in
  `console.interlinkV2`. Copy uses the terminal's clipboard support and, where there is one, the
  desktop's clipboard. Opening a job's plan uses the default application; on Linux that needs
  `xdg-open` and a handler for the file's type. Open in new window needs Windows Terminal and a
  valid `console.launcher` setting (See: step 6); on Linux there is no such item, and Details
  shows the launcher's command only when that setting is valid. Stop server on Linux needs
  acf-opencode's event-stream count, the stream IDs and the window's own stream ID, along with the
  conditions in [The coordination console](#the-coordination-console). For an Interlink-owned
  test service whose latest check refused the button, Details gives that check's reason; terminal
  commands appear only in the cases the reference describes (See:
  [Stop server on Linux](docs/reference.md#stop-server-on-linux)).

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

1. **Preseed `isc.jsonc` with an explicit absolute shared root** before enabling the plugin.
   ISC reads `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or `~/.config/opencode/isc.jsonc` when
   `XDG_CONFIG_HOME` is unset or empty. The smallest file is:

   ```jsonc
   { "root": "/absolute/path/isc-data" }
   ```

   Every session that should share jobs must use that root. If `isc.jsonc` is
   missing and Git discovery succeeds, the plugin creates it with a `.isc`
   directory beside the main checkout as its default root; if sessions in
   different repositories start for the first time at the same moment, they can
   derive different defaults. The other settings are in the
   [reference](docs/reference.md#configuration).
2. Add the **package directory**, not a TypeScript file, to the `plugins` list in
   acf-opencode's global configuration file, `opencode.json` or `opencode.jsonc` in its
   configuration directory (by default the same directory as `isc.jsonc`; acf-opencode's
   `acf-update status` prints it, and its `acf/config/opencode.example.jsonc` is the file to start
   from). This home-wide file, not a project's own `opencode.json`, supplies the entry to every
   project and location by default; a location's own configuration can still remove it, and a
   load can fail. A window loads the console when ISC is active for the window's default location
   and the package's `./tui` part resolves locally, unless its `cli.json` opts out with
   `"-acf.coordination-console"`. Merge this entry with the plugins you already use:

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
   last entry of `cli.json`'s `plugins` list; that does not disable the plugin.
3. **Do not copy the skill into the config skills directory.** The plugin
   registers `sub-intersession-coordination` natively from its own template.
   A skill with the same ID in acf-opencode's configured skills directory
   overrides that registered skill.
4. Start, or restart, acf-opencode (the *host*) from an environment without `ISC_SESSION`,
   `OPENCODE_SESSION_ID` or `ISC_HOST_PID` set, as they would be if it were launched
   from inside another agent's shell. The first two identify an agent's session and
   the third the host process its machine claims belong to; inherited from a launcher, they would
   misattribute posts and claims. Confirm that the native skill appears in the
   host's skill list.
5. If this home was built from a copy of another home's data, or must not join another home's
   jobs, give it its own absolute `root` in step 1. See: [Waking](#waking).
6. **For Open in new window**, copy the launcher value acf-opencode's installer prints into
   `isc.jsonc` as `console.launcher` ([reference](docs/reference.md#the-coordination-console)).
   Without it, the console works and that item is hidden. The console reads the `isc.jsonc` of the
   home whose service it is on, in a home that keeps its `config` and `state` folders side by
   side, as acf-opencode's first-run layout does; edit `root` only while that service is stopped.

On valid configuration, the plugin supplies these values to the shells that agents
run commands in, through acf-opencode's shell hook:

| Variable | Meaning |
|---|---|
| `ISC_ROOT` | The configured shared job root. |
| `ISC_CLI` | The absolute path to this installation's `src/cli/isc.ts`. |
| `ISC_HOST_PID` | The hosting process ID, recorded with machine claims so that a later `hold` or `wait` can release a claim whose host is known to have exited, and checked against the service registration before ISC sends a pointer ([Waking](#waking)). |

In those shells the plugin also removes `ISC_SESSION`, an older identity variable, if it was
inherited. The host's agent shell tool supplies `OPENCODE_SESSION_ID` separately. When the host
runs as a registered managed service, it sets `OPENCODE_SERVICE_FILE`, the path of that
registration file, on every shell command its service runs; without a registration it removes an
inherited value. Ordinary terminals, including acf-opencode's own persistent terminal panes,
bypass these hooks: they are not given these values or a session identity, but they can inherit
any of them from the environment the acf-opencode service was started in. Clear an inherited
`ISC_HOST_PID` before running ISC from one (See: [Waking](#waking)). The plugin registers no tools
and starts no separate service.

The plugin does not create the machine queue. The installer or operator creates its
first job, `global/host-queue-1` (`global` is a project namespace shared by all
projects), once before the machine queue is first used, with the `isc init` command the
[reference](docs/reference.md#the-machine-queue) gives. If the current queue job has
more than 20,000 records, `isc hold` can close it and open the next numbered one, once
no claims are open and no leftover-load warning is pending.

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
after replacing the angle-bracket placeholders: use each session's real agent name, and take its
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
of machine claims need nothing installed beyond ISC and acf-opencode. ISC's command-line tool
reads session state from the acf-opencode service its sessions run on and asks that service to
admit a one-line pointer, over the service's local HTTP interface. It finds the service this way:

- **In an agent shell** of a registered managed service, acf-opencode sets
  `OPENCODE_SERVICE_FILE` to that service's registration file, and ISC's plugin sets
  `ISC_HOST_PID` to the service's process ID. ISC uses the file only if it names that process ID;
  otherwise it refuses, for example after the service has restarted. acf-opencode sets the file on
  every shell command its service runs: agent shells, a session's `!` shell and its HTTP shell
  route. A service with no registration sets none, so a wake requested from its shells is not
  delivered. acf-opencode's persistent terminal panes bypass both hooks but can inherit either
  variable; with an inherited `ISC_HOST_PID` cleared, ISC treats a command run in one as a
  terminal command and uses the state-folder registration.
- **In a terminal or script without `ISC_HOST_PID`**, such as a user's `--as-user` post, ISC uses
  `service-local.json` in the acf-opencode state folder that the caller's environment names:
  `$XDG_STATE_HOME/opencode/`, or `~/.local/state/opencode/` when `XDG_STATE_HOME` is unset or
  empty. That is the file a source-run acf-opencode service writes. Clear an inherited
  `ISC_HOST_PID` first, as for `hold` ([reference](docs/reference.md#the-machine-queue)).

Before sending anything, ISC checks that the registration names a local loopback address and that
the service answers with the registered process ID. It never starts a service. With no registered
service, or one that does not answer, the post is still written and each selected addressee's line
says `not delivered` with the reason: only the prompt was not sent. Do not treat that as a failed
post and repost it. A line beginning `admission unknown (message <id>): do not resend` means the
pointer may have arrived; ISC does not resend it, and neither should the sender.

Ordinary posts and notices, the queue's ten-minute lapse and the release of claims whose recorded
host process has exited do not use the service. Idle release is off by default
(`queue.idleRelease`: a blocked `isc wait` can release another session's started front claim
after confirming at least 15 minutes of idleness with no busy work below that session; see the
[reference](docs/reference.md#configuration)).

A home built from a copy of another home's data, or a test home that must not join real jobs,
needs its own absolute `root` in its `isc.jsonc` before it starts: ISC does not check whether an
addressee's session is an imported copy of a session in another home.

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

The console's host-coupled tests and typecheck need an acf-opencode source checkout with its
packages installed. Name it in `ACF_SRC`, by its absolute path; without it those tests are skipped.
An `ACF_SRC` that does not name an installed checkout fails a test and the typecheck instead:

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
