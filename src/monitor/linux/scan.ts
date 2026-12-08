import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { crossingKey, imageName, integer, LABELS, labels, lineBytes, type RunLabels, type Unowned } from "../core/facts.js";
import { crossings, group, type ProcessSample } from "../core/group.js";
import { boundedFile } from "../core/input.js";
import { ENV_BYTES, INTERVAL_MS, KEYS, MAX_LINE_MIB } from "../core/limits.js";

/** `/proc/<pid>/stat`: `comm` can contain spaces, parentheses or newlines. Only the final ')' delimits it. */
export function statIdentity(text: string, pid: number): { parent: number; start: string; comm: string } | undefined {
  const prefix = `${pid} (`;
  const close = text.lastIndexOf(")");
  if (!text.startsWith(prefix) || close < prefix.length || text[close + 1] !== " ") return;
  const tail = text.slice(close + 2).trim().split(/ +/);
  if (!/^[0-9]+$/.test(tail[1] ?? "") || !/^(0|[1-9][0-9]{0,18})$/.test(tail[19] ?? "")) return;
  const parent = Number(tail[1]);
  if (integer(parent, 0, 0xffff_ffff)) return { parent, start: tail[19]!, comm: text.slice(prefix.length, close) };
}
const keys = LABELS.map((k) => Buffer.from(`${k}=`));
/** Only decode the three keys. The reused source buffer is cleared by the reader even on failure. */
export function envLabels(bytes: Buffer): RunLabels | Unowned {
  const values: Partial<Record<typeof LABELS[number], string>> = {};
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let i = 0; i < bytes.length;) {
    const end = bytes.indexOf(0, i);
    if (end < 0) return "unreadable";
    for (const [index, key] of keys.entries()) {
      if (end < i + key.length || !bytes.subarray(i, i + key.length).equals(key)) continue;
      const name = LABELS[index]!;
      if (values[name] !== undefined) return "unattributed";
      try { values[name] = utf8.decode(bytes.subarray(i + key.length, end)); }
      catch { return "unattributed"; }
    }
    i = end + 1;
  }
  return labels(values, "linux");
}

const kib = (text: string, key: string): number | undefined => {
  const m = new RegExp(`^${key}:[\\t ]*([0-9]+) kB[\\t ]*$`, "m").exec(text);
  const bytes = m ? Number(m[1]) * 1024 : undefined;
  return integer(bytes) ? bytes : undefined;
};
const readText = async (file: string, limit = 8192) =>
  (await boundedFile(file, Buffer.allocUnsafe(limit + 1)))?.toString("utf8");

export function procScanner(proc: string) {
  // Spend at most the cap, even for a source that has not reached EOF.
  const labelBuffer = Buffer.alloc(ENV_BYTES);
  let previous = new Map<string, RunLabels | Unowned>();
  return async (): Promise<{ total: number; available: number; rows: ProcessSample[] }> => {
    const mem = await readText(join(proc, "meminfo"));
    const total = mem && kib(mem, "MemTotal"), available = mem && kib(mem, "MemAvailable");
    if (!integer(total, 1) || !integer(available)) throw new Error("memory");
    const next = new Map<string, RunLabels | Unowned>(), rows: ProcessSample[] = [];
    for (const entry of await readdir(proc)) {
      if (!/^[1-9][0-9]*$/.test(entry)) continue;
      const pid = Number(entry);
      if (!integer(pid, 1, 0xffff_ffff)) continue;
      const read = (file: string, limit?: number) => readText(join(proc, entry, file), limit);
      try {
        const identity = statIdentity(await read("stat") ?? "", pid);
        if (!identity) continue;
        const key = `${pid}:${identity.start}`;
        let label = previous.get(key);
        if (label === undefined) {
          try {
            const env = await boundedFile(join(proc, entry, "environ"), labelBuffer);
            label = env === undefined ? "unreadable" : envLabels(env);
          } catch { label = "unreadable"; }
          finally { labelBuffer.fill(0); }
        }
        const status = await read("status", 16384);
        const again = statIdentity(await read("stat") ?? "", pid);
        if (!status || again?.start !== identity.start) continue;
        const rss = kib(status, "RssAnon"), swap = kib(status, "VmSwap");
        // Kernel threads may have neither field. No guessed value for a present but malformed field.
        if ((rss === undefined && status.includes("\nRssAnon:")) ||
            (swap === undefined && status.includes("\nVmSwap:"))) continue;
        next.set(key, label);
        rows.push({ pid, parent: again.parent, start: again.start, name: imageName(again.comm), bytes: (rss ?? 0) + (swap ?? 0), labels: label });
      } catch { /* A proc entry may disappear or be inaccessible during the walk. */ }
    }
    previous = next;
    return { total, available, rows };
  };
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const line = Number(args[0]), interval = Number(args[1] ?? INTERVAL_MS);
  if (args.length !== 2 || !integer(line, 0, MAX_LINE_MIB) || !integer(interval, 1, 60_000)) {
    process.exitCode = 2;
    return;
  }
  // Asynchronous procfs reads must not block the input EOF handler.
  process.stdin.once("end", () => process.exit(0));
  process.stdin.once("error", () => process.exit(0));
  process.stdin.resume();
  const scan = procScanner("/proc");
  const seen = new Set<string>();
  let ready = false, warned = false;
  for (;;) {
    try {
      const { rows, total, available } = await scan();
      const limit = lineBytes(total, line);
      const entries = crossings(group(rows), "linux", limit, available);
      if (!ready) { console.log(JSON.stringify({ status: "ready", line: limit })); ready = true; }
      for (const entry of entries) {
        const key = crossingKey(entry);
        if (seen.has(key) || seen.size > KEYS) continue;
        seen.add(key); // the 1,001st distinct crossing tells the holder its set is full
        console.log(JSON.stringify(entry));
      }
    } catch {
      if (!warned) {
        warned = true;
        console.log('{"status":"snapshot"}');
      }
    }
    await delay(interval);
  }
}

if (import.meta.main) await run().catch(() => { process.exitCode = 2; });
