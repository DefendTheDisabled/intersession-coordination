/**
 * OpenCode's own load, for the Open sessions page: the load OpenCode and its sessions create, which helps the user see
 * how many agents the machine can run at once. It is this
 * window's server process and every process it started, summed, as a share of the whole machine's CPU and as bytes
 * read and written per second. Anything the service did not start (a backup, a browser) is left out, which is the
 * point; so are the windows' own client processes, which the service does not start. Read in-process, never by a
 * spawned program: Windows through ntdll by bun:ffi, Linux from /proc. Other platforms get no sampler and no line.
 *
 * Limits: a process that ends between two samples loses its last interval; work inside the WSL virtual machine counts
 * only as its wsl.exe client; a process whose parent ended before the sample is out of reach (Windows keeps the dead
 * parent's ID, Linux hands the orphan to init) and is left out. Windows counts all of a process's I/O (files, pipes,
 * network, devices); Linux counts what reached the storage layer. The line says "I/O" on Windows and "disk" on Linux.
 */
import { readdirSync, readFileSync } from "node:fs"

/** A process's totals since it started; `start` (ms on its sampler's clock) is part of its identity, so a reused process ID is never matched. */
export type Usage = { start: number; cpuMs: number; read: number | null; write: number | null }
/** `at` is taken before the processes are read, on the same clock as their `start`: Windows' system time, Linux's time since boot. */
export type Snapshot = { at: number; procs: Map<string, Usage> }
/** `cpu` is the share of every core (1 = the whole machine); `read` and `write` are bytes per second, null when unreadable. */
export type Load = { cpu: number; read: number | null; write: number | null }
export type Sampler = { io: "I/O" | "disk"; sample(root: number): Snapshot; close(): void }

/**
 * The root and every descendant by parent link, keyed `pid@start`. A child counts only when it started no earlier than
 * its parent: a parent ID reused by a newer process adopts no older strangers.
 */
export function tree(links: Iterable<readonly [pid: number, ppid: number]>, root: number, usage: (pid: number) => Usage | null): Map<string, Usage> {
  const kids = new Map<number, number[]>()
  for (const [pid, ppid] of links) if (pid !== ppid) { const k = kids.get(ppid); if (k) k.push(pid); else kids.set(ppid, [pid]) }
  const out = new Map<string, Usage>(), top = usage(root)
  if (!top) return out
  const queue: [number, Usage][] = [[root, top]], seen = new Set([root])
  for (let i = 0; i < queue.length; i++) {
    const [pid, u] = queue[i]!
    out.set(`${pid}@${u.start}`, u)
    for (const child of kids.get(pid) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      const c = usage(child)
      if (c && c.start >= u.start) queue.push([child, c])
    }
  }
  return out
}

/** Load between two samples. A process new since `a` counts from its start; one in both counts its difference; one gone is lost. */
export function between(a: Snapshot, b: Snapshot, cores: number): Load | null {
  const dt = b.at - a.at
  if (!(dt > 0) || !Number.isFinite(dt) || !(cores > 0)) return null // also an unreadable clock (NaN)
  let cpu = 0, read: number | null = 0, write: number | null = 0
  for (const [key, now] of b.procs) {
    const was = a.procs.get(key) ?? (now.start >= a.at ? { start: now.start, cpuMs: 0, read: 0, write: 0 } : null)
    if (!was) continue // already running at `a` but not then reachable: its total is not this interval's
    cpu += Math.max(0, now.cpuMs - was.cpuMs)
    read = read === null || now.read === null || was.read === null ? null : read + Math.max(0, now.read - was.read)
    write = write === null || now.write === null || was.write === null ? null : write + Math.max(0, now.write - was.write)
  }
  return { cpu: cpu / (dt * cores), read: read === null ? null : read * 1000 / dt, write: write === null ? null : write * 1000 / dt }
}

