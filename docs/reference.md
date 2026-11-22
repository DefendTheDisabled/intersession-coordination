# ISC reference

This page covers what the [README](../README.md) leaves out: configuration, identities and
addressing, output and exit codes, waking, the machine queue, archives and recovery, and the
coordination console. Every
command also has `--help`, and agents learn ISC from the `sub-intersession-coordination` skill
the plugin registers.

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

- `notice.enabled` controls unread and personal queue notices, not shell exports.
  `maxItems` is per job; both notice limits must be positive integers.
- `message.maxBodyChars` can be set from 200 to 8000 Unicode code points; this
  sets a maximum, not a minimum length for each post. `maxSubjectChars` also
  limits titles, notes, reasons and hold purposes, and must be at least 40.
  These admit new command input; they do not invalidate older stored records.
- Archiving requires a closed job with no unread messages owed to any active
  participant and the configured dormancy since its last valid activity record
  (including post-close reads, dismissals and leaves; at least one day).
- `queue.idleRelease` is opt-in and reads session state from the acf-opencode service
  ([Waking](#waking)). A blocked `wait` can release another session's started front claim
  only after two complete observations of the same claimant, claim and idle-since time at
  least one minute apart, from the same running service, with no busy work below that session
  and at least 15 idle minutes at confirmation. When the service cannot be read, or has
  restarted between the two, there is no idle-based release. Enable it only when all writers
  on the root are compatible and host/PID associations are correct.
- The `console` key holds the coordination console's own settings; ISC's plugin and CLI accept it
  and ignore it ([The coordination console](#the-coordination-console)).
- ISC warns about unknown keys, including the former `interlink` setting, which is now
  ignored. Use the types and ranges shown here. Malformed JSONC or a configuration validation
  failure prevents CLI operations from mutating jobs and disables the plugin's
  notices, automatic archiving and shell exports for that activation. Native skill
  registration is independent of that validation.

When Git discovery can resolve the default root, the plugin creates a missing
config file with that absolute root. Outside Git with no preseeded config, root
discovery fails and that activation stays disabled apart from skill registration.
The standalone CLI uses defaults when the file is missing but does not create
it. Plugin diagnostics go to acf-opencode's standard error stream.

For CLI invocations, root precedence is `--root`, nonempty absolute `ISC_ROOT`,
the config's `root`, then `.isc` in the main Git repository's parent directory. Linked worktrees
share the main repository's project name and computed root. A relative explicit
root is an error, not a request to fall back.

## Jobs, identities and addressing

A job's core files are `plan.md` and `events.jsonl`. Edit the plan with ordinary tools
under the skill's `edit`/`edit-done` protocol; let ISC write the event log. Roster,
cursors, unread counts and queue state are derived from the log, not a second
database. Git recovery metadata and other job files may coexist with them.

Use `--job <id>` for a job in the current repository's project namespace,
`--job <project>/<id>` for another namespace, or an absolute job-directory path.
`isc status` discovers live jobs under the selected root. A CLI `--root` or
absolute job path does not change which root the plugin scans for notices.

An ISC identity is `<agent>@<originating-project>:<session-id>`. Use the real
session ID from `OPENCODE_SESSION_ID` in your agent shell. `init`, `join`, `hold` and `reopen` require that full identity with
`--uuid`; after joining, other identity-bearing commands can resolve the session from the
environment acf-opencode gives the agent's shell, or accept an explicit `--uuid`.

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
  machine claims or a pending leftover-load warning prevent closure. A closed
  ordinary job can be reopened, but a numbered machine-queue job cannot.

## Output and exit codes

Machine-readable `--json` output is available where a command's help lists it. The
[CLI output schema](../schemas/cli-output.schema.json) describes those output forms.

Exit codes are **0** success, **1** internal failure, **2** usage,
**3** not found, **4** locked and **5** validation. Errors go to standard error
as `isc: <SYMBOL>: <message>`. Once a supported `--json` flag has been parsed,
they use `{ "ok": false, "error": { "code": "…", "message": "…", "details": {} } }`
instead (`details` is optional); an early argument-parsing error can still be text.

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

- **With `ISC_HOST_PID`** (an agent shell, where ISC's plugin sets it): the file in
  `OPENCODE_SERVICE_FILE`. acf-opencode, run as a registered managed service, sets it to
  that registration on agent shells, a session's `!` shell and its HTTP shell route; a
  service with no registration removes an inherited value. The file must name that
  process ID. A missing or relative `OPENCODE_SERVICE_FILE`, or a malformed PID, refuses
  before any file is read. acf-opencode's persistent terminal panes bypass both hooks but
  can inherit either variable from the service's environment; with an inherited
  `ISC_HOST_PID` cleared, a command run in one uses the registration in the caller's
  state folder, as a terminal does.
- **Without `ISC_HOST_PID`** (a terminal, script or console, including `--as-user` posts;
  clear an inherited `ISC_HOST_PID` first): `$XDG_STATE_HOME/opencode/service-local.json`, or
  `~/.local/state/opencode/service-local.json` when `XDG_STATE_HOME` is unset or
  empty; a relative `XDG_STATE_HOME` refuses. `OPENCODE_SERVICE_FILE` is ignored
  here, so a value inherited from an agent shell cannot redirect the post. A caller
  that has itself matched a service's registration to its process ID may pass that
  file and that PID together; ISC then checks them as it does in an agent shell.

ISC refuses a registration reached through a filesystem link, one that does not name
a local loopback `http:` address, and a service whose `/api/info` does not report the
registered process ID (and version, when registered). It checks before sending that the
service has not been replaced since it chose the route; after sending, a replacement
makes the result `admission unknown`. A service restart never releases a queue claim
by itself.

From an agent shell, `isc write --job <project>/<job> --tag NEED --to <session> --wake -- "body"`
requests a pointer after the post is committed. To request wakes for only a subset,
put those session IDs after `--wake`, followed by `--` before the body. When no
service can be reached, the post remains committed and each selected addressee gets a
`not delivered: <reason>` report. Do not repost on that account. With a
complete route, a running active member relies on its ordinary notice if notices
are enabled, a running session that has left the job can receive a stored pointer,
and ISC can request a turn in an idle or yielded top-level session. A nonrunning
subagent is never started directly: ISC may store the pointer with a caller,
request a turn at the root, or tell the sender to return to its waiting caller or,
when the sender is that subagent's nearest running caller, to resume it through the sender's
own Task tool call. Inspect the per-addressee receipt; admission is not proof of reading
or action. ISC sends at most one pointer per addressee and reports one it cannot confirm as
`admission unknown (message <id>): do not resend`. An uncertain admission is **not**
permission to resend. Each lookup and each delivery has a time limit, but many slow
addressees can make a wake command take minutes after the post is already committed.

A home built from a copy of another home's data, or a test home that must not join real
jobs, needs its own absolute `root`: ISC does not detect an addressee that is an imported
copy of a session in another home.

## The machine queue

The installer/operator creates the first ordinary job `global/host-queue-1`.
Against the preseeded shared root, run this once with the operator agent's full,
real identity (not the reserved `user` identity):

```sh
isc init --job global/host-queue-1 --uuid <operator>@<project>:<session-id> --title "Machine queue"
```

`hold`, `wait`, `release` and `queue` then find the current numbered queue; a
`machine queue not open yet` error is not a grant to create one on an agent's own.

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
2. In a separate shell call, `wait --timeout <minutes>` confirms the grant and
   records the queue's `start` if it is not already recorded. Check the grant and
   any leftover-load warning. A notice about your turn is information, not a grant;
   a nonzero exit never permits starting the work.
3. Run the work separately, then `release` when finished or withdrawing. The
   estimate is not a lease that permits stopping an overrun.

An unused turn becomes eligible to lapse after ten minutes at the front. Another
session's `hold` or blocked `wait` records the lapse; if the holder's own `wait`
wins the lock first, it can still obtain the grant. The same commands release
claims whose recorded host PID is positively absent; a started claim released on
host exit carries a leftover-load warning, so check for surviving work before
starting heavy work. `isc queue` only displays state, including pending
transitions. A claim orders claimants; it cannot exclude unclaimed workloads or reserve
physical resources. Releasing a record never stops the work. Observe the same
OS/PID namespace as the hosting service: a Windows host's PIDs must not be
interpreted as WSL/Linux PIDs. Outside an agent shell, clear inherited
`ISC_HOST_PID` before `hold`.

## Archives, recovery and limits

Archives are `<root>/<project>/_archive/<job>.tar.gz`. `status --archived` and
`view --archive` inspect them without restoring or joining. Restore refuses an
existing destination and retains the archive. It extracts into a hidden folder under
`_archive`, checks that the result is a valid job, and only then renames it into
place in one step: until then no job is visible, so readers and writers never see a
partial one. A damaged archive, a failed check or an interrupted restore leaves no
job behind, and the archive is kept. Anything already at the job's path, a dangling
link included, refuses the restore. An interrupted restore can leave its hidden
staging folder, `_archive/.<job>.isc-tmp-restore-*`: ISC never reads it, it never
blocks a later restore, and each restore of that job names it in a warning as either
still in use or left by an interrupted restore, since its presence shows neither. ISC
does not delete it, because a process number cannot show that the restore that made
it, perhaps in another PID namespace on a shared root, or its extraction has stopped;
remove it by hand only once no restore of the job is running and its extraction has ended. The single-step rename is about what
readers can see, not durability against power loss. On Linux a rename can also
replace an empty directory created at the job's path in the same instant, an accepted
race. Older ISC builds that extract directly into the job directory do not give this
guarantee, so a root shared with them does not get it from their restores. Staged
restore is included in the first public ISC release. Do not edit a closed job's plan behind
the protocol. When automatic archiving is enabled, the plugin makes one pass per
activation, not a continuous sweep; `isc archive` runs on demand and `--check`
previews eligibility.

Git snapshots at `edit-done` and `close` are recovery aids, not coordination
authority or an attribution of every included byte to the triggering session.
ISC warns and skips the snapshot if Git or the job-local repository is missing; it
does not create one later. An actual Git failure can be reported after the release
or close event is already recorded.
All writers sharing a root must use compatible ISC code; do not downgrade across
newer record kinds without a compatibility review. ISC's filesystem and process
observations do not grant authority to stop or clean up another actor's work.

## The coordination console

The console is the package's `./tui` export. acf-opencode's terminal interface loads it in a
window when ISC's package directory is an active entry in the plugin list for the window's default
location and its `./tui` part resolves locally. Listing ISC in acf-opencode's home-wide
configuration supplies the entry to every location by default; a location's own configuration can
still remove it, and a load can fail. The console is not listed separately in
`cli.json`. A `cli.json` `plugins` entry `"-acf.coordination-console"`, placed after the entries it
follows, keeps it out of the windows without disabling ISC's plugin; a later explicit entry turns
it back on.

In Open sessions, each top-level session's agent and model are bold, in the colour the window gives
that agent in its conversation, taken from acf-opencode's own resolver; subagent rows are grey. An
acf-opencode without that resolver leaves the identities plain bold.

### What it reads, and how each is proved

A window part loaded this way receives no options, so the console finds each input and proves it
before using it:

| Input | Where it comes from | Proof |
|---|---|---|
| Bun | The window's own runtime | Its executable is named `bun` |
| ISC's command-line tool | This package's own `src/cli/isc.ts` | The same package, so the same ISC version |
| The window's endpoint | How acf-opencode reached its server: the one `--server <url>` an attach-only window was started with, or, in a default-mode window, the registration in its own state folder, which it connects through | A local loopback HTTP address. A remote `--server`, two of them, or `--standalone` binds the window to no home |
| The window's service | The registration, `<state>/opencode/service-local.json`, that names that endpoint and the PID the window's server reports. `<state>` is tried in order: `XDG_STATE_HOME` (or `~/.local/state`); the `state` folder beside `XDG_CONFIG_HOME`; Interlink's viewer hint, `OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME`, in a viewer window it opened. A default-mode window takes only the first | A regular file, not redirected, naming the window's endpoint and the server's PID. The same PID at another endpoint is another service. The viewer hint counts only in an attach-only window, and only once Interlink, with the client bundled with this window's acf-opencode, classifies that home as a test service it owns, describing that same registration (its file, native ID and endpoint), and the registration is unchanged afterwards; until then none of that home's settings are read |
| ISC's root and the console settings | `<home>/config/opencode/isc.jsonc`, where `<home>` holds that registration's `state` folder | A regular file inside that home by its real path. Missing, or without `root`: the console says `ISC has no root in <file>` and posts nothing |
| Interlink's command-line client | `console.interlinkV2`, else, when that setting is absent, the client bundled with the acf-opencode checkout the window runs from | A regular file with its `bunfig.toml` beside it. For a test service Interlink owns, a `console.interlinkV2` client must be the one that created it. Only a missing `isc.jsonc`, or one without `console.interlinkV2`, counts as absent. An invalid setting, or an `isc.jsonc` that exists but cannot be read (no permission, a parse error, a redirect, not an object), never falls back to the bundled client. Without a client, Interrupt session and Stop server are hidden and Details says why; Open sessions still lists the sessions |

The console reads the window's server through the client acf-opencode gives its plugins, taking it
afresh at each call and keeping no copy, so a client that follows a reconnect is used as it is then.
Where acf-opencode exposes the accessor for the window's own event-stream ID, the server's list of
its streams must hold that ID; a window that has the accessor but is not connected at that moment
is not bound until it is. Stream IDs are random, so after a reconnect that moved the window to a service at
another address, a client still reading the old address gets a list that does not hold it. The
console is then bound to no home and says `this window reconnected to a different service than the
one its console can reach; reopen this window`. A reconnect to the same service binds again as
before. The ID and the list come together in acf-opencode, so a missing or malformed list proves
nothing and the window is bound to no home either. Only an older acf-opencode, which does not
expose the own-ID accessor, is bound on the server's PID and the registration checks alone; it
never offers Stop server on Linux.

When Interlink refuses to classify the service, the sidebar and the other general lines say only
`Interlink refused the check`. Interlink's own reason, which can name a checkout or another folder,
appears only on the session's Details `Technical:` line. A timeout, an interruption or any other
failed read is reported as such, not as a refusal, and the service stays unknown either way.

Each effect, posts included, takes a fresh proof first: the registration still records the
window's server and endpoint. A replacement service with another PID fails it; a successor with the
same PID and registration is not distinguished. The endpoint's address means what it means on this
machine, as it does for acf-opencode itself.

The console reads its binding at start and again whenever the window reconnects. Each reading that
completes is a new binding: work started under an earlier one sends nothing more, and its results
are discarded. A reconnect to the same registration keeps the ISC root it was bound with, even if a
reading in between was refused, so `root` takes effect only for a new service; the other console
settings take effect at the next reconnect. When the root changes, the old root's drafts and job
pages are dropped, and reads begun under the old root are not shown. A page shown before the
console's first binding, or while a reading was refused, as while the service restarts, reads
again once a binding completes. Saved drafts and scroll positions are kept, but an open job, plan
or participants page is shown afresh, so a scroll position it had not saved yet, or a post still
waiting in its message box, can be lost. A menu or dialog left open
across a new root or binding does nothing when chosen but say `This menu is out of date; open it
again`. A home keeps its `config` and `state` folders side by side.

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

`launcher` is an argument list, not a command line. `{folder}` and `{session}` each appear once,
each as a whole argument, and are replaced by the session's folder and ID. `%` is refused anywhere.
A list run through `cmd.exe` is held to stricter rules: none of `& | < > ^ !` anywhere, and the
`/c` command's path without spaces or `( ) , = ;`. An unset or malformed value hides the item; the
console never guesses one. At the click, the service must still have the session.

### Platforms

| | Windows | Linux |
|---|---|---|
| Copy | The terminal's clipboard support and the desktop clipboard | The same |
| Open a job's plan | Its default application | `xdg-open`, which needs a handler for the file's type, in an environment limited to the desktop's variables; not found, an error code and no answer yet are each reported |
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
A sample is used only if the window's ID is the same before and after the server's answer and the
answer comes from the server that was classified. The count is of event-stream subscriptions, not of
every client or of the work on the service, and it includes every subscription the server still holds:
a client that has gone away stays counted until the server notices; the 15-second heartbeat is how
often it writes, not when a gone client is dropped. A sample is not refreshed when another client
leaves, only by a new check, such as visiting Open sessions again; Details says when it was taken.
Each dispatch, the first and each acceptance pass, takes a fresh sample; any other result sends
nothing and says `Not stopped`. When Interlink reports work in use, the console always asks again
before a pass that accepts it, summarizing the report: how many sessions and other items are in use,
and what could not be checked. The accepting request carries exactly the reported items. If the same
report comes back unchanged, or after the last round, the console stops there without asking again.

For an Interlink-owned test service whose latest check has found that Stop server cannot be
offered, Details gives the reason and the time of that check. It adds the commands to stop the service
from a terminal, once every client is closed, with a read-only check to run if the result is
unclear, only when all of these hold: the service is a proved Interlink-owned test service,
Interlink's receipt names the driver that created it, the window has both Interlink roots, and no
stop of this generation is waiting for Interlink's answer or ended with an unknown outcome.
Otherwise it says why there are none. Open sessions shows
the same when the service has no session rows. From the moment a stop is sent until Interlink
answers, neither Stop server nor the commands are offered. After a stop whose outcome is unknown,
the console offers neither again for that service. Do not retry; ask the agent that owns the test
service to reconcile the result. If the console later classifies the same service as owned again,
Details shows the read-only check, when Interlink's receipt names the creating driver and the
window has both Interlink roots, with the same advice.

On Windows, on the first accepting pass only, the console does not ask again when Interlink's
report lists nothing but running sessions that the first confirmation counted, with no tracked
client dependencies, such as Interlink's viewers, and no unchecked items. That first confirmation
shows only how many sessions are running, not which; any other report is confirmed again. As on
Linux, an unchanged repeat refusal, or the last round, ends without another confirmation.

Only these answers from Interlink mean what they say: stopped; the in-use refusal that changed
nothing; and one of Interlink's named refusals before it records any intent, given as a bare error
and nothing else, which the console also reports as `Not stopped`. Any other answer, including one that is malformed or carries
Interlink's sign that the stop had effects, is reported as `Stop not confirmed`, with what
Interlink said.

Every Stop server confirmation, on both systems, ends with:

> Its terminals are shut down first. They may close even if the stop then does not finish, and
> their shutdown may not be confirmed.
> Work that starts on it from now on may be interrupted or left pending.
