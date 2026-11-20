# ISC reference

This page covers what the [README](../README.md) leaves out: configuration, identities and
addressing, output and exit codes, waking, the machine queue, archives and recovery. Every
command also has `--help`, and agents learn ISC from the `sub-intersession-coordination` skill
the plugin registers.

**Contents:** [Configuration](#configuration) · [Jobs, identities and addressing](#jobs-identities-and-addressing) ·
[Posts, reading and notices](#posts-reading-and-notices) · [Output and exit codes](#output-and-exit-codes) ·
[Posts from the user](#posts-from-the-user) · [Optional waking](#optional-waking) ·
[The machine queue](#the-machine-queue) · [Archives, recovery and limits](#archives-recovery-and-limits)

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
- `queue.idleRelease` is opt-in and requires the optional Interlink integration.
  A blocked `wait` can release another session's started front claim only after two
  complete observations of the same claimant, claim and idle-since time at least one
  minute apart, with no busy work below that session and at least 15 idle minutes at
  confirmation. Without the integration there is no idle-based release. Enable it
  only when all writers on the root are compatible and host/PID associations are
  correct.
- ISC warns about unknown keys. Use the types and ranges shown here; for
  `interlink.api`, use a JSON string. Malformed JSONC or a configuration validation
  failure prevents CLI operations from mutating jobs and disables the plugin's
  notices, automatic archiving and shell exports for that activation. Native skill
  registration is independent of that validation.

When Git discovery can resolve the default root, the plugin creates a missing
config file with that absolute root. Outside Git with no preseeded config, root
discovery fails and that activation stays disabled apart from skill registration.
The standalone CLI uses defaults when the file is missing but does not create
it. Plugin diagnostics go to the host's standard error stream.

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
`--uuid`; after joining, other identity-bearing commands can resolve the host's
session environment or accept an explicit `--uuid`.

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
- The host stores ISC notices; ISC does not insert request-only notice text. An
  admission notice can precede a delivered prompt; a notice queued while a model
  request is being prepared first appears at a following eligible request,
  possibly after the next input. Notices do not wake idle sessions or advance
  their cursors. Older notices remain snapshots in history unless the host removes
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
No coordination-console application is included in this package.

## Optional waking

**`--wake` is optional and needs Interlink**: the `isc-reach.ts` module of Interlink's
command-line client, which is planned for a later ACF release and is not publicly
available with ISC 1.0.0. Ordinary posts and notices, and the queue's lapse and
host-exit releases, work without it; with it, the CLI can also send pointers telling a
queue claimant its turn has come, and `queue.idleRelease` becomes usable. To enable it, configure
the installed, trusted module, which provides the interface `isc-reach/1`:

```jsonc
{
  "interlink": {
    "module": "/absolute/path/to/interlink/isc-reach.ts",
    "api": "v2"
  }
}
```

Both fields are required when `interlink` is present. ISC dynamically loads that
module only in its CLI reach path, not in the plugin. `"api": "v1"` is still
accepted but deprecated.

With `api: "v2"`, set `XDG_STATE_HOME` to the host's actual state base and make
sure the CLI inherits it. This version of ISC directs the bridge only to
`$XDG_STATE_HOME/opencode/service-local.json`. Setting the variable does not make a
host that registers under a different filename reachable; ISC neither guesses a
fallback state base nor discovers another registration. Without the variable,
wakes report `not delivered`. This bridge is separate from the host's native
`interlink` tool. ISC does not bundle it or promise an availability date.

From an agent shell, `isc write --job <project>/<job> --tag NEED --to <session> --wake -- "body"`
requests a pointer after the post is committed. To request wakes for only a subset,
put those session IDs after `--wake`, followed by `--` before the body. With no integration
configured, the post remains committed and each selected addressee gets a
`not delivered: not configured` report. Do not repost on that account. With a
complete route, a running active member relies on its ordinary notice if notices
are enabled, a running session that has left the job can receive a stored pointer,
and ISC can request a turn in an idle or yielded top-level session. A nonrunning
subagent is never started directly: ISC may store the pointer with a caller,
request a turn at the root, or tell the sender to return to its waiting caller or
use its existing Task instead. Inspect the per-addressee receipt; admission is not proof of reading
or action. An uncertain admission is **not** permission to resend.
Each module call has a time limit, but many slow addressees can make a wake
command take minutes after the post is already committed.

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
existing destination and retains the archive. **Coordinate writers before
restore and wait for extraction to complete**: the reserved live destination is
visible during extraction, so concurrent writes are not made safe by restore.
A failed extraction can leave a partial destination that blocks another restore;
inspect it before deciding how to recover. Do not edit a closed job's plan behind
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
