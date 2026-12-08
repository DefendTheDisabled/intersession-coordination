import { createHash } from "node:crypto";
import { fullPathProblem } from "../../core/service-location.js";
import { COMMAND_BYTES, MIB } from "./limits.js";

export const LABELS = ["OPENCODE_SESSION_ID", "OPENCODE_TOOL_CALL_ID", "OPENCODE_SERVICE_FILE"] as const;
type Bag = Record<string, unknown>;
export const object = (v: unknown): Bag | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Bag : undefined;
const only = (v: Bag, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));
export const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const match = (v: unknown, rule: RegExp): v is string =>
  typeof v === "string" && !/[\x00-\x1f\x7f]/.test(v) && rule.test(v);
const sessionID = (v: unknown): v is string => match(v, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
const literalCommand = (v: unknown): v is string => match(v, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const digestCommand = (v: unknown): v is string => match(v, /^sha256:[a-f0-9]{64}$/);
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
export const digestID = (v: unknown): v is string => match(v, /^[a-f0-9]{16}$/);
export const instanceID = (v: unknown): v is string =>
  match(v, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
const WITHHELD = "(name withheld)";
const nameIsSafe = (v: unknown): v is string => v === WITHHELD || match(v, /^[A-Za-z0-9_. -]{1,64}$/);
export const imageName = (value: string): string => {
  const short = value.slice(0, 64);
  // A path, free-text name or control sequence is not a display label. Keep the numeric facts.
  return match(value, /^[A-Za-z0-9_. -]+$/) ? short : WITHHELD;
};
const startID = (v: unknown): v is string => match(v, /^(0|[1-9][0-9]{0,18})$/);
const UNOWNED = ["unlabelled", "unreadable", "unattributed"] as const;
export type Unowned = typeof UNOWNED[number];
export type Source = "windows" | "linux" | "wsl";
export interface Owner { home: string; session: string; command: string }
export interface RunLabels extends Owner { rawCommand: string }
export interface ProcessFact { pid: number; start: string; name: string }
type Sample = { bytes: number; line: number; available: number; processes: ProcessFact[] } &
  ({ source: "windows" | "linux"; sampledAt?: never } | { source: "wsl"; sampledAt: number });
export type Crossing = Sample & ({ owner: Owner; reason?: never } | { owner?: never; reason: Unowned });
export interface Dispatch { home: string; crossing?: Crossing }

/** The spelling (including case) binds the label. Only Windows-origin separators are interchangeable. */
export function homeDigest(path: string, origin: "win32" | "linux"): string | undefined {
  if (/[\x00-\x1f\x7f]/.test(path) || fullPathProblem(path, origin)) return undefined;
  return hash(origin === "win32" ? path.replaceAll("/", "\\") : path).slice(0, 16);
}

export function labels(values: Partial<Record<typeof LABELS[number], string>>, origin: "win32" | "linux"): RunLabels | Unowned {
  const [session, command, path] = LABELS.map((key) => values[key]);
  if (session === undefined && command === undefined && path === undefined) return "unlabelled";
  const home = path === undefined ? undefined : homeDigest(path, origin);
  return home && sessionID(session) && command !== undefined && Buffer.byteLength(command) <= COMMAND_BYTES
    ? { home, session, rawCommand: command, command: literalCommand(command) ? command : `sha256:${hash(command)}` }
    : "unattributed";
}
export const displayCommand = (command: string): string => command.startsWith("sha256:") ? `#${command.slice(7, 19)}` : command;

export const lineBytes = (total: number, overrideMiB: number): number =>
  overrideMiB === 0 ? Math.floor(total * 0.45) : overrideMiB * MIB;

export function crossing(value: unknown, sampler?: "windows" | "linux"): Crossing | undefined {
  const v = object(value);
  if (!v || !only(v, ["source", "sampledAt", "bytes", "line", "available", "processes", "owner", "reason"]) ||
      (v.source !== "windows" && v.source !== "linux" && v.source !== "wsl") ||
      (sampler && (v.source === "linux" ? "linux" : "windows") !== sampler) ||
      !integer(v.line, 1) || !integer(v.bytes, v.line + 1) || !integer(v.available) ||
      !Array.isArray(v.processes) || v.processes.length < 1 || v.processes.length > 3 ||
      !v.processes.every((p: unknown) => {
        const f = object(p);
        return !!f && only(f, ["pid", "start", "name"]) && integer(f.pid, 1, 0xffff_ffff) &&
          startID(f.start) && nameIsSafe(f.name);
      })) return;
  if (v.source === "wsl" ? !integer(v.sampledAt, 1, 8_640_000_000_000_000) ||
      v.processes.length !== 1 || !/^vmmem(?:wsl)?$/i.test(v.processes[0].name) : v.sampledAt !== undefined) return;
  if (v.owner === undefined) {
    if (!UNOWNED.some((s) => s === v.reason) || v.processes.length !== 1) return;
  } else {
    const o = object(v.owner);
    if (!o || !only(o, ["home", "session", "command"]) || !digestID(o.home) || !sessionID(o.session) ||
        !(literalCommand(o.command) || digestCommand(o.command)) || v.reason !== undefined) return;
  }
  return v as unknown as Crossing;
}

export function dispatchRecord(value: unknown): Dispatch | undefined {
  const v = object(value);
  if (!v || !only(v, ["home", "crossing"]) || !digestID(v.home)) return;
  if (v.crossing === undefined) return { home: v.home };
  const c = crossing(v.crossing);
  return c && { home: v.home, crossing: c };
}

export function crossingKey(c: Crossing): string {
  const p = c.processes[0]!;
  if (c.owner) return c.source === "wsl" ? `wsl:${p.pid}:${p.start}:${c.owner.session}` : runKey(c.owner);
  return `process:${c.source === "wsl" ? "windows" : c.source}:${p.pid}:${p.start}`;
}
export const runKey = (l: Owner): string => `run:${l.home}:${l.session}:${l.command}`;

/** No byte sequence crosses a record boundary before the receiver has checked its length. */
export function json(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return undefined; }
}
