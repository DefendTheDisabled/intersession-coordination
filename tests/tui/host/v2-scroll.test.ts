import "../clock-24h.ts"
/** Wheel policy on v2: OpenCode's own pages pass `scrollAcceleration` to their scroll boxes (3 lines a tick unless its config says otherwise); a box left without
 * the prop gets OpenTUI's LinearScrollAccel, one line a tick. The console's `nativeScroll` is a copy of Core's util/scroll.ts, checked here against that file's
 * actual source in the host checkout (host.ts), branch for branch. Core hands plugins no scroll config, so the pages call it with
 * none and these tests pin the no-config result and the wiring; the config branches are the copy's, kept testable for the day a public getter exists.
 * A mutant counts only when applied exactly once AND then failed an `expect(`; a ReferenceError or TypeError is not a kill. Not native: real wheel input is the owner's walk. */
import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { hostPath, hostTest, HOST, SRC } from "./host.ts"

const dir = join(SRC, "v2")
const source = (name: string) => readFileSync(join(dir, name), "utf8")
const between = (text: string, start: string, end?: string) => {
  const a = text.indexOf(start), b = end ? text.indexOf(end, a + start.length) : text.length
  if (a < 0 || b < a) throw new Error(`missing probe boundary: ${start} / ${end}`)
  return text.slice(a, b).replace(/^export /gm, "")
}
function compile(code: string, names: string[], deps: Record<string, any> = {}) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "h", jsxFragmentFactory: "Fragment" } }).outputText
  return new Function(...Object.keys(deps), `${js}; return {${names.join(",")}}`)(...Object.values(deps))
}
const h = (type: any, props: any, ...children: any[]) => { const p = { ...props, children: children.length === 1 ? children[0] : children }; return typeof type === "function" ? type(p) : { type, props: p, children } }
const subtree = (n: any): any[] => n == null || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(subtree) : [n, ...subtree(n.children)]
const swapOnce = (code: string, from: string, to: string) => {
  if (code.split(from).length !== 2) throw new Error(`mutation not applied exactly once: ${from}`)
  return code.replace(from, to)
}
function dies(check: () => void) {
  let failure: unknown
  try { check() } catch (e) { failure = e }
  if (failure === undefined) throw new Error("mutation survived")
  const message = failure instanceof Error ? failure.message : String(failure)
  if (failure instanceof SyntaxError || failure instanceof ReferenceError || failure instanceof TypeError || !/^expect\(/.test(message))
    throw new Error(`mutation died for a reason other than a failed assertion (${failure instanceof Error ? failure.name : typeof failure}: ${message.split("\n")[0]})`)
}

/** Stands for OpenTUI's MacOSScrollAccel: recognisable by class, and not constant, so a custom speed cannot pass for it. */
class Mac { n = 0; tick() { return 90 + this.n++ } reset() {} }
const helperText = between(source("shared.tsx"), "export type ScrollConfig") // ScrollConfig, CustomSpeedScroll and nativeScroll: the end of the file
const core = HOST ? compile(between(readFileSync(hostPath("packages/tui/src/util/scroll.ts"), "utf8").replace(/^import .*$/m, ""), "export type ScrollConfig"), ["getScrollAcceleration"], { MacOSScrollAccel: Mac }).getScrollAcceleration : undefined
const kind = (a: any) => a instanceof Mac ? "macOS" : [a.tick(), a.tick(5000), typeof a.reset]

hostTest("nativeScroll is Core's getScrollAcceleration, branch for branch: macOS-style, a configured speed (0 included), else 3; each call its own object; six mutants killed", () => {
  const configs: any[] = [undefined, {}, { scroll: {} }, { scroll: { speed: 5 } }, { scroll: { speed: 0 } }, { scroll: { speed: 0.001 } }, { scroll: { acceleration: true } },
    { scroll: { acceleration: true, speed: 5 } }, { scroll: { acceleration: false, speed: 7 } }, { scroll: { acceleration: false } }]
  const check = (text: string) => {
    const { nativeScroll } = compile(text, ["nativeScroll"], { MacOSScrollAccel: Mac })
    for (const config of configs) expect([JSON.stringify(config), kind(nativeScroll(config))]).toEqual([JSON.stringify(config), kind(core!(config))]) // the actual Core file decides
    expect(nativeScroll().tick()).toBe(3) // not OpenTUI's one line
    expect(nativeScroll({ scroll: { speed: 5 } }).tick()).toBe(5); expect(nativeScroll({ scroll: { speed: 0 } }).tick()).toBe(0) // a defined speed wins, even 0
    expect(nativeScroll({ scroll: { acceleration: true, speed: 5 } })).toBeInstanceOf(Mac) // macOS-style wins over a speed
    expect(nativeScroll()).not.toBe(nativeScroll()); expect(nativeScroll({ scroll: { acceleration: true } })).not.toBe(nativeScroll({ scroll: { acceleration: true } })) // never shared between boxes
  }
  check(helperText)
  for (const [from, to] of [
    ["return new CustomSpeedScroll(3)", "return new CustomSpeedScroll(1)"], // OpenTUI's own default
    ["config?.scroll?.speed !== undefined", "false"], // the speed override dropped
    ["config?.scroll?.speed !== undefined", "config?.scroll?.speed"], // truthiness: a speed of 0 falls back to 3
    ["if (config?.scroll?.acceleration) return", "if (false) return"], // the macOS branch dropped
    ["if (config?.scroll?.acceleration) return", "if (config?.scroll?.acceleration && config.scroll.speed === undefined) return"], // a speed outranks macOS-style
    ["return new CustomSpeedScroll(3)", "return ((nativeScroll as any).shared ??= new CustomSpeedScroll(3))"], // one object shared by every box
  ] as const) dies(() => check(swapOnce(helperText, from, to)))
})

// Every <scrollbox> in the v2 source, found in the parsed JSX of each file (so a new one cannot slip by), with the component that owns it and its wheel prop.
const files = (): Record<string, string> => Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".tsx")).map((f) => [f, source(f)]))
function scan(all: Record<string, string>) {
  const found: Record<string, string | null> = {}
  for (const [name, text] of Object.entries(all)) {
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
    const visit = (node: ts.Node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(file) === "scrollbox") {
        let owner: ts.Node | undefined = node
        while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent
        const key = `${name}:${(owner as ts.FunctionDeclaration | undefined)?.name?.text ?? "?"}`
        if (key in found) throw new Error(`two scroll boxes in ${key}: give each its own entry`)
        const attribute = node.attributes.properties.find((p: ts.JsxAttributeLike): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(file) === "scrollAcceleration")
        found[key] = attribute?.initializer && ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression ? attribute.initializer.expression.getText(file) : null
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return found
}
const WHEEL = "nativeScroll()" // a call per box, with no config: Core offers plugins none
const expected = { "job.tsx:JobPage": WHEEL, "plan.tsx:Scrolled": WHEEL, "open.tsx:OpenRoute": WHEEL, "open.tsx:SessionDetails": WHEEL,
  "jobs.tsx:JobsDialog": null, "context-menu.tsx:CursorMenu": null, "job.tsx:Mentions": null } // popups keep OpenTUI's default

test("every main-page scroll box passes its own nativeScroll() and the three popups do not; a missing, shared or configured prop and a popup taken along are caught; seven mutants killed", () => {
  const all = files(), check = (mutated: Record<string, string>) => expect(scan(mutated)).toEqual(expected)
  check(all)
  for (const [file, from, to] of [
    ["job.tsx", " scrollAcceleration={nativeScroll()} onMouseScroll=", " onMouseScroll="], // the job's message list back on the default
    ["plan.tsx", " scrollAcceleration={nativeScroll()}>{props.children}", ">{props.children}"], // Plan and Participants
    ["open.tsx", " viewportCulling scrollAcceleration={nativeScroll()}>", " viewportCulling>"], // Open sessions
    ["open.tsx", " minHeight={0} scrollAcceleration={nativeScroll()}>", " minHeight={0}>"], // session Details
    ["plan.tsx", "scrollAcceleration={nativeScroll()}", "scrollAcceleration={nativeScroll}"], // the function, not a fresh object per box
    ["plan.tsx", "scrollAcceleration={nativeScroll()}", "scrollAcceleration={nativeScroll(config)}"], // a config nobody can supply, guessed
    ["jobs.tsx", "maxHeight={listHeight()} scrollbarOptions", "maxHeight={listHeight()} scrollAcceleration={nativeScroll()} scrollbarOptions"], // a popup taken along
  ] as const) dies(() => check({ ...all, [file]: swapOnce(all[file]!, from, to) }))
})

test("Plan and Participants' box gets its own OpenCode wheel at mount, executed from the real source; two mutants killed", () => {
  const code = between(source("plan.tsx"), "function Scrolled(", "export function PlanRoute")
  const check = (text: string) => {
    const real = compile(helperText, ["nativeScroll"], { MacOSScrollAccel: Mac }).nativeScroll // fresh per check: a sharing mutant must not leak into the next run
    const { Scrolled } = compile(text, ["Scrolled"], { h, baseMode: () => true, nativeScroll: real })
    const props = { c: { api: { keymap: { layer() {} } } }, head: "head", children: "body" }
    const boxes = [Scrolled(props), Scrolled(props)].map((out) => subtree(out).find((n) => n.type === "scrollbox").props.scrollAcceleration)
    for (const wheel of boxes) { expect(wheel).toBeDefined(); expect(wheel.tick()).toBe(3) }
    expect(boxes[0]).not.toBe(boxes[1]) // a second mount of the page has its own
  }
  check(code)
  dies(() => check(swapOnce(code, " scrollAcceleration={nativeScroll()}>", ">")))
  dies(() => check(swapOnce(code, "scrollAcceleration={nativeScroll()}", "scrollAcceleration={(nativeScroll as any).shared ??= nativeScroll()}")))
})
