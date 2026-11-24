<!--
Lead with what the change does and why. Each heading is an element of the ACF policy (CONTRIBUTING.md in the hub) or of ISC's CONTRIBUTING.md; leave out one that doesn't apply and say why where it isn't obvious.
Only a typo, a docs fix, or a localized bug fix that corrects a defect (a crash, a hang, an error where none should occur, or a result the documentation or tests contradict) and changes none of the interfaces CONTRIBUTING.md lists, nor how an existing log replays, may come without an issue labelled `wanted` (or `design agreed`).
-->

### What and why

Closes #

### Changes

### Verification

<!-- Each command, the result, and where it ran: Windows / Linux (native filesystem, ELF Bun), Bun version, and the acf-opencode release or commit if the plugin or the console was involved ("CLI only" otherwise), including the `ACF_SRC` checkout's commit for the host-coupled tests. Failures, and anything you couldn't run. -->

### The fix's test

<!-- Bug fixes: how you saw the new test fail without the fix (command and output). -->

### What must still hold

<!-- The invariants under "Concurrency and data safety" and the interfaces you touched, each with its check, or "unknown". "None touched" if so. Receipt wording changes: quote each old and new line. -->

### Cost when nothing fails

<!-- Only if it changes the plugin's notice path or scan, which run in every session, or the console's background reads and load sampler, which run in every window that shows them. -->

### Provenance

### How it was made

### Confirmation

- [ ] I have the right to contribute this under the MIT licence, and I stand behind it, including any part an agent wrote.
