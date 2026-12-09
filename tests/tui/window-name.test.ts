/** CP-int-022 §3.8: Open in new window names the window it opens when the home's launcher asks for `{window}`. */
import { expect, test } from "bun:test"
import { launchEnvironment, launcherLine, launcherOf, mintWindowName, templateOf, terminalCommand, WINDOW_NAME } from "../../src/tui/core/new-window.ts"

const DAILY = ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-File", "C:\\h\\launch\\Start-OcV2Daily.ps1", "-OcHome", "C:\\h", "-Verb", "open", "-Project", "{folder}", "-OpenSession", "{session}"]
const NAMED = [...DAILY, "-WindowName", "{window}"]
const WT = "C:\\Profiles\\fixture\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe", input = { sessionID: "ses_abc", directory: "C:\\work\\demo" }
const launcher = (argv: string[]) => { const l = launcherOf(argv, "C:\\h\\state", "win32"); if (typeof l === "string") throw new Error(l); return l }

test("a template with {window}: one minted name, used for Windows Terminal's window and in place of {window}; the tab's start is unchanged", () => {
  const args = terminalCommand(WT, launcher(NAMED), input)
  expect(args.slice(0, 2)).toEqual([WT, "-w"]); const name = args[2]!
  expect(name).toMatch(WINDOW_NAME); expect(args.slice(3, 6)).toEqual(["new-tab", "--reloadEnvironment", "--"])
  expect(args.slice(6)).toEqual([...DAILY.slice(0, 9), "C:\\work\\demo", "-OpenSession", "ses_abc", "-WindowName", name])
  // Minted for each window, never kept: two opens, two names.
  expect(terminalCommand(WT, launcher(NAMED), input)[2]).not.toBe(name)
})

test("a template without {window}: `-w new` and the same arguments as before", () => {
  expect(terminalCommand(WT, launcher(DAILY), input)).toEqual([WT, "-w", "new", "new-tab", "--reloadEnvironment", "--", ...DAILY.slice(0, 9), "C:\\work\\demo", "-OpenSession", "ses_abc"])
})

test("a name source that gives anything but the launchers' form is refused before any launch, with a reason", () => {
  for (const bad of ["last", "new", "0", "-1", "oc-bad", "oc-20261208-1530-0123456789abcdef", "oc-20261208-153000-0123456789ABCDEF", "oc-20261208-153000-0123456789abcdef;x"])
    expect(() => terminalCommand(WT, launcher(NAMED), input, () => bad)).toThrow(`the window name '${bad}' is not one the launcher makes`)
  expect(terminalCommand(WT, launcher(NAMED), input, () => "oc-20261208-153000-0123456789abcdef")[2]).toBe("oc-20261208-153000-0123456789abcdef")
})

test("{window} at most once, as a whole argument, never the program", () => {
  expect(templateOf([...NAMED, "{window}"])).toBe("the home's console.launcher setting may hold {window} only once")
  expect(templateOf(["{window}", ...DAILY.slice(1)])).toBe("the home's console.launcher setting must start with its program")
  expect(templateOf([...DAILY, "-WindowName={window}"])).toBe("the home's console.launcher setting puts a placeholder inside a longer argument; each must be a whole argument")
  expect(templateOf(NAMED)).toEqual(NAMED); expect(templateOf(DAILY)).toEqual(DAILY) // optional
})

test("1,000 minted names: all in the form, all distinct, none reserved or holding a separator", () => {
  const names = Array.from({ length: 1000 }, () => mintWindowName())
  expect(names.every((n) => WINDOW_NAME.test(n))).toBe(true); expect(new Set(names).size).toBe(1000)
  expect(names.some((n) => ["new", "-1", "0", "last"].includes(n) || /[;% ]/.test(n))).toBe(false)
  // The date and time are the local clock's; the digits are the eight random bytes.
  expect(mintWindowName(new Date(2026, 11, 8, 9, 5, 7), () => new Uint8Array([0, 1, 2, 171, 205, 239, 16, 255]))).toBe("oc-20261208-090507-000102abcdef10ff")
})

test("the environment handed to wt.exe drops this window's name and watch mark in any letter case, and keeps other ACF_ settings", () => {
  const env = launchEnvironment({ ACF_WT_WINDOW: "oc-x", acf_watch_viewer: "1", Acf_Wt_Window: "y", ACF_OTHER: "kept", PATH: "p" })
  expect(env).toEqual({ ACF_OTHER: "kept", PATH: "p" })
})

test("Linux gives no line to run by hand for a template asking for a window name; without it, the line as before", () => {
  expect(launcherLine(NAMED, input)).toBeNull()
  expect(launcherLine(DAILY, input)).toContain("'-OpenSession' 'ses_abc'")
})

