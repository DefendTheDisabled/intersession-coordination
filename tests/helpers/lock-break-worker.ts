/** CP-int-003 lock scenarios. Child-only module mock; real store and owned filesystem. */
import { mock } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";

const real = { ...fs };
const root = process.argv[2]!;
const scenario = process.argv[3]!;
assert.equal(JSON.parse(await real.readFile(join(root, "owner.json"), "utf8")).kind, "cp-int-003-unit");
const DEAD = "2147483647", GONE_CLAIMANT = "2147483646", ME = String(process.pid);
const actors = new AsyncLocalStorage<string>();
const errno = (code: string, message = code) => Object.assign(new Error(message), { code });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
type Hooks = {
  open?: (path: string, flags: string) => Promise<void>;
  opened?: (path: string, flags: string) => Promise<void>;
  openError?: (path: string, error: unknown) => void;
  read?: (path: string) => Promise<string | void>;
  stat?: (path: string) => Promise<void>;
  statted?: (path: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
  removed?: (path: string) => void;
};
let hooks: Hooks = {}, job = "", lock = "", log = "", oldNs = 0n;
let fault = "", keepClaim = false, closeSecondary = false, livenessError = "";
let active = new Set<string>(), maximum = 0, deadRemovals = 0, pendingRemovals = 0;
let liveRemovals: string[] = [], warnings: string[] = [], operations: string[] = [], claims: string[] = [];
let probes: number[] = [];
const unexpectedProbes: number[] = [];
const actor = () => actors.getStore() ?? "test";
const isClaim = (p: string) => p.startsWith(`${lock}.isc-tmp-break-`);
const exists = (p: string) => real.stat(p).then(() => true, () => false);
const claimName = (ns: bigint) => `${lock}.isc-tmp-break-${DEAD}-${ns / 1_000_000_000n}`;
const watchdog = setTimeout(() => { console.error(`scheduler timeout: ${scenario}`, operations); process.exit(1); }, 20_000);

mock.module("node:fs/promises", () => ({ ...real,
  async open(path: string, flags: string, ...rest: unknown[]) {
    await hooks.open?.(String(path), flags);
    let handle: fs.FileHandle;
    try { handle = await (real.open as Function)(path, flags, ...rest); }
    catch (err) { hooks.openError?.(String(path), err); throw err; }
    if (String(path) === lock && fault === "ordinary-write") return {
      writeFile: async () => { throw errno("EPERM", "primary:ordinary-pid-write"); },
      sync: () => handle.sync(), close: () => handle.close(),
    };
    if (isClaim(String(path)) && flags === "wx") {
      claims.push(String(path));
      operations.push(`claim-open:${actor()}:${basename(String(path))}`);
      const a = actor();
      const wrapped = {
        async writeFile(...args: unknown[]) {
          operations.push(`claim-write:${a}`);
          if (fault === "write") throw errno("ENOSPC", "primary:write");
          return (handle.writeFile as Function).apply(handle, args);
        },
        async sync() {
          operations.push(`claim-sync:${a}`);
          if (fault === "sync") throw errno("EIO", "primary:sync");
          return handle.sync();
        },
        async close() {
          operations.push(`claim-close:${a}`);
          await handle.close(); // no descriptor is leaked by the injected reported failure
          if (fault === "close" || closeSecondary) throw errno("EIO", fault === "close" ? "primary:close" : "secondary:close");
        },
      };
      await hooks.opened?.(String(path), flags);
      return wrapped;
    }
    await hooks.opened?.(String(path), flags);
    return handle;
  },
  async readFile(path: string, ...args: unknown[]) {
    const snapshot = await hooks.read?.(String(path));
    if (snapshot !== undefined) return snapshot;
    if (String(path) === lock && fault === "read" && claims.length > 0) throw errno("EIO", "primary:read");
    return (real.readFile as Function)(path, ...args);
  },
  async stat(path: string, ...args: unknown[]) {
    await hooks.stat?.(String(path));
    if (String(path) === lock) {
      assert.equal((args[0] as { bigint?: boolean })?.bigint, true, "lock identity must use bigint stat");
      if (fault === "stat" && claims.length > 0) throw errno("EACCES", "primary:stat");
    }
    const value = await (real.stat as Function)(path, ...args);
    await hooks.statted?.(String(path));
    return value;
  },
  async rm(path: string, options: unknown) {
    const p = String(path), removingLock = p === lock;
    if (removingLock) pendingRemovals++;
    try {
      await hooks.remove?.(p);
      if (isClaim(p)) {
        operations.push(`claim-remove:${actor()}`);
        if (keepClaim) throw errno("EPERM", "secondary:claim-delete");
      }
      if (removingLock) {
        const owner = await real.readFile(lock, "utf8").catch(() => "");
        if (owner.trim() === DEAD) {
          if (fault === "unlink") throw errno("EPERM", "primary:unlink");
          deadRemovals++;
        } else if (owner.trim() === ME && active.size > 0) {
          liveRemovals.push(`${actor()} removed lock while ${[...active].join(",")} active`);
        }
      }
      await (real.rm as Function)(path, options);
      hooks.removed?.(p);
    } finally { if (removingLock) pendingRemovals--; }
  },
}));
const originalKill = process.kill;
process.kill = ((pid: number) => {
  probes.push(pid);
  if (pid === Number(DEAD) && livenessError) throw errno(livenessError);
  if (pid === Number(DEAD) || pid === Number(GONE_CLAIMANT)) throw errno("ESRCH");
  if (pid !== process.pid) unexpectedProbes.push(pid); // the product catches probe exceptions; assert outside it too
  assert.equal(pid, process.pid, "test must never signal another real process");
  return true;
}) as typeof process.kill;
const { withJobLock } = await import("../../src/core/store.js");

async function fixture(name = "job", owner = DEAD, ns?: bigint) {
  job = join(root, name); lock = join(job, ".lock"); log = join(job, "events.jsonl");
  await real.mkdir(job);
  await real.writeFile(log, "");
  await real.writeFile(lock, `${owner}\n`);
  const old = new Date(Date.now() - 120_000);
  await real.utimes(lock, old, old);
  oldNs = (await real.stat(lock, { bigint: true })).mtimeNs;
  if (ns !== undefined) {
    await real.utimes(lock, Number(ns) / 1e9, Number(ns) / 1e9);
    oldNs = (await real.stat(lock, { bigint: true })).mtimeNs;
  }
  hooks = {}; fault = ""; keepClaim = closeSecondary = false; livenessError = "";
  active = new Set(); maximum = deadRemovals = pendingRemovals = 0;
  liveRemovals = []; warnings = []; operations = []; claims = []; probes = [];
}
type Outcome = { ok: true; value: string } | { ok: false; error: { code?: string; message: string; details?: Record<string, unknown> } };
function writer(name: string, body: () => Promise<void> = async () => {}): Promise<Outcome> {
  return actors.run(name, () => withJobLock(job, (m) => warnings.push(m), async () => {
    active.add(name); maximum = Math.max(maximum, active.size);
    try { await body(); return name; } finally { active.delete(name); }
  }).then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error })));
}
const failure = (r: Outcome) => { assert.equal(r.ok, false, "expected a failed acquisition"); return (r as Extract<Outcome, { ok: false }>).error; };
async function clean() {
  assert.equal(await exists(lock), false, "lock must be released");
  assert.deepEqual((await real.readdir(job)).filter((n) => n.startsWith(".lock.isc-tmp-break-")), [], "claim must be released");
  assert.equal(pendingRemovals, 0);
}
function observed(value: unknown) { console.log(JSON.stringify({ scenario, bun: Bun.version, observed: value })); }

