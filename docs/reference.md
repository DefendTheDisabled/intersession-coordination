# ISC reference

This page covers what the [README](../README.md) leaves out: configuration, the shell variables,
identities and addressing, when a notice reaches a session and why notices are stored, output and
exit codes, waking and its
routing, the machine queue, archives and recovery, and the coordination console. Every
command also has `--help`, and agents learn ISC from the `sub-intersession-coordination` skill
the plugin registers. Terms the README defines (session, subagent, service, home, managed service,
registration, member, active member, pointer, compaction, test service Interlink owns, and a
console *bound* to a home) keep their meaning here. Where the README summarizes a mechanism this page details, this page is the full
statement.

**Contents:** [Configuration](#configuration) · [Shell variables](#shell-variables) ·
[Jobs, identities and addressing](#jobs-identities-and-addressing) ·
[Posts, reading and notices](#posts-reading-and-notices) · [Output and exit codes](#output-and-exit-codes) ·
[Posts from the user](#posts-from-the-user) · [Waking](#waking) ·
[The machine queue](#the-machine-queue) · [Archives, recovery and limits](#archives-recovery-and-limits) ·
[The coordination console](#the-coordination-console)

## Configuration

ISC reads `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or
`~/.config/opencode/isc.jsonc` when `XDG_CONFIG_HOME` is unset or empty; an
`XDG_CONFIG_HOME`, or a home folder standing in for it, that is not a full path is refused. A
*full path*, here and below, names one fixed folder from any current folder and drive:
- on Windows, a path from a drive's root (`C:\…`) or from a share with its server and share name
  (`\\server\share\…`). `\x`, `/x`, `C:x` and `C:` depend on the current drive or its current
  folder, and `\\server` names no share, so they are refused;
- on Linux, a path from `/`;
- with no `.` or `..` part anywhere, so that the path ISC uses is the one it spells: ISC does not
  resolve dots itself, and systems resolve them differently (in a device-namespace path,
  `\\?\UNC\server\share\..\other`, `..` can even leave the share).

Windows device-namespace paths (`\\?\…`, `\\.\…`) are refused too: ISC does not handle them, since
their prefixes skip Windows' own path handling, so give the same folder as `C:\…` or
`\\server\share\…`. A volume with neither a drive letter nor a share needs a drive letter or a
folder it is mounted on first. A home folder that
stands in for `XDG_CONFIG_HOME` or `XDG_STATE_HOME` is checked as it is, before anything is joined
to it. Each refusal says which rule the value broke.

JSON comments and trailing commas are supported, and so is one UTF-8 byte-order mark at the start
of the file, as Windows Notepad saves one. The file must be UTF-8: bytes that are not, such as a name
saved in a Windows code page, refuse it. Only a file that is positively absent gives the defaults, in a folder ISC
can reach: a link or junction at `isc.jsonc`, or at a folder above it, whose target is gone refuses
the file, as does one that cannot be read or a path on a volume that is not connected.

```jsonc
{
  "root": "/absolute/path/isc-data",
  "notice": { "enabled": true, "maxItems": 5, "maxSubjectChars": 80 },
  "message": { "maxBodyChars": 8000, "maxSubjectChars": 120 },
  "archive": { "enabled": true, "minDormantDays": 10 },
  "queue": { "idleRelease": false, "memoryMonitor": false, "memoryLineMiB": 0 }
}
```

Use an absolute Windows path such as `"C:/coordination/isc-data"` on Windows.
The displayed values are the defaults apart from the explicit root.

- `notice.enabled` turns the plugin's notices on or off: the unread posts and the queue lines
  about a session's own claim (its turn, a lapse, a release). It does not affect the shell
  exports, and it does not stop an explicit wake: a wake can still reach an idle top-level session
  or a session that has left the job. But ISC sends a running active member no pointer whatever
  the setting, and leaves it to its notice instead, so with notices off such a member learns of
  the post only when it reads the job; the wake's report then says notices are off in the settings
  that command read. `maxItems` is per job; both notice limits must be positive integers.
- `message.maxBodyChars` can be set from 1 to 8000, and `maxSubjectChars`, which also limits titles,
  notes, reasons and hold purposes, to 1 or more. Each sets a maximum, not a minimum length for a
  post. 8000 is what one command line reliably carries; a lower cap is a site's own policy, and
  short caps leave little room for ordinary titles and reasons. The subjects and reasons ISC writes
  itself are not held to them. Every limit counts Unicode code points. A command whose input exceeds a limit is
  refused with a validation error (exit 5); nothing is shortened. The limits apply to new command
  input; they do not invalidate older stored records.
- Archiving requires a closed job, no unread messages owed to the user's active membership, and the
  configured dormancy (at least one day) since the log's last accepted record of any kind: a post,
  read, dismissal, join, leave, close or claim. Unread messages owed to agent sessions do not keep a
  closed job live: the archive keeps every record, and `reopen` restores each member's cursor.
  Commands that only inspect a job, such as `list`, `status`, `view` and `read` with `--seq`, `--ids`,
  `--group` or `--no-advance`, write no record and so do not restart the dormancy; nor does a
  `dismiss` that leaves the cursor where it was, or a `leave` by a member already departed.
- `queue.idleRelease` is opt-in and reads session state from the acf-opencode service
  ([Waking](#waking)). A blocked `wait` can release another session's started front claim, and
  only after two complete observations of that claim's session at least one minute apart. An
  observation is complete when the service returns the session's whole chain of sessions up to
  its top-level session, shows the session idle with no session below it running, and gives its
  *idle-since* time, when its latest turn ended. Where the service has acf-opencode's session
  activity read (`GET /api/experimental/acf/activity/sessions`), the observation also needs that
  read to report, from the same running service, no run open (`run.open`), no attached command
  still owed to the session (`owed.commands`) and no subagent job of it running
  (`subagents.running`). A background command started without `attach: true` does not count, so a
  session whose only work is such a command can still be released. A service without the read
  answers 404 and is judged without it; any other answer that is not the session's record, an
  empty success included, makes the observation incomplete. Both observations must show the same claimant,
  claim and idle-since time, and come from the same running service (the same registration file,
  service ID, process ID, address and password); the session must have been idle for at least 15
  minutes at confirmation, counted from the claim's start at the earliest, so a session that went
  idle while its own background `wait` ran keeps a new grant for 15 minutes. When the service cannot be read, or has restarted between the two,
  there is no idle-based release. The release leaves a leftover-load warning
  ([The machine queue](#the-machine-queue)), since the claim's work may still be running. Enable
  it only when every writer on the root runs compatible ISC code and each claim's session runs on
  the service its waiters reach. Idle release judges the claim's session on the waiting command's
  own service, so an incompatible writer can compute a different holder or warning from the same
  log ([Archives, recovery and limits](#archives-recovery-and-limits)), and a session ID that also
  exists on another service, as in a copied home, can be observed idle there while the claim's
  work runs elsewhere.
- The `console` key holds the coordination console's own settings; ISC's plugin and CLI accept it
  and ignore it ([The coordination console](#the-coordination-console)).
- ISC warns about unknown keys, including the former `interlink` setting, and ignores them; a key
  named like something every JavaScript object has, such as `constructor` or `toString`, is an
  unknown key like any other. Use the types and ranges shown here. Malformed JSONC or a configuration validation
  failure prevents CLI operations from mutating jobs and disables the plugin's notices, automatic
  archiving and shell exports for that activation. An *activation* is one start of ISC's plugin
  for one location (the folder a session works in) in acf-opencode's service; the plugin reads
  `isc.jsonc` once, when it starts. After repairing the file, restart the service so that every
  activation reads it again. Native skill registration is independent of that validation.

ISC never creates `isc.jsonc`: with none, the plugin and the CLI use the default settings and the
default root. Plugin diagnostics go to acf-opencode's standard error stream.

For CLI invocations, root precedence is `--root`, a nonempty `ISC_ROOT`, the config's `root`,
then the *default root*: `isc` in acf-opencode's state folder, `$XDG_STATE_HOME/opencode/isc`, or
`~/.local/state/opencode/isc` when `XDG_STATE_HOME` is unset or empty, the folder where the service
also writes its registration. The plugin takes the config's `root`, then the default root, from the
service's own environment, and exports the one it uses to agent shells as `ISC_ROOT`. So every
project and worktree of one home shares one root, wherever its folders are, and homes with
different state folders do not share jobs unless a root is set for them. A terminal reaches a
home's default root only with that home's `XDG_STATE_HOME`. An `XDG_STATE_HOME` that is not a full
path is refused, as such an `XDG_CONFIG_HOME` is, since it would name a different folder from each
folder or drive a command runs in. Each of the first three is an explicit root and must be a full path: any other
`--root` or nonempty `ISC_ROOT` is an error, not a request to fall back to the next source, and
any other config `root` fails the configuration's validation. A `--job` path, which names the job's
folder itself, must be a full path too. An empty `ISC_ROOT`
counts as unset. Git is used only for a bare job ID's project
([Jobs, identities and addressing](#jobs-identities-and-addressing)).

A root is for one user and that user's sessions; ISC is not a way for several accounts to share
jobs, and groups and `--to` decide who is notified, not who can read. On Linux and other POSIX
systems, the folders ISC creates (a new root and namespace folder, each job, `_archive`, a
restore's staging folder) are created 0700 and its files (the job's files, its lock, archives and
a `view --out` export) 0600: a common umask such as 022 does not widen them, and a stricter one can
narrow them further. A plan ISC replaces keeps the permission bits it had; if they cannot be read,
the plan is left as it was and the command fails. An existing folder, such as a root made beforehand, keeps its own mode, and a job made by an earlier
release keeps its folder's. On Windows these modes do not apply: a job can be read by whoever can
read its root's folder, so keep the root in a folder only the user can open, as the user's own
profile is by default.

A root that is written to must also belong to **one process-ID namespace**: one Windows system, or
one Linux system or WSL distribution, not several sharing the folder. ISC treats a lock's or a
claim's owner as gone when no process with its recorded ID runs where the check is made, so a
writer on another system sharing the root could have its live lock broken or its running claim
released.

### Moving a root

ISC assumes that no root, project folder, job folder or `_archive` is moved, re-pointed, given a
second name, deleted or created again while an ISC command or an acf-opencode service is using it.
**If that happens, ISC can misdirect writes and can lose data.** Its checks reduce that risk but do
not remove it. To move a root:

1. stop every acf-opencode service that uses it, not only its windows: closing a window does not
   stop the service it belongs to;
2. wait for every ISC command that uses it to exit, including a detached `watch --keep-running` and
   any `wait`;
3. move it;
4. update the root setting (`root`, `ISC_ROOT` or `--root`) for every caller before resuming.

Two project folders that lead to one physical folder are not supported. What the checks do: `init`
never overwrites a log, plan or `.gitignore` already in the folder it reaches; an archive is put in
place only by a hard link, which never replaces an archive at its name; archive, restore and reopen
find their folders once and stop, keeping the job and the archive, when a recheck sees that one has
moved; and tail repair cuts only the log it read. What they leave: a folder replaced by another of
the same name after a check is not noticed, so a plan edit can then write over the other job's plan,
archiving can delete the other job's files, and a reopen can delete the other job's archive; and a
command that goes on after a move works in whatever the moved name now leads to.

## Shell variables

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
  root ahead of `isc.jsonc` ([Configuration](#configuration)), and an `OPENCODE_SERVICE_FILE` set
  together with the matching `ISC_HOST_PID` deliberately chooses the service ([Waking](#waking)).
  Clearing a deliberate `ISC_ROOT` makes the next command use the next root source, `isc.jsonc`'s
  `root` or else the Git default, which may or may not be the same root. Clearing only
  `OPENCODE_SERVICE_FILE` while `ISC_HOST_PID` stays set makes ISC refuse the service lookup, so
  wakes are not delivered; clearing `ISC_HOST_PID` makes ISC use the registration in your state
  folder instead, which may be a different service. Before changing a job, check that the root is
  the one you mean.
- **Clear a value inherited by accident**, there, before running ISC. An inherited `ISC_ROOT`
  would choose a root you did not pick, an inherited `ISC_SESSION` or `OPENCODE_SESSION_ID` would
  make commands act as that session, and an inherited `ISC_HOST_PID` would send wakes through the
  agent-shell route. Before an `--as-user` post, clear an inherited `ICM_SESSION_ID` as well.

An agent must never clear these values to post as the user.

## Jobs, identities and addressing

A job's core files are `plan.md` and `events.jsonl`. Edit the plan with ordinary tools
under the skill's `edit`/`edit-done` protocol; let ISC write the event log. Roster,
cursors, unread counts and queue state are derived from the log, not a second
database. A *cursor* is one per member per job: the highest sequence number the member has read
or dismissed through. A post above it, in a group the member receives and written by another
member, is unread for that member; groups have no separate cursors. Git recovery metadata and
other job files may coexist with them.

A name counts as free only when nothing is there, a dangling link included, and a folder above it
can be reached; a name ISC cannot examine, or one with no folder above it to be found, as on a volume
that is not connected, is an error, so `init` refuses rather than create a job
beside something it could not see. A job ISC cannot read (a log or a plan the user cannot open, say)
is neither live nor missing nor empty: `status` and the plugin skip it with the reason, a command
addressed to it fails, and a machine queue that cannot be read stops the queue commands rather than
let them pick another queue. A plan's claim block may follow a UTF-8 byte-order mark and use CRLF
line endings throughout, as a Windows editor saves it; ISC keeps both when it rewrites the block. A
block with ISC's keys whose line endings are mixed, or whose bytes are not UTF-8, is malformed, so
`close` and `edit` refuse it rather than take the plan as unclaimed. A plan or other protocol file
saved as UTF-16, as some Windows editors offer, or holding NUL bytes, is an unsupported encoding:
`close`, `edit` and `edit-done` refuse it and ask for it to be saved as UTF-8.

Use `--job <id>` for a job in the current repository's project namespace,
`--job <project>/<id>` for another namespace, or an absolute job-directory path. Outside a Git
repository a bare `--job <id>` is refused (not found); give `<project>/<id>`. The current
repository's namespace is its main checkout's folder name, shared by its linked worktrees, used
exactly: a name outside the
project-name form (ASCII letters, digits, `.`, `_` and `-`, starting with a letter, digit or `_`,
up to 128 characters), such as `Team Tools` or `日本語`, refuses a bare `--job <id>` with that
reason, and ISC does not rewrite it. Give such a repository's jobs a full `<project>/<id>` address. Two names are
separate: the `<project>` in a job's address is the job's namespace, the folder its files live
in, and any session can work in any namespace; the project in an identity (`<agent>@<project>:<session>`)
is a label for the caller, its originating project, which ISC does not compare with the job's
namespace. Using the same name in both, such as `team-tools`, keeps them easy to read together.
`isc status` discovers live jobs under the selected root. A CLI `--root` or
absolute job path does not change which root the plugin scans for notices.

An ISC identity is `<agent>@<originating-project>:<session-id>`. The agent part is the agent's
name in acf-opencode. The project part is, by convention, the name ISC uses for the project the
session works in (its repository's main checkout folder name, also from a linked worktree), and it
stays the same when the session joins another project's job; outside Git, ISC derives no project
name, so use the name you give the project in its job addresses. Use the real
session ID from `OPENCODE_SESSION_ID` in your agent shell. `init`, `join`, `hold` and `reopen`
require that full identity with `--uuid`. The other commands that act as a member (`write`,
`list`, `read`, `dismiss`, `leave`, `close`, `edit`, `edit-done`, `wait` and `release`) take the
session from `--uuid`, which may then be a full identity or a session ID, or else from
`ISC_SESSION` or `OPENCODE_SESSION_ID` in the agent's shell (an `ISC_SESSION` that is empty or only whitespace counts as unset;
an empty `--uuid` is refused); for these commands, which act as an
existing member, a full identity must match the one the session last joined with. A repeat `join`
is different: it records the full identity it is given, so it can change the agent or project
label. `status`, `view`, `watch`, `archive`, `restore` and plain `queue` take no identity. `queue --gate`
uses the same source order for a session comparison only, without resolving a member.
ISC checks an acting identity's form and refuses the agent or session name `user` (reserved for user
posts); it does not check the agent or project part against acf-opencode.

### Copied and test homes

A home built from a copy of another home's data, or a test home that must not join real jobs,
must not use another home's root: before it starts, leave `root` out of its `isc.jsonc`, so it uses
the default root in its own state folder, or give it a root of its own. A copied `isc.jsonc` keeps
the original's root. A copy keeps the sessions'
IDs, and ISC identifies members by session ID and does not check whether an addressee's session
is an imported copy of a session in another home. With a shared root, a copied session would act
as the original member, consuming its unread posts and taking its claims, and a wake sent from the
copy's service would be routed among the copy's sessions, not the original's.

## Posts, reading and notices

- A first `join` starts at **now** by default; use `--start 1` on that first join
  to include the eligible backlog. A repeat join preserves the cursor and rejects
  `--start`.
- Everyone subscribes to `main`. Additional groups select which messages can be
  unread for a participant, not who can inspect stored messages. `--to` highlights
  intended actors without making the post private; each must have joined, though it may have left
  since, and receive the post's group.
- Posts are tagged, for example `STATUS`, `NEED` or `DONE`. A clear subject is
  useful because notices show a shortened subject/body rather than a full report.
- `list` inspects without consuming. A bare `read` consumes the current unread
  set, if nonempty, and needs an active member. `read --ids`, `--seq`, `--group` and
  `--no-advance` do not advance the cursor, and a member that has left can still use them and
  `list`. `dismiss` records a skip through a sequence rather than claiming those posts were read.
- acf-opencode stores ISC notices; ISC does not insert request-only notice text.
  [When a notice reaches a session](#when-a-notice-reaches-a-session) gives when a notice reaches
  a session and what it shows. Notices do not wake idle sessions or advance their cursors. Older notices remain snapshots in history unless
  acf-opencode removes them, and are not guaranteed to remain in the model's active context.
- acf-opencode does not store a notice it already holds. A notice is identified by everything it
  announces (every unread post and any queue update) together with the conversation's latest
  compaction, when the plugin can read it; if that read fails, the plugin uses the identity without
  a compaction, which can differ from the one already stored. After a compaction, or after
  acf-opencode removes the earlier notice from the history (for example when an undo is
  committed), the same content can be announced again in a new notice; otherwise an unchanged set
  is normally not announced twice. This is not a promise of a notice at
  every request: a notice appears only when the plugin finds unread posts or a queue update.
- `watch` follows a job's new events as they arrive. It ends when the job is no longer live
  (`NOT_FOUND`), when it is interrupted, or when it observes that the process that started it has
  exited: it then ends with success and one line on standard error,
  `isc: watch stopped: the process that started it (PID <n>) exited`, so a follow left behind by
  an ended shell does not keep running. "Observes" has the limits given for `wait` in
  [The machine queue](#the-machine-queue). For a reader detached on purpose, `--keep-running` skips
  only that check; the other ends still apply. No `isc` command is installed on the path, so a
  POSIX shell runs the CLI by its path, quoted, for example:

  ```sh
  nohup bun --no-env-file '/absolute/path/intersession-coordination/src/cli/isc.ts' watch --job 'my-app/auth-refactor' --keep-running > watch.log 2>&1 &
  ```

  Substitute the installed path and a live job in the ISC root you use.
- Leave when your participation ends. Close when the job is done; open edit or
  machine claims or a pending leftover-load warning prevent closure. A closed job refuses new
  posts, joins and claims, including edit claims: to change a closed job's plan, reopen it
  first. While the closed job is live (not archived), its active members can still read, dismiss
  and leave, and a member that has left can still inspect it without marking anything read. A closed ordinary job can be reopened, but a
  numbered machine-queue job cannot.

### When a notice reaches a session

From the job logs, the plugin works out each session's unread posts and any update about its claim
in the [machine queue](#the-machine-queue). If its scan sees exactly one valid open numbered queue,
another session's quiet window there can be included even for a non-member. A not-yet-started
holder counts; a quiet claim still in line does not. The line omits the claim's purpose, may come
late or not at all, and has no corresponding end line. It never replaces the fresh launch check.
The plugin can add a notice at two points:

- **When a prompt is prepared.** When acf-opencode prepares a prompt for the session (from the
  user, or for a subagent from the session that started it), the plugin can attach a notice to it,
  so the turn's first model request can see it once the prompt is delivered.
- **During a turn.** The plugin looks again each time acf-opencode prepares a model request in the
  turn, the first included. Anything new it finds then is queued, not added to the request being
  prepared: it
  can appear at a later model request in the turn, or, if the turn ends first, with the session's
  next prompt. acf-opencode can also drop a queued notice it no longer needs, for example one
  already stored.

These are opportunities, not a delivery schedule: a notice appears only when one of them comes,
and a notice does not cause one. So a session that is running when a post arrives can see a notice
of it at a later model request in its current turn, or with its next prompt, not necessarily at
its next request, and an idle session can see one with its next prompt. With notices turned off
(`notice.enabled`, [Configuration](#configuration)), no notice is added at all; a session then
learns of new posts by reading the job, or from a pointer if a wake reaches it ([Waking](#waking)).

For each job, a notice shows up to `notice.maxItems` unread posts, five by default: it selects the
newest addressed to the session, then the newest of the rest, and lists each of those two batches
in sequence order. It counts any it leaves out, so an unread post, even an addressed one, may
appear only in the count. When posts are unread, that job's part of the notice ends with the
command that reads all of the job's unread posts, shown or not. In a post's line, the addressees
read `→you` when the post is addressed to this session, `→` and up to two agent names, with a count
of any others, when it is addressed to others (a session still receives such a post if it is in a
group it receives), and nothing when the post is for everyone who receives its group.

### Why notices are stored

acf-opencode stores ISC's notices as messages in the session's history. ISC does not instead
insert a new copy of the text into each model request until the posts are read, for two reasons.

The first is that the model can lose its earlier reasoning. On Claude models with Anthropic's
[preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
a thinking block (the model's reasoning from an earlier turn, sent back with later requests) is
checked against the conversation that preceded it
([prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)),
so per-request text that later changes or disappears can make that check fail. With thinking
enabled on supported Anthropic Messages and Bedrock Converse requests, acf-opencode by default
asks the API to drop the invalid blocks, and the model loses that earlier reasoning. From GPT-6.2
on, OpenAI's Responses API itself drops reasoning items that follow content inserted or edited before them
([keep the prefix unchanged](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged)),
so per-request text that later changes can cost the model that reasoning, which it may then have
to redo.

The second is caching: providers that cache by request prefix, such as OpenAI, can reuse earlier
processing only for the part of a request that is unchanged from the start, and per-request text
that changes or disappears can shorten that part.

A stored notice stays the same message in the history, so it does not itself alter later
requests, though a compaction or another change to the history can. It is a snapshot: ISC does
not rewrite it after the posts are read.

## Output and exit codes

Machine-readable `--json` output is available where a command's help lists it. The
[CLI output schema](../schemas/cli-output.schema.json) describes those output forms.

Exit codes are **0** success, **1** internal failure, **2** usage, **3** not found, **4** locked
and **5** validation. **Locked** means something another actor holds blocks the command: another
session's edit claim on the file, the job's append lock held by another ISC process, a queue claim
still waiting when `wait` times out, or a pending leftover-load warning that blocks closing the
queue job. A `wait` also exits locked when it ends, without taking its turn, because it observed
that the process that started it has exited. That is not something another actor holds, and the
exit code alone does not say what the claim's state was: either the `wait` checked the claim and
found it open and unstarted, which it can be while first in the queue with nobody else holding the
turn, or the append lock was busy and it did not check the claim. Its message says which.
`queue --gate` also exits 4 for another session's quiet window, with the claim in its message
and in `--json` error details.
**Validation** means an input value, or the command's precondition against the job's
current state, is not acceptable: for example a malformed identity, a limit exceeded, a closed job
or an addressee that has not joined. Errors go to standard error as `isc: <SYMBOL>: <message>`.
Once a supported `--json` flag has been parsed, they use
`{ "ok": false, "error": { "code": "…", "message": "…", "details": {} } }` instead (`details` is
optional); an early argument-parsing error can still be text.

## Posts from the user

The user can post from a terminal that is not an agent's shell with
`isc write --job <project>/<job> --as-user -- "A user note"`. It records
`user@human:user` in `main`, with tag `NOTE` by default, to an open job outside the
numbered machine-queue family. It refuses `--uuid`, a non-`main` group, and any
nonempty `ISC_SESSION`, `OPENCODE_SESSION_ID` or `ICM_SESSION_ID`. If one of those was inherited
by accident in the user's own terminal, the user clears it there; an agent must never clear those
hints to post as the user. If an interrupted write has left the reserved user identity joined,
`isc leave --job <project>/<job> --as-user` clears that participation; it does not retry the post.
The coordination console's message box makes the same post. See:
[The coordination console](#the-coordination-console).

## Waking

`--wake`, queue-turn pointers and `queue.idleRelease` use ISC's own client of the
acf-opencode service its sessions run on. Only the command-line tool uses it; the
plugin never does. The client reads which sessions are running or idle. `--wake` and the turn
pointer request a pointer, routed as this section's [routing](#routing-and-the-report) describes;
idle release reads the state and activity of the front claim's session and, when it releases that claim, routes
a pointer to its owner saying so. The client finds the service through its *registration*, the
file acf-opencode writes when its managed service starts, which records the service's ID, its
process ID, its local address and, when present, its version and the password its clients use. It
reads which registration to use from its environment, never falls back from one rule to the other,
and never starts a service:

- **With a nonempty `ISC_HOST_PID`** (a shell acf-opencode's service started, where ISC's plugin sets it to
  the service's process ID): the file in `OPENCODE_SERVICE_FILE`. acf-opencode, run as a
  registered managed service, sets it to that registration on agents' shell commands, a session's
  `!` shell and its HTTP shell route; a service with no registration removes an inherited value,
  so a wake requested from its shells is not delivered. The file must name that process ID;
  otherwise ISC refuses, for example after the service has restarted. A missing
  `OPENCODE_SERVICE_FILE` or one that is not a full path, or a malformed PID, refuses before any
  file is read. acf-opencode's
  persistent terminal panes bypass both hooks but can inherit either variable from the service's
  environment; with an inherited `ISC_HOST_PID` cleared, a command run in one uses the
  registration in the caller's state folder, as a terminal does.
- **With `ISC_HOST_PID` unset or empty** (a terminal, script or console, including `--as-user` posts;
  clear an accidentally inherited `ISC_HOST_PID` first): `$XDG_STATE_HOME/opencode/service-local.json`,
  or `~/.local/state/opencode/service-local.json` when `XDG_STATE_HOME` is unset or
  empty, the file a source-run acf-opencode service writes; an `XDG_STATE_HOME` that is not a full path refuses.
  `OPENCODE_SERVICE_FILE` is ignored here, so a value inherited from an agent shell cannot
  redirect the post. A caller that has itself matched a service's registration to its process ID
  may pass that file and that PID together; ISC then checks them as it does in an agent shell.
  acf-opencode's launcher sets `XDG_CONFIG_HOME` and `XDG_STATE_HOME` for the windows and service
  it starts, not for the terminal it was run from. To wake from a terminal through a launcher home's
  service, set both in that terminal to the home's `config` and `state` folders; otherwise the
  terminal reaches the service of its own state folder, or none. A job root (`--root` or
  `ISC_ROOT`) chooses where jobs are, not which service is reached. Without a matched file and
  process ID, only the source-run registration name `service-local.json` is looked for. A build of
  another channel names its own file (a compiled ACF build writes `service-acf.json`); where your
  acf-opencode has it, `opencode service path`, run with the terminal's `XDG_STATE_HOME`, prints the
  file that build uses (`acf service path` through acf-opencode's launcher). A terminal reaches
  such a service only by passing that file with the `pid` it records as `OPENCODE_SERVICE_FILE`
  and `ISC_HOST_PID`, the matched pair above.

Before its first request, which carries the service's password, and again around the confirming
request before each request that changes anything, ISC asks the operating system whether the
registered process ID still exists: a service that stopped without removing its registration
leaves its port free for another program. When the system reports no such process before the
first request, ISC refuses and sends nothing. When it reports it later in a call, ISC refuses
before the change: reads already made stay made, and after an unarchive request only the pointer
is not sent. This is a sampled check, not proof of who answers: only "no such process" counts as
gone, so a process ISC may not signal, such as one under another account, is not proved gone, and
a process ID the system has already reused for another program is not detected.

ISC refuses a registration that is itself a link to another file: the service renames each new
registration into place, so a link there was put by someone else and can name another home's
service. The folders above it may be links or junctions (a state folder kept on another disk, for
example), since the service writes the file and ISC reads it through the same path; ISC then reads
the physical file it checked, not the path again. ISC also
refuses a registration that does not name a local loopback `http:`
address (any address in 127.0.0.0/8, `[::1]` or `localhost`, with no credentials, path, query or
fragment), and a service whose `/api/info` does not report the registered process ID (and version,
when registered). It checks before sending that the service has not been replaced since it chose
the route; after sending, a replacement makes the result `admission unknown`. A service restart
never releases a queue claim by itself.

What the command records in the job is recorded before any pointer is attempted, and stands
whatever happens to the pointer: a post is still written, and a hold or release is still made.
The receipt turns on whether ISC prepared the pointer's message ID, not on whether the pointer was
sent or its request answered. When there is no registered service, the registration names another
process ID, or the service cannot be read, so that the pointer fails or is refused before ISC
prepares its message ID, ISC sends nothing: each selected addressee's line says `not delivered`
with the reason, and a turn pointer due to be sent is reported the same way. Do not treat a
`not delivered` line as a failed post and repost it. Once ISC has prepared that ID, any failure to
confirm admission, such as a service that stops answering or changes, or a deadline that passes
even before the pointer is sent, makes the result
`admission unknown (message <id>): do not resend`, not `not delivered`; do not send that pointer
or another prompt for it again.
Conversely, a lost reply to the request that sends the pointer does not by itself make the result
unknown: if ISC confirms admission from the same service, the pointer is reported as admitted. A
`hold`, `wait` or `release` tries a turn pointer only when it moves another session's claim to
the front, that claim is still first and unstarted when ISC rereads the queue, and no recorded
`wait` for it is confirmed running; a wait whose process ISC cannot check does not stop the
attempt. Even then the routing can send no pointer, as for a running holder, so many send none.
Idle release needs complete observations of the claim's session from the service, so without
them no idle release is recorded. Once idle release has recorded a
release, telling the owner is a separate, best-effort step: the release stands whether that
pointer is not delivered or its admission is unknown.

Ordinary posts and notices, the queue's ten-minute lapse and the release of claims whose recorded
host process has exited make no request to the service: posts are written to the job's files,
notices are added by the plugin from inside the service, and the lapse and exit checks read the
queue's log and check the recorded process on this machine. A turn pointer that the same `hold`
or `wait` then tries to send, because that lapse or release moved another claim to the front, is
a separate step that does.

### Routing and the report

From an agent shell, `isc write --job <project>/<job> --tag NEED --to <session> --wake -- "body"`
requests a pointer after the post is committed. To request wakes for only a subset,
put those session IDs after `--wake`, followed by `--` before the body. A wake is a request: ISC
first reads from the service whether each addressee's session, and each session above it, is
running, idle, or idle while a subagent somewhere below it is still running (which ISC calls
*waiting on a subagent*: it sees the running session below, not which task call is waiting).
Then:

- **An active member whose session is running** gets no pointer, whether or not its notices are
  turned on: ISC relies on that member's ordinary notice
  ([When a notice reaches a session](#when-a-notice-reaches-a-session)). With that member's
  notices turned off, nothing tells it until it reads the job.
- **An idle top-level session** gets a pointer, and ISC asks the service to resume the session,
  which can start a turn in it. This holds with notices turned off as well. If the service reports
  the session archived, ISC first brings it back from the archive with the service's session
  update (`archived: false`), as a typed prompt would; the service's route for ISC's pointer leaves
  an archived session archived even when it starts a turn. That one request is made only before a
  pointer that asks an idle top-level session to start a turn, whether for a wake or for a machine
  queue pointer, never for a running session or a stored pointer, and never for a session the
  service reports not archived. ISC checks that the service is still the one it read before
  sending it, and again before the pointer; the request is never repeated. Whatever its outcome,
  ISC then tries the pointer as usual, within the time left and the same checks, and the
  addressee's line ends with the outcome: `ISC unarchived <session> first`, or, after an error or
  no answer, `ISC could not confirm unarchiving <session> (<reason>)`: an error answer does not show
  whether the session is still archived. Where the service's answer does not say whether the
  session is archived, ISC sends the request anyway, and a success reads `ISC made sure <session> is
  not archived`. The console shows a woken session whose unarchiving was not confirmed as
  `Woke <name>, but could not confirm unarchiving`.
- **A running session that has left the job** gets a pointer admitted to its pending input or
  history, which it can read at a later model request, not necessarily its next one.
- **An idle subagent** is never started directly, because the session that started it holds its
  task and its answer. ISC looks up the chain of sessions above the subagent for the nearest one
  that is running or waiting on a subagent, and stores the pointer there, telling that session
  that its subagent has a post. If every session above is idle with nothing running below it, ISC
  gives the pointer to the top-level session. Whenever the session that receives the pointer is
  the top-level one, as the nearest such session or as that fallback, ISC also asks the service to
  resume it. If ISC cannot read the state of a session on the way, it sends nothing for that
  addressee (`not delivered`) rather than skip that session. The session that receives the pointer
  can resume the subagent or answer for it.
- **For an idle subagent, two cases end with advice instead of a pointer.** If the session that
  would receive the pointer is the sender itself, the report tells it to resume the subagent
  through its own Task tool call. If the addressed subagent is one of the sessions above the
  sender, so that the sender works beneath it, the report tells the sender to return or
  checkpoint: to finish its task, or return an interim result it can be resumed from, so that the
  session above runs and reads the post.

For each addressee selected for waking, the command reports what happened:

- **Admitted:** the service has accepted the pointer. Admission is confirmed only by a message of
  ISC's own kind with the pointer's ID in the receiving session's pending input or history; it is
  not proof of reading, action or a started turn.
- **No pointer sent:** the addressee is an active member and its session is running, so ISC
  leaves the post to its ordinary notice (`no pointer sent: left to its ISC notice (notices are on in
  the ISC settings this command read)`). Where the `isc.jsonc` the command read turns notices off,
  the report says so instead (`no pointer sent: notices are off in the ISC settings this command
  read, ...`): nothing tells the member until it reads the job. The setting is the one the command
  read; the member's plugin read the same file when it started, so an edit since then can differ.
  Before either, the line says what the member was seen doing, not when it will read the post.
  Neither is a wake, and the console shows such a member as not woken. Or the addressee is an idle
  subagent and an agent's report gives one of the two pieces of advice above; a post from the
  console has no caller chain, so it never gets that advice.
- **`not delivered`**, with a reason: the route could not be read, or the pointer failed or was
  refused before ISC prepared its message ID, so nothing was sent. For example, no service
  answers, or the session that would receive the pointer has an undo in progress: its user has
  undone recent messages without yet confirming it, and a new prompt would make the undo
  permanent, so ISC refuses before preparing the pointer. Only the pointer failed; the post is
  written.
- **`admission unknown (message <id>): do not resend`:** ISC had prepared the pointer but could not
  confirm admission, even if nothing was sent; `<id>` is the message ID ISC gave the pointer for
  the session meant to receive it. The pointer may have arrived. An uncertain admission is **not**
  permission to resend.

ISC sends at most one pointer per addressee. Each lookup and each delivery has a time limit, but many slow addressees can make a
wake command take minutes after the post is already committed.

A home built from a copy of another home's data, or a test home that must not join real jobs,
must not use another home's root; see [Copied and test homes](#copied-and-test-homes).

## The machine queue

The queue is the open job whose address has the form `global/host-queue-<n>`: ISC treats any job
at an address of that form as a queue job, so do not give a project the name `global`. `hold`,
`wait`, `release` and `queue` use the root's open queue job by default; `--job` selects another,
such as a test queue. The user has an agent session create the first, `global/host-queue-1`, once,
in the home's shared root. The agent runs it from its own shell with its own full, real
identity; ISC refuses the reserved `user` identity here, and the job's first record names its
creator:

```sh
isc init --job global/host-queue-1 --uuid <operator>@<project>:<session-id> --title "Machine queue"
```

`hold` makes the session a member of the queue job, with no separate `join`. The error
`machine queue not open yet` means that no `global/host-queue-<n>` job, live or archived, exists
under the root the command is using. That may be because the operator has not created it, or
because the command is using a different root than the operator's (an inherited `ISC_ROOT`, a
`--root`, another `isc.jsonc`). It is not a grant to create one on an agent's own: a queue created
on the wrong root is a second, separate queue whose claims never see the first queue's, so heavy
runs would collide again.

All claim classes share **one FIFO queue**. Use it for work that needs a quiet machine: `timing`, a
measurement, including a test whose result is a time or a throughput, and `disk`, disk work whose
result or effect other disk load would spoil, such as a backup's snapshot, a timed read or a disk
benchmark. Use it also for work that must take turns: `gpu`; `memory`, heavy runs that would collide
when memory is tight; and `load`, runs that would overload another resource they share, such as one
virtual machine. Functional WSL runs sharing one VM take `load`. A short `load` turn can also
put ready work between successive quiet turns when
there is no usable gap. Compatible work that needs no turn can run unclaimed alongside `load`.
A label tells other agents what is waiting and what it needs, and does not change
the order. While preparing, arrange a short quiet window for `timing` or `disk` with the owners of
interfering work. A director can relay an assignment but cannot promise another agent's quiet.
Which loads interfere depends on the phase; other agents still check the queue before each launch.
Neither a label nor a copy's size justifies a claim. Without a need for quiet or ordering, suites,
typechecks, builds, deletions, installs and copies run unclaimed when a per-run check shows they fit.
That includes a test known to fail falsely under load unless it is itself a measurement.
When it fails that way while work that could explain the failure ran, one rerun of the smallest
equivalent run under a `timing` claim is evidence about that load, not a verdict.

On Windows, compare the private bytes the run is expected
to add over all its processes, not just working set, with free physical memory first and then
with commit headroom, which a growing pagefile can keep large while physical memory runs short. On
Linux, compare
expected peak memory demand with available RAM, usable swap and any container/VM
limits; virtual-memory overcommit is not guaranteed physical capacity. Check what
other work is running on either system. If tight memory would make heavy runs
collide, order them with `memory` claims and recheck the fit before starting. A
grant reserves nothing.

1. `hold` records the claim, purpose, class and estimated minutes. Join when ready to start within
   minutes if granted now, even behind a busy holder. Say what needs quiet or ordering, why, until
   what point and which drives matter. Estimate just that phase. Preparation and cleanup that
   tolerate load belong outside the quiet turn. Even for `load`, weigh delay against the cost of
   a safe break. Plan before launching work that cannot pause. To avoid a costly wait, use `queue`
   while preparing to see the purpose and director. Ask about your specific run outside the queue job.
   The holder can release now or at a safe break and hold again at the back when the next sensitive
   phase is ready. An okay alone cannot open the gate. Check again: another quiet claim may be first.
2. In a separate shell call, `wait --timeout <minutes>` confirms the grant and records the queue's
   `start` if it is not already recorded. Check the grant and any leftover-load warning. A notice
   about your turn is information, not a grant; a nonzero `wait` never permits starting the work.
   `wait` is its own call so that the agent reads its result before anything starts: chained as
   `wait && work`, the work would start on a grant that carries a leftover-load warning, and one
   shell timeout would cover both the wait and the work.
   A `wait` that observes that the process that started it has exited (for example, its shell
   ended) does not take its turn. Observed means the operating system reports the process ID of the
   parent recorded when the command loaded absent or, off Windows, the `wait` process has since
   been given a different parent; a parent of 0 or 1 at load is never followed. The `wait` then
   records no `start` and releases nothing because of that exit, though it still records the changes
   then due, such as a lapse or the release of a claim whose recorded host PID is positively absent.
   It ends `NOT_FOUND` if its own claim was released, and reports the grant, with its original
   warning, if this session's claim had already started. Otherwise it ends `LOCKED`, saying either
   that it found the claim open and unstarted or that it could not check the claim because the
   append lock was busy. If the claim is still open, run `wait` again from a live shell, or release
   it. The check bars a new `start` only after an exit it observes: a Windows process ID reused
   before a check hides the exit; a `wait` already given a new parent before it loaded (on Linux)
   cannot be told from one that parent started; and the last check before `start` is made under the
   append lock but not in one step with appending it. A `wait` whose starting process is still
   running is not ended by it: it takes its turn when the turn comes and exits as usual. `wait` has
   no option to skip this check, since a turn taken with nobody left to use it holds up every later
   claim.
   Its exit does not release its claim, restart the claim's ten-minute lapse, or send a pointer for
   it: a turn pointer is tried only when a command moves a claim to the front, so one skipped while
   this `wait` was confirmed running is not sent when it exits. Its last locked step can still
   record a release or lapse that moves a different claim to the front; the ordinary pointer check
   for that claim then runs, as after any such step.
3. Handle any leftover-load warning first (below). After a `timing` or `disk` grant, even one without
   a warning, check separately for interference. Let a known short run finish and check again just
   before starting. For a long or unknown delay, ask the owner or release and queue again later.
   Run the work separately, then `release` when the claimed part ends or to withdraw. End a quiet
   turn when quiet is no longer needed. Cleanup may continue if eligible to run unclaimed; queue
   later parts that need turns. Agree helpers' last steps in advance.
   Before releasing, end their permission to launch and let known helper steps
   finish, including a step already cleared to start. If a helper falls silent, check what you can;
   don't wait just for a reply. Before release, warn affected claimants about continuing or uncertain
   load: ordinary release sends no leftover-load warning. Release never proves quiet. If you can't use
   your turn, consider yielding. Release and hold again at the back when ready. The estimate is not
   a lease that permits stopping an overrun.

Only a turn with no recorded `start` can lapse after ten minutes at the front. Another
session's `hold` or blocked `wait` records the lapse; if the holder's own `wait`
wins the lock first, it can still obtain the grant. The same commands release
claims whose recorded host PID is positively absent. A `release`, `hold` or `wait` that moves a
different claim to the front then may tell its owner with a pointer, routed as a wake's would be
([Waking](#waking) gives when it tries); that pointer is best effort and grants nothing. A started
claim released on host exit, or by idle release, sets the queue's leftover-load warning: the work
it covered may still be running. The next claim to start receives the warning, which its `wait`
reports with the grant, and that records the warning as passed on; until then it is pending, and
a pending warning prevents closing the queue job or replacing it with the next numbered one. The
warning stops nothing itself. Check for surviving work. If the load remains or can't be accounted
for, don't start heavy work. Ask the prior claimant's director or the user. Without a prompt answer
and a clear end within a few minutes, warn affected claimants before releasing and hold again later.
Otherwise keep the turn briefly and verify the load ended. Release does not clear the load.
The grant already recorded `start`. Host exit or idle release can still end the turn; if unsure
after a pause, `wait` again reports the grant and warning unless the claim was released.

When the current queue job has more than 20,000 records, `isc hold` can close it and open the next
numbered one, once no claims are open and no leftover-load warning is pending; nobody creates the
next job by hand.

`isc queue` only displays state: the holder and the waiting claims with their owners, purposes,
classes and estimates; each claim's state (`queued`, its turn unused, running, or overdue, with
the minutes); the observed status of its owner's recorded host process and of any `isc wait` for
it, each of which can be unknown; and any pending transition. Its *pending* transitions are changes
it has observed but not recorded, such as a lapse that is due or a release because the claim's
host process has exited; the next `hold` or `wait` records
them, while a lapse or release already recorded shows in the log and the claim is gone from the
queue. A claim orders claimants; it cannot exclude unclaimed workloads or reserve physical
resources. Releasing a record never stops the work. Observe the same OS/PID namespace as the
hosting service: a Windows host's PIDs must not be interpreted as WSL/Linux PIDs. Outside an
agent shell, clear an accidentally inherited `ISC_HOST_PID` before `hold`.

`isc queue --gate --root <root>` checks the default numbered family on that root without locking,
probing processes, or recording anything. On another session's `timing` or `disk` turn, it exits 4
with the claim, including whether it has started, in `--json` error details; a pending release
does not end the window. An operational exit 0 reports `clear` and the holder, if any, or
`no machine queue` / `no open machine queue`. An explicit missing root, unreadable or inconsistent
family, or newer incomplete candidate without a current queue fails. The check does not accept
`--job`; it accepts optional `--uuid` for own-session exclusion, with no roster lookup. `--help`
exits without checking. Require exit 0 before each ordinary disturbing launch, even in a script.
Inspect plain `queue` for warnings and for quiet work in line that could overlap a long or hard-to-drain
run; if it could, ask its owner or wait. A snapshot cannot reserve the machine.

Only a helper confirmed by the holder or through its director for part of that same operation
checks the exact started holder instead. Use your own identity. Before each such launch, on the
agreed root, match the absolute `job` and `claimRef` in `queue --gate --json`'s `LOCKED` error
details (exit 4, `started: true`), or the `job` and first claim's `claimRef` and non-null `start`
in `queue --json`. Neither an exit code alone nor permission for unrelated work covers a start.
If a step may outlast the planned release, get the holder's agreement to a later release directly
or through its director before starting. Otherwise defer it as ordinary work for a later turn.

## Memory monitor

Set `queue.memoryMonitor: true` in the service home's `isc.jsonc` and restart the
service to turn on this optional monitor. Turning it off takes effect at the next
service start. The monitor
has no public CLI command, never delays a claim and never stops a process other
than ending its own sampling on disposal. An alert in progress is not interrupted.

The sampler checks each command's processes every five seconds. It compares their
summed private memory with **45% of total physical memory**, not 45% of the commit
limit. Windows measures private committed bytes; Linux estimates private memory
with anonymous resident plus swapped bytes, which can overcount shared pages.
The optional `queue.memoryLineMiB` is an integer from `0` to `8,589,934,591`
(inclusive), so its byte count can be represented exactly; `0` means use 45%.
A crossing is not proof of a leak.

The sampler inspects process IDs, start times, base names, memory and three
OpenCode environment labels (home registration, session and command). It does
not read command-line arguments or report raw environments or registration paths.
A command ID of up to 256 UTF-8 bytes groups processes; one outside the display
grammar is shown only as a short digest. Oversize or incomplete ownership labels
cannot prompt a session. An allowed ID or image name can itself contain sensitive
text; do not put secrets there.

When a run crosses, ISC makes one best-effort attempt to notify its likely owner,
using only its own default local service registration. The labels are evidence to
check against one's work, not authentication. Archived or unknown sessions are
not knowingly notified. A running session sees the stored warning on its next
step. For a finished subagent, the alert goes to a still-active caller or the
root, never to a new turn in the child. An unowned process over the line or a run
belonging to another home gets a queue post only. Posts are tagged `MEMORY` and
do not wake queue members. Nothing is resent; service restarts clear the
once-per-run set. If the host is too short on memory to dispatch, the alert and
post may be lost. A large collection of runs below the line is not detected.

**Windows x64.** The service runs an isolated helper, built on a cache miss with
Windows' system .NET Framework compiler. It keeps the completed helper below
the home's OpenCode state directory at `isc-memory-helper/`. The cache key covers
source, compiler bytes and build recipe, not framework assemblies loaded at
runtime. If the compiler or compatible helper cannot run, the service continues
without monitoring and reports why in its existing output log. There is no
fallback or security-policy change. Native Linux instead uses the service's Bun
to run the Linux sampler.

**WSL on Windows.** There is no guest scanner, extra Linux permission, `WSLENV`
change, or call into WSL. The existing Windows snapshot selects a sole `VmmemWSL`
process even beside a generic `vmmem`. With no `VmmemWSL`, it selects a sole
`vmmem` only while `wslservice.exe` has a live, birth-consistent `wslrelay.exe`
or `wslhost.exe` child. This rule can select another machine's process. Ambiguous
candidates are ordinary unowned processes and cannot wake an agent.

When the selected process rises above the host's line, ISC posts its sampled
private commit. If the process is WSL, that covers the **whole VM**, including
Linux file cache and work in other distributions. If exactly one labelled agent command across homes is running
`wsl.exe` and belongs to this service's own home, ISC also tries one advisory to
that session. A command running Docker Desktop's processes is not a candidate.
The command may have nothing to do with the rise. An advised agent may check only
its own known WSL work that's still running; the advisory gives no reason to start
WSL or inspect or act on anyone else's work. Unlabelled work, Docker and cache can
account for growth; a guest job can run out of memory before the VM reaches the line.

The first valid reading after a sampler starts counts as a rise if it is above the line.
Missing or ambiguous readings do not count as a fall. Within a service run there is
at most one post attempt with no session chosen and one advisory/post attempt per
chosen session, keyed to the selected process's PID and start time. A refused or
expired advisory can still get its own post. The wake must be prepared within 60
seconds of the reading and of the alert process's start; if already prepared but
not proved admitted, its outcome is unknown and it is never resent. If a sampler is replaced while the
VM stays above the line, an as-yet-unadvised session can get an advisory at the
new sampler's first reading. A session that starts using WSL while the VM remains above the line
does not get another advisory from the same sampler.

The monitor creates no growing log of its own. It reports starts, stops and
bounded diagnostics in the service's existing output and records crossings in
the open queue's ordinary history.

## Archives, recovery and limits

Archives are `<root>/<project>/_archive/<job>.tar.gz`. `status --archived` and
`view --archive` inspect them without restoring or joining.

**What archiving keeps.** `isc archive` and automatic archiving archive only a job they can give
back as it is: a real folder, not a link to one, holding only folders and regular files with a
single name each. A link or junction, a file with a second name (a hard link), a special file such
as a pipe, a name with a control character, and, on Windows, a name outside ASCII each keep the job
live, with a message naming what was found: Windows `tar` stores names through the system's code
page, which changes some (`Ω` becomes `O`) and garbles others. So does a log over 64 MiB or a plan
over 1 MiB, which `view --archive` could not read back. Before the archive replaces the job, ISC
checks the archive it wrote as `view --archive` and `isc restore` would, checks that it holds every
folder and file of the job as the folder or file it is, and, under the job's lock, that none of them
has changed, gone or been added since. It then removes only those folders and files, and ISC's own
temporaries, deepest first. A file that arrives or changes meanwhile stops the removal where it is
found: the archive and what is left of the job both remain, and the error names where removal
stopped. A batch names each job it keeps live and goes on to the next. It skips a job as already
archived by a concurrent pass only when the archive itself found the job gone and its archive in
place, one that passes the checks `isc view --archive` makes, in the folders it was archiving. A job
gone with a link that leads nowhere at its archive's name, its target missing under a folder ISC
can see, is named and skipped, not counted as archived; anything else there, a link whose target
lies under a folder that cannot be reached or has a `.` or `..` part, and an archive that cannot be
inspected included, stops the batch, as does any other failure. The job's lock orders ISC's
own writes, not other programs', so keep other programs out of a job while it is archived. `tar`
writes the archive into a hidden staging folder of its own in `_archive`,
`<root>/<project>/_archive/.<job>.isc-tmp-archive-*`, created so that only you can open it on Linux,
and the finished archive, readable only by you, is then put in place with a hard link, which refuses
anything already at its name: an archive is never overwritten, even by another job whose `_archive`
leads to the same folder, which is kept live instead. Only a hard link refuses in one step, so on a
volume that makes no hard link ISC does not archive: the job is kept live with the reason, and an
`_archive` on such a volume needs moving to one that does. `_archive`'s own
permissions are left as they are. An interrupted archive can leave that folder behind. It is never
read and blocks nothing; remove it once no `isc archive` and no automatic archiving of that job is
running. ISC runs
`tar` with only the variables it needs: `PATH`, `SystemRoot`, `SystemDrive`, `WINDIR`, `TEMP`, `TMP`,
`TMPDIR`, `LANG`, `LC_ALL` and `LC_CTYPE`, and on macOS a fixed `COPYFILE_DISABLE` when you set it,
which stops macOS's tar adding metadata members. The rest of your environment can hold credentials, and
tar's option variables (`TAR_OPTIONS`, `TAR_READER_OPTIONS`, `TAR_WRITER_OPTIONS`) would change what it
archives. When tar fails, ISC's message gives its exit code and, where tar's error output matches a
short fixed list, a likely cause in ISC's own words; it never repeats tar's error output, which has
been seen to carry pieces of tar's memory, its environment among them. An archive finds each folder it uses
once, following any link or junction then: the job's project folder, `_archive` (which may lead to
another volume) and its own staging folder. From then on its compression, lock, checks, publication
and removal use only where those led, and the archive it reports is where it was written. Just
before publishing, and again before removing the job, it looks again: if it sees that a folder now
leads elsewhere, as when a root, a project folder or `_archive` is moved to another volume and its
link re-pointed while the archive runs, the archive stops, touching nothing in the new place, and
keeps the job live; if the archive was already published, the archive and the job both remain. If
another actor reaches into the job's folder after its log was removed, as another archiver taking
the job's lock can, the archive is published and the folder is left without its log; a removal that
fails earlier keeps the log, and that job stays as it is. A later pass, `isc archive`, or
`isc archive --job` naming it finishes removing such a leftover folder when it is a real folder (not
a link or junction), a readable archive of a job of that name is at its archive name, and it holds
nothing, or only a `.lock` naming a process that is gone, which ISC removes the way it breaks a dead
owner's lock: never one written in the last 30 seconds, and only under a claim of its own while the
lock and the folder are still the ones it examined; it says so. A folder holding anything else, a `.lock` naming a process that may be
running, or a lock-break claim (`.lock.isc-tmp-break-*`, which belongs to whoever is breaking the
lock) is kept and named with the reason. Until then, a restore or reopen of that job refuses,
because the folder is in its place. A job that stops being a valid job between a batch's selection
and its turn is named and skipped, as selection would have skipped it, and finished if it is such a
leftover. A job whose archive name is taken in that time is also named and skipped, and kept live:
the name may hold this job's archive, published by another process that has not yet removed the job,
or another job's of the same name where two projects' `_archive` lead to one folder, so ISC leaves
it as it is. Either way the batch goes on. A
restore does the same with the project folder, `_archive` and its staging folder, so a move it sees
during a restore puts nothing in place and keeps the archive. Move a root only as [Moving a root](#moving-a-root)
describes. Two limits remain: `tar`'s exclusion of the job's own lock
also matches a user's `.lock` file in a folder named like the job, such as `<job>/notes/<job>/.lock`,
so such a job is kept live rather than archived without that file; and on Windows a root whose path
the system code page cannot represent cannot be archived, because `tar` cannot open it. Replacing a
folder on the job's physical path with a link while an archive runs is outside the cooperating use
ISC serves. A restore refuses an existing
destination. `isc restore` keeps the archive. `isc reopen` restores an archived job the same way
and records the reopen; then, only if that same invocation restored the job, it tries to remove
the archive it restored from. It finds where the job belongs once, before its restore, and hands
that to the restore; if where it belongs cannot be found out, as when the root's link leads
nowhere, the reopen stops there rather than restore wherever the job's address leads later; the reopen record and that removal use the job's own folder, following a link
at the job's name then. If the job's path leads elsewhere at any of those steps, as when a root is
moved, the reopen stops with nothing restored or recorded there and the archive kept. A reopen goes
on with a job that another restore or reopen of the same job put in the same place only when its own
restore found that job there, or found the archive already gone; any other failure of its restore
stops it. If removal fails, or the job was already live beside an archive (for example after a
competing restore), the archive stays and ISC warns; the reopen stands. While such an archive
remains, `isc archive` refuses to overwrite it and automatic archiving skips the job, so look into
the two copies rather than assume the archive is stale. A restore starts the system's `tar` as a
separate extractor process,
which unpacks the archive into a hidden folder beside the job's destination,
`<root>/<project>/.<job>.isc-tmp-restore-*`, a name no job can have, so job listings skip it. It then
checks that the result is
a valid job: a folder named with a valid job ID, holding readable regular `events.jsonl` and
`plan.md` files, whose log replays with an accepted opening record and its creator's founding
join. Later records are not part of that check: an invalid one is skipped with a warning whenever
the job is read, as in a live job. Only then does the restore check again that nothing is at the
job's path and rename the verified folder into place in one step: until then no job is visible, so
readers and writers never see a partial one. The rename refuses a file or a nonempty folder that
appears at the job's path meanwhile (a concurrent restore's job, say); on Linux it can replace an
empty folder created there in that instant (below). If the project folder cannot be listed for other
restores' staging folders, the restore warns and goes on. A damaged
archive, a failed check or an interruption before the rename publishes no job of its own, and the
archive is kept; whatever is at the job's path afterwards is not that restore's work, and a path found
occupied does not show which restore put it there. An interruption after the rename leaves the
complete job. After a failure the restore
tries to remove its staging folder; that removal is best effort: if it fails (a scanner holding a
file, say, or an extracted folder its owner cannot open), the restore warns
`isc: could not remove the restore temporary <folder>; remove it by hand` and leaves the folder,
which ISC never reads. Anything already at the job's
path, a dangling link included, refuses the restore. Because the staging folder sits in the same
folder as the job's destination, the one-step rename never moves between volumes: `_archive` may be
a link or mount point to another volume, and the restore still publishes the whole job in one step.

An interrupted restore can leave its hidden staging folder, `<root>/<project>/.<job>.isc-tmp-restore-*`:
ISC never reads it, it never blocks a later restore, and each restore of that job that can list the
project folder names it in a warning as either still in use or left by an interrupted restore, since
its presence shows neither. ISC does not delete it, because nothing ISC can check shows that the restore that made it,
and the extractor that restore started, have stopped: the number in the folder's name is the
process ID of the restoring command, not of its extractor. Remove the folder by hand only with
positive evidence that no `isc restore` or `isc reopen` of that job and no `tar` extracting into
that folder is still running. If you cannot establish that, leave the folder: it costs only disk space. The single-step
rename is about what readers can see, not durability against power loss. On Linux a rename can
also replace an empty directory created at the job's path in the same instant. That race is
accepted because the directory replaced was empty, so nothing in it is lost, and the actor that
created it then finds the restored job there; no partial job is visible either way. ISC builds that
extract directly into the job directory, rather than staging, do not give this guarantee, so a root
shared with them does not get it from their restores. Do not edit a closed job's plan behind the
protocol: a closed job refuses edit claims, so reopen it first. When automatic archiving is
enabled, the plugin makes one pass per activation, not a continuous sweep, and activations in the
same service process that start while a pass of the same root, dormancy and archiving rule is
running wait for that pass rather than run their own, and log that they do. The root is compared as
the filesystem resolves it, so a link to it or another letter case on Windows is the same root; a
root that cannot be resolved, such as one not yet created, is compared as spelled. ISC 1.2.1 and
earlier do not share passes this way, so a service running one of them alongside this version does
not join its passes. Passes in other processes, `isc archive` among them, are still kept apart only
by each job's lock and rechecks;
`isc archive` runs on demand and `--check` previews eligibility.

Git snapshots at `edit-done` and `close` are recovery aids, not coordination
authority or an attribution of every included byte to the triggering session.
ISC warns and skips the snapshot if Git or the job-local repository is missing; it
does not create one later. An actual Git failure can be reported after the release
or close event is already recorded.
The snapshot runs Git only in the job's own repository and reads none of the user's Git
configuration: no global or system settings, hooks, templates, attribute filters, ignore files,
signing or automatic maintenance, so no global or system setting changes what is stored; the job's
own `.git/config` can (see the limits below). A
`.gitattributes` file inside the job is still read, as in any repository, and can change the bytes
Git stores (`* text` normalizes line endings, for example). ISC skips the snapshot, warns and touches
nothing there when the job's `.git` is a link or junction, is a `gitdir:` file, holds a `commondir`
file or an `objects/info/alternates` file, or has an `objects` or `refs` folder that is a link: the
forms with which Git works in another repository. A part of `.git` that cannot be examined skips
the snapshot the same way, and a Git step that could not be run at all (one whose working folder is
gone, say) is a failure, never taken for Git's own answer. A job
folder owned by another account fails Git's own ownership check, since the user's
`safe.directory` setting is not read, and the snapshot is reported as failed. Each Git step has a
two-minute limit; a lock file a stopped step leaves stays for the user to remove. ISC reads HEAD
before staging anything, and stages only on a branch: HEAD must be exactly `ref: refs/heads/<name>`
with a name Git accepts for a branch (`git check-ref-format --branch`). A detached HEAD, a tag or
other reference, a malformed name, a HEAD naming a commit the repository does not hold, or a branch
Git cannot read although a reference file or a `packed-refs` entry for it exists (an empty or damaged
reference file, say) is reported as a failure with nothing staged or committed. Only a branch with
no reference anywhere counts as having no snapshot yet, which `close` then makes, and only in a
repository that keeps its references as files: one configured for another store is a failure too. Two limits follow from ISC serving one
user and cooperating agents. The job's own `.git/config` is ISC's, created with Git's defaults, and
the snapshot reads it: whoever edits it, or restores an archive whose `.git` was edited, takes
responsibility for what it then makes Git run. And ISC checks only the forms of redirection named
above; any other link made inside `.git` (a link for one of the folders inside `objects` or
`refs/heads`, say) is not checked. ISC fences neither, because only a change to ISC's own repository
makes them, and checking every file Git reads would mean redoing Git's own repository checks.
All writers sharing a root must use compatible ISC code; do not downgrade across newer record
kinds without a compatibility review. An ISC build that meets a record kind it does not know
skips that record with a warning, so it computes a different roster, unread list or queue from the
same log and can act on that. The review matters whenever a root is shared with writers from
outside the same compatible release series, including ISC builds from before 1.0.0 (see the
README's [Stability](../README.md#stability)). ISC's filesystem and process observations do not
grant authority to stop or clean up another actor's work.

## The coordination console

The console is the package's `./tui` export. acf-opencode's terminal interface, which loads a
plugin's `./tui` part and gives it the OpenTUI, Solid and plugin API modules, loads it in a
window when ISC's package directory is an active entry in the plugin list for the window's default
location (the folder the window was started in) and the window can resolve the package's `./tui`
part on its own filesystem. The service reports the plugin's package path, and the window resolves
that path itself, so a window that cannot read the package at that path has the plugin active in
the service but shows no console. Listing ISC in acf-opencode's home-wide configuration supplies the
entry to every location by default; a location's own configuration can still remove it, and a
load can fail. The console is not listed separately in `cli.json`. The window applies its plugin
entries in order: those acf-opencode's service reports, then the `plugins` list in its `cli.json`.
An entry `"-acf.coordination-console"` keeps the console out of the window without disabling ISC's
plugin, and a later entry naming `acf.coordination-console`, or a wildcard that matches it such as
`"*"`, turns it back on; so put the opt-out last.

acf-opencode windows start in one of three ways. A *default-mode* window, started with neither
`--server` nor `--standalone`, connects to its home's managed service through the registration in
its state folder, starting the service if it is not running; if the home's service settings
disable the managed service, it runs a private server instead, as `--standalone` does. An
*attach-only* window, started with `--server <url>`, connects to the server at that address and
starts nothing. A `--standalone` window runs a private server of its own, outside the managed
service.

In Open sessions, each top-level session's agent and model are bold, in the colour the window gives
that agent in its conversation, taken from acf-opencode's own resolver; subagent rows are grey. An
acf-opencode without that resolver leaves the identities plain bold.

### Other windows

With an acf-opencode that offers client presence (its plugin interface's
`data.experimental.presence`, version 1), the console also reads the service's list of connected
windows while Open sessions or a session's Details page is shown: once when the page opens, then
every 5 seconds, and again when the window reconnects. It counts terminal windows other than its
own. Each session such a window shows or holds in its tabs becomes a row, and the row names that
window as one of its places: "‹folder› window", "‹folder› watch window" for an agent's watch
viewer, or "‹folder› windows (2)" for two windows of one folder; windows of different folders with
the same name are named by their whole folder. These places come after "this window" and before the
saved layouts' places, which stay. A subagent another window shows is not a row of its own.

The list belongs to the window's connection and to the window's own client ID. The console sends one
list request at a time. It shows no other windows until a new list arrives when a request is still
unanswered at the next tick, when one fails, when an answer arrives after acf-opencode says the
window's presence is not available or the window's own ID has changed, and when Open sessions or
Details opens again more than a tick after the last list. Rows only other windows gave go at once
then, before the sessions are read again; a row this window, a saved layout or a running session
also gives stays. The rows are read again only when the set of sessions other windows hold changes,
not when focus moves. Without client presence the console starts no timer for it.

**Go to its window**, in a row's Session Actions on the Open sessions page, is offered while another
terminal window of the service shows the session or holds it in its tabs and can take the request,
and Bring sessions forward is on in this window. It names one window: the first in acf-opencode's own
order (ordinary windows before watch viewers; the session on screen, then its top-level session on
screen, then its tabs; then the latest focus and the latest connection). When chosen, the console
checks that same window again in the latest list, never another, and sends one request through
acf-opencode, with no retry. "Sent to the ‹folder› window" means acf-opencode passed the request
on, not that the window switched: it may switch, offer its own Switch, ring or raise itself, as its
own settings say. Nothing opens here by itself. When no answer comes within 1.5 seconds, the
request may still reach the window later; that, or the window having closed, not taking the request
or not being on this PC, puts a line at the top of the page that names the session, says so, and
offers to open it here, open it in a new window, or dismiss it. When acf-opencode says the session
no longer exists, a toast says so instead.
Only the latest choice's answer uses that line, and only while the page that sent it is open under
the same binding; any other answer is a toast. Choosing the same session again while its request is
out says "Already in progress".

A session's Details page lists each other window that holds it, why Go to its window is not
offered when one does, and the last Go to its window attempt without confirmed delivery. Without client presence,
or while it is unavailable, the console reads nothing, adds no row or place, and offers no Go to its
window: Open sessions is as before.

### User Tasks

The sidebar's ISC section has a row with the links All jobs and Open sessions. Below it, on a row
of its own, a User Tasks link shows only while acf-opencode offers its own User Tasks command,
`session.user_tasks`, in this window: that command must be in the window's list of currently
reachable commands (`keymap.commands()` in acf-opencode's plugin interface) and must not be
disabled. acf-opencode enables the command while its service offers User Tasks. The console
watches that command list, not any task data, so the link appears and disappears with the
command. Clicking the link asks acf-opencode to run the command: if the window still offers it,
acf-opencode opens its own User Tasks dialog, listing the open User Tasks across the service; if
the command has since been disabled or removed, nothing opens. acf-opencode decides which tasks
the dialog lists and what it shows; the console reads no User Task and shows no count. A window
whose acf-opencode has no such command, or whose plugin interface has no `keymap.commands`, shows
no link.

On the same row, after a separator, a User Activity link shows by the same rule for acf-opencode's
`session.user_activity` command, which opens its Sessions window on the User Activity view: a log
of what the user typed and the User Task answers they gave, across the service. acf-opencode
registers that command with a session's view, so the link shows while a session is shown. Each link
shows alone when only its command is offered; the console reads no User Activity either.

### What each feature needs

A window can load the console only when ISC's plugin is active for the window's default location,
the window resolves the package's `./tui` export on its own filesystem, and its `cli.json` has not
opted out, as the opening of [The coordination console](#the-coordination-console) describes; a
window that can read the package directory but cannot resolve that export shows no console, and
loading can still fail. Once loaded, each part of the console has its own requirements:

- **Job views** need the service's ISC settings: its `isc.jsonc` read, or shown to be absent, in
  its config folder. acf-opencode's server info reports that folder and its state folder, so the
  console finds them wherever they are; the file may be a link only to another file inside that
  home, as [What it reads, and how each is proved](#what-it-reads-and-how-each-is-proved) defines.
  The root is the settings' `root`, else ISC's default root in that state folder. With an
  acf-opencode that does not report its folders, the console reads the settings beside the proved
  state folder instead, so the home must keep its `config` and `state` folders side by side, with
  no link on the registration's path; there a missing file shows no jobs and says where it looked.
  The `isc` command line works in any layout.
- **Interrupt session and Stop server** need Interlink's command-line client: the one bundled with
  acf-opencode, or one named in `console.interlinkV2` ([Settings](#settings)).
- **Copy** needs either one of two routes, as acf-opencode's own Copy does: the host clipboard,
  which OpenTUI writes, or the terminal's clipboard escape (OSC 52), which the console asks the
  terminal to act on. Copy counts as done when the host clipboard was written or the terminal was
  asked; a terminal asked to copy may not support it, and the console cannot read the clipboard
  back to check. No particular clipboard program is required.
- **Opening a job's plan** uses the file's default application: on Windows through Windows
  PowerShell's `Start-Process`, on Linux through `xdg-open`, which needs a handler for the file's
  type and a desktop session to reach ([Platforms](#platforms)). The console's own Plan view does
  not use either.
- **Open in new window** needs a valid `console.launcher` setting and Windows Terminal, which the
  console starts through Windows Terminal's WindowsApps alias, `wt.exe` in the signed-in user's
  `%LOCALAPPDATA%\Microsoft\WindowsApps` (as Windows records it, not as a window's environment may
  have moved it); without that alias the launch fails and Details says why. That alias is this
  item's dependency, not the console's: without it, open the session from acf-opencode's own
  session list in an existing window. On Linux there is no such item, and Details can show the
  launcher's command instead ([Settings](#settings)).
- **Other windows and Go to its window** need acf-opencode's client presence
  (`data.experimental.presence`, version 1), and Go to its window needs Bring sessions forward on
  in both windows ([Other windows](#other-windows)).
- **Stop server on Linux** needs acf-opencode's event-stream count, the stream IDs and the window's
  own stream ID ([Stop server on Linux](#stop-server-on-linux)).
- **The User Tasks link** needs acf-opencode's `session.user_tasks` command, reachable and enabled
  in the window ([User Tasks](#user-tasks)); **the User Activity link** likewise needs its
  `session.user_activity` command.

### What it reads, and how each is proved

A plugin can be given options by an entry in the list that loads it, but the console is loaded
from the plugin list acf-opencode's service reports, which passes none. So the console finds each
input itself, and proves it before using it:

| Input | Where it comes from | Proof |
|---|---|---|
| Bun | The window's own runtime, the executable running the window, whatever its file is named | Bun running source files. A window running a compiled program, whose entry lies in Bun's embedded file system, starts no ISC or Interlink command line, since that program would start itself again. The Bun version is not checked |
| ISC's command-line tool | This package's own `src/cli/isc.ts` | The same package, so the same ISC version |
| The window's endpoint | How acf-opencode reached its server: the one `--server <url>` an attach-only window was started with, or, in a default-mode window, the registration in its own state folder, which it connects through | A local loopback HTTP address (any address in 127.0.0.0/8, `[::1]` or `localhost`). A remote `--server`, two of them, or `--standalone` binds the window to no home |
| The window's service | The registration that names that endpoint and the PID the window's server reports: the file the server reports as its own (`experimental.paths.registration`, from the same answer as its PID), whose folder must be the state folder it reports and, by real path, one of the `<state>/opencode` folders below, through which the window then names it; from an acf-opencode that reports none, `<state>/opencode/service-local.json`, the source-run name. The file's name follows the build's channel (`service-acf.json` for a compiled ACF build), so only the server's report finds it. `<state>` is tried in order: `XDG_STATE_HOME` (or `~/.local/state`); the `state` folder beside `XDG_CONFIG_HOME`; Interlink's viewer hint, `OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME`. Interlink puts that hint in the environment of a *viewer*, a window it opens on a test service it owns, and its attach command for such a service supplies it too. A default-mode window takes only the first | A regular file in its own folder, not a link to another file; the folders above it may be links or junctions (a state folder kept on another disk, say), since the service writes the file and the window reads it through the same path. Interlink's own client refuses a registration reached through any link, so with a linked state folder Interrupt session and Stop server show Interlink's refusal; set `XDG_STATE_HOME` to the real folder for them. The settings then still come from the config folder the server reports; an acf-opencode that reports none reads them beside that real folder instead, so keep the home's `config` folder there. It must name the window's endpoint and the server's PID; the same PID at another endpoint is another service. The viewer hint counts only in an attach-only window, and only once Interlink, with the client bundled with this window's acf-opencode, classifies that home as a test service it owns, describing that same registration (its file, the service's native ID and its endpoint), and the registration is unchanged afterwards; until then none of that home's settings are read. The *native ID* is the ID acf-opencode gives the service when it starts and records in the registration; unlike the process ID it names one start of the service, and unlike the endpoint it is not reused by a later service at the same address |
| ISC's root and the console settings | `isc.jsonc` in the config folder the window's server reports in its info (`experimental.paths.config`), from the same answer that proved its PID. An acf-opencode that reports none: `<home>/config/opencode/isc.jsonc`, where `<home>` holds that registration's `state` folder, and only when no folder or file on the registration's path is a link, since a linked state folder can sit beside another home's settings | A regular file by its real path, inside its home: the file itself, or a link to another file there. With the server's report, the home is the folder holding the config and state folders it reports side by side, when this window's registration is in that state folder, and otherwise the reported config folder's parent; without the report, the home holding the `state` folder. A link out of it is never read, since the settings choose a program the console runs. The console reads the real file it checked, not the name again, and each ISC command it runs first checks that the name still leads, inside the same folder, to the same real path. The command is then given that file's physical config folder when `<folder>/opencode/isc.jsonc`, spelled exactly so, is a regular file with that same real path (a folder that tells case apart can hold another file under another case), and otherwise the name just checked. Real paths are compared exactly as the filesystem spells them. If the check fails, that command does not run and says why; jobs already listed can stay on screen, and the next command checks again. These checks compare paths, not the file's contents, at two moments, and are not a lock: a replacement between the last check and the read is not detected. A report that does not give an absolute `opencode` config folder refuses the settings. Without `root`, the root is ISC's default root in the service's state folder: the one the server reports (`experimental.paths.state`), else the folder its registration is in. Settings are absent only where nothing is there, as ISC's command line reads it (a path under a file, not a folder, is not absent on Linux). Which root a bind gives: (1) at the first bind of a registration, settings absent in the config folder the server reports give the default settings and the default root; (2) a later bind of the same registration that finds them absent keeps the root bound before, which may be one an earlier file named, as ISC's plugin keeps the root it read when it started; in both cases each ISC command first checks that there is still no file, and one that has appeared since is read at the next bind; (3) settings that cannot be read or shown absent (unreadable, not a regular file in the home, or missing beside the state folder for an acf-opencode that reports no folders) give no ISC command a root until a bind reads them: a first bind shows no jobs, and a later bind of the same registration keeps the root and its open pages meanwhile; in the last case the console says `no ISC settings at <file>, …` with where it looked, since that home's settings may be elsewhere |
| Interlink's command-line client | `console.interlinkV2`, else, when that setting is absent, the client bundled with the acf-opencode checkout the window runs from | A regular file, or a link to one, run by its real path with the `bunfig.toml` beside that file, which must itself be a regular file, not a link, since it chooses what Bun loads first, unless `interlinkV2Legacy` is `true` (then an older client without one is accepted, but only for a service Interlink does not own). For a test service Interlink owns, a `console.interlinkV2` client must be the one that created it, by real path: Interlink's answer names that client, and the console sends that home's lifecycle actions only through it, because the creating client's code wrote the home's ownership records and another copy, even a nearly identical one, may read them under different rules. Only a missing `isc.jsonc`, or one without `console.interlinkV2`, counts as absent. An invalid setting, or an `isc.jsonc` that exists but cannot be read (no permission, a parse error, a link out of the home, not an object), never falls back to the bundled client. Without a client, Interrupt session and Stop server are hidden and Details says why; Open sessions still lists the sessions |

The console reads the window's server through the client acf-opencode gives its plugins, taking it
afresh at each call and keeping no copy. Two things can follow a reconnect separately: the
window's own connection, which acf-opencode moves to the service it reconnects to, and the client
object a plugin is given. Current acf-opencode returns its current client each time, so the
console's calls follow the reconnect; an older acf-opencode gave plugins the client once, at
setup, which kept the old address after a reconnect. Where acf-opencode exposes the accessor for
the window's own event-stream ID, the server's list of its streams must hold that ID; a window
that has the accessor but is not connected at that moment is not bound until it is. Stream IDs are
random, so after a reconnect that moved the window to a service at another address, a client still
reading the old address gets a list that does not hold it. The console is then bound to no home
and says `this window reconnected to a different service than the one its console can reach;
reopen this window`. A reconnect to the same service binds again as before. The ID and the list
come together in acf-opencode, so a missing or malformed list proves nothing and the window is
bound to no home either. Only an older acf-opencode, which does not expose the own-ID accessor, is
bound on the server's PID and the registration checks alone; it never offers Stop server on Linux.

When Interlink refuses to classify the service, the sidebar and the other general lines say only
`Interlink refused the check`. Interlink's own reason, which can name a checkout or another folder,
appears only on the session's Details `Technical:` line. A timeout, an interruption or any other
failed read is reported as such, not as a refusal, and the service stays unknown either way.

Each effect takes a fresh proof first: posts and wakes, Interrupt session and Open in new window
each check that the registration still records the window's server and endpoint. Stop server
instead reads the service's classification again before each request. Opening a tab or a plan and
copying change nothing on the service and take no proof. A replacement service with another PID
fails the proof; a successor with the same PID and registration is not distinguished. The console
runs in the window's own process and assumes that the registration and the server are local to it:
on the same filesystem, network and process-ID namespace, as acf-opencode's own client assumes. A
registration copied from another machine or environment, or a server reached through a forwarded
port, is outside what the proof establishes.

The console checks its binding at start and again whenever the window reconnects. When checks
overlap, only the one started last can publish its result, a refusal included. Two things are kept
apart:

- **The root epoch.** Job pages, the reads that fill them, drafts, posts, wakes and the job items
  Mention and Wake belong to the ISC root's current *epoch*. A reconnect to the same registration
  keeps the ISC root it was bound with, even if a check in between was refused, so `root` takes
  effect only for a new service. A new epoch starts when the root changes, at the console's first
  binding, and when a binding completes after a refused check, even on the same root. When the
  root changes, the old root's drafts and job pages are dropped; in every new epoch, reads begun
  under the earlier one are not shown, open job pages read again, and a post, wake or job item from
  the earlier epoch that has not started sends nothing.
- **The binding revision.** Each completed binding is a new revision. Interrupt session, Stop
  server, Open in new window and the service's classification belong to the revision the item was
  shown under: under a newer one, such an item sends nothing. The other console settings take
  effect at the next reconnect.

A binding whose ISC root is unchanged, whether to the same registration or another, leaves open job
pages and their reads as they were, unless it completes after a refused check; it still makes
earlier service items stale. Open, Copy
and Details are not tied to either: they keep working. A rebind does not cancel an action whose
command has already started; it is not promised to finish or to show a result. If a post's outcome
is uncertain, check the job in the root the post was made under before posting again, rather than
taking the current view as proof it was not written; never resend a wake whose outcome is
uncertain. Drafts are kept in the console's memory as you type, and a page's scroll position is
saved when you leave the page. When a new epoch starts, an open job, plan or participants page is
shown afresh before it could save its scroll position, so that position is lost, and a post its
message box was still about to send is not sent; the draft text stays unless the root changed. A
menu or dialog left open across a new epoch or revision does nothing for a stale item when it is
chosen but say `This menu is out of date; open it again`. A root change also closes the console's
own menu; a dialog acf-opencode itself shows can stay open.

### Settings

The console's settings are the `console` key of that `isc.jsonc`. ISC's plugin and command-line
tool accept the key and ignore it. Each invalid value hides only its own feature: an invalid
`interlinkV2` or `interlinkV2Legacy`, or `interlinkV2Legacy: true` without `interlinkV2`, hides
Interrupt session and Stop server, and Jobs and Open in new window keep working. A `console` value
that is not an object leaves every console setting unread.

```jsonc
{
  "root": "/absolute/path/isc-data",
  "console": {
    // Open in new window: the launcher value acf-opencode's installer prints.
    "launcher": ["/path/to/bun", "--cwd", "/path/to/home/launcher", "--no-env-file", "--no-install",
                 "/path/to/home/launcher/launcher.ts", "run", "{folder}", "--session", "{session}"],
    // Optional: another Interlink client instead of the bundled one.
    "interlinkV2": "/absolute/path/oc-interlink-v2.ts",
    // Optional: true when that client is an older one with no bunfig.toml beside it.
    "interlinkV2Legacy": false
  }
}
```

`launcher` is an argument list, not a command line: it must start with its program, and `{folder}`
and `{session}` each appear once, each as a whole argument. They are replaced by the folder
acf-opencode records for the session, the one it works in, and by its session ID. On Windows, Open
in new window asks Windows Terminal to open a new window with one tab running that list.

With acf-opencode v2.4.3-acf.1, use the launcher list above without `{window}`. The launcher passes
arguments through, and acf-opencode's CLI refuses an unknown window-name argument such as
`-WindowName <name>`. The CLI also refuses a literal `{window}`, as forwarded by the ISC 1.2.2
console. Without the placeholder, the new window is unnamed (`-w new`).

Use `{window}` only if the launcher explicitly accepts a window name and the host accepts names of
this form and raises a named window only for a request it has just accepted. The placeholder may
appear once, as a whole argument and never first. The console gives a fresh name to Windows Terminal
(`-w <name>`) and substitutes it for `{window}`: `oc-YYYYMMDD-HHMMSS-` followed by 16 lowercase
hexadecimal digits of random bits. It never stores or reuses the name. On Linux a list holding
`{window}` gives no command in Details.

Windows Terminal turns the list into one command line for that tab, and some characters change
meaning there or in `cmd.exe`, after the console's checks, so the console checks each argument:

- No argument may hold `"`, a carriage return, a line feed, NUL, `;` (Windows Terminal's command
  separator), `%` (which Windows Terminal expands as `%NAME%` across the whole command line, with
  no escape) or a tab, nor contain whitespace and end in a backslash (Windows Terminal's quoting
  would let that backslash swallow the next argument).
- The session's ID and folder take the places of `{session}` and `{folder}` and must pass the
  same checks as every other argument, as must the ID under `cmd.exe` below. Any ID the service
  issued is read and listed; one such as `ses_R&D` opens through a launcher that runs without
  `cmd.exe`, and has no item through one that runs under it.
- When the program is `cmd.exe`, no argument after it, nor the session's ID or folder, may hold any of
  `& | < > ^ " !`, which `cmd.exe` acts on outside quotes or, for `!`, with delayed expansion; a
  `/c` or `/k` must follow, and the command after it may hold no whitespace or `( ) , = ;`, at
  which `cmd /c` splits a command.
- At least one of the list's fixed arguments (those other than `{folder}` and `{session}`) must be
  an absolute path inside the home whose state folder the console is bound to, such as the
  launcher script under that home's `launcher` folder. A list whose fixed absolute paths all lie
  outside that home is refused; this catches a value copied from another home's settings, but does
  not prove that a list naming something in this home opens this home.
- Which folders the launcher opens is the launcher's own rule, applied when it runs; the console
  does not infer one from a script's name. acf-opencode's public launcher, its `acf.cmd` or
  Bun-direct `launcher.ts run` value, takes any existing folder, the home's own included.
- The launcher must start the same build channel as the service the console is bound to, since a
  window looks for its own channel's registration (`service-local.json` for a source run). The
  console checks that registration, the one its server reported, and reads the home's service
  settings of the same name (`config/opencode/service-local.json` for a source run) for a private
  server, but it cannot see which channel the launcher starts: a launcher of another channel would
  open a window on that channel's service. acf-opencode's public launcher and a daily home's
  launcher both start source runs.

When the setting is present but cannot open a session (it is invalid, or that session's folder
fails a check above), the item is hidden and the session's Details says why.

These are the console's own checks, chosen for how Windows Terminal and `cmd.exe` parse a command
line; they are not a statement about every version of either. An unset or malformed value hides
the item; the console never guesses one. At the click, the service must still have the session.
On Linux there is no item. When the setting is a list that starts with its program and holds
`{folder}` and `{session}` once each as whole arguments, the session's ID is known, and Details
can read the session's information, including its folder, Details shows the command, quoted for a
POSIX shell, for you to run in another terminal. None of the
Windows checks in the list above applies to it. It is shown only when the session's ID starts with
`ses`, as every ID the service issues does, and neither the ID nor the folder holds a control
character, which a terminal could act on when the line is displayed. The console does not check
that it will open anything.

### Platforms

| | Windows | Linux |
|---|---|---|
| Copy | The host clipboard, or the terminal's clipboard escape (OSC 52); either is enough | The same |
| Open a job's plan | Its default application, through Windows PowerShell's `Start-Process`, run as an encoded command under the user's own execution policy; the command is fixed and the file's path reaches it in the `ISC_CONSOLE_OPEN_PATH` variable, so any legal name, curly quotes and brackets included, opens as it is | `xdg-open`, which needs a handler for the file's type. It runs with only these variables, from the console's own environment: `HOME`, `PATH`, `LANG`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_CURRENT_DESKTOP`, `XDG_DATA_DIRS` and `XDG_CONFIG_DIRS`. A handler chosen through a user's `XDG_CONFIG_HOME` or `XDG_DATA_HOME` is not seen, since those variables are not passed (in the window they may name OpenCode's own folders rather than the desktop's), so the desktop's default for the file type may open it instead. These outcomes are reported separately: `xdg-open was not found` when the program is missing, `xdg-open answered <code>` when it exits with an error code (a missing handler shows this way too; the console does not learn the reason), and no answer yet after 15 seconds, when the file may still open. The console's own Plan view shows the plan without it |
| The load line (`OpenCode: CPU …`) | The service's process tree | The same, from `/proc` |
| Open in new window | Windows Terminal, through its WindowsApps alias, running a valid launcher value | No item; with a valid launcher value, Details shows the launcher's command to run in another terminal |
| Interrupt session | Interlink's command-line client | The same |
| Stop server | Proved Interlink-owned test services | The same, only in an attach-only window whose latest check found its own event stream to be the only one counted. The first confirmation can stop the service; the console asks again only before accepting work that Interlink reports in use. See: [Stop server on Linux](#stop-server-on-linux) |

### Stop server on Linux

Before a stop, Interlink checks what is in use on the test service (**A stop, in Interlink's two
phases**). On Windows that check includes the viewer windows Interlink opened on its test
services. On Linux Interlink opens none and cannot see which terminals are attached, so Stop
server is offered only for a proved Interlink-owned test service, in a window started attach-only
(`--server <url>`), while that window's own *event stream*, the live connection a window keeps
open to receive updates, is the only one the service counts: acf-opencode's server info reports
the count and the streams' IDs, and the window reads its own stream's ID from its connection. An
older acf-opencode that does not expose the window's own
stream ID cannot offer it; with that accessor, a missing or malformed stream list leaves the window
bound to no home at all. See:
[What it reads, and how each is proved](#what-it-reads-and-how-each-is-proved).

**The check.** A *sample* reads the window's own stream ID, then the server's info (its process
ID, the count and the stream IDs), then its own stream ID again. A sample is used only if the
window's stream ID, the ID of its current event-stream subscription, which a reconnect replaces, is
the same before and after the server's answer, and the answer comes from the server that was
classified. While Open sessions or a session's Details page is open, the console classifies the
service when the page opens, each minute, on reconnect and after each binding, and takes a sample
each time that classification finds the service owned. It also takes one before every retire
request it sends. A sample is not refreshed just because another client leaves; Details says when
the latest was taken.

**What the check covers.** It counts event-stream subscriptions held at the moment of the sample,
including any the server has not yet noticed are gone: the 15-second heartbeat is how often the
server writes, not when a gone client is dropped. A client that talks to the service over plain
HTTP without a stream never appears, and a client or work that arrives after the sample is not
seen. The check lowers the chance of stopping a service another window is using; it does not
establish that the window is the service's only client, or that no work is starting.

**A stop, in Interlink's two phases.** Each retire request the console sends Interlink is sent only
when a fresh sample shows the server that was classified, a count of one, and a stream list
holding exactly the window's own ID; any other sample sends nothing and says `Not stopped`.
Interlink then:

1. Checks what is in use. If that is not exactly what the request accepts (something more is in
   use, or something accepted no longer is), it stops nothing and answers with a report of what
   is in use: the *in-use refusal*, which changes nothing on the service.
2. Otherwise records its intent to stop, marks the service stopping, requests the shutdown of the
   service's persistent terminal panes, and checks what is in use again. The panes may close even
   if that request is not confirmed. If the final check no longer matches what was accepted,
   Interlink refuses with the service kept stopping and its panes possibly already closed; the
   console reports `Stop not confirmed`. If it matches, Interlink goes on to stop the service
   gracefully, never by force on Linux, and that can still fail; work admitted after the final
   check can be ended, or left waiting if the stop does not finish. Any outcome of this phase other
   than a confirmed stop is `Stop not confirmed`, which is not permission to retry.

The first request accepts nothing, so **the first confirmation can stop the service**: when
Interlink finds nothing in use, that first request goes straight to phase 2, with no further
question. An *acceptance pass* is a later request that repeats the retirement listing exactly the
items the last in-use refusal reported. On Linux the console always asks again before an acceptance
pass, summarizing that report: how many sessions are running, how many other items Interlink
tracks are in use (the dialog labels each of these a watch window), and whether some sessions
could not be checked. Confirming authorizes ending exactly the reported work, together with the
terminal-pane shutdown every retirement requests; it does not confine the stop to that work, since
work that starts after Interlink's final check is in no report. The console sends at most five
retire requests for one confirmed Stop server. If the same in-use report comes back unchanged, or
the fifth request is also refused as in use, the console stops asking and says `Not stopped`; a
fifth request that stops the service says so, and one whose outcome is unknown says
`Stop not confirmed`. `Not stopped` also comes from the other answers proved to come before any
effect: a sample or binding check that fails before sending, and Interlink's named refusals listed
under **What each answer means** in this section.

**When the button is not offered.** For an Interlink-owned test service whose latest check has
found that Stop server cannot be offered, Details gives the reason and the time of that check. It
adds the commands to stop the service from a terminal, once every client is closed (other windows,
web pages, scripts and viewers, whether the stream count included them or not), with a read-only
check to run if the result is unclear, only when all of these hold: the service is a proved
Interlink-owned test service; Interlink's answer to the console's classification names the
*driver* that created it, the file of the Interlink command-line client that started the service;
and no stop of this run is waiting for Interlink's answer or ended with an unknown outcome in this
window. The commands name Interlink's folders only from evidence about this service:
`OPENCODE_INTERLINK_V2_SCRATCH_ROOT` (where it keeps its test homes) is always the test home's own
folder, since Interlink keeps each home directly in it and refuses a stop under any other;
`OPENCODE_INTERLINK_V2_STATE_ROOT` (where it keeps its records) is named only when this window
carries Interlink's viewer hint, which its viewer and its attach command supply, naming this
window's own state folder, and any scratch folder the window's environment names is this home's.
Otherwise the commands name no records
folder and say to run them, the read-only check included, in the terminal that created the service,
whose environment sets it. Run where a different records folder is set, Interlink refuses rather
than acting on another service. A *run* is one
start of the test service by Interlink, named by two IDs Interlink gives it, an instance ID and a
generation, both new each time Interlink starts the service; a reconnect of the window does not
change them. Otherwise Details says why there are none. The commands say to run the stop again,
listing what Interlink reported in use, only after the reply the console itself counts as nothing
having happened: `retired: false`, state `listening`, the instance ID and generation in the command,
the refusal `exact current acceptance required; stale/missing items refuse`, the report, and no
`stoppingKept` field, and only when no earlier stop of that run is unresolved. An earlier stop
whose reply was of this kind, whatever items it listed, stopped nothing and does not block a
repeat, and neither does one Interlink refused before acting, whose whole reply is one `error`
field holding one of the refusals the commands list; one with any other reply, a partial one or
none is unresolved and does. A later
stop can find a run already stopping and refuse the same way without `stoppingKept`; its state
then shows `stopping`, so it does not qualify. After any other reply they direct to the read-only
check and the agent that owns the test service, never to the stop again; an unconfirmed stop may
leave the service stopping. When the service has no session rows, and
so no session Details page, Open sessions shows the same lines: the reason with its time and the
commands where they apply.

**After a stop is sent.** From the moment a stop is sent until Interlink answers, neither Stop
server nor the commands are offered in that window. After a stop whose outcome is unknown, the
console offers neither again for that service in that window. That suppression is the window's own
state: another window, or this one after it is reopened, does not know of the earlier stop. Either
way, do not retry; ask the agent that owns the test service to reconcile the result: to establish
from Interlink's own records for that test home whether the service stopped, is still stopping or
is still running, before anyone stops it again. The read-only check shows only whether the home's
address still names the same run, by its instance ID and generation, not whether it is stopping or
stopped. If the console later classifies the same service as owned again, Details shows the
read-only check, when Interlink's answer names the creating driver, with the same advice. Without a
records folder from this window's own viewer hint, that check names none and says to run it in the
terminal that created the service.

On Windows, on the first accepting pass only, the console does not ask again when Interlink's
report lists nothing but running sessions that the first confirmation counted, with no tracked
client dependencies, such as Interlink's viewers, and no unchecked items. The console compares
the reported sessions' IDs with those it counted, not just their number; the first confirmation
shows only how many sessions are running, not which, so a report naming a different running
session, even at the same count, is confirmed again. As on Linux, an unchanged repeat refusal, or
the last round, ends without another confirmation.

**What each answer means.** Only these answers from Interlink mean what they say: stopped; the
in-use refusal that changed nothing; and one of Interlink's named refusals before it records any
intent, which the console also reports as `Not stopped`. Interlink records its *intent*, an entry in its own lifecycle records for
that home, before it acts on a retirement; a refusal before that point has changed nothing. A
named refusal counts only when it is the whole answer, a bare error and nothing else, and is one
of: `generation/version/retirement state changed`, `external-service lifecycle always refused`,
`creator ineligible or nonreleased client exists; reason alone required`,
`owner and reason are mutually exclusive`, and
`eligible creator or user-approved/user-unavailable reason alone required`. The stopped answer and
the in-use refusal are recognized by their own fields instead. Any other answer, including one that
is malformed or that carries any other field, such as Interlink's sign that the stop had effects, is
reported as `Stop not confirmed`, with what Interlink said.

Every Stop server confirmation, on both systems, ends with:

> Its terminals are shut down first. They may close even if the stop then does not finish, and
> their shutdown may not be confirmed.
> Work that starts on it from now on may be interrupted or left pending.

The dialog's wording is quoted here as it appears, not as a guarantee that the panes close. "Its
terminals" are the service's persistent terminal panes, whose shutdown Interlink requests in phase
2 of **A stop, in Interlink's two phases**, after recording intent and before its final check; the
windows attached to the service are not among them, and an in-use refusal in phase 1 requests no
shutdown. "From now on" means from the
moment the confirmation is shown: work admitted to the service after Interlink's final check can
be ended by the stop, or, if the stop does not finish and Interlink keeps the service stopping,
left waiting.
