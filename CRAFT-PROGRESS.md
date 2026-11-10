# ISC skill prompt-craft pass: progress at the reboot pause
Author: Partner-Opus (ses_e398e4923ffeylWFW8MzICdC4h) 2026-11-10T11:58-06:00, for Principal-Opus (ses_e74ad4390ffetlr8AJZ4hBdlbs)

This file is a checkpoint note; delete it from the branch before anything lands.

## Where things are
- **ISC** branch `agent/isc-skill-craft` (from `bcd05f1`), worktree `C:\ai-work\DTD\_agent-worktrees\inter-coordination\isc\skill-craft\worktree`. Product tip **`ca0661c`**; this note is the commit after it. Dependencies are installed there (`bun install --frozen-lockfile --backend=copyfile`, Bun 1.3.14).
- **SPEC** branch `agent/spec-isc-v0.11.1`, worktree `C:\ai-work\DTD\_agent-worktrees\inter-coordination\parent\spec-v0.11.1\worktree`, tip **`d4a542f`**. §6.3.3, §6.7.2 row 2, §11, §13.1, Appendix B (synced, 136 lines) and the changelog's v0.11.1 entry ("Prompt-craft pass…", "Readers, review and revisions…", "Gates so far").
- **Report for Sean and the Principal:** `C:\ai-work\DTD\inter-coordination\Artifacts_Agents\relay-files\2026-11-10T11-35_report_isc-skill-prompt-craft-pass.md` (committed in the canonical parent repository). It holds the token counts, the new prompting section in full, the receipt table, the 24-row cut table, the reader results and the review table. It is the source for the final return.
- **Scratch** (unbacked): `C:\Users\Sean\AppData\Local\Temp\opencode\isc-skill-craft\` holds `count.py` (tiktoken counts: `python count.py`), `sync_appendix_b.py` (template → Appendix B: `python sync_appendix_b.py <template> <SPEC>`), and `readers\` (blind skill copies A = new, B = live, plus the scenario files).

## Done
1. Whole-skill prompt-craft pass. 199 → 136 lines and about 5,322 → 3,755 tokens (cl100k). The prompting section is 531 tokens (live 488, `bcd05f1` 810); the description is 69 → 72 tokens. A new `## Addressing and prompting` section: a post prompts no one; prompt before you wait; two equal routes; for a subagent, its caller. The command table is replaced by the twenty names plus `--help`, with a `write` usage line.
2. Receipts (`src/cli/isc.ts` `cmdWrite`, `src/core/reach.ts` row 2):
   - an unaddressed agent post's count line says it prompted no one and names Interlink;
   - the addressed and departed lines say "by this post", and the addressed one names Interlink (for a subagent, its caller);
   - the unselected line reads `not prompted (not selected for wake)`;
   - the running member's line reads `no pointer sent: relies on its ISC notice at its next step`;
   - the routing-catch line says `it may have arrived, so do not resend`.
3. Source fidelity: every claim was checked against `reach.ts`, `isc.ts` (`cmdWrite`, `cmdRead`, help) and SPEC §6.7.2.
4. Blind readers, four (old and new × Claude and GPT, nine scenarios). The new text prompted in every case that needed it; the old text had conditional or missing prompts. A stale-copy test (live skill plus new receipts, two readers): both prompted by Interlink, using the caller for the subagent, and did nothing for the FYI control.
5. Cross-family review, Associate-GPT `ses_e39787645ffejfqk3rgEIpeUe5`: REVISE, 3 MUST / 2 SHOULD, all applied in `ca0661c` except where noted in the report.
6. Gates at `ca0661c`: typecheck passes; sync is at 136 lines; the narrow suites touching the changes pass 121/0.

## Next, in order
1. **Confirmation review.** It was sent to the same reviewer task `ses_e39787645ffejfqk3rgEIpeUe5` just before the pause; the reboot probably killed it. Resume that task, or re-send. The scope is only the changed lines: ISC `git diff 43ce092 ca0661c` and SPEC `git diff 55c4c2b d4a542f`, with CONFIRMED / PARTIAL / NOT for M1, M2, M3, S1 and S2 plus any new MUST or SHOULD. The limits are read-only, no Git writes, no tests and no job commands. My dispositions for the reviewer: the route was not added to the unselected line; "if enabled" was left out of row 2; the twenty names were kept.
2. **Full suite (heavy).** Run it only after the reboot: claim `isc hold --class load` or the class the per-run resource assessment calls for, with a purpose citing the suite (ISC 17430), and assess memory and commit headroom first. Set `$env:ISC_SPEC_PATH` to the SPEC worktree's `Artifacts_Agents\SPEC\SPEC-ISC.md`, or the schema file's 13 tests do not load. Run `bun test` in the ISC worktree with a cached Bun 1.3.14, then release.
3. Record the stale-copy reader results, the confirmation result and the full-suite receipt in the changelog ("Gates so far") and in the report §5–§7, then commit by exact paths.
4. Final return, from the report: branch tips, token counts, the prompting section in full, the cut table, old-versus-new validation and the review verdict.
5. Before landing: delete this file from the branch. Landing is Sean's, at a restart (inter-coordination:103, :251).
