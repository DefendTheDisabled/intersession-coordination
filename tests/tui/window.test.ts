import "./clock-24h.ts"
/** Open in new window through the home's launcher: the launcher's argument list, folders, the alias, the environment, the exact argument list and the hand-off. No window opens. */
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import ts from "typescript"
import * as real from "../../src/tui/core/new-window.ts"
import { launchWindow, present, type WindowEffects } from "../../src/tui/v2/window.ts"

const text = readFileSync(join(import.meta.dir, "../../src/tui/core/new-window.ts"), "utf8")
const windowText = readFileSync(join(import.meta.dir, "../../src/tui/v2/window.ts"), "utf8")
const NAMES = "FOLDER, SESSION, templateOf, launcherOf, launcherPaths, folderRefusal, sessionRefusal, choosesPrivateServer, volatileLocalAppData, terminalAlias, launchEnvironment, terminalCommand, passable, directoryArg"
const build = (t = text) => new Function("win32", `${ts.transpileModule(t.replace(/^import .*$/gm, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace(/^export /gm, "")}; return { ${NAMES} }`)(win32) as typeof real
const once = (t: string, from: string, to: string) => { if (t.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`); return t.replace(from, to) }
/** A mutant counts only when it applied exactly once (once, inside `run`) and then failed an `expect(` assertion, not a crash. */
async function killed(run: () => unknown) {
  let failure: unknown
  try { await run() } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  if (!(failure instanceof Error) || failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(failure.message)) throw new Error(`mutation died for a reason other than a failed assertion: ${String(failure).split("\n")[0]}`)
}

const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe", SCRIPT = "C:\\fixture\\daily\\launch\\Start-OcV2Daily.ps1", HOME = "C:\\fixture\\daily"
/** A daily home's value: PowerShell 7 by its full path and -OcHome (the launcher's parameter is Mandatory). */
const DAILY_OPTION = [PWSH, "-NoProfile", "-File", SCRIPT, "-OcHome", HOME, "-Verb", "open", "-Project", "{folder}", "-OpenSession", "{session}"]
/** The public launcher's values, the Windows one under a fixture home. */
const PUB = "C:\\Profiles\\fixture\\acf-home", PUBLIC_OPTION = ["cmd.exe", "/d", "/c", `${PUB}\\acf.cmd`, "{folder}", "--session", "{session}"]
const LINUX_OPTION = ["/home/fixture/acf-home/acf", "{folder}", "--session", "{session}"]
/** The Bun-direct public value the installer prints (the same form on Linux): not cmd.exe, so only `%` and the folder checks apply. */
const BUN_EXE = "C:\\Profiles\\fixture\\.bun\\bin\\bun.exe"
const BUN_OPTION = [BUN_EXE, "--cwd", `${PUB}\\launcher`, "--no-env-file", "--no-install", `${PUB}\\launcher\\launcher.ts`, "run", "{folder}", "--session", "{session}"]
const files = (home: string) => ({ registration: `${home}\\state\\opencode\\service-local.json`, serviceConfig: `${home}\\config\\opencode\\service-local.json` })
const DAILY: real.Launcher = { argv: DAILY_OPTION, home: HOME, ...files(HOME), cmd: false, outsideHomeOnly: true }
const PUBLIC: real.Launcher = { argv: PUBLIC_OPTION, home: PUB, ...files(PUB), cmd: true, outsideHomeOnly: false }
const WT = "C:\\Profiles\\fixture\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"
const with_ = (argv: string[], at: number, value: string) => argv.map((a, i) => i === at ? value : a)

test("the launcher option is an argument list with {folder} and {session} once each, each a whole argument; anything else hides the item; two mutations killed", async () => {
  const check = (m: typeof real) => {
    for (const ok of [DAILY_OPTION, PUBLIC_OPTION, LINUX_OPTION, BUN_OPTION]) expect(m.templateOf(ok)).toEqual(ok)
    const bad: unknown[] = [undefined, SCRIPT, "", {}, null, 1, [], [PWSH, 2, "{folder}", "{session}"], [PWSH, "", "{folder}", "{session}"],
      DAILY_OPTION.filter((a) => a !== "{folder}"), DAILY_OPTION.filter((a) => a !== "{session}"), [...DAILY_OPTION, "{folder}"], [...DAILY_OPTION, "{session}"],
      with_(DAILY_OPTION, 9, "C:\\{folder}"), with_(PUBLIC_OPTION, 5, "--session={session}"), with_(DAILY_OPTION, 9, "{folder}x"), [...DAILY_OPTION, "--title={folder}"], ["{folder}", "x", "{session}"]]
    for (const b of bad) expect(typeof m.templateOf(b)).toBe("string")
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "argv.filter((a) => a === p).length !== 1", "argv.filter((a) => a === p).length < 1"))))
  await killed(() => check(build(once(text, "if (argv.some((a) => !placeholder(a) && (a.includes(FOLDER) || a.includes(SESSION)))) return", "if (false) return"))))
})

test("the launcher's home is the folder holding the console's state home, and the list must name it; Windows only; three mutations killed", async () => {
  const check = (m: typeof real) => {
    expect(m.launcherOf(DAILY_OPTION, `${HOME}\\state`, "win32")).toEqual(DAILY)
    expect(m.launcherOf(PUBLIC_OPTION, `${PUB}\\state`, "win32")).toEqual(PUBLIC)
    expect(m.launcherOf(BUN_OPTION, `${PUB}\\state`, "win32")).toEqual({ argv: BUN_OPTION, home: PUB, ...files(PUB), cmd: false, outsideHomeOnly: false })
    expect((m.launcherOf(DAILY_OPTION, "c:/FIXTURE/daily/state/", "win32") as real.Launcher).argv).toEqual(DAILY_OPTION) // the same folder written another way
    for (const r of [m.launcherOf(DAILY_OPTION, `${HOME}\\state`, "linux"), m.launcherOf(LINUX_OPTION, "/home/fixture/acf-home/state", "linux"), m.launcherOf(undefined, `${HOME}\\state`, "win32"),
      m.launcherOf(SCRIPT, `${HOME}\\state`, "win32"), // 014a's earlier single-path form
      m.launcherOf(DAILY_OPTION, "C:\\fixture\\other-home\\state", "win32"), // another home's console: the list names nothing in it
      m.launcherOf(DAILY_OPTION, undefined, "win32"), m.launcherOf(DAILY_OPTION, "state", "win32"), m.launcherOf(DAILY_OPTION, HOME, "win32"),
      m.launcherOf(with_(DAILY_OPTION, 3, "C:\\a;b\\launch\\Start-OcV2Daily.ps1"), "C:\\a;b\\state", "win32")])
      expect(typeof r).toBe("string")
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "if (!fixed.some((a) => absolute(a) && inside(a, home))) return", "if (false) return"))))
  await killed(() => check(build(once(text, 'win32.basename(win32.resolve(stateHome)).toLowerCase() !== "state"', "false"))))
  await killed(() => check(build(once(text, 'if (platform !== "win32") return', "if (false) return"))))
})

test("cmd.exe, by any case or full path: no cmd characters (! included) in its fixed arguments, a command after /c, and a command path without a space or ( ) , = ;; the same list under pwsh or Bun keeps them; five mutations killed", async () => {
  const check = (m: typeof real) => {
    const rd = "C:\\R&D\\acf-home", bang = "C:\\Profiles\\x!PATH!y\\acf-home", spacedHome = "C:\\Profiles\\Jo Doe\\acf-home"
    expect(typeof m.launcherOf(with_(PUBLIC_OPTION, 3, `${rd}\\acf.cmd`), `${rd}\\state`, "win32")).toBe("string")
    expect(typeof m.launcherOf(["C:\\WINDOWS\\System32\\CMD.EXE", ...with_(PUBLIC_OPTION, 3, `${rd}\\acf.cmd`).slice(1)], `${rd}\\state`, "win32")).toBe("string")
    expect(typeof m.launcherOf([PWSH, "-NoProfile", "-File", `${rd}\\acf.ps1`, "{folder}", "{session}"], `${rd}\\state`, "win32")).toBe("object") // confusable: & is data to pwsh
    // Delayed expansion (/v:on, or the user's registry setting) would turn !PATH! into another home after the checks.
    expect(typeof m.launcherOf(with_(PUBLIC_OPTION, 3, `${bang}\\acf.cmd`), `${bang}\\state`, "win32")).toBe("string")
    expect(typeof m.launcherOf(["cmd.exe", "/d", "/v:on", "/c", `${PUB}\\acf.cmd`, "{folder}", "--session", "{session}"], `${PUB}\\state`, "win32")).toBe("object") // allowed, but ! then stays refused in every argument
    expect(typeof m.launcherOf(with_(BUN_OPTION, 0, `${bang}\\bun.exe`), `${bang}\\state`, "win32")).toBe("object") // confusable: no cmd.exe, ! is data
    expect(typeof m.launcherOf(PUBLIC_OPTION.filter((a) => a !== "/c"), `${PUB}\\state`, "win32")).toBe("string")
    expect(typeof m.launcherOf(with_(PUBLIC_OPTION, 3, `${spacedHome}\\acf.cmd`), `${spacedHome}\\state`, "win32")).toBe("string") // a home with a space uses Bun-direct
    expect(typeof m.launcherOf(with_(BUN_OPTION, 2, `${spacedHome}\\launcher`).map((a) => a.replace(PUB, spacedHome)), `${spacedHome}\\state`, "win32")).toBe("object")
    expect(typeof m.launcherOf([...PUBLIC_OPTION, "--title", "a b"], `${PUB}\\state`, "win32")).toBe("object") // after an unquoted command, cmd keeps later quotes
    // cmd splits an unquoted command at ( ) , = (review 2026-11-20): refused, and the Bun-direct list for the same home accepted; @ and [ ] are kept.
    for (const name of ["home(paren)", "home,comma", "home=equal"]) {
      const h = `C:\\Profiles\\fixture\\${name}`
      expect(typeof m.launcherOf(with_(PUBLIC_OPTION, 3, `${h}\\acf.cmd`), `${h}\\state`, "win32")).toBe("string")
      expect(typeof m.launcherOf(BUN_OPTION.map((a) => a.replace(PUB, h)), `${h}\\state`, "win32")).toBe("object")
    }
    for (const name of ["home@sign", "home[bracket]"]) { const h = `C:\\Profiles\\fixture\\${name}`; expect(typeof m.launcherOf(with_(PUBLIC_OPTION, 3, `${h}\\acf.cmd`), `${h}\\state`, "win32")).toBe("object") }
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "if (fixed.slice(1).some((a) => CMD_META.test(a))) return", "if (false) return"))))
  await killed(() => check(build(once(text, "/^cmd(?:\\.exe)?$/i", "/^cmd\\.exe$/"))))
  await killed(() => check(build(once(text, "if (CMD_COMMAND.test(command)) return", "if (false) return"))))
  await killed(() => check(build(once(text, "const CMD_COMMAND = /[\\s(),=;]/", "const CMD_COMMAND = /\\s/"))))
  await killed(() => check(build(once(text, 'const CMD_META = /[&|<>^"!]/', 'const CMD_META = /[&|<>^"]/'))))
})

test("session folders: outside the home and passable; under cmd.exe none of & | < > ^ !; the pwsh and Bun lists allow them; two mutations killed", async () => {
  const check = (m: typeof real) => {
    for (const ok of ["C:\\work\\project", "C:\\a b\\project\\", "C:\\", "C:\\fixture\\daily2", "C:\\R&D\\a^b", "C:\\a|b", "C:\\a!b!"]) expect(m.folderRefusal(ok, DAILY)).toBeNull()
    for (const bad of [HOME, `${HOME}\\config\\opencode`, "c:/FIXTURE/DAILY/x", "relative\\x", "C:\\a;b", 'C:\\a"b', "C:\\a\r\nb", "C:\\a\tb"]) expect(typeof m.folderRefusal(bad, DAILY)).toBe("string")
    for (const bad of ["C:\\R&D", "C:\\a|b", "C:\\a<b", "C:\\a>b", "C:\\a^b", "C:\\x!PATH!y"]) expect(typeof m.folderRefusal(bad, PUBLIC)).toBe("string")
    expect(m.folderRefusal("C:\\proj dir", PUBLIC)).toBeNull() // a spaced folder after cmd's unquoted command is kept
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "d.startsWith(`${h}\\\\`)", "d.startsWith(h)"))))
  await killed(() => check(build(once(text, "if (launcher.cmd && CMD_META.test(d)) return", "if (false) return"))))
})

test("the outside-the-home rule is the daily launcher's own: the public launchers open an existing folder inside the home, the daily one still refuses it; two mutations killed", async () => {
  const check = (m: typeof real) => {
    const bun = m.launcherOf(BUN_OPTION, `${PUB}\\state`, "win32") as real.Launcher, pub = m.launcherOf(PUBLIC_OPTION, `${PUB}\\state`, "win32") as real.Launcher
    const daily = m.launcherOf(DAILY_OPTION, `${HOME}\\state`, "win32") as real.Launcher
    expect([bun.outsideHomeOnly, pub.outsideHomeOnly, daily.outsideHomeOnly]).toEqual([false, false, true])
    // The same project, a folder inside each launcher's home.
    expect(m.folderRefusal(`${PUB}\\projects\\demo`, bun)).toBeNull(); expect(m.folderRefusal(`${PUB}\\projects\\demo`, pub)).toBeNull()
    expect(m.terminalCommand(WT, bun, { sessionID: "ses_abc", directory: `${PUB}\\projects\\demo` }).slice(-3)).toEqual([`${PUB}\\projects\\demo`, "--session", "ses_abc"])
    expect(m.folderRefusal(`${HOME}\\projects\\demo`, daily)).toContain("outside the home")
    expect(() => m.terminalCommand(WT, daily, { sessionID: "ses_abc", directory: `${HOME}\\projects\\demo` })).toThrow()
    // The daily script by any case or folder is the daily launcher; a script merely in a folder named like it is not.
    expect((m.launcherOf(with_(DAILY_OPTION, 3, "C:\\fixture\\daily\\launch\\START-OCV2DAILY.PS1"), `${HOME}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(true)
    expect((m.launcherOf(with_(DAILY_OPTION, 3, "C:\\fixture\\daily\\Start-OcV2Daily.ps1\\other.ps1"), `${HOME}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(false)
    // It is the script PowerShell runs (-File, or its short -f), not the same name given as another argument's value.
    expect((m.launcherOf(with_(DAILY_OPTION, 2, "-f"), `${HOME}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(true)
    const named = [...BUN_OPTION.slice(0, -4), "--note", `${PUB}\\launch\\Start-OcV2Daily.ps1`, ...BUN_OPTION.slice(-4)]
    const asData = m.launcherOf(named, `${PUB}\\state`, "win32") as real.Launcher
    expect(asData.outsideHomeOnly).toBe(false); expect(m.folderRefusal(`${PUB}\\projects\\demo`, asData)).toBeNull()
    const pwshData = [PWSH, "-NoProfile", "-File", `${PUB}\\launch\\other.ps1`, "-Note", `${PUB}\\launch\\Start-OcV2Daily.ps1`, "-Project", "{folder}", "-OpenSession", "{session}"]
    expect((m.launcherOf(pwshData, `${PUB}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(false)
    // A -File PowerShell hands to another script or command is that script's data, not PowerShell's own operand.
    const dailyScript = `${PUB}\\launch\\Start-OcV2Daily.ps1`, tail = ["-Project", "{folder}", "-OpenSession", "{session}"]
    for (const handed of [[PWSH, "-NoProfile", `${PUB}\\launch\\other.ps1`, "-File", dailyScript, ...tail], [PWSH, "-NoProfile", "-Command", `& '${PUB}\\launch\\other.ps1'`, "-File", dailyScript, ...tail]])
      expect((m.launcherOf(handed, `${PUB}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(false)
    // PowerShell's own parameters before -File, with and without a value, still reach the operand.
    expect((m.launcherOf([PWSH, "-NoLogo", "-ExecutionPolicy", "Bypass", "-File", dailyScript, ...tail], `${PUB}\\state`, "win32") as real.Launcher).outsideHomeOnly).toBe(true)
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "return launcher.outsideHomeOnly && inside(directory, launcher.home) ?", "return inside(directory, launcher.home) ?"))))
  await killed(() => check(build(once(text, 'outsideHomeOnly: DAILY_LAUNCHER.test(win32.basename(powerShellScript(argv) ?? ""))', "outsideHomeOnly: true"))))
  await killed(() => check(build(once(text, 'outsideHomeOnly: DAILY_LAUNCHER.test(win32.basename(powerShellScript(argv) ?? ""))', "outsideHomeOnly: argv.some((a) => DAILY_LAUNCHER.test(win32.basename(a)))"))))
  // The earlier rule, the first -File anywhere in the list, takes the -File handed to another script.
  await killed(() => check(build(once(text, "    return null\n  }\n  return null\n}", "  }\n  const i = argv.findIndex((a, n) => n > 0 && /^-(?:f|file)$/i.test(a)), script = argv[i + 1]\n  return i > 0 && script !== undefined && !placeholder(script) ? script : null\n}"))))
})

test("Windows Terminal quotes only an argument holding an ASCII space (WT 1.25.3131.0 AppCommandlineArgs.cpp:674-692), so a tab is refused in the list and the folder; mutation killed", async () => {
  const check = (m: typeof real) => {
    expect(typeof m.launcherOf([...DAILY_OPTION, "-Title", "a\tb"], `${HOME}\\state`, "win32")).toBe("string")
    expect(typeof m.launcherOf([...DAILY_OPTION, "-Title", "a b"], `${HOME}\\state`, "win32")).toBe("object")
    expect(() => m.terminalCommand(WT, DAILY, { sessionID: "ses_a", directory: "C:\\a\tb" })).toThrow()
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "!/[;%\\t]/.test(s)", "!/[;%]/.test(s)"))))
})

