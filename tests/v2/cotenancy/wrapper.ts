/** TEST ONLY — CP-int-002 §8.4. Never shipped. make-packets.ts rewrites only
 * these source imports when putting this template at a scratch packet's root.
 * Registrations belong to the host Scope; this observer never disposes them.
 * Iterator closure is observed at ISC cleanup. Ghost checks cover fired kinds
 * in the same location graph; unused shell/compaction disposal is source proof.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { configPath, renderConfigFile } from "../../../src/core/config.js";
import { nowTs } from "../../../src/core/model.js";
import { setup as realSetup } from "../../../src/v2/plugin.js";

type Mode = "" | "lock" | "reseed" | "global" | "noCleanup" | "forward";
const BREAK = "" as Mode;
const KINDS = ["session:prompt", "session:context", "session:compaction", "shell:create.before", "skill:transform"];
type Verdict = boolean | "UNESTABLISHED";
interface State {
  id: string; location: string; graph: object; born: number; done?: number; openAtCleanup: number; setupFailed: boolean;
  regs: Set<string>; calls: { kind: string; at: number }[]; iters: { closed: boolean }[]; leaked: string[];
  skill?: (editor: unknown) => unknown;
}
type Check = ((stage: string) => Verdict) & { isc?: State };
type Registry = Map<string, Map<string, Check>>;
const now = () => performance.now();
const peers = (reg: Registry): State[] => [...(reg.get("resources")?.values() ?? [])].flatMap((c) => c.isc ? [c.isc] : []);
function judge(st: State, stage: string, reg: Registry): Verdict {
  if (st.setupFailed) return false;
  if (st.iters.length !== 1 || KINDS.some((k) => !st.regs.has(k))) return "UNESTABLISHED";
  if (st.done === undefined) return stage !== "disposed";
  if (st.openAtCleanup !== 0 || st.calls.some((c) => c.at > st.done!)) return false;
  const later = peers(reg).filter((p) => p !== st && p.graph === st.graph && p.born > st.done!);
  if (!later.length) return true; // no replacement-graph ghost claim
  const required = /^reload-\d+$/.test(stage) ? ["session:prompt", "session:context", "skill:transform"] : ["skill:transform"];
  return required.every((k) => later.some((p) => p.calls.some((c) => c.kind === k && c.at > st.done!))) || "UNESTABLISHED";
}
const keys = () => new Set(Reflect.ownKeys(globalThis));
const leaks = (before: Set<PropertyKey>) => Reflect.ownKeys(globalThis).filter((k) => !before.has(k) &&
  !(typeof k === "symbol" && (Symbol.keyFor(k) ?? "").startsWith("acf.cotenancy."))).map(String);
function ensureConfig(root: string) {
  let fd: number;
  try { fd = openSync(configPath(), "wx"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return; throw e; }
  // Synchronous write/close precedes any yield, so cooperating same-process setups
  // cannot read a half-written config. No config or fixture is created in production.
  try { writeSync(fd, renderConfigFile(root)); } finally { closeSync(fd); }
}
function seed(home: string, root: string) {
  const ts = nowTs(new Date(Date.now() - 30 * 86_400_000)), a = "a@cotenancy:ses_fixture_a", b = "b@cotenancy:ses_fixture_b";
  const text = [
    { seq: 1, kind: "job_open", by: a, title: "fixture" },
    { seq: 2, kind: "join", by: a, groups: ["main"], start_at: 1 },
    { seq: 3, kind: "join", by: b, groups: ["main"], start_at: 3 },
    { seq: 4, kind: "job_close", by: a }, { seq: 5, kind: "leave", by: a }, { seq: 6, kind: "leave", by: b },
  ].map((e) => JSON.stringify({ ts, ...e }) + "\n").join("");
  let fd: number | undefined;
  try { fd = openSync(join(home, "isc-cotenancy-seed.json"), "wx"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; if (BREAK !== "reseed") return; }
  if (fd !== undefined) {
    try { writeSync(fd, JSON.stringify({ job: "cotenancy/fixture", events_sha256: createHash("sha256").update(text).digest("hex") })); }
    finally { closeSync(fd); }
  }
  const temp = join(home, `isc-seed-${randomUUID()}`);
  mkdirSync(temp); writeFileSync(join(temp, "events.jsonl"), text); writeFileSync(join(temp, "plan.md"), "");
  if (BREAK === "lock") {
    const lock = join(temp, ".lock"), old = new Date(Date.now() - 60_000);
    writeFileSync(lock, `${process.pid}\n`); utimesSync(lock, old, old);
  }
  mkdirSync(join(root, "cotenancy"), { recursive: true });
  try { renameSync(temp, join(root, "cotenancy", "fixture")); }
  catch (e) { rmSync(temp, { recursive: true, force: true }); if (BREAK !== "reseed") throw e; }
}
function stream<T>(inner: AsyncIterable<T>, st: State): AsyncIterable<T> {
  return { [Symbol.asyncIterator]() {
    const iterator = inner[Symbol.asyncIterator](), entry = { closed: false }; st.iters.push(entry);
    const settled = (r: IteratorResult<T>) => { if (r.done) entry.closed = true; return r; };
    const failed = (e: unknown): never => { entry.closed = true; throw e; };
    return { next: () => iterator.next().then(settled, failed), return: (v?: unknown) =>
      Promise.resolve(iterator.return ? iterator.return(v as never) : { done: true as const, value: undefined as never })
        .then((r) => { entry.closed = true; return r; }, failed) };
  } };
}
export default { id: "isc", async setup(ctx: any) {
  const reg = Reflect.get(globalThis, Symbol.for("acf.cotenancy.assert")) as Registry;
  if (!(reg instanceof Map)) throw new Error("test harness registry absent");
  const st: State = { id: randomUUID(), location: ctx.location.directory, graph: ctx.location, born: now(), openAtCleanup: -1,
    setupFailed: false, regs: new Set(), calls: [], iters: [], leaked: [] };
  const checks: [string, Check][] = [["singleton", () => !st.leaked.length],
    ["resources", Object.assign((stage: string) => judge(st, stage, reg), { isc: st })]];
  for (const [item, check] of checks) { if (!reg.has(item)) reg.set(item, new Map()); reg.get(item)!.set(st.id, check); }
  const home = process.env.ACF_COTENANCY_HOME!;
  if (!home) throw new Error("test-only home unset");
  const root = join(home, "isc-root"); ensureConfig(root); seed(home, root);
  const wrap = (kind: string, cb: (event: any) => any) => (event: any) => { st.calls.push({ kind, at: now() }); return cb(event); };
  const instrumented = { ...ctx,
    session: { ...ctx.session, hook: async (n: string, cb: any, options?: unknown) => {
      const r = await ctx.session.hook(n, wrap(`session:${n}`, cb), options); st.regs.add(`session:${n}`); return r; } },
    shell: { ...ctx.shell, hook: async (n: string, cb: any) => {
      const r = await ctx.shell.hook(n, wrap(`shell:${n}`, cb)); st.regs.add(`shell:${n}`); return r; } },
    skill: { ...ctx.skill, transform: async (cb: any) => {
      const wrapped = wrap("skill:transform", cb); st.skill = wrapped;
      const r = await ctx.skill.transform(wrapped); st.regs.add("skill:transform"); return r; } },
    event: { ...ctx.event, subscribe: (o?: unknown) => stream(ctx.event.subscribe(o), st) },
  };
  const before = keys();
  if (BREAK === "global") Reflect.set(globalThis, Symbol.for("isc.cotenancy.leak"), { activation: st.id });
  let cleanup: (() => Promise<void>) | void;
  try { cleanup = await realSetup(instrumented); }
  catch (e) { st.setupFailed = true; throw e; }
  finally { st.leaked.push(...leaks(before)); }
  if (BREAK === "forward") for (const p of peers(reg))
    if (p !== st && p.graph === st.graph && p.done !== undefined) p.skill?.({ add: () => {} });
  return async () => {
    const beforeCleanup = keys();
    try { if (cleanup && BREAK !== "noCleanup") await cleanup(); }
    finally { st.openAtCleanup = st.iters.filter((i) => !i.closed).length; st.done = now(); st.leaked.push(...leaks(beforeCleanup)); }
  };
} };
