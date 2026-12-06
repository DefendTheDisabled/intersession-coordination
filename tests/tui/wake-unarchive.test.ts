import "./clock-24h.ts"
import { expect, test } from "bun:test"
import { UNARCHIVE_UNCONFIRMED } from "../../src/core/reach.ts"
import { wakeOutcomes } from "../../src/tui/core/isc.ts"
import { oneToast, postToasts } from "../../src/tui/core/present.ts"

// The console's parser of ISC's wake reports (src/tui/core/isc.ts) and its toasts (src/tui/core/present.ts) with the
// unarchive endings src/core/reach.ts appends: the ending never changes whether a wake reached its session, and an
// unarchive ISC could not confirm is told apart. Synthetic lines in the forms ISC prints.
const A = "Builder-GPT@demo:ses_xabcdefgh", B = "Reviewer-GPT@demo:ses_xijklmnop"
const out = (...lines: string[]) => `${["wrote seq 41 (file line 41) to demo/j", "unread for 2 other active participant(s)", ...lines].join("\n")}\n`
const DONE = ["; ISC unarchived ses_x first", "; ISC made sure ses_x is not archived"]
const UNCONFIRMED = ["; ISC could not confirm unarchiving ses_x (service HTTP 500 (PATCH /api/session/ses_x))",
  "; ISC could not confirm unarchiving ses_x (no answer from the service (PATCH /api/session/ses_x))"]
const reached = (ending: string) => `idle since 19:05; pointer admitted to root ses_x, asking it to start a turn${ending}`
const missed = (ending: string) => `not delivered: refused service changed after the unarchive request; the pointer was not sent${ending}`

test("the console's pattern is ISC's own phrase", () => {
  expect(UNCONFIRMED.every((e) => e.startsWith(`; ${UNARCHIVE_UNCONFIRMED} `))).toBe(true)
})

test("a reached wake stays reached and one not delivered stays not delivered, whatever unarchive ending follows", () => {
  for (const ending of ["", ...DONE, ...UNCONFIRMED]) {
    const w = wakeOutcomes(out(`${A}: ${reached(ending)}`, `${B}: ${missed(ending)}`), [A, B])
    expect(w.map((x) => [x.by, x.reached, x.text])).toEqual([[A, true, reached(ending)], [B, false, missed(ending)]])
    expect(wakeOutcomes(out(`${A}: admission unknown (message msg_1): do not resend; no answer${ending}`), [A])[0]!.reached).toBe(false)
  }
})

test("a woken session whose unarchiving was not confirmed gets its own warning; a confirmed one, or none asked, gets nothing", () => {
  for (const ending of ["", ...DONE]) {
    const w = wakeOutcomes(out(`${A}: ${reached(ending)}`), [A])
    expect(w[0]!.unarchive).toBeUndefined(); expect(postToasts({ kind: "sent", seq: 41, recipients: 1, wakes: w })).toEqual([])
  }
  for (const ending of UNCONFIRMED) {
    const w = wakeOutcomes(out(`${A}: ${reached(ending)}`, `${B}: ${missed(ending)}`), [A, B])
    expect(w.map((x) => x.unarchive)).toEqual(["unconfirmed", "unconfirmed"])
    // The missed wake keeps its failure line; the reached one gets the unarchive warning, not a failure.
    expect(postToasts({ kind: "sent", seq: 41, recipients: 2, wakes: w }).map((t) => t.message))
      .toEqual(["Failed to wake Reviewer-GPT", "Woke Builder-GPT, but could not confirm unarchiving"])
    expect(oneToast(postToasts({ kind: "sent", seq: 41, recipients: 1, wakes: [w[0]!] }))).toMatchObject({ variant: "warning", message: "Woke Builder-GPT, but could not confirm unarchiving" })
  }
})