test("Windows Terminal is found through its WindowsApps alias from HKCU\\Volatile Environment's LOCALAPPDATA", () => {
  const out = "\r\nHKEY_CURRENT_USER\\Volatile Environment\r\n    LOGONSERVER    REG_SZ    \\\\HOST\r\n    USERPROFILE    REG_SZ    C:\\Profiles\\fixture\r\n    LOCALAPPDATA    REG_SZ    C:\\Profiles\\fixture\\AppData\\Local\r\n"
  expect(real.volatileLocalAppData(out)).toBe("C:\\Profiles\\fixture\\AppData\\Local")
  expect(real.terminalAlias(real.volatileLocalAppData(out)!)).toBe(WT)
  for (const bad of [null, "", "    APPDATA    REG_SZ    C:\\x", "    LOCALAPPDATA    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local", "    LOCALAPPDATA    REG_SZ    AppData\\Local"]) expect(real.volatileLocalAppData(bad)).toBeNull()
})

test("the wt.exe environment drops the service password, every OpenCode setting, Bun options and window identities, and keeps the profile values as they are (never restored); mutation killed", async () => {
  // A watch window's environment (Interlink scratchEnvironment/clientEnvironment): moved profile, private state, the service password.
  const watch = { USERPROFILE: "C:\\w\\home", APPDATA: "C:\\w\\home", LOCALAPPDATA: "C:\\w\\home\\local", HTTPS_PROXY: "http://127.0.0.1:9", PATH: "C:\\Windows\\System32",
    XDG_STATE_HOME: "C:\\w\\state", OPENCODE_PASSWORD: "secret", opencode_db: "C:\\w\\x.db", OPENCODE_SESSION_ID: "ses_agent", ICM_SESSION_ID: "ses_agent", BUN_OPTIONS: "--preload=x",
    ISC_SESSION: "ses_agent", ISC_HOST_PID: "1", WT_SESSION: "w", WT_PROFILE_ID: "p", ACF_CONSOLE_OPEN: "1", OC_WT_WINDOW: "x", Path2: undefined }
  const keep = { USERPROFILE: "C:\\w\\home", APPDATA: "C:\\w\\home", LOCALAPPDATA: "C:\\w\\home\\local", HTTPS_PROXY: "http://127.0.0.1:9", PATH: "C:\\Windows\\System32", XDG_STATE_HOME: "C:\\w\\state" }
  const check = (m: typeof real) => expect(m.launchEnvironment(watch)).toEqual(keep)
  check(real); check(build())
  await killed(() => check(build(once(text, "^(?:OPENCODE_.*|ICM_.*|", "^(?:ICM_.*|"))))
})

