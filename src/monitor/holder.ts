import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { declaredRegistration, stateFolder } from "../core/service-location.js";
import { child, systemEnv } from "./child.js";
import { crossing, crossingKey, homeDigest, instanceID, integer, json, object, type Crossing, type Dispatch } from "./core/facts.js";
import { boundedFile } from "./core/input.js";
import { INTERVAL_MS, KEYS, RECORD_BYTES, WAITING } from "./core/limits.js";
import { frames, SAMPLER_STATUS } from "./frames.js";
import { discardOldHelpers, windowsHelper } from "./windows/build.js";

const scan = fileURLToPath(new URL("./linux/scan.ts", import.meta.url));
const alert = fileURLToPath(new URL("./alert.ts", import.meta.url));
export async function registeredInstance(file: string, pid = process.pid): Promise<string | undefined> {
  const bytes = await boundedFile(file, Buffer.allocUnsafe(RECORD_BYTES + 1)).catch(() => undefined);
  const reg = bytes && object(json(bytes));
  return reg?.pid === pid && instanceID(reg.id) ? reg.id : undefined;
}

export interface MonitorSettings { enabled: boolean; line: number; root: string }
const deps = { child, windowsHelper, discardOldHelpers, registeredInstance };
type Child = ReturnType<typeof child>;
interface Generation { failed: boolean; ready: boolean }
interface Sampler { proc?: Child; stop?: () => void }

/** One service, not one plugin location. Slots are owned by their occupants, not by the current generation. */
export class Monitor {
  private activations = 0;
  private generation?: Generation;
  private sampler?: Sampler;
  private dispatch?: object;
  private failed = false;
  private pending: Crossing[] = [];
  private readonly seen = new Set<string>();
  private readonly logged = new Set<string>();
  private overflow = false;
  private overflowPost = false;
  private readonly platform = process.platform;
  private readonly registration: string;
  private readonly cache: string;
  private readonly home: string | undefined;

  constructor(private settings: MonitorSettings, private log: (line: string) => void, private io = deps,
    env = process.env, platform = process.platform) {
    this.platform = platform;
    // The off path does not read registration, state or cache.
    this.registration = "";
    this.cache = "";
    if (settings.enabled) {
      try {
        this.registration = declaredRegistration(env);
        this.cache = join(stateFolder(env), "isc-memory-helper");
        this.home = homeDigest(this.registration, platform === "win32" ? "win32" : "linux");
      } catch { /* Report the absent home identity only if an activation tries to run. */ }
    }
  }

  private once(key: string, text = key): void {
    if (!this.logged.has(key)) { this.logged.add(key); this.log(`isc memory monitor: ${text}`); }
  }
  acquire(settings: MonitorSettings): () => void {
    if ((settings.enabled || this.settings.enabled) &&
        (settings.enabled !== this.settings.enabled || settings.line !== this.settings.line ||
         settings.root !== this.settings.root))
      this.once("settings", "settings changed; the running service keeps its start settings");
    if (++this.activations === 1 && this.settings.enabled && !this.failed) {
      if ((this.platform !== "win32" && this.platform !== "linux") ||
          (this.platform === "win32" && process.arch !== "x64")) this.once("platform", "unsupported platform");
      else if (!this.home) this.once("identity", "no default home location");
      else {
        this.generation = { failed: false, ready: false };
        if (this.sampler) this.once("settling", "waiting for the prior sampler or build to exit");
        queueMicrotask(() => this.startSampler());
      }
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (--this.activations === 0 && this.generation) this.retire();
    };
  }

  private retire(): void {
    this.generation = undefined;
    this.sampler?.stop?.();
    const dropped = this.pending.length + Number(this.overflowPost);
    this.pending = [];
    this.overflowPost = false;
    this.log(`isc memory monitor: stopped${dropped ? `; dropped ${dropped} pending records` : ""}`);
  }
  private current(g: Generation): boolean { return this.generation === g && !g.failed; }
  private samplerFailed(g: Generation, reason: string): void {
    if (!this.current(g)) return;
    this.once("sampler failure", reason);
    g.failed = this.failed = true;
    this.retire();
  }

