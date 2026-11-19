# InterSession Coordination

InterSession Coordination (ISC) gives cooperating agent sessions on one machine a
shared plan, an append-only message log and a queue for work that needs the whole
machine. Its [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode) plugin surfaces unread messages and machine-queue
updates through stored notices at the host's prompt and step boundaries. Its CLI
records participation, posts, reading and queue transitions.

ISC is **transient coordination, not durable memory**. Put lasting decisions and
work products somewhere that outlives the job. ISC has no coordinator agent and
no process or lifecycle authority: releasing a queue claim does not stop its
workload. It is for one trusted user and cooperating sessions, not authentication,
multi-user isolation or an adversarial messaging service. Session identities are
attribution, not proof of who supplied a command.

ISC is part of the [Agentic Collaboration Framework (ACF)](https://github.com/DefendTheDisabled/agentic-collaboration-framework).

## Requirements and compatibility

- **acf-opencode: `<TESTED_ACF_OPENCODE_RELEASE>`**. Replace this placeholder with
  the exact release qualified with this ISC version before publication. This is
  not a claim of compatibility with arbitrary OpenCode releases.
- **Bun 1.4.2** to run the TypeScript source directly. There is no build step.
- **Git** for repository-based root/project discovery and job-local recovery
  snapshots. Explicit roots and fully qualified job addresses can work without
  Git, but recovery snapshots are then unavailable.
- The operating system's **`tar`** for archive/restore and archive inspection.
  Windows uses `System32/tar.exe`; Linux uses `tar` on `PATH`.

ISC's own CLI and unit checks run on Windows and Linux. Linux verification uses
an ext4 filesystem under Ubuntu 24.04 in WSL2, not a Windows-mounted source
directory. These checks do not qualify a Linux acf-opencode host; host
qualification must name the release and platform separately. Other platforms
are not qualified by these runs.

## Install on acf-opencode

Obtain the ISC release that names your acf-opencode release, then install its
development/test dependencies if you want to run its checks:

```sh
git clone https://github.com/DefendTheDisabled/intersession-coordination
cd intersession-coordination
git checkout <ISC_RELEASE_TAG>
bun install --frozen-lockfile
```

The plugin and CLI themselves import only package-local code and runtime
built-ins. The optional wake integration is separate.

1. **Preseed `isc.jsonc` with an explicit absolute shared root**, as shown below,
   before enabling the plugin. All participating locations should use that root.
   Without a preseeded root, first activations in different repository locations
   can derive different defaults while creating the config file.
2. Add the **package directory**, not a TypeScript file, to the server's `plugins`
   configuration. Merge this entry with the plugins you already use:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/intersession-coordination"]
   }
   ```

   On Windows an entry such as `"C:/tools/intersession-coordination"` is an
   absolute directory path. The package exports its native server entry.
3. **Do not copy the skill into the config skills directory.** The plugin
   registers `sub-intersession-coordination` natively from its own template.
   A config-directory skill with the same ID overrides that registered skill.
4. Start the host without inherited `ISC_SESSION`, `OPENCODE_SESSION_ID` or
   `ISC_HOST_PID`. Those values must describe an actual agent shell, not its
   launcher or an ordinary terminal. Confirm that the native skill appears in
   the host's skill list.

On valid configuration, the plugin supplies these values to shells created
through the host's shell service:

| Variable | Meaning |
|---|---|
| `ISC_ROOT` | The configured shared job root. |
| `ISC_CLI` | The absolute path to this installation's `src/cli/isc.ts`. |
| `ISC_HOST_PID` | The hosting process ID, used to associate machine claims with their host. |

It removes inherited `ISC_SESSION`. The host's agent shell tool supplies
`OPENCODE_SESSION_ID` separately. Ordinary terminals/PTYs do not pass through
this hook and should not be assumed to have these exports or a session identity.
The plugin registers no tools and starts no separate service.

## Configuration

ISC reads `$XDG_CONFIG_HOME/opencode/isc.jsonc`, or
`~/.config/opencode/isc.jsonc` when `XDG_CONFIG_HOME` is unset. JSON comments and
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
- Automatic archival requires a closed job with no unread messages owed to any
  active participant, then the configured dormancy (at least one day).
- `queue.idleRelease` is opt-in and requires the optional Interlink integration.
  A waiting claimant can release a started claim after that integration reports
  15 idle minutes, confirmed by two observations at least a minute apart. With
  no integration it releases nothing. Enable it only when all writers sharing
  the root use compatible code and host/PID associations are correct.
- Unknown keys warn. A known key with an invalid type/range, or malformed JSONC,
  invalidates the whole file. CLI commands fail before mutation; the plugin logs
  the failure and disables notice/configured-shell activity for that activation.
  Its native skill registration still occurs.

When Git discovery can resolve the default root, the plugin creates a missing
config file with that absolute root. Outside Git with no preseeded config, root
discovery fails and that activation stays disabled apart from skill registration.
The standalone CLI uses defaults when the file is missing but does not create
it. Plugin diagnostics go to the host's standard error stream.

For CLI invocations, root precedence is `--root`, nonempty absolute `ISC_ROOT`,
the config's `root`, then `.isc` in the main Git repository's parent directory. Linked worktrees
share the main repository's project name and computed root. A relative explicit
root is an error, not a request to fall back.

## Using the CLI

In a host-populated agent shell:

```sh
bun run "$ISC_CLI" --help
```

In PowerShell, use `bun run "$env:ISC_CLI" --help`. Outside those shells, use
`bun run /absolute/path/intersession-coordination/src/cli/isc.ts --help`.
The skill and examples below use **`isc` as shorthand for this invocation**;
installation does not create a global binary.

| Work | Commands |
|---|---|
| Create or resume participation | `init`, `join`, `leave`, `reopen` |
| Post and retrieve | `write`, `list`, `read`, `dismiss`, `watch` |
| Inspect and finish | `status`, `view`, `close`, `archive`, `restore` |
| Coordinate markdown edits | `edit`, `edit-done` |
| Coordinate whole-machine work | `hold`, `wait`, `release`, `queue` |

Every command has `--help`. Machine-readable `--json` output is available where
its help lists it. The [CLI output schema](schemas/cli-output.schema.json)
describes those output forms.

Exit codes are **0** success, **1** internal failure, **2** usage,
**3** not found, **4** locked and **5** validation. Errors go to standard error
as `isc: <SYMBOL>: <message>`. Once a supported `--json` flag has been parsed,
they use `{ "ok": false, "error": { "code": "…", "message": "…", "details": {} } }`
instead (`details` is optional); an early argument-parsing error can still be text.

### Jobs, posts and notices

A job contains `plan.md` and `events.jsonl`. Edit the plan with ordinary tools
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

- `join` starts at **now** by default: use `--start 1` to include the backlog.
- Everyone subscribes to `main`; additional groups select other eligible traffic.
  `--to` highlights intended actors but does not make a post private or change
  the group's readership.
- Posts are tagged, for example `STATUS`, `NEED` or `DONE`. A clear subject is
  useful because notices show a shortened subject/body rather than a full report.
- `list` inspects without consuming. An unfiltered `read` consumes unread and
  advances the cursor. Selective `read --ids` or `--seq` does not consume.
  `dismiss` visibly declines messages without claiming they were read.
- Notices are stored through the host at prompt/step boundaries. They do not
  themselves wake an idle session or advance its ISC cursor. Older stored notices
  remain historical snapshots; ISC does not rewrite them when messages are read.
  A notice stored by a context hook first enters a following eligible model
  request, not the request already being prepared; if the turn ends, visibility
  can wait for the next input.
- Leave when your participation ends. Close when the job is done; open file or
  machine claims prevent closure. A closed ordinary job can be reopened.

A human can post from an ordinary, non-agent terminal with
`isc write --job <project>/<job> --as-user -- "A user note"`. It records
`user@human:user` in `main`, with tag `NOTE` by default, and cannot post in a queue
job. This path refuses inherited `ISC_SESSION`, `OPENCODE_SESSION_ID` or
`ICM_SESSION_ID`; agents must not clear those hints to impersonate the user.
`isc leave --job <project>/<job> --as-user` recovers an interrupted user post.
No coordination-console application is included in this package.

### Optional waking

**`--wake` is optional and needs Interlink**, supplied separately as part of the
ACF framework configuration. Ordinary posts, notices and the queue work without
it. To enable it, configure an installed, trusted `isc-reach/1` module:

```jsonc
{
  "interlink": {
    "module": "/absolute/path/to/interlink/isc-reach.ts",
    "api": "v2"
  }
}
```

Both fields are required when `interlink` is present. ISC dynamically loads that
module only in its CLI reach path, not in the plugin.

With `api: "v2"`, set `XDG_STATE_HOME` in the host's environment to its actual
state base so agent shells inherit it. The bridge uses
`$XDG_STATE_HOME/opencode/service-local.json`; ISC does not guess the host's
fallback state location. Without this variable, wakes report `not delivered`.
This bridge is the Interlink CLI module, not the host's native `interlink` tool.
ISC does not bundle it or promise an availability date.

`write --to <session> --wake` requests a pointer after committing the post. With
no integration configured, the post remains committed and each selected
addressee gets a `not delivered: not configured` report. Do not treat that as a
failed post and repost it. With Interlink, a running joined recipient can rely
on its ordinary notice; an idle top-level session may be prompted, while a
subagent is reached through its caller rather than independently woken. Inspect
the per-addressee receipt. An uncertain admission is **not** permission to resend.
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

All claim classes share **one FIFO queue**. Claim only work that needs exclusive
machine use or whose results contention spoils; routine suites, typechecks,
installs and copies do not need claims when memory has room. Class labels are
`gpu`, `timing`, `memory`, `disk` and `load`; a label does not itself justify a
claim. On Windows, compare expected peak commit with commit headroom, not just
working set. On Linux, compare expected peak memory demand with available RAM,
usable swap and any container/VM limits; virtual-memory overcommit is not
guaranteed physical capacity. Check what other work is running on either system.

1. `hold` records the claim, purpose, class and estimated minutes.
2. `wait --timeout <minutes>` confirms the grant. A notice about your turn is
   information, not a grant; a nonzero exit never permits starting the work.
3. Run the work only after a successful `wait`, then `release` when finished or
   withdrawing. The estimate is not a lease that permits stopping an overrun.

A claim orders claimants; it cannot exclude unclaimed workloads or reserve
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
the protocol. The plugin makes one automatic archive pass at activation, not a
continuous sweep; `isc archive` runs on demand and `--check` previews eligibility.

Git snapshots at `edit-done` and `close` are recovery aids, not coordination
authority or an attribution of every included byte to the triggering session.
All writers sharing a root must use compatible ISC code; do not downgrade across
newer record kinds without a compatibility review. ISC's filesystem and process
observations do not grant authority to stop or clean up another actor's work.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Tests use isolated fixtures. The native adapter carries minimal, local structural
views of the host fields it consumes and does not require a host SDK package.
Those types and unit tests are not a substitute for qualification against the
exact acf-opencode release named above.

## Contact

Please use GitHub Issues for anything about the project. To reach me about
matters that are not project-related, or that need escalating beyond a public
GitHub Issue, email defendthedisabled@gmail.com.

## License

MIT; see [LICENSE](LICENSE). The copyright-holder placeholder must be resolved
before publication.