test("the exact argument list the console starts: the daily list byte for byte, the public one cmd's; placeholders become whole arguments; refusals; two mutations killed", async () => {
  const check = (m: typeof real) => {
    // The daily list as it was before the launcher setting, unchanged by moving the launcher's part into the setting.
    expect(m.terminalCommand(WT, DAILY, { sessionID: "ses_abc", directory: "C:\\proj\\a b\\" })).toEqual([WT, "-w", "new", "new-tab", "--reloadEnvironment", "--", PWSH, "-NoProfile", "-File",
      SCRIPT, "-OcHome", HOME, "-Verb", "open", "-Project", "C:\\proj\\a b", "-OpenSession", "ses_abc"])
    expect(m.terminalCommand(WT, PUBLIC, { sessionID: "ses_abc", directory: "C:\\proj\\a b" })).toEqual([WT, "-w", "new", "new-tab", "--reloadEnvironment", "--", "cmd.exe", "/d", "/c",
      `${PUB}\\acf.cmd`, "C:\\proj\\a b", "--session", "ses_abc"])
    const bun: real.Launcher = { argv: BUN_OPTION, home: PUB, ...files(PUB), cmd: false, outsideHomeOnly: false }
    expect(m.terminalCommand(WT, bun, { sessionID: "ses_abc", directory: "C:\\R&D\\a b" })).toEqual([WT, "-w", "new", "new-tab", "--reloadEnvironment", "--", BUN_EXE, "--cwd", `${PUB}\\launcher`,
      "--no-env-file", "--no-install", `${PUB}\\launcher\\launcher.ts`, "run", "C:\\R&D\\a b", "--session", "ses_abc"]) // & is data without cmd.exe
    expect(() => m.terminalCommand(WT, bun, { sessionID: "ses_abc", directory: "C:\\a%b%" })).toThrow()
    expect(real.launcherPaths(bun)).toEqual([BUN_EXE, `${PUB}\\launcher`, `${PUB}\\launcher\\launcher.ts`])
    expect(m.terminalCommand(WT, DAILY, { sessionID: "ses_abc", directory: "C:\\" }).at(-3)).toBe("C:\\")
    for (const bad of [{ sessionID: "ses_a;b", directory: "C:\\p" }, { sessionID: "msg_a", directory: "C:\\p" }, { sessionID: "ses_a", directory: "C:\\a;b" }, { sessionID: "ses_a", directory: 'C:\\a"b' }, { sessionID: "ses_a", directory: "relative" }, { sessionID: "ses_a", directory: `${HOME}\\x` }])
      expect(() => m.terminalCommand(WT, DAILY, bad)).toThrow()
    expect(() => m.terminalCommand(WT, PUBLIC, { sessionID: "ses_a", directory: "C:\\R&D" })).toThrow()
    expect(m.terminalCommand(WT, DAILY, { sessionID: "ses_a", directory: "C:\\R&D" }).at(-3)).toBe("C:\\R&D")
    // The host may issue an ID that cmd.exe would act on: one literal argument without cmd.exe, refused under it, as a folder is.
    expect(m.terminalCommand(WT, bun, { sessionID: "ses_R&D", directory: "C:\\p" }).at(-1)).toBe("ses_R&D")
    expect(m.sessionRefusal("ses_R&D", bun)).toBeNull(); expect(String(m.sessionRefusal("ses_R&D", PUBLIC))).toContain("cmd.exe")
    expect(() => m.terminalCommand(WT, PUBLIC, { sessionID: "ses_R&D", directory: "C:\\p" })).toThrow()
    for (const ok of ["ses_abc", "ses_review-2"]) {
      expect(m.terminalCommand(WT, PUBLIC, { sessionID: ok, directory: "C:\\p" }).at(-1)).toBe(ok); expect(m.terminalCommand(WT, bun, { sessionID: ok, directory: "C:\\p" }).at(-1)).toBe(ok)
    }
  }
  check(real); check(build())
  await killed(() => check(build(once(text, 'return launcher.cmd && CMD_META.test(sessionID) ? "the session', 'return false ? "the session'))))
  await killed(() => check(build(once(text, '"new-tab", "--reloadEnvironment", "--"', '"new-tab", "--"'))))
  // Joining the launcher's list into one string is how a folder stops being one argument: the exact lists must catch it.
  await killed(() => check(build(once(text, '"--", ...launcher.argv.map((a) => a === FOLDER ? directory : a === SESSION ? input.sessionID : a)]', '"--", launcher.argv.map((a) => a === FOLDER ? directory : a === SESSION ? input.sessionID : a).join(" ")]'))))
  expect(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")).not.toMatch(/EncodedCommand|-Command/) // code only: comments may name what is not used
})

test("Windows Terminal expands %NAME% across the whole child command line (WT 1.25.3131.0 ConptyConnection.cpp:55), so % is refused in a folder and in the launcher's list; & and ^ stay data under pwsh; mutation killed", async () => {
  const check = (m: typeof real) => {
    expect(typeof m.folderRefusal("C:\\projects\\%USERNAME%\\job", DAILY)).toBe("string")
    expect(typeof m.launcherOf(with_(DAILY_OPTION, 3, "C:\\homes\\%USERNAME%\\home\\launch\\Start-OcV2Daily.ps1"), "C:\\homes\\%USERNAME%\\home\\state", "win32")).toBe("string")
    expect(() => m.terminalCommand(WT, DAILY, { sessionID: "ses_a", directory: "C:\\a%b%c" })).toThrow()
    expect(() => m.terminalCommand(WT, { ...DAILY, argv: with_(DAILY_OPTION, 3, "C:\\%x%\\launch\\Start-OcV2Daily.ps1") }, { sessionID: "ses_a", directory: "C:\\p" })).toThrow()
    expect(m.folderRefusal("C:\\R&D\\a^b", DAILY)).toBeNull()
  }
  check(real); check(build())
  await killed(() => check(build(once(text, "!/[;%\\t]/.test(s)", "!/[;\\t]/.test(s)"))))
})
/** Hand-off effects with a watch window's environment: a package wt.exe on PATH (never to be used) and a moved profile. */
function fx(over: Partial<WindowEffects> = {}) {
  const calls: { command: string[]; options: { env: Record<string, string>; cwd: string } }[] = [], reads: string[] = [], checked: string[] = []
  const effects: WindowEffects = {
    exists: (p) => { checked.push(p); return true }, read: (p) => { reads.push(p); return null },
    registry: async () => "    LOCALAPPDATA    REG_SZ    C:\\Profiles\\fixture\\AppData\\Local\r\n",
    spawn: (command, options) => { calls.push({ command, options }); return { exited: Promise.resolve(0) } },
    env: { USERPROFILE: "C:\\w\\home", LOCALAPPDATA: "C:\\w\\home\\local", PATH: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.25_x64\\", ProgramFiles: "C:\\Program Files", OPENCODE_PASSWORD: "secret" },
    timeoutMs: 50, ...over }
  return { calls, reads, checked, effects }
}
test("the hand-off: checks in order, the launcher's own paths, the alias from the registry (never PATH or the moved LOCALAPPDATA), the exact list, the stripped environment; every refusal starts nothing; one mutation killed", async () => {
  const runWith = async (launch: typeof launchWindow) => {
    const a = fx()
    expect(await launch(DAILY, "ses_a", "C:\\proj", a.effects)).toEqual({ kind: "handed-off" })
    expect(a.calls[0]!.command).toEqual(real.terminalCommand(WT, DAILY, { sessionID: "ses_a", directory: "C:\\proj" }))
    expect(a.calls[0]!.options).toEqual({ env: { USERPROFILE: "C:\\w\\home", LOCALAPPDATA: "C:\\w\\home\\local", PATH: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.25_x64\\", ProgramFiles: "C:\\Program Files" }, cwd: "C:\\proj" })
    expect(a.reads).toEqual([DAILY.serviceConfig])
    expect(a.checked).toEqual(["C:\\proj", PWSH, SCRIPT, HOME, WT])
  }
  await runWith(launchWindow)
  // The public list: its acf.cmd is checked, the bare cmd.exe is left to Windows Terminal.
  const p = fx()
  expect(await launchWindow(PUBLIC, "ses_a", "C:\\proj", p.effects)).toEqual({ kind: "handed-off" })
  expect(p.calls[0]!.command).toEqual(real.terminalCommand(WT, PUBLIC, { sessionID: "ses_a", directory: "C:\\proj" }))
  expect(p.checked).toEqual(["C:\\proj", `${PUB}\\acf.cmd`, WT])
  const nothing = async (over: Partial<WindowEffects>, directory = "C:\\proj", launcher = DAILY) => { const b = fx(over); const r = await launchWindow(launcher, "ses_a", directory, b.effects); expect(r.kind).toBe("failed"); expect(b.calls).toEqual([]); return (r as { reason: string }).reason }
  expect(await nothing({}, `${HOME}\\config`)).toContain("outside the home")
  // The public launcher takes an existing folder inside its home: handed off.
  const inside = fx(), bun = real.launcherOf(BUN_OPTION, `${PUB}\\state`, "win32") as real.Launcher
  expect(await launchWindow(bun, "ses_a", `${PUB}\\projects\\demo`, inside.effects)).toEqual({ kind: "handed-off" })
  expect(inside.calls[0]!.options.cwd).toBe(`${PUB}\\projects\\demo`)
  expect(await nothing({}, "C:\\R&D", PUBLIC)).toContain("cmd.exe")
  // A host-issued ID cmd.exe would act on: refused before anything is checked or started under cmd.exe, handed off as one argument without it.
  const idUnderCmd = fx(); const refused = await launchWindow(PUBLIC, "ses_R&D", "C:\\proj", idUnderCmd.effects)
  expect(refused).toEqual({ kind: "failed", reason: "the session's ID holds a character cmd.exe would act on (& | < > ^ !)" }); expect(idUnderCmd.calls).toEqual([]); expect(idUnderCmd.checked).toEqual([])
  const idDirect = fx()
  expect(await launchWindow(bun, "ses_R&D", "C:\\proj", idDirect.effects)).toEqual({ kind: "handed-off" }); expect(idDirect.calls[0]!.command.at(-1)).toBe("ses_R&D")
  expect(await nothing({ exists: (p) => p !== "C:\\gone" }, "C:\\gone")).toContain("does not exist")
  expect(await nothing({ exists: (p) => p !== SCRIPT })).toContain("launcher was not found")
  expect(await nothing({ exists: (p) => !p.endsWith("pwsh.exe") })).toContain("launcher was not found")
  expect(await nothing({ read: () => '{"disabled":true,"password":"x"}' })).toContain("private server")
  expect(await nothing({ registry: async () => null })).toContain("LOCALAPPDATA")
  expect(await nothing({ exists: (p) => !p.endsWith("wt.exe") })).toContain("Windows Terminal (wt.exe) was not found")
  expect(await launchWindow(DAILY, "ses_a", "C:\\proj", fx({ spawn: () => ({ exited: Promise.resolve(1) }) }).effects)).toEqual({ kind: "failed", reason: "Windows Terminal answered 1" })
  expect((await launchWindow(DAILY, "ses_a", "C:\\proj", fx({ spawn: () => { throw new Error("EPERM") } }).effects)).kind).toBe("failed")
  expect((await launchWindow(DAILY, "ses_a", "C:\\proj", fx({ spawn: () => ({ exited: new Promise<number>(() => {}) }) }).effects)).kind).toBe("unknown")
  // Confusable: the package wt.exe Bun.which would find on a terminal tab's PATH. The real module must not reach for it.
  expect(windowText).not.toMatch(/Bun\.which|which\(/)
  const dir = mkdtempSync(join(tmpdir(), "cnw-window-")), file = join(dir, "window.ts")
  try {
    writeFileSync(file, once(windowText, "const wt = terminalAlias(local)", 'const wt = "wt.exe"').replace('from "../core/new-window.ts"', `from ${JSON.stringify(join(import.meta.dir, "../../src/tui/core/new-window.ts").replaceAll("\\", "/"))}`))
    const mutant = (await import(file)).launchWindow as typeof launchWindow
    await killed(() => runWith(mutant))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test.skipIf(process.platform !== "win32")("real process, no window: reg.exe gives the real LOCALAPPDATA even from a watch window's moved environment, its Windows Terminal alias is present (lstat, on every Bun), and pwsh -File binds the launcher's parameters from the exact list", async () => {
  const reg = (env?: Record<string, string>) => real.volatileLocalAppData(Bun.spawnSync([`${process.env.SystemRoot || "C:\\Windows"}\\System32\\reg.exe`, "query", "HKCU\\Volatile Environment"], { stdout: "pipe", stderr: "ignore", windowsHide: true, ...(env ? { env } : {}) }).stdout.toString())
  const local = reg()
  expect(local).not.toBeNull()
  // A watch window's environment (Interlink scratchEnvironment): Windows' own LocalAppData lookup follows a moved USERPROFILE there; the registry value does not.
  const moved = join(tmpdir(), "cnw-moved-home"), watch = { SystemRoot: process.env.SystemRoot || "C:\\Windows", USERPROFILE: moved, HOME: moved, APPDATA: moved, LOCALAPPDATA: join(moved, "local"), HOMEDRIVE: "C:", HOMEPATH: moved.slice(2), PATH: "C:\\Windows\\System32;C:\\Windows" }
  expect(reg(watch)).toBe(local)
  expect(local!.toLowerCase()).not.toContain("cnw-moved-home")
  expect(present(real.terminalAlias(local!))).toBe(true) // existsSync says false here on Bun 1.3.14: an app execution link
  expect(present(join(local!, "Microsoft", "WindowsApps", "no-such-cnw.exe"))).toBe(false)
  expect(existsSync(real.terminalAlias(local!)) || Bun.version.startsWith("1.3.")).toBe(true) // records the version difference present() avoids
  if (!existsSync(PWSH)) return
  const dir = mkdtempSync(join(tmpdir(), "cnw-pwsh-")), probe = join(dir, "Start-Probe.ps1")
  try {
    writeFileSync(probe, "param([Parameter(Mandatory)][string]$OcHome,[string]$Verb,[string]$Project,[string]$OpenSession)\n[pscustomobject]@{OcHome=$OcHome;Verb=$Verb;Project=$Project;OpenSession=$OpenSession}|ConvertTo-Json -Compress\n")
    for (const project of ["C:\\a b\\c d", "C:\\", "C:\\work\\project"]) {
      const list = real.terminalCommand("wt.exe", { ...DAILY, argv: with_(DAILY_OPTION, 3, probe) }, { sessionID: "ses_abc", directory: project })
      const tab = list.slice(list.indexOf("--") + 1) // what Windows Terminal runs in the tab
      const out = Bun.spawnSync([...tab.slice(0, 1), "-NonInteractive", ...tab.slice(1)], { stdout: "pipe", stderr: "pipe", windowsHide: true })
      expect(JSON.parse(out.stdout.toString().trim())).toEqual({ OcHome: HOME, Verb: "open", Project: project, OpenSession: "ses_abc" })
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test.skipIf(process.platform !== "win32")("real process, no window: the public cmd.exe list passes a spaced folder intact, with /s too, and each case it refuses really breaks under cmd (a spaced command plus a spaced folder; an unquoted &; ! under /v:on)", () => {
  // Bun quotes a spaced argument as Windows Terminal re-quotes one in the tab's command line; cmd.exe then parses that line as the tab would.
  const dir = mkdtempSync(join(tmpdir(), "cnw-cmd-"))
  try {
    const home = (name: string) => { const h = join(dir, name); mkdirSync(h); writeFileSync(join(h, "acf.cmd"), "@echo off\r\necho 1=[%~1] 2=[%~2] 3=[%~3]\r\n"); return h }
    const tab = (l: real.Launcher, directory: string) => { const list = real.terminalCommand("wt.exe", l, { sessionID: "ses_abc", directory }); return list.slice(list.indexOf("--") + 1) }
    const run = (argv: string[]) => { const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, CNW_MARK: "EXPANDED" } }); return { code: p.exitCode, out: p.stdout.toString().trim() } }
    const option = (h: string) => with_(PUBLIC_OPTION, 3, join(h, "acf.cmd"))
    const plainHome = home("plain"), plain = real.launcherOf(option(plainHome), join(dir, "plain", "state"), "win32") as real.Launcher
    expect(plain.cmd).toBe(true)
    expect(run(tab(plain, "C:\\proj dir"))).toEqual({ code: 0, out: "1=[C:\\proj dir] 2=[--session] 3=[ses_abc]" })
    const slashS = real.launcherOf(["cmd.exe", "/d", "/s", "/c", join(plainHome, "acf.cmd"), "{folder}", "--session", "{session}"], join(dir, "plain", "state"), "win32") as real.Launcher
    expect(run(tab(slashS, "C:\\proj dir"))).toEqual({ code: 0, out: "1=[C:\\proj dir] 2=[--session] 3=[ses_abc]" }) // /s strips nothing before an unquoted command
    // Refused, and calibrated: the same list built without the refusal does break.
    const spacedHome = home("a b"), spaced: real.Launcher = { argv: option(spacedHome), home: spacedHome, ...files(spacedHome), cmd: true, outsideHomeOnly: false }
    expect(typeof real.launcherOf(option(spacedHome), join(spacedHome, "state"), "win32")).toBe("string")
    expect(run(tab(spaced, "C:\\proj dir")).code).not.toBe(0)
    expect(typeof real.folderRefusal("C:\\a&b", plain)).toBe("string")
    // Calibrated with cmd's own comment command after the &, so the split shows and nothing else can run: rem is built in, never looked up on PATH.
    expect(run(tab({ ...plain, cmd: false }, "C:\\a&rem")).out).toBe("1=[C:\\a] 2=[] 3=[]")
    // The session ID is substituted the same way: a host-issued ses_R&D is refused under cmd.exe, which would cut it at &; a hyphenated one passes intact.
    // The calibration uses ses_R&rem, whose remainder is cmd's built-in comment, never a program looked up on PATH.
    const idTab = (l: real.Launcher, sessionID: string) => { const list = real.terminalCommand("wt.exe", l, { sessionID, directory: "C:\\proj" }); return list.slice(list.indexOf("--") + 1) }
    expect(real.sessionRefusal("ses_R&D", plain)).toContain("cmd.exe")
    expect(real.sessionRefusal("ses_R&rem", plain)).toContain("cmd.exe")
    expect(run(idTab({ ...plain, cmd: false }, "ses_R&rem")).out).toBe("1=[C:\\proj] 2=[--session] 3=[ses_R]")
    expect(run(idTab(plain, "ses_review-2"))).toEqual({ code: 0, out: "1=[C:\\proj] 2=[--session] 3=[ses_review-2]" })
    // A command path cmd splits at punctuation: refused, and calibrated against the real break; @ is kept and runs intact.
    for (const name of ["p(q)", "c,d", "e=f"]) {
      const h = home(name), l: real.Launcher = { argv: option(h), home: h, ...files(h), cmd: true, outsideHomeOnly: false }
      expect(typeof real.launcherOf(option(h), join(h, "state"), "win32")).toBe("string")
      expect(run(tab(l, "C:\\proj")).out).not.toBe("1=[C:\\proj] 2=[--session] 3=[ses_abc]")
    }
    const at = home("a@b"), atLauncher = real.launcherOf(option(at), join(at, "state"), "win32") as real.Launcher
    expect(run(tab(atLauncher, "C:\\proj dir"))).toEqual({ code: 0, out: "1=[C:\\proj dir] 2=[--session] 3=[ses_abc]" })
    const delayed: real.Launcher = { ...plain, argv: ["cmd.exe", "/d", "/v:on", "/c", join(plainHome, "acf.cmd"), "{folder}", "--session", "{session}"] }
    expect(typeof real.folderRefusal("C:\\x!CNW_MARK!y", delayed)).toBe("string")
    expect(run(tab({ ...delayed, cmd: false }, "C:\\x!CNW_MARK!y")).out).toBe("1=[C:\\xEXPANDEDy] 2=[--session] 3=[ses_abc]") // the folder changed after the checks
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("Linux has no Open in new window item: Details shows the launcher's command, POSIX-quoted, the folder and session each one whole argument; nothing for a bad option or session", () => {
  const option = ["/home/fixture/acf-home/acf", "{folder}", "--session", "{session}"]
  expect(real.launcherLine(option, { sessionID: "ses_abc", directory: "/work/it's here" })).toBe(`To open this session in another terminal: '/home/fixture/acf-home/acf' '/work/it'\\''s here' '--session' 'ses_abc'`)
  expect(real.launcherLine(BUN_OPTION.map((a) => a.replaceAll("\\", "/")), { sessionID: "ses_abc", directory: "/w" })).toContain(`'run' '/w' '--session' 'ses_abc'`)
  expect(real.launcherLine(undefined, { sessionID: "ses_abc", directory: "/w" })).toBeNull()
  // Any host-issued ID is quoted whole; a non-session value, or a control character a terminal would act on, gets no line.
  expect(real.launcherLine(option, { sessionID: "ses_review-2", directory: "/w" })).toContain(`'--session' 'ses_review-2'`)
  for (const bad of [{ sessionID: "msg_a", directory: "/w" }, { sessionID: "ses_a\u001b[2J", directory: "/w" }, { sessionID: "ses_abc", directory: "/w\nx" }]) expect(real.launcherLine(option, bad)).toBeNull()
  expect(real.launcherLine(["x", "{folder}"], { sessionID: "ses_abc", directory: "/w" })).toBeNull() // no {session}: not a launcher option
})
