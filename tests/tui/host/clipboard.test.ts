import { expect } from "bun:test"
import { copyWith } from "../../../src/tui/core/clipboard.ts"
import { HOST, hostPath, hostTest } from "./host.ts"

// Copy through OpenTUI's own clipboard, composed as the window part composes it, over stand-ins for the two things
// it writes to: the host clipboard (never the real one) and the renderer's OSC 52. The three outcomes the console
// reports are the composition's, not modelled here. That the text then reads back from the real clipboard is a walk.

const core: any = HOST ? await import(hostPath("packages/tui/node_modules/@opentui/core/index.js")).catch(() => import(hostPath("packages/tui/node_modules/@opentui/core"))) : undefined
type HostAnswer = { status: "written" | "unsupported" | "cancelled" | "timed-out" } | { status: "failed"; error: Error }
/** OpenTUI's clipboard over a stand-in host clipboard and a renderer whose OSC 52 says `osc`. */
function clipboard(host: HostAnswer, osc: { supported: boolean; sent: boolean }) {
  const written: string[] = [], sent: string[] = []
  const hostService = { maxWriteBytes: 1 << 20, read: async () => ({ status: "unsupported" }), clear: async () => ({ status: "unsupported" }), dispose: async () => {},
    writeText: async (text: string) => { written.push(text); return host } }
  const renderer = { capabilities: { remote: false, osc52_support: osc.supported ? "supported" : "unsupported" }, copyToClipboardOSC52: (text: string) => { sent.push(text); return osc.sent }, clearClipboardOSC52: () => true }
  return { written, sent, service: core.createClipboard({ host: hostService, terminal: core.createRendererClipboardAdapter(renderer) }) }
}

hostTest("copied when the host clipboard was written, or the terminal was asked by OSC 52; neither is a failure with its reason; NUL never reaches either", async () => {
  const written = clipboard({ status: "written" }, { supported: false, sent: false })
  expect(await copyWith(written.service, "ses_x\0abc")).toEqual({ ok: true }); expect(written.written).toEqual(["ses_xabc"])
  const osc = clipboard({ status: "unsupported" }, { supported: true, sent: true })
  expect(await copyWith(osc.service, "ses_xabc")).toEqual({ ok: true }); expect(osc.sent.length).toBeGreaterThan(0)
  const neither = clipboard({ status: "unsupported" }, { supported: false, sent: false }), r = await copyWith(neither.service, "ses_xabc")
  expect(r.ok).toBe(false); expect(!r.ok && r.reason).toStartWith("clipboard write failed (host: unsupported, terminal: ")
  const failed = clipboard({ status: "failed", error: new Error("no display") }, { supported: false, sent: false })
  expect(await copyWith(failed.service, "ses_xabc")).toEqual({ ok: false, reason: "no display" })
  expect(await copyWith(undefined, "x")).toEqual({ ok: false, reason: "no clipboard in this window" })
})
