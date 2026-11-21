/**
 * Copy, as OpenCode's own Copy does on every system: OpenTUI's clipboard, the host clipboard and the terminal's
 * OSC 52 together (acf-opencode tui/src/clipboard.ts). The adapter creates it from the window's renderer and
 * disposes it with the window part; this holds only the rule for what counts as copied.
 */

/** The part of OpenTUI's clipboard service the console uses. */
export type TextClipboard = {
  writeText(text: string, options: { destination: "all-available"; selection: "clipboard" }): Promise<{ host: { status: string; error?: unknown }; terminal: { status: string } }>
}
export type CopyResult = { ok: true } | { ok: false; reason: string }

/** OpenCode's rule: copied when the host clipboard was written or the terminal was asked. NUL never reaches either. */
export async function copyWith(clipboard: TextClipboard | undefined, text: string): Promise<CopyResult> {
  if (!clipboard) return { ok: false, reason: "no clipboard in this window" }
  try {
    const r = await clipboard.writeText(text.replaceAll("\0", ""), { destination: "all-available", selection: "clipboard" })
    if (r.host.status === "written" || r.terminal.status === "attempted") return { ok: true }
    if (r.host.status === "failed") return { ok: false, reason: r.host.error instanceof Error ? r.host.error.message : String(r.host.error ?? "host clipboard failed") }
    return { ok: false, reason: `clipboard write failed (host: ${r.host.status}, terminal: ${r.terminal.status})` }
  } catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) } }
}