  private startSampler(): void {
    const g = this.generation;
    if (!g || this.sampler) return;
    const mine = this.sampler = {} as Sampler;
    void this.runSampler(g, mine).finally(() => {
      if (this.sampler !== mine) return;
      this.sampler = undefined;
      // A stale occupant only frees its slot. The live generation decides what starts in it.
      queueMicrotask(() => this.startSampler());
    });
  }
  private async runSampler(g: Generation, mine: Sampler): Promise<void> {
    let helper: string | undefined;
    const win = this.platform === "win32";
    try {
      if (win) helper = await this.io.windowsHelper(this.cache);
      if (!this.current(g)) return;
      const flags = [String(this.settings.line), String(INTERVAL_MS)];
      const proc = mine.proc = this.io.child(helper ?? process.execPath, helper ? flags : ["--no-env-file", scan, ...flags], {
        input: "sample", output: true, ...(helper ? { env: { ...systemEnv(), ISC_MONITOR_HOME: this.home } } : {}),
      });
      const intake = frames((value) => {
        if (!this.current(g)) return true;
        const v = object(value);
        if (v?.status === "ready" && !g.ready && Object.keys(v).length === 2 && integer(v.line, 1)) {
          g.ready = true;
          this.log(`isc memory monitor: started; line ${v.line} bytes`);
          if (helper) void this.io.discardOldHelpers(helper).catch(() => {});
          return true;
        }
        if (typeof v?.status === "string" && Object.keys(v).length === 1 && SAMPLER_STATUS.has(v.status)) {
          this.once(`status ${v.status}`, `sampler status: ${v.status}`);
          return true;
        }
        const c = crossing(value, win ? "windows" : "linux");
        if (!c || !g.ready) return false;
        this.enqueue(g, c);
        return true;
      }, (text) => this.samplerFailed(g, `sampler retired: ${text}`));
      mine.stop = () => { intake.stop(); proc.close(); };
      proc.output?.on("data", intake.read);
      proc.output?.on("end", intake.end);
      proc.output?.on("error", () => this.samplerFailed(g, "sampler output pipe failed"));
      const code = await proc.exited;
      mine.stop();
      this.samplerFailed(g, `sampler exited (${code})`);
    } catch (e) {
      mine.stop?.();
      const reason = (e as Error).message;
      this.samplerFailed(g, win && !helper
        ? reason === "compiler absent" ? "system compiler unavailable" : "helper build or cache failed"
        : "sampler start failed");
      if (mine.proc) await mine.proc.exited;
    }
  }

  private enqueue(g: Generation, item: Crossing): void {
    if (!this.current(g)) return;
    const key = crossingKey(item);
    if (this.seen.has(key) || this.overflow) return;
    if (this.seen.size >= KEYS) { this.overflow = this.overflowPost = true; }
    else {
      this.seen.add(key);
      if (this.pending.length < WAITING) this.pending.push(item);
      else this.once("dispatch full", "alert backlog full; dropping new crossings");
    }
    this.startDispatch();
  }
  private startDispatch(): void {
    const g = this.generation;
    if (!g || this.dispatch) return;
    const item = this.pending.shift();
    if (!item && !this.overflowPost) return;
    if (!item) this.overflowPost = false;
    const mine = this.dispatch = {};
    void this.runDispatch(g, item).finally(() => {
      if (this.dispatch !== mine) return;
      this.dispatch = undefined;
      queueMicrotask(() => this.startDispatch());
    });
  }
  private async runDispatch(g: Generation, item?: Crossing): Promise<void> {
    try {
      const own = item?.owner && item.owner.home === this.home;
      const instance = own ? await this.io.registeredInstance(this.registration) : undefined;
      if (!this.current(g)) return;
      if (own && !instance)
        this.once("no registration", "own default registration not found; queue posts only");
      const record: Dispatch = { home: this.home!, crossing: item };
      const proc = this.io.child(process.execPath, ["--no-env-file", alert], {
        input: JSON.stringify(record), env: { ...systemEnv(), ISC_ROOT: this.settings.root,
          ...(instance ? { ISC_HOST_PID: String(process.pid), OPENCODE_SERVICE_FILE: this.registration,
            ISC_MONITOR_INSTANCE: instance } : {}) },
      });
      const watch = setTimeout(() => {
        if (this.current(g)) this.once("dispatch stalled", "alert process still running after five minutes");
      }, 300_000);
      watch.unref();
      const code = await proc.exited.finally(() => clearTimeout(watch));
      if (!this.current(g)) return;
      if (code < 0) this.once("dispatch start", "alert process could not start or exited unexpectedly");
      else if (code === 3) this.once("no registration", "own default registration not bound; queue posts only");
      else if (code !== 0 && code !== 4) this.once("dispatch failure", code === 2 ? "alert process refused input" : "alert process failed");
    } catch { if (this.current(g)) this.once("dispatch start", "alert process could not start"); }
  }
}

const slot = Symbol.for("intersession-coordination.memory-monitor.v1");
export function acquireMonitor(settings: MonitorSettings, log: (line: string) => void) {
  const globals = globalThis as typeof globalThis & { [slot]?: Monitor };
  const holder = globals[slot] ??= new Monitor(settings, log);
  return holder.acquire(settings);
}