try {
  if (scenario === "u1") {
    await fixture();
    const ready = deferred(), resume = deferred(), removed = deferred(), blocked = deferred(), enteredA = deferred(), enteredB = deferred();
    const finishA = deferred(), finishB = deferred();
    let paused = false, sawClaimContention = false;
    hooks.remove = async (p) => {
      if (p === lock && actor() === "A" && !paused) { paused = true; ready.resolve(); await resume.promise; }
    };
    hooks.removed = (p) => { if (p === lock && actor() === "A") removed.resolve(); };
    hooks.openError = (p, err) => {
      if (actor() === "B" && isClaim(p) && (err as NodeJS.ErrnoException).code === "EEXIST") { sawClaimContention = true; blocked.resolve(); }
    };
    // Keep this schedule on M6's chosen boundary. After claim contention B's next
    // stat waits for A's dead unlink. R-1 never takes this gate; U-13 tests sampling.
    hooks.stat = async (p) => { if (p === lock && actor() === "B" && sawClaimContention) await removed.promise; };
    const a = writer("A", async () => { enteredA.resolve(); await finishA.promise; });
    await ready.promise;
    assert.equal(pendingRemovals, 1, "first final-checked unlink must still be pending");
    const b = writer("B", async () => { enteredB.resolve(); await finishB.promise; });
    const second = await Promise.race([blocked.promise.then(() => "blocked"), enteredB.promise.then(() => "entered")]);
    resume.resolve();
    // In the old-algorithm control B stays inside its critical section while A resumes.
    if (second === "entered") {
      await enteredA.promise; finishB.resolve(); await b; finishA.resolve();
    } else {
      // After the sole dead unlink, ordinary exclusive-create may legitimately admit
      // either caller first. Do not turn that scheduling choice into a deadlock.
      await removed.promise;
      const first = await Promise.race([enteredA.promise.then(() => "A"), enteredB.promise.then(() => "B")]);
      if (first === "A") { finishA.resolve(); await a; finishB.resolve(); }
      else { finishB.resolve(); await b; finishA.resolve(); }
    }
    const outcomes = await Promise.all([a, b]);
    observed({ maximum, deadRemovals, pendingRemovals, liveRemovals, outcomes });
    assert(outcomes.every((r) => r.ok), "both callers must eventually acquire successfully");
    assert.equal(maximum, 1, "U-1 overlapping critical sections");
    assert.equal(deadRemovals, 1);
    assert.deepEqual(liveRemovals, [], "pending unlink must not remove an active replacement");
    await clean();
  } else if (scenario === "u1-three") {
    await fixture();
    const ready = deferred(), resume = deferred(), deletingClaim = deferred(), deleteClaim = deferred(), firstCleaned = deferred();
    const bRead = deferred(), cRead = deferred(), resumeB = deferred(), resumeC = deferred();
    const bCleaned = deferred(), cCleaned = deferred(), dEntered = deferred(), finishD = deferred();
    let firstRemove = false, firstClaim = false;
    hooks.statted = async (p) => {
      if (p !== lock || claims.length !== 1) return;
      if (actor() === "B") { bRead.resolve(); await resumeB.promise; }
      if (actor() === "C") { cRead.resolve(); await resumeC.promise; }
    };
    hooks.remove = async (p) => {
      if (p === lock && actor() === "A" && !firstRemove) { firstRemove = true; ready.resolve(); await resume.promise; }
      if (isClaim(p) && actor() === "A" && !firstClaim) { firstClaim = true; deletingClaim.resolve(); await deleteClaim.promise; }
    };
    hooks.removed = (p) => {
      if (!isClaim(p)) return;
      if (actor() === "A") firstCleaned.resolve();
      if (actor() === "B") bCleaned.resolve();
      if (actor() === "C") cCleaned.resolve();
    };
    const a = writer("A"); await ready.promise;
    const b = writer("B"); await bRead.promise;
    const c = writer("C"); await cRead.promise;
    resume.resolve(); await deletingClaim.promise;
    const d = writer("D", async () => { dEntered.resolve(); await finishD.promise; });
    await dEntered.promise;
    deleteClaim.resolve(); await firstCleaned.promise;
    resumeB.resolve(); await bCleaned.promise;
    resumeC.resolve(); await cCleaned.promise;
    assert.deepEqual(liveRemovals, []);
    finishD.resolve();
    const outcomes = await Promise.all([a, b, c, d]);
    observed({ maximum, deadRemovals, liveRemovals, outcomes });
    assert(outcomes.every((r) => r.ok)); assert.equal(maximum, 1); assert.equal(deadRemovals, 1);
    await clean();
  } else if (scenario === "u2") {
    await fixture();
    const read = deferred(), resume = deferred(), bEntered = deferred(), finishB = deferred();
    let paused = false;
    hooks.statted = async (p) => {
      if (p === lock && actor() === "A" && !paused) {
        paused = true; read.resolve(); await resume.promise;
      }
    };
    const a = writer("A"); await read.promise;
    const b = writer("B", async () => { bEntered.resolve(); await finishB.promise; });
    await bEntered.promise;
    const heldNs = (await real.stat(lock, { bigint: true })).mtimeNs;
    resume.resolve(); const ar = await a;
    const stillHeld = await real.stat(lock, { bigint: true }).catch(() => null);
    observed({ ar, liveRemovals, heldNs: String(heldNs), currentNs: String(stillHeld?.mtimeNs) });
    assert.equal(stillHeld?.mtimeNs, heldNs, "U-2 late claimant removed the held replacement");
    assert.equal(failure(ar).code, "LOCKED");
    assert.equal(failure(ar).details?.claim, undefined, "ordinary contention must not report an obsolete claim");
    assert.deepEqual(liveRemovals, []);
    finishB.resolve(); assert((await b).ok); await clean();
  } else if (scenario === "u3") {
    await fixture(); assert((await writer("A")).ok); assert.equal(deadRemovals, 1); await clean();
    assert.equal(operations.filter((s) => s.startsWith("claim-sync:")).length, 1);
  } else if (scenario.startsWith("u4-")) {
    await fixture();
    const kind = scenario.slice(3), claim = claimName(oldNs);
    const text = kind === "gone" ? `${GONE_CLAIMANT}\n` : kind === "live" || kind === "changed" ? `${ME}\n` : kind === "empty" ? "" : "not-a-pid\n";
    await real.writeFile(claim, text);
    const contended = deferred();
    hooks.openError = (p) => { if (p === claim) contended.resolve(); };
    const started = Date.now(), pending = writer("A");
    if (kind === "changed") {
      await contended.promise; await real.writeFile(lock, `${ME}\n`);
    }
    const err = failure(await pending);
    assert.equal(err.code, "LOCKED"); assert(Date.now() - started < 4000, "bounded claim contention");
    if (kind === "changed") assert.equal(err.details?.claim, undefined, "old claim diagnostic survived an identity change");
    else assert.deepEqual(err.details, { lock, owner: DEAD, claim, claimant: kind === "gone" ? GONE_CLAIMANT : kind === "live" ? ME : "unparseable", claimantGone: kind === "gone" });
    assert.equal(deadRemovals, 0); assert.equal(await real.readFile(claim, "utf8"), text);
    assert.equal(await real.readFile(lock, "utf8"), kind === "changed" ? `${ME}\n` : `${DEAD}\n`);
    if (kind !== "changed") { assert.match(err.message, /one recovery actor/); assert.match(err.message, /no ISC writer is working/); }
    observed({ details: err.details, probes, elapsedMs: Date.now() - started });
  } else if (scenario === "u5") {
    await fixture(); keepClaim = true;
    assert((await writer("seed")).ok); assert.equal(claims.length, 1);
    const litter = claims[0]!, before = await real.readFile(litter, "utf8"), firstNs = oldNs;
    keepClaim = false;
    await real.writeFile(lock, `${DEAD}\n`);
    const next = new Date(Number(firstNs / 1_000_000n) + 60_000);
    await real.utimes(lock, next, next);
    oldNs = (await real.stat(lock, { bigint: true })).mtimeNs;
    assert.notEqual(oldNs, firstNs);
    assert.notEqual(oldNs / 1_000_000_000n, firstNs / 1_000_000_000n, "U-5 generations must differ in whole seconds");
    const result = await writer("next");
    observed({ result, litter, claims });
    assert(result.ok, "U-5 prior algorithm-produced residue blocked a later same-PID dead lock");
    assert.equal(deadRemovals, 2); assert.equal(await exists(lock), false);
    assert.equal(await real.readFile(litter, "utf8"), before);
    assert.equal(await exists(claimName(oldNs)), false);
    assert.notEqual(claimName(oldNs), litter);
  } else if (scenario === "u6") {
    for (const mode of ["write", "sync", "close", "stat", "read", "unlink"]) for (const retained of [false, true]) {
      await fixture(`${mode}-${retained}`); fault = mode; keepClaim = retained;
      closeSecondary = mode === "write";
      const err = failure(await writer("A")), claim = claims[0]!;
      assert.equal(err.code, "INTERNAL"); assert.match(err.message, new RegExp(`primary:${mode}`));
      const closeAt = operations.findIndex((s) => s.startsWith("claim-close:"));
      const deleteAt = operations.findIndex((s) => s.startsWith("claim-remove:"));
      assert(closeAt >= 0 && deleteAt > closeAt, "claim deletion must be attempted after close, even on failure");
      assert.equal(await real.readFile(lock, "utf8"), `${DEAD}\n`, "failed holder must leave original dead lock");
      assert.equal(await exists(claim), retained);
      if (retained) {
        assert(warnings.some((m) => m.includes(claim) && m.includes("could not remove")));
        fault = ""; closeSecondary = false; keepClaim = false;
        const wedge = failure(await writer("next"));
        assert.equal(wedge.code, "LOCKED");
        assert.deepEqual(wedge.details, { lock, owner: DEAD, claim, claimant: mode === "write" ? "unparseable" : ME, claimantGone: false });
      }
      if (mode === "close" || mode === "write") assert(warnings.some((m) => m.includes(claim) && m.includes("could not close")));
      observed({ mode, retained, message: err.message, operations, warnings });
    }
    await fixture("inert-residue"); keepClaim = true;
    assert((await writer("A")).ok); const inert = claims[0]!;
    assert(await exists(inert)); assert.equal(await exists(lock), false);
    keepClaim = false; assert((await writer("B")).ok);
    assert(await exists(inert)); assert.equal(deadRemovals, 1);
  } else if (scenario === "u13-sampled-change") {
    await fixture();
    const aAtRemove = deferred(), remove = deferred(), aAtCleanup = deferred(), cleanup = deferred();
    const bAtRead = deferred(), read = deferred();
    let parked = false;
    hooks.remove = async (p) => {
      if (actor() === "A" && p === lock) { aAtRemove.resolve(); await remove.promise; }
      if (actor() === "A" && isClaim(p)) { aAtCleanup.resolve(); await cleanup.promise; }
    };
    hooks.read = async (p) => {
      if (actor() === "B" && p === lock && !parked) { parked = true; bAtRead.resolve(); await read.promise; }
    };
    const a = writer("A"); await aAtRemove.promise;
    const b = writer("B"); await bAtRead.promise; // same read boundary; R-8 already cached D's old stat
    remove.resolve(); await aAtCleanup.promise; assert.equal(await exists(lock), false);
    read.resolve(); const br = await b; cleanup.resolve(); const ar = await a;
    observed({ initialSampleChanged: true, contender: br, breaker: ar, maximum, deadRemovals, liveRemovals });
    assert(br.ok, "U-13 sample across a break returned spurious LOCKED instead of retrying");
    assert(ar.ok); assert.equal(maximum, 1); assert.equal(deadRemovals, 1); assert.deepEqual(liveRemovals, []); await clean();
  } else if (scenario === "u8-fresh") {
    await fixture(); await real.rm(lock);
    const entered = deferred(), finish = deferred(), contended = deferred();
    hooks.openError = (p) => { if (p === lock && actor() === "B") contended.resolve(); };
    const a = writer("A", async () => { entered.resolve(); await finish.promise; }); await entered.promise;
    const b = writer("B"); await contended.promise;
    assert.equal(maximum, 1); assert.equal(active.size, 1);
    finish.resolve(); const outcomes = await Promise.all([a, b]);
    assert(outcomes.every((r) => r.ok)); assert.equal(maximum, 1); assert.deepEqual(probes, []); assert.deepEqual(claims, []);
    await clean();
  } else if (scenario === "u8-live" || scenario === "u8-indeterminate") {
    await fixture("job", scenario === "u8-live" ? ME : DEAD);
    if (scenario === "u8-indeterminate") livenessError = "EPERM";
    const err = failure(await writer("A")); assert.equal(err.code, "LOCKED");
    assert.equal(deadRemovals, 0); assert.deepEqual(claims, []); assert(await exists(lock));
  } else if (scenario === "u9-permission" || scenario === "u9-stat-error") {
    await fixture(); await real.rm(lock);
    let attempts = 0;
    hooks.open = async (p) => { if (p === lock) { attempts++; throw errno("EPERM", `original:create-permission:${attempts}`); } };
    if (scenario === "u9-stat-error") hooks.stat = async (p) => { if (p === job) throw errno("EPERM", "secondary:directory-inspection"); };
    const err = failure(await writer("A")); assert.equal(err.code, "INTERNAL");
    assert(err.message.includes(`original:create-permission:${attempts}`)); assert.equal(err.details?.job, undefined);
    if (scenario === "u9-permission") assert(attempts > 1 && attempts <= 50, "persistent permission failure must use the contention budget");
    else assert.equal(attempts, 1, "indeterminate directory inspection is not retry permission");
    assert(await exists(job)); assert.equal(await exists(lock), false);
    observed({ attempts, error: err });
  } else if (scenario.startsWith("u12-")) {
    await fixture();
    const [, target, kind] = scenario.split("-");
    if (target === "write") {
      await real.rm(lock); fault = "ordinary-write";
      let attempts = 0; hooks.open = async (p) => { if (p === lock) attempts++; };
      const err = failure(await writer("A"));
      assert.equal(err.code, "INTERNAL"); assert.match(err.message, /primary:ordinary-pid-write/);
      assert.equal(attempts, 1, "post-create PID-write failure must not be retried as contention");
      assert(await exists(lock));
    } else {
      const persistent = kind === "persistent", code = persistent ? "EACCES" : kind!.toUpperCase();
      if (target === "lock") await real.rm(lock);
      let attempts = 0;
      hooks.open = async (p, flags) => {
        if (flags !== "wx" || !(target === "lock" ? p === lock : isClaim(p))) return;
        if (++attempts === 1 || persistent) throw errno(code, `transient:${target}:${code}:${attempts}`);
      };
      const result = await writer("A"); observed({ target, code, attempts, result });
      if (persistent) {
        assert(attempts > 1 && attempts <= 50);
        const err = failure(result); assert.equal(err.code, "INTERNAL");
        assert(err.message.includes(`transient:${target}:${code}:${attempts}`)); assert.equal(err.details?.claim, undefined);
        assert.equal(deadRemovals, 0); assert.deepEqual(claims, []);
      } else {
        assert(result.ok, `U-12 one-shot ${target} ${code} did not retry`);
        assert(attempts > 1 && attempts <= 50);
        assert.equal(deadRemovals, target === "claim" ? 1 : 0); await clean();
      }
    }
  } else throw new Error(`unknown scenario: ${scenario}`);
  assert.deepEqual(unexpectedProbes, [], "unexpected liveness probe must fail outside the product's catch-all");
  console.log(JSON.stringify({ passed: true, scenario, bun: Bun.version }));
} finally {
  clearTimeout(watchdog);
  process.kill = originalKill;
}
