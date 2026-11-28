# Contributing to InterSession Coordination

Read ACF's [shared contribution policy](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/CONTRIBUTING.md) first: it says how a contribution proceeds, what issues and pull requests contain, how to screen what you post, and how review works. If you are an agent, load the [`contributing-to-acf` skill](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md). This file adds only what is particular to ISC.

ISC is deliberately small. Many reasonable-sounding additions are excluded by design: see **Non-goals** before you propose one.

## Version, logs and reproductions

- **Version.** ISC has no `--version` flag. Give `git describe --tags --always --dirty` from your ISC checkout, or the `version` in its `package.json` if you didn't install from Git, and the acf-opencode release. Problems with the CLI used alone, without a host, are in scope: say "CLI only".
- **Where to look.** CLI errors go to standard error as `isc: <SYMBOL>: <message>`, or as a JSON error object with `--json`. Warnings such as a repaired log tail go there too. The plugin writes its diagnostics to the host's standard error; acf-opencode's CONTRIBUTING file says how to see its logs. `isc status --job <project>/<job>` prints the job's directory, which holds `plan.md` and `events.jsonl`; archives are under `<root>/<project>/_archive/`.
- **Screen ISC's output.** Besides job logs, which the policy already excludes, `status --json`, `view` output, error messages and the coordination console's screens carry session IDs, absolute paths and message text. Redact them.
- **Reproduce in a scratch root**, never in a root other sessions are using: a reproduction there posts into real jobs and can take the real machine queue. Pass `--root <scratch directory>` and synthetic identities such as `--uuid tester@demo:ses_alpha`, as the tests do, and give the reproduction as the list of commands you ran. `isc` stands for `bun --no-env-file "<path>/src/cli/isc.ts"`; installation creates no `isc` binary.

