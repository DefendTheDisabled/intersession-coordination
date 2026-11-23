# ISC reference

This page covers what the [README](../README.md) leaves out: configuration, identities and
addressing, output and exit codes, waking, the machine queue, archives and recovery, and the
coordination console. Every
command also has `--help`, and agents learn ISC from the `sub-intersession-coordination` skill
the plugin registers. Terms the README defines (session, subagent, service, home, managed service,
registration, member, pointer) keep their meaning here.

**Contents:** [Configuration](#configuration) · [Jobs, identities and addressing](#jobs-identities-and-addressing) ·
[Posts, reading and notices](#posts-reading-and-notices) · [Output and exit codes](#output-and-exit-codes) ·
[Posts from the user](#posts-from-the-user) · [Waking](#waking) ·
[The machine queue](#the-machine-queue) · [Archives, recovery and limits](#archives-recovery-and-limits) ·
[The coordination console](#the-coordination-console)

## Configuration

ISC reads `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or
`~/.config/opencode/isc.jsonc` when `XDG_CONFIG_HOME` is unset or empty. JSON comments and
trailing commas are supported.

```jsonc
{
  "root": "/absolute/path/isc-data",
  "notice": { "enabled": true, "maxItems": 5, "maxSubjectChars": 80 },
  "message": { "maxBodyChars": 8000, "maxSubjectChars": 120 },
  "archive": { "enabled": true, "minDormantDays": 10 },
  "queue": { "idleRelease": false }
}
```

Use an absolute Windows path such as `"C:/coordination/isc-data"` on Windows.
The displayed values are the defaults apart from the explicit root.

- `notice.enabled` turns the plugin's notices on or off: the unread posts and the queue lines
  about a session's own claim (its turn, a lapse, a release). It does not affect the shell
  exports. It does not stop another session's command from sending a pointer, but ISC sends a
  running member no pointer and relies on its notice instead, so with notices off a running
  session is not told until it reads the job. `maxItems` is per job; both notice limits must be
  positive integers.
- `message.maxBodyChars` can be set from 200 to 8000; this sets a maximum, not a minimum length
  for each post. `maxSubjectChars` also limits titles, notes, reasons and hold purposes, and must
  be at least 40. Every limit counts Unicode code points. A command whose input exceeds a limit is
  refused with a validation error (exit 5); nothing is shortened. The limits apply to new command
  input; they do not invalidate older stored records.
- Archiving requires a closed job with no unread messages owed to any active participant and the
  configured dormancy (at least one day) since the log's last record of any kind: a post, read,
  dismissal, join, leave, close or claim. Commands that only inspect a job, such as `list`,
  `status` and `view`, write no record and so do not restart the dormancy.
- `queue.idleRelease` is opt-in and reads session state from the acf-opencode service
  ([Waking](#waking)). A blocked `wait` can release another session's started front claim, and
  only after two complete observations of that claim's session at least one minute apart. An
  observation is complete when the service returns the session's whole chain of sessions up to
  its top-level session, shows the session idle with no session below it running, and gives its
  *idle-since* time, when its latest turn ended. Both observations must show the same claimant,
  claim and idle-since time, and come from the same running service (the same registration file,
  service ID, process ID, address and password); the session must have been idle for at least 15
  minutes at confirmation. When the service cannot be read, or has restarted between the two,
  there is no idle-based release. Enable it only when all writers on the root are compatible and
  host/PID associations are correct: an incompatible writer can compute a different holder or
  warning from the same log ([Archives, recovery and limits](#archives-recovery-and-limits)), and
  a claim recorded with the wrong host process ID can be released as if its process had exited,
  or never.
- The `console` key holds the coordination console's own settings; ISC's plugin and CLI accept it
  and ignore it ([The coordination console](#the-coordination-console)).
- ISC warns about unknown keys, including the former `interlink` setting, which is now
  ignored. Use the types and ranges shown here. Malformed JSONC or a configuration validation
  failure prevents CLI operations from mutating jobs and disables the plugin's notices, automatic
  archiving and shell exports for that activation. An *activation* is one start of ISC's plugin
  for one location (the folder a session works in) in acf-opencode's service; the plugin reads
  `isc.jsonc` once, when it starts. After repairing the file, restart the service so that every
  activation reads it again. Native skill registration is independent of that validation.

When Git discovery can resolve the default root, the plugin creates a missing config file with
that absolute root. Outside Git with no preseeded config, root discovery fails and that activation
stays disabled apart from skill registration. The standalone CLI uses default settings when the
file is missing but does not create it; outside Git, with no `--root`, `ISC_ROOT` or configured
root, a command that needs the root fails with a not-found error. Plugin diagnostics go to
acf-opencode's standard error stream.

For CLI invocations, root precedence is `--root`, a nonempty `ISC_ROOT`, the config's `root`,
then `.isc` in the main Git repository's parent directory. Linked worktrees share the main
repository's project name and computed root. Each of the first three is an explicit root and must
be absolute: a relative `--root` or a nonempty relative `ISC_ROOT` is an error, not a request to
fall back to the next source, and a relative config `root` fails the configuration's validation.
An empty `ISC_ROOT` counts as unset.

## Jobs, identities and addressing

A job's core files are `plan.md` and `events.jsonl`. Edit the plan with ordinary tools
under the skill's `edit`/`edit-done` protocol; let ISC write the event log. Roster,
cursors, unread counts and queue state are derived from the log, not a second
database. A *cursor* is one per member per job: the highest sequence number the member has read
or dismissed through. A post above it, in a group the member receives, is unread for that member;
groups have no separate cursors. Git recovery metadata and other job files may coexist with them.

Use `--job <id>` for a job in the current repository's project namespace,
`--job <project>/<id>` for another namespace, or an absolute job-directory path.
`isc status` discovers live jobs under the selected root. A CLI `--root` or
absolute job path does not change which root the plugin scans for notices.

An ISC identity is `<agent>@<originating-project>:<session-id>`. Use the real
session ID from `OPENCODE_SESSION_ID` in your agent shell. `init`, `join`, `hold` and `reopen`
require that full identity with `--uuid`. The other commands that act as a member (`write`,
`list`, `read`, `dismiss`, `leave`, `close`, `edit`, `edit-done`, `wait` and `release`) take the
session from `--uuid`, which may then be a full identity or a session ID, or else from
`ISC_SESSION` or `OPENCODE_SESSION_ID` in the agent's shell; a full identity must match the one
the session last joined with. `status`, `view`, `watch`, `archive`, `restore` and `queue` act as
no member and take no identity.

## Posts, reading and notices

- A first `join` starts at **now** by default; use `--start 1` on that first join
  to include the eligible backlog. A repeat join preserves the cursor and rejects
  `--start`.
- Everyone subscribes to `main`. Additional groups select which messages can be
  unread for a participant, not who can inspect stored messages. `--to` highlights
  intended actors without making the post private; each must have joined and
  receive the post's group.
- Posts are tagged, for example `STATUS`, `NEED` or `DONE`. A clear subject is
  useful because notices show a shortened subject/body rather than a full report.
- `list` inspects without consuming. A bare `read` consumes the current unread
  set, if nonempty. `read --ids`, `--seq`, `--group` and `--no-advance` do not
  advance the cursor. `dismiss` records a skip through a sequence rather than
  claiming those posts were read.
- acf-opencode stores ISC notices; ISC does not insert request-only notice text. An
  admission notice can precede a delivered prompt; a notice queued while a model
  request is being prepared first appears at a following eligible request,
  possibly after the next input. Notices do not wake idle sessions or advance
  their cursors. Older notices remain snapshots in history unless acf-opencode removes
  them, and are not guaranteed to remain in the model's active context.
- Leave when your participation ends. Close when the job is done; open edit or
  machine claims or a pending leftover-load warning prevent closure. A closed job refuses new
  posts, joins and claims, including edit claims: to change a closed job's plan, reopen it
  first. A closed ordinary job can be reopened, but a numbered machine-queue job cannot.

## Output and exit codes

Machine-readable `--json` output is available where a command's help lists it. The
[CLI output schema](../schemas/cli-output.schema.json) describes those output forms.

Exit codes are **0** success, **1** internal failure, **2** usage, **3** not found, **4** locked
and **5** validation. **Locked** means something another actor holds blocks the command: another
session's edit claim on the file, the job's append lock held by another ISC process, a queue claim
still waiting when `wait` times out, or a pending leftover-load warning that blocks closing the
queue job. **Validation**
means an input value, or the command's precondition against the job's current state, is not
acceptable: for example a malformed identity, a limit exceeded, a closed job or an addressee that
has not joined. Errors go to standard error as `isc: <SYMBOL>: <message>`. Once a supported
`--json` flag has been parsed, they use
`{ "ok": false, "error": { "code": "…", "message": "…", "details": {} } }` instead (`details` is
optional); an early argument-parsing error can still be text.

## Posts from the user

A human can post from an ordinary, non-agent terminal with
`isc write --job <project>/<job> --as-user -- "A user note"`. It records
`user@human:user` in `main`, with tag `NOTE` by default, to an open job outside the
numbered machine-queue family. It refuses `--uuid`, a non-`main` group, and any
nonempty `ISC_SESSION`, `OPENCODE_SESSION_ID` or `ICM_SESSION_ID`; agents must not
clear those hints to impersonate the user. If an interrupted write has left the
reserved user identity joined, `isc leave --job <project>/<job> --as-user` clears
that participation; it does not retry the post.
The coordination console's message box makes the same post. See:
[The coordination console](#the-coordination-console).

## Waking

`--wake`, queue-turn pointers and `queue.idleRelease` use ISC's own client of the
acf-opencode service its sessions run on. Only the command-line tool uses it; the
plugin never does. It reads which service to use from its environment, never falls
back from one rule to the other, and never starts a service:

- **With `ISC_HOST_PID`** (a shell acf-opencode's service started, where ISC's plugin sets it):
  the file in `OPENCODE_SERVICE_FILE`. acf-opencode, run as a registered managed service, sets it
  to that registration on agents' shell commands, a session's `!` shell and its HTTP shell route;
  a service with no registration removes an inherited value. The file must name that process ID.
  A missing or relative `OPENCODE_SERVICE_FILE`, or a malformed PID, refuses before any file is
  read. acf-opencode's persistent terminal panes bypass both hooks but can inherit either
  variable from the service's environment; with an inherited `ISC_HOST_PID` cleared, a command
  run in one uses the registration in the caller's state folder, as a terminal does.
- **Without `ISC_HOST_PID`** (a terminal, script or console, including `--as-user` posts;
  clear an inherited `ISC_HOST_PID` first): `$XDG_STATE_HOME/opencode/service-local.json`, or
  `~/.local/state/opencode/service-local.json` when `XDG_STATE_HOME` is unset or
  empty; a relative `XDG_STATE_HOME` refuses. `OPENCODE_SERVICE_FILE` is ignored
  here, so a value inherited from an agent shell cannot redirect the post. A caller
  that has itself matched a service's registration to its process ID may pass that
  file and that PID together; ISC then checks them as it does in an agent shell.

ISC refuses a registration reached through a filesystem link (its real path, with every folder on
the way resolved, must be the path it was given), one that does not name a local loopback `http:`
address, and a service whose `/api/info` does not report the registered process ID (and version,
when registered). It checks before sending that the service has not been replaced since it chose
the route; after sending, a replacement makes the result `admission unknown`. A service restart
never releases a queue claim by itself.

From an agent shell, `isc write --job <project>/<job> --tag NEED --to <session> --wake -- "body"`
requests a pointer after the post is committed. To request wakes for only a subset,
put those session IDs after `--wake`, followed by `--` before the body. When no
service can be reached, the post remains committed and each selected addressee gets a
`not delivered: <reason>` report. Do not repost on that account. With a complete route, a running
active member gets no pointer and relies on its ordinary notice (with notices turned off it is not
told until it reads the job), a running session that has left the job can receive a stored
pointer, and ISC can request a turn in an idle top-level session, including one waiting on its
subagents. A nonrunning subagent is never started directly: ISC stores the pointer with the
nearest session above it that is running or waiting on a subagent, or else gives it to the
top-level session; it tells the sender to return to its waiting caller when the subagent is
waiting on the sender, and, when the sender is that subagent's nearest running caller, to resume
it through the sender's own Task tool call. Inspect the per-addressee receipt; admission is not
proof of reading or action. ISC sends at most one pointer per addressee and reports one it cannot
confirm as `admission unknown (message <id>): do not resend`, where `<id>` is the message ID ISC
gave the pointer in the session it was sent to. An uncertain admission is **not** permission to
resend. Each lookup and each delivery has a time limit, but many slow addressees can make a wake
command take minutes after the post is already committed.

A home built from a copy of another home's data, or a test home that must not join real
jobs, needs its own absolute `root`: ISC does not detect an addressee that is an imported
copy of a session in another home.

## The machine queue

The queue is the open job whose address is `global/host-queue-<n>`: that address alone makes a job
a queue job, and `hold`, `wait`, `release` and `queue` use the open one. The installer or operator
creates the first, `global/host-queue-1`, once, against the preseeded shared root. An agent
session runs it at the operator's request, from its own shell with its own full, real identity;
ISC refuses the reserved `user` identity here, and the job's first record names its creator:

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

All claim classes share **one FIFO queue**. Use it for GPU work, timing
measurements, and tests with recorded false failures under load (cite that
evidence in the purpose). Agree a short quiet window for timing or load-sensitive
work with the owners of any work that would disturb it. Class labels are `gpu`,
`timing`, `memory`, `disk` and `load`; neither a label nor a copy's size justifies
a claim. Routine suites, typechecks, installs and copies run unclaimed when a
per-run check shows they fit. On Windows, compare expected peak private commit over
the run's processes with commit headroom, not just working set. On Linux, compare
expected peak memory demand with available RAM, usable swap and any container/VM
limits; virtual-memory overcommit is not guaranteed physical capacity. Check what
other work is running on either system. If tight memory would make heavy runs
collide, order them with `memory` claims and recheck the fit before starting. A
grant reserves nothing.

1. `hold` records the claim, purpose, class and estimated minutes.
2. In a separate shell call, `wait --timeout <minutes>` confirms the grant and records the queue's
   `start` if it is not already recorded. Check the grant and any leftover-load warning. A notice
   about your turn is information, not a grant; a nonzero exit never permits starting the work.
   `wait` is its own call so that the agent reads its result before anything starts: chained as
   `wait && work`, the work would start on a grant that carries a leftover-load warning, and one
   shell timeout would cover both the wait and the work.
3. Run the work separately, then `release` when finished or withdrawing. The
   estimate is not a lease that permits stopping an overrun.

An unused turn becomes eligible to lapse after ten minutes at the front. Another
session's `hold` or blocked `wait` records the lapse; if the holder's own `wait`
wins the lock first, it can still obtain the grant. The same commands release
claims whose recorded host PID is positively absent. A started claim released on host exit, or by
idle release, sets the queue's leftover-load warning: the work it covered may still be running.
The next claim to start receives the warning, which its `wait` reports with the grant, and that
records the warning as passed on; until then it is pending, and a pending warning prevents closing
the queue job or replacing it with the next numbered one. The warning does not stop the new holder
from working: it tells that holder to check for surviving work before starting heavy work.
`isc queue` only displays state. Its *pending* transitions are changes it has observed but not
recorded, such as a lapse that is due or a release because the claim's host process has exited;
the next `hold` or `wait` records them, while a lapse or release already recorded shows in the log
and the claim is gone from the queue. A claim orders claimants; it cannot exclude unclaimed
workloads or reserve physical resources. Releasing a record never stops the work. Observe the same
OS/PID namespace as the hosting service: a Windows host's PIDs must not be
interpreted as WSL/Linux PIDs. Outside an agent shell, clear inherited
`ISC_HOST_PID` before `hold`.

## Archives, recovery and limits

Archives are `<root>/<project>/_archive/<job>.tar.gz`. `status --archived` and
`view --archive` inspect them without restoring or joining. Restore refuses an
existing destination and retains the archive. It extracts into a hidden folder under
`_archive` and checks that the result is a valid job: a folder named with a valid job ID, holding
readable regular `events.jsonl` and `plan.md` files, whose log replays with an accepted opening
record and its creator's founding join. Only then does it rename the folder into place in one
step: until then no job is visible, so readers and writers never see a partial one. A damaged
archive, a failed check or an interrupted restore leaves no job behind, and the archive is kept.
Anything already at the job's path, a dangling link included, refuses the restore. An interrupted
restore can leave its hidden staging folder, `_archive/.<job>.isc-tmp-restore-*`: ISC never reads
it, it never blocks a later restore, and each restore of that job names it in a warning as either
still in use or left by an interrupted restore, since its presence shows neither. ISC does not
delete it, because a process number cannot show that the restore that made it, perhaps in another
PID namespace on a shared root, or its extraction has stopped. Remove it by hand only once no
restore of the job is running and its extraction has ended: ISC has no check for that, so confirm
on every system that uses the shared root (each Windows and WSL or Linux environment) that no
`isc restore` or `isc reopen` of that job is running. The number in the folder's name is the
process ID of the restore that made it, in the PID namespace of the system that ran it. The
single-step rename is about what readers can see, not durability against power loss. On Linux a
rename can also replace an empty directory created at the job's path in the same instant. That
race is accepted because the directory replaced was empty, so nothing in it is lost, and the actor
that created it then finds the restored job there; no partial job is visible either way. Older ISC
builds that extract directly into the job directory do not give this guarantee, so a root shared
with them does not get it from their restores. Staged restore is included in the first public ISC
release. Do not edit a closed job's plan behind the protocol: a closed job refuses edit claims, so
reopen it first. When automatic archiving is enabled, the plugin makes one pass per activation, not
a continuous sweep; `isc archive` runs on demand and `--check` previews eligibility.

Git snapshots at `edit-done` and `close` are recovery aids, not coordination
authority or an attribution of every included byte to the triggering session.
ISC warns and skips the snapshot if Git or the job-local repository is missing; it
does not create one later. An actual Git failure can be reported after the release
or close event is already recorded.
All writers sharing a root must use compatible ISC code; do not downgrade across newer record
kinds without a compatibility review. An ISC build that meets a record kind it does not know
skips that record with a warning, so it computes a different roster, unread list or queue from the
same log and can act on that. Within a stable release series the job and queue formats do not
change (see the README's Stability section); the review matters when a root is shared with an ISC
build from before 1.0.0. ISC's filesystem and process observations do not grant authority to stop
or clean up another actor's work.

## The coordination console

The console is the package's `./tui` export. acf-opencode's terminal interface loads it in a
window when ISC's package directory is an active entry in the plugin list for the window's default
location (the folder the window was started in) and the window can resolve the package's `./tui`
part on its own filesystem. Listing ISC in acf-opencode's home-wide configuration supplies the
entry to every location by default; a location's own configuration can still remove it, and a
load can fail. The console is not listed separately in `cli.json`. The window applies its plugin
entries in order: those acf-opencode's service reports, then the `plugins` list in its `cli.json`.
An entry `"-acf.coordination-console"` keeps the console out of the window without disabling ISC's
plugin, and a later entry naming `acf.coordination-console`, or a wildcard that matches it such as
`"*"`, turns it back on; so put the opt-out last.

acf-opencode windows start in one of three modes. A *default-mode* window, started with neither
`--server` nor `--standalone`, connects to its home's managed service through the registration in
its state folder, starting the service if it is not running. An *attach-only* window, started with
`--server <url>`, connects to the server at that address and starts nothing. A `--standalone`
window runs a private server of its own, outside the managed service.

In Open sessions, each top-level session's agent and model are bold, in the colour the window gives
that agent in its conversation, taken from acf-opencode's own resolver; subagent rows are grey. An
acf-opencode without that resolver leaves the identities plain bold.

### What it reads, and how each is proved

A plugin can be given options by an entry in the list that loads it, but the console is loaded
from the plugin list acf-opencode's service reports, which passes none. So the console finds each
input itself, and proves it before using it:

| Input | Where it comes from | Proof |
|---|---|---|
| Bun | The window's own runtime | Its executable is named `bun` |
| ISC's command-line tool | This package's own `src/cli/isc.ts` | The same package, so the same ISC version |
| The window's endpoint | How acf-opencode reached its server: the one `--server <url>` an attach-only window was started with, or, in a default-mode window, the registration in its own state folder, which it connects through | A local loopback HTTP address. A remote `--server`, two of them, or `--standalone` binds the window to no home |
| The window's service | The registration, `<state>/opencode/service-local.json`, that names that endpoint and the PID the window's server reports. `<state>` is tried in order: `XDG_STATE_HOME` (or `~/.local/state`); the `state` folder beside `XDG_CONFIG_HOME`; Interlink's viewer hint, `OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME`. Interlink puts that hint in the environment of a *viewer*, a window it opens on a test service it owns, and its attach command for such a service supplies it too. A default-mode window takes only the first | A regular file, not redirected: neither the file nor any folder on its path is a link or junction, so its real path is the path given. It must name the window's endpoint and the server's PID; the same PID at another endpoint is another service. The viewer hint counts only in an attach-only window, and only once Interlink, with the client bundled with this window's acf-opencode, classifies that home as a test service it owns, describing that same registration (its file, the service's native ID and its endpoint), and the registration is unchanged afterwards; until then none of that home's settings are read. The *native ID* is the ID acf-opencode gives the service when it starts and records in the registration; unlike the process ID it names one start of the service, and unlike the endpoint it is not reused by a later service at the same address |
| ISC's root and the console settings | `<home>/config/opencode/isc.jsonc`, where `<home>` holds that registration's `state` folder | A regular file inside that home by its real path. Missing, or without `root`: the console says `ISC has no root in <file>` and posts nothing |
| Interlink's command-line client | `console.interlinkV2`, else, when that setting is absent, the client bundled with the acf-opencode checkout the window runs from | A regular file with its `bunfig.toml` beside it. For a test service Interlink owns, a `console.interlinkV2` client must be the one that created it, by real path: Interlink's answer names the client that created the home, and the console sends that home's lifecycle actions only through that client, never through another copy or an older client. Only a missing `isc.jsonc`, or one without `console.interlinkV2`, counts as absent. An invalid setting, or an `isc.jsonc` that exists but cannot be read (no permission, a parse error, a redirect, not an object), never falls back to the bundled client. Without a client, Interrupt session and Stop server are hidden and Details says why; Open sessions still lists the sessions |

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
fails the proof; a successor with the same PID and registration is not distinguished. The
endpoint's address is read in this process's own network setting, as acf-opencode itself reads it:
the console assumes that a loopback address in the registration reaches the same service for the
console as for the window, which holds when both run on the same machine and in the same container
or WSL environment.

The console reads its binding at start and again whenever the window reconnects. Each reading that
completes is a new binding. An action not yet started under an earlier binding is refused with
`nothing was sent`; one already started, such as a post whose command is running, is never
cancelled and completes, while reads begun under the earlier binding are discarded. A reconnect to
the same registration keeps the ISC root it was bound with, even if a reading in between was
refused, so `root` takes effect only for a new service; the other console settings take effect at
the next reconnect. When the root changes, the old root's drafts and job pages are dropped, and
reads begun under the old root are not shown. A page shown before the console's first binding, or
while a reading was refused, as while the service restarts, reads again once a binding completes.
Drafts are kept in the console's memory as you type, and a page's scroll position is saved when you
leave the page. When the root changes, and when a binding completes after none had (at start, or
after a refused reading), an open job, plan or participants page is shown afresh before it could
save its scroll position, so that position is lost, and a post its message box was still about to
send is not sent; the draft text stays unless the root changed. A menu or dialog left open across a new root
or binding does nothing when chosen but say `This menu is out of date; open it again`. A home keeps
its `config` and `state` folders side by side.

### Settings

The console's settings are the `console` key of that `isc.jsonc`. ISC's plugin and command-line
tool accept the key and ignore it. Each invalid value hides only its own feature: an invalid
`interlinkV2` or `interlinkV2Legacy`, or `interlinkV2Legacy` without `interlinkV2`, hides Interrupt
session and Stop server, and Jobs and Open in new window keep working.

```jsonc
{
  "root": "/absolute/path/isc-data",
  "console": {
    // Open in new window: the launcher value acf-opencode's installer prints.
    "launcher": ["/path/to/bun", "--cwd", "/path/to/home/launcher", "--no-env-file", "--no-install",
                 "/path/to/home/launcher/launcher.ts", "run", "{folder}", "--session", "{session}"],
    // Optional: another Interlink client instead of the bundled one.
    "interlinkV2": "/absolute/path/oc-interlink-v2.ts",
    // Optional: that client is an older one with no bunfig.toml beside it.
    "interlinkV2Legacy": false
  }
}
```

`launcher` is an argument list, not a command line: it must start with its program, and `{folder}`
and `{session}` each appear once, each as a whole argument. They are replaced by the folder
acf-opencode records for the session, the one it works in, and by its session ID. Windows Terminal
still turns the list into one command line for the new tab, and some characters change meaning
there or in `cmd.exe`, after the console's checks. So no argument may hold `"`, a line break, `;`
(Windows Terminal's command separator), `%` (which Windows Terminal expands as `%NAME%` across the
whole command line, with no escape) or a tab, nor contain a space and end in a backslash (Windows
Terminal's quoting would let that backslash swallow the next argument). A list run through
`cmd.exe` is held to stricter rules: none of `& | < > ^ !` anywhere, which `cmd.exe` acts on
outside quotes or, for `!`, with delayed expansion; a `/c` or `/k` command must follow; and that
command's path may hold no space or `( ) , = ;`, at which `cmd /c` splits a command. The list must
also name something in the console's own home, so a value copied from another home opens nothing
here, and the session's folder must lie outside that home. An unset or malformed value hides the
item; the console never guesses one. At the click, the service must still have the session.

### Platforms

| | Windows | Linux |
|---|---|---|
| Copy | The terminal's clipboard support and the desktop clipboard | The same |
| Open a job's plan | Its default application | `xdg-open`, which needs a handler for the file's type. It runs with only the variables a desktop needs, from the console's own environment: `HOME`, `PATH`, `LANG`, `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_CURRENT_DESKTOP`, `XDG_DATA_DIRS` and `XDG_CONFIG_DIRS`. These outcomes are reported separately: `xdg-open was not found` when the program is missing, `xdg-open answered <code>` when it exits with an error code (including when it finds no handler), and no answer yet after 15 seconds, when the file may still open |
| The load line (`OpenCode: CPU …`) | The service's process tree | The same, from `/proc` |
| Open in new window | Windows Terminal running a valid launcher value | No item; with a valid launcher value, Details shows the launcher's command to run in another terminal |
| Interrupt session | Interlink's command-line client | The same |
| Stop server | Proved Interlink-owned test services | The same, only in an attach-only window whose fresh check shows its own event stream is the only one counted, with a second confirmation of the work in use. See: [Stop server on Linux](#stop-server-on-linux) |

### Stop server on Linux

Stop server is offered only for a proved Interlink-owned test service, in a window started
attach-only (`--server <url>`), while that window's own event stream is the only one the service
counts: acf-opencode's server info reports the count and the streams' IDs, and the window reads its
own stream's ID from its connection. An older acf-opencode that does not expose the window's own
stream ID cannot offer it; with that accessor, a missing or malformed stream list leaves the window
bound to no home at all. See:
[What it reads, and how each is proved](#what-it-reads-and-how-each-is-proved).

A *sample* is the check behind the button: the console reads the window's own stream ID, then the
server's info (its process ID, the count and the stream IDs), then its own stream ID again. A sample
is used only if the window's stream ID, the ID of its current event-stream subscription, which a
reconnect replaces, is the same before and after the server's answer, and the answer comes from the
server that was classified. The count is of event-stream subscriptions, not of every client or of
the work on the service, and it includes every subscription the server still holds: a client that
has gone away stays counted until the server notices; the 15-second heartbeat is how often it
writes, not when a gone client is dropped. A sample is not refreshed when another client leaves,
only by a new check, such as visiting Open sessions again; Details says when it was taken.

Each request the console sends Interlink to stop the service takes a fresh sample first, and is
sent only when that sample shows the server that was classified, a count of one, and a stream list
holding exactly the window's own ID. Any other sample sends nothing and says `Not stopped`. The
first request asks Interlink to retire the service. If anything is in use, Interlink stops nothing
and answers with a report of it. An *acceptance pass* is the console's next request: it repeats the
retirement and lists exactly the reported items as accepted, and only those may then be ended. On
Linux the console always asks again before an acceptance pass, summarizing the report: how many
watch windows (viewers Interlink opened), other windows Interlink tracks and sessions are in use,
how many other Interlink actions are in progress, and whether some sessions could not be checked.
Confirming authorizes Interlink to end exactly that reported work and stop the service. Clients
and work Interlink does not track, such as another terminal attached to the service, are not in
the report; the stream check above is what keeps the console from stopping a service under them.
If the same report comes back unchanged, or after the fifth request, the console stops asking and
says `Not stopped`: the service was not stopped.

For an Interlink-owned test service whose latest check has found that Stop server cannot be
offered, Details gives the reason and the time of that check. It adds the commands to stop the
service from a terminal, once every client is closed (other windows, web pages, scripts and
viewers, whether the stream count included them or not), with a read-only check to run if the
result is unclear, only when all of these hold: the service is a proved Interlink-owned test
service; Interlink's answer to the console's classification names the *driver* that created it,
the file of the Interlink command-line client that started the service; the window's environment
names both of Interlink's folders, `OPENCODE_INTERLINK_V2_STATE_ROOT` (where Interlink keeps its
records) and `OPENCODE_INTERLINK_V2_SCRATCH_ROOT` (where it keeps its test homes), as Interlink's
viewers and attach command provide them; and no stop of this *generation*, Interlink's ID for one
run of that test service, new each time Interlink starts it, is waiting for Interlink's answer or
ended with an unknown outcome. A reconnect of the window does not change the generation. Otherwise
Details says why there are none. When the service has no session rows, and so no session Details
page, Open sessions shows the same lines: the reason with its time and the commands where they
apply. From the moment a stop is sent until Interlink answers, neither Stop server nor the commands
are offered. After a stop whose outcome is unknown, the console offers neither again for that
service. Do not retry; ask the agent that owns the test service to reconcile the result: to
establish from Interlink's own records for that test home whether the service stopped, is still
stopping or is still running, before anyone stops it again. The read-only check shows only
whether the home's address still names the same instance and generation, not whether it is
stopping or stopped. If the console later classifies the same service as owned again, Details shows
the read-only check, when Interlink's answer names the creating driver and the window has both
Interlink roots, with the same advice.

On Windows, on the first accepting pass only, the console does not ask again when Interlink's
report lists nothing but running sessions that the first confirmation counted, with no tracked
client dependencies, such as Interlink's viewers, and no unchecked items. The console compares
the reported sessions' IDs with those it counted, not just their number; the first confirmation
shows only how many sessions are running, not which, so a report naming a different running
session, even at the same count, is confirmed again. As on Linux, an unchanged repeat refusal, or
the last round, ends without another confirmation.

Only these answers from Interlink mean what they say: stopped; the in-use refusal that changed
nothing; and one of Interlink's named refusals before it records any intent, given as a bare error
and nothing else, which the console also reports as `Not stopped`. Before Interlink acts on a
retirement it records its *intent*, an entry in its own lifecycle records for that home; a refusal
before that point has changed nothing. The named refusals are these, each given as the whole
answer: `generation/version/retirement state changed`, `external-service lifecycle always refused`,
`creator ineligible or nonreleased client exists; reason alone required`,
`owner and reason are mutually exclusive`, and
`eligible creator or user-approved/user-unavailable reason alone required`. Any other answer,
including one that is malformed or that carries any other field, such as Interlink's sign that the
stop had effects, is reported as `Stop not confirmed`, with what Interlink said.

Every Stop server confirmation, on both systems, ends with:

> Its terminals are shut down first. They may close even if the stop then does not finish, and
> their shutdown may not be confirmed.
> Work that starts on it from now on may be interrupted or left pending.

"Its terminals" are the terminal sessions running inside that service, such as acf-opencode's
persistent terminal panes, which Interlink shuts down before its last check of what is in use; the
windows attached to the service are not among them. "From now on" means from the moment the
confirmation is shown: work admitted to the service after Interlink's last check can be ended by
the stop, or, if the stop does not finish and Interlink keeps the service stopping, left waiting.