const rate = (bytes: number) => {
  const [n, unit] = bytes >= 1024 ** 3 ? [bytes / 1024 ** 3, "GB"] : bytes >= 1024 ** 2 ? [bytes / 1024 ** 2, "MB"] : bytes >= 1024 ? [bytes / 1024, "KB"] : [bytes, "B"]
  return `${unit === "B" || n >= 10 ? Math.round(n) : n.toFixed(1)} ${unit}/s`
}
/** `OpenCode: CPU 23% of machine · I/O read 3.2 MB/s · write 120 KB/s`; the I/O part is left out when it could not be read. */
export function loadLine(l: Load, io: Sampler["io"]): string {
  const pct = l.cpu * 100, parts = [`OpenCode: CPU ${pct >= 10 ? Math.round(pct) : pct.toFixed(1)}% of machine`]
  if (l.read !== null && l.write !== null) parts.push(`${io} read ${rate(l.read)}`, `write ${rate(l.write)}`)
  return parts.join(" · ")
}

/** `/proc/<pid>/stat`: the name may hold spaces and parentheses, so fields count from its last `)`. Field 4 ppid, 14+15 utime+stime, 22 starttime (ticks). */
export function parseStat(text: string): { ppid: number; ticks: number; start: number } | null {
  const close = text.lastIndexOf(")")
  if (close < 0) return null
  const f = text.slice(close + 2).split(" "), ppid = Number(f[1]), ticks = Number(f[11]) + Number(f[12]), start = Number(f[19])
  return [ppid, ticks, start].every(Number.isSafeInteger) ? { ppid, ticks, start } : null
}
/** `/proc/<pid>/io`: bytes this process caused to be read from or sent to the storage layer. */
export function parseIo(text: string): { read: number; write: number } | null {
  const field = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+)\\s*$`, "m").exec(text)?.[1] ?? Number.NaN)
  const read = field("read_bytes"), write = field("write_bytes")
  return Number.isSafeInteger(read) && Number.isSafeInteger(write) ? { read, write } : null
}

/** /proc reports times in USER_HZ, 100 on Linux's common architectures (sysconf is not reachable without a native call). */
const USER_HZ = 100
/**
 * Process start times are ticks since boot. They are compared with the sample's time since boot (/proc/uptime), never with
 * the wall clock: in a virtual machine (WSL) boot time plus ticks can disagree with Date.now() by seconds.
 */
function linux(): Sampler | null {
  const read = (path: string) => { try { return readFileSync(path, "utf8") } catch { return null } }
  const uptime = () => Number(read("/proc/uptime")?.split(" ")[0]) * 1000
  if (!Number.isFinite(uptime())) return null
  return {
    io: "disk", close() {},
    sample(root) {
      const at = uptime(), stats = new Map<number, NonNullable<ReturnType<typeof parseStat>>>()
      if (!Number.isFinite(at)) return { at, procs: new Map() }
      let names: string[]
      try { names = readdirSync("/proc") } catch { return { at, procs: new Map() } }
      for (const name of names) {
        if (!/^\d+$/.test(name)) continue
        const s = read(`/proc/${name}/stat`), parsed = s === null ? null : parseStat(s)
        if (parsed) stats.set(Number(name), parsed)
      }
      return { at, procs: tree([...stats].map(([pid, s]) => [pid, s.ppid] as const), root, (pid) => {
        const s = stats.get(pid)
        if (!s) return null
        const io = read(`/proc/${pid}/io`), bytes = io === null ? null : parseIo(io)
        return { start: s.start * 1000 / USER_HZ, cpuMs: s.ticks * 1000 / USER_HZ, read: bytes?.read ?? null, write: bytes?.write ?? null }
      }) }
    },
  }
}

/** EPOCH_DIFF_MS turns FILETIME (100 ns since 1601) into Unix ms. */
const EPOCH_DIFF_MS = 11644473600000, SYSTEM_PROCESS_INFORMATION = 5, STATUS_INFO_LENGTH_MISMATCH = 0xc0000004
/**
 * One NtQuerySystemInformation(SystemProcessInformation) call lists every process with its parent, creation time, CPU times and
 * bytes read and written, at about half the cost of a Toolhelp snapshot plus a handle per process (measured).
 * 64-bit SYSTEM_PROCESS_INFORMATION offsets (phnt; winternl.h documents the ID at 0x50): next entry 0x00, CreateTime 0x20,
 * UserTime 0x28, KernelTime 0x30, UniqueProcessId 0x50, InheritedFromUniqueProcessId 0x58, ReadTransferCount 0xE8,
 * WriteTransferCount 0xF0. The layout is checked once against this process's own documented values before any line is shown.
 */
const AT = { create: 0x20, user: 0x28, kernel: 0x30, pid: 0x50, ppid: 0x58, read: 0xe8, write: 0xf0 } as const
async function windows(): Promise<Sampler | null> {
  if (process.arch !== "x64" && process.arch !== "arm64") return null
  const { dlopen, FFIType, ptr } = await import("bun:ffi")
  const nt = dlopen("ntdll.dll", { NtQuerySystemInformation: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 } })
  let buf = new Uint8Array(1 << 20), view = new DataView(buf.buffer)
  const len = new Uint32Array(1), pLen = ptr(len)
  const query = () => {
    for (;;) {
      const status = nt.symbols.NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, ptr(buf), buf.length, pLen) >>> 0
      if (status === 0) return true
      if (status !== STATUS_INFO_LENGTH_MISMATCH) return false
      buf = new Uint8Array(len[0]! + (1 << 16)); view = new DataView(buf.buffer)
    }
  }
  const ms = (o: number) => Number(view.getBigUint64(o, true) / 10000n), u64 = (o: number) => Number(view.getBigUint64(o, true))
  const read = () => {
    const links: [number, number][] = [], at = new Map<number, number>()
    for (let off = 0; ; ) {
      const pid = u64(off + AT.pid); links.push([pid, u64(off + AT.ppid)]); at.set(pid, off)
      const next = view.getUint32(off, true); if (!next) break; off += next
    }
    return { links, usage: (pid: number): Usage | null => {
      const o = at.get(pid)
      return o === undefined ? null : { start: ms(o + AT.create) - EPOCH_DIFF_MS, cpuMs: ms(o + AT.user) + ms(o + AT.kernel), read: u64(o + AT.read), write: u64(o + AT.write) }
    } }
  }
  // The layout check: this process's ID, parent and creation time must read as the documented kernel32 call and Node give them.
  // It covers those fields' offsets, not the CPU and I/O counts beside them (their offsets come from the same stable record).
  let owned = false
  try {
    const k = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: FFIType.u64 }, GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } })
    const times = new BigUint64Array(4)
    let own: number
    try { own = k.symbols.GetProcessTimes(k.symbols.GetCurrentProcess(), ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24)) } finally { k.close() }
    const me = query() ? read() : null, mine = me?.usage(process.pid)
    if (!own || !mine || mine.start !== Number(times[0]! / 10000n) - EPOCH_DIFF_MS || !me!.links.some(([pid, ppid]) => pid === process.pid && ppid === process.ppid)) return null
    owned = true
    return {
      io: "I/O", close: () => nt.close(),
      sample(root) {
        const at = Date.now()
        try {
          if (!query()) return { at, procs: new Map() }
          const { links, usage } = read()
          return { at, procs: tree(links, root, usage) }
        } catch { return { at, procs: new Map() } } // a failed sample is an empty one: the line clears, the timer goes on
      },
    }
  } finally { if (!owned) nt.close() }
}
/** The platform's sampler, or null where none exists or it cannot start. */
export async function openSampler(): Promise<Sampler | null> {
  try { return process.platform === "win32" ? await windows() : process.platform === "linux" ? linux() : null } catch { return null }
}