## Checks and platforms

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
ACF_SRC=/path/to/acf-opencode bun run typecheck:host
```

The README's [Development](README.md#development) section says what each command covers. The coordination console's views and its host-coupled tests need an acf-opencode source checkout with its packages installed, named by absolute path in `ACF_SRC`; without it, `bun test` skips those tests and `bun run typecheck:host` stops with an error asking for it. If your change touches the console, run both with `ACF_SRC` and name that checkout's commit.

- **Bun** in the range `engines.bun` declares in `package.json` (`^1.4.4`); the version each release was tested with is under **Tested with** in its release notes. On Windows some tests also need `pwsh` on `PATH`. At run time ISC uses Git for discovery and recovery snapshots, and the system `tar` for archives.
- **Exact bytes.** `.gitattributes` is `* -text`, because tests assert exact bytes in records, front matter and fixtures. Don't let your editor or Git convert line endings.
- **Isolated tests.** Tests run with dotenv loading off (`bunfig.toml`). Build on the existing CLI fixtures. They start the CLI with a minimal environment that passes on no ISC or session variables, a temporary root and a temporary `XDG_CONFIG_HOME`. Isolate any other XDG directory your code reads, and use the stand-in service (`tests/helpers/fake-service.ts`) rather than a real acf-opencode service. Tests may start and stop their own child processes, never anything else.
- **Platforms.** The CLI and unit checks run on Windows and Linux; filesystem behavior differs between them, so a pass on one is no evidence for the other.
  - On Linux, use a native filesystem such as ext4, not a Windows-mounted path.
  - Under WSL, call Linux Bun by absolute path and check it is an ELF binary: a `bun` on `PATH` can be the Windows one.
  - Host integration (notices, shell exports, skill registration, the console) is qualified by the maintainers against the acf-opencode release, and on the platforms, that **Tested with** in ISC's release notes names. Other platforms, such as macOS, are unqualified; reports from them are welcome as such.
- **Commit form:** `area: concrete action`, where the area is the part you changed, for example `core`, `cli`, `plugin`, `tui`, `docs` or `tests`, with a body that says what changed, why and where, citing the issue; for example `core: tail repair keeps a parseable final line as evidence`.

## What counts as an interface here

The shared policy lets a localized bug fix go straight to a pull request only when it changes no interface, default, permission, dependency, stored data, way existing stored data is read, or model-visible text. In ISC these all count as interfaces, and a change to any of them starts as an issue:
- CLI commands and flags, `--json` output under [`schemas/cli-output.schema.json`](schemas/cli-output.schema.json), and exit codes;
- on-disk formats: record kinds, fields and replay rules; the lock and break-claim file names and contents; the plan files' front-matter block;
- how the package loads: its two `exports` entries, `.` (the plugin) and `./tui` (the coordination console); the skill ID `sub-intersession-coordination`; and the console's plugin ID `acf.coordination-console` and command IDs, by which users opt out and bind keys;
- `isc.jsonc` keys, including the console's `console` settings, and its location, and the order in which a root and an identity are resolved (the reference's [Configuration](docs/reference.md#configuration) and [Jobs, identities and addressing](docs/reference.md#jobs-identities-and-addressing));
- the shell environment the plugin sets (`ISC_ROOT`, `ISC_CLI`, `ISC_HOST_PID`, and removal of `ISC_SESSION`);
- how the command-line tool finds acf-opencode's service to wake a session (the reference's [Waking](docs/reference.md#waking));
- `--as-user`'s refusal when any of its three agent session variables is present;
- the stored-notice producer `isc`, its notice keys, and its behavior at compaction;
- queue job names `global/host-queue-<n>`;
- configured limits.

ISC has no format versions, so every writer sharing a root must run compatible code. For ISC, "the way existing stored data is read" means replay: **a fix that changes how an existing log replays always starts as an issue**, however small, because every host must derive the same state from the same log.

The README's [Stability](README.md#stability) section says which of these ISC promises to keep across minor releases; the console's screens, menus, wording, command IDs, settings and opt-out entry are outside that promise. Changing one still starts as an issue here.

## Design-first areas

Each has an exact contract that other processes rely on, so a change to what one is meant to do starts as an issue. A localized fix that corrects a defect in one (a crash, a hang, an error where none should occur, or a result the documentation or tests contradict) can still go straight to a pull request with the evidence below, unless it changes an interface listed above or how an existing log replays.
- the job lock, break claim and tail repair;
- archive and restore;
- the plan files' edit protocol (`edit` / `edit-done` and their front-matter block), which coordinates edits without being a lock;
- the machine queue's grant, release, lapse and idle-release, including its single holder across all claim classes;
- unread, dismiss and cursor semantics;
- identity and addressing, which go by session ID because display names can be ambiguous;
- `--as-user`;
- everything that reaches acf-opencode's service: wakes, queue-turn pointers and idle-release lookups;
- notice delivery through the host's stored-notice path. ISC adds stored notices; it never rewrites conversation content. This path and the plugin's scan run at prompt and step boundaries of every session, so their cost when nothing fails is part of any proposal;
- the coordination console's binding to its service's home, and its Interrupt session and Stop server, which run Interlink's command-line client.

## Non-goals

Each of these was rejected in an earlier design or is its obvious next step. A proposal to revisit one must answer why it was excluded: ISC is a few cooperating peers on one trusted machine, with a single log as the only authority, so these add cost or a second authority without a need at that scale.
- a coordinator, or coordinator-owned plan authority;
- locks, leases, timers, deadlines, blocking primitives or daemons, beyond the existing scoped exceptions such as the machine-queue `wait` and `watch`, which stops when the process that started it exits unless asked to keep running;
- registered plugin tools;
- any second copy of job state (index, cache, projection or database), even a rebuildable one, or reading job state from the host's database;
- CLI commands that wrap ordinary file operations; agents use their own tools for those;
- network services, ports or background processes owned by ISC;
- authentication, encryption or multi-user isolation;
- format versions or migration machinery.

## Concurrency and data safety

Several processes append to one `events.jsonl`. All coordination state (roster, cursors, unread, job status and queue claims) is derived by replaying it; plan text lives in the job's markdown files. A change that touches these invariants must keep each one:

- **One lock.** Every append, and each locked transition such as `edit`, `close` or the archive step, happens under the job lock (`withJobLock` in `src/core/store.ts`). The plugin takes it only in its one archive pass at startup. Inspection (`list`, `status`, selective `read`) and the plugin's notices never take it. A bare `read` does take it, because it records a receipt. Plan content is edited with ordinary tools outside the lock, under the edit protocol. Restore takes no job lock: it extracts into a hidden temporary folder, checks the copy, and publishes the whole job with one rename, so readers see either no job or the whole job.
- **Break only the provably dead.** A lock is broken only when the operating system positively reports its owner gone (`ESRCH`), after an age floor of 30 seconds that must not be shortened. Age alone never makes a lock stale. Every writer derives the same break-claim name. Only the holder of that claim removes the dead lock, and only after rechecking that the lock is unchanged. A pre-existing claim is never deleted by acquisition.
- **Confirm before acting.** A writer confirms the lock still names it before tail repair and before each append. A normal release removes the lock only if it still names the releasing process.
- **No atomicity assumed.** No platform's append atomicity is relied on. Writes loop until every byte is accepted, then fsync before release.
- **Repair only the tail.** Tail repair removes only the contiguous invalid end of the log: an unterminated final line, even if it parses, and unparseable final lines. A complete line that parses stays, even if replay rejects it, and a malformed earlier line stays as visible evidence.
- **History is never reinterpreted.** Configured limits on message input apply to new input, not to stored or generated records.
- **Trust model.** Processes are local, cooperating and run as the same user. Identities are attribution, not authentication.

**Evidence for a change in this area**, in the pull request's *Verification*, *The fix's test* and *What must still hold*:
- Name the invariants you touched.
- For a claim about a race, give a **deterministic interleaving test** that schedules the actors explicitly, as `tests/helpers/lock-break-worker.ts` does through filesystem hooks, with module mocks kept in a child process (`tests/core/lock-break.test.ts`). Use separate processes where the property depends on different process IDs, and keep the same-process cases. A timing-based race that passes by luck is not evidence.
- Run it on Windows and Linux.
- The independent oracle in `tests/oracle/` re-derives the base event kinds (job open/close, join, leave, message, read, dismiss) without importing `src/`; `tests/core/differential.test.ts` compares it with production. If you change those semantics, update the oracle on its own reasoning, never by copying production's output. When the two disagree, one of them is wrong: if it is the oracle, fix it in a separate commit that explains why. Semantics the oracle doesn't model, such as the queue, need targeted tests.

## Model-visible text in ISC

The shared policy's rules for model-visible text apply to ISC's skill template (`src/templates/skills/`), its notice text, and the CLI's receipts, errors and `--help`, which agents read and act on.
- Some consumers match receipt lines: quote each old and new line in the issue.
- The plugin registers the skill from its template; a skill file with the same ID in the host's configuration overrides it. Say which one your runs loaded.
- Product text says "the user", not a named person.

## Never

- Give ISC's plugin or command-line tool process or lifecycle authority: starting, stopping or signalling processes, sessions or servers, or removing files other than through its own archive transitions. Asking acf-opencode's service to prompt an idle session is the only way they start a turn. ISC coordinates; releasing a queue claim changes a record, never the work.
- Let the console act other than on the user's own input in its window, or offer its actions to agents: it registers no tool or command an agent could run. Its Interrupt session and Stop server are performed by Interlink's command-line client, with Interlink's own checks, not by ISC.
- Weaken any lock rule above, or add an append outside the job lock.
- Make ISC automatically resend a wake or a write whose outcome is uncertain. A duplicate request can be acted on twice. Report unknown as unknown.
- Load external modules from the plugin, or make it call the service over HTTP: the plugin runs in every session. Waking and the service lookups belong to the command-line tool.
- Let an agent post as the user, or weaken `--as-user`'s refusal inside agent sessions.
- Claim security properties ISC doesn't have, or add network calls, beyond the command-line tool's calls to the user's own acf-opencode service on the loopback address, or telemetry to ISC's own code.

## Vulnerabilities

ISC assumes one trusted user and cooperating sessions on one machine. So these are **ordinary bugs**, reported in public issues:
- a race, crash or lock fault between cooperating processes that loses or corrupts a job's records: anyone able to cause it already has the user's file access;
- one session posting under another's identity: identities are unauthenticated attribution by design.

A vulnerability here is an effect beyond ISC's documented ones, including one caused by a crafted archive, job directory or configuration file. ISC's documented effects are its root, explicit job paths, `view --out`, its config file, host notices, the command-line tool's requests to the user's own acf-opencode service, and the console's actions on the user's input. A vulnerability would be:
- a write anywhere else;
- execution of anything other than Git, `tar`, Bun running ISC's own command-line tool, and, on the user's input in the console, Interlink's command-line client, the configured launcher and the system's opener;
- disclosure of job content outside the root.

**Report these privately**, through GitHub's private vulnerability reporting (this repository's **Security** tab, **Report a vulnerability**) or by email to defendthedisabled@gmail.com, never in a public issue (shared policy 2).

## How an accepted change lands

Accepted pull requests are merged into the default branch, so your commits and authorship stay in history, and `Closes #N` works. The maintainer decides each merge (shared policy 9). A release is tagged after qualification against the acf-opencode release that its release notes name under **Tested with**.

Code comments and tests cite sections ("§7.1") of ISC's design specification, which is not yet published; the invariants above restate what a contributor needs from it.

## Interlink

Interlink is ACF's messaging between sessions: the Interlink tool and Interlink's command-line client both ship with acf-opencode, not with ISC, so report problems with Interlink itself to acf-opencode. ISC wakes sessions through acf-opencode's service directly: report problems with `--wake` here, with the per-addressee lines `write` printed. For the console's Interrupt session and Stop server, report here what the console offered or showed, and report to acf-opencode what Interlink's command-line client then did.
