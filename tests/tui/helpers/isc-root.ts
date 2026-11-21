/**
 * Generated ISC roots for the console's readers: jobs written as ISC records with synthetic identities, then read
 * through the console's own runner and this package's own ISC command line. No captured output is used, so every
 * test reads what the same ISC version prints.
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { archivePathOf } from "../../../src/core/paths.ts"
import type { Runner } from "../../../src/tui/core/isc.ts"
import { run, type RunConfig } from "../../../src/tui/core/run.ts"

export const CLI = join(import.meta.dir, "..", "..", "..", "src", "cli", "isc.ts")
export const LEAD = "Lead-Opus@demo:ses_xabcdefgh", BUILDER = "Builder-GPT@demo:ses_xijklmnop", REVIEWER = "Reviewer-GPT@demo:ses_xqrstuvwx"
export const T0 = Date.parse("2026-10-30T14:00:00.000-05:00")
/** ISC's timestamp form, local offset: minutes after T0. */
export const ts = (minutes = 0) => {
  const d = new Date(T0 + minutes * 60_000), off = -d.getTimezoneOffset(), pad = (n: number, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${off >= 0 ? "+" : "-"}${pad(off / 60)}:${pad(off % 60)}`
}
export type IscRecord = { kind: string; by: string } & { [k: string]: unknown }
export const encode = (events: IscRecord[]) => events.map((e, i) => JSON.stringify({ seq: i + 1, ts: ts(i), ...e }) + "\n").join("")
/** A job opened by LEAD with LEAD and BUILDER joined: the usual start. */
export const opened = (by = LEAD, others: string[] = [BUILDER]): IscRecord[] => [{ kind: "job_open", by }, ...[by, ...others].map((p) => ({ kind: "join", by: p, groups: ["main"], start_at: 1 }))]
export const message = (by: string, body: string, extra: object = {}): IscRecord => ({ kind: "message", by, group: "main", tag: "NOTE", body, ...extra })

function tarball(entries: { name: string; data: string }[]): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const data = Buffer.from(e.data), h = Buffer.alloc(512)
    h.write(e.name, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116)
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("15106244000\0", 136)
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263)
    h.write([...h].reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0") + "\0 ", 148)
    blocks.push(h, data, Buffer.alloc((512 - data.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

export type Root = {
  root: string
  /** A live job: its records and plan. */
  job(id: string, events: IscRecord[], plan?: string, planTime?: number): Promise<string>
  /** An archived job, as ISC writes one: `<project>/_archive/<id>.tar.gz` holding `<id>/events.jsonl` and `<id>/plan.md`. */
  archive(id: string, events: IscRecord[], plan?: string): Promise<void>
  config(): RunConfig
  runner(env?: { [k: string]: string | undefined }): Runner
  dispose(): Promise<void>
}
export async function iscRoot(): Promise<Root> {
  const root = await mkdtemp(join(tmpdir(), "isc-tui-")), dir = (id: string) => join(root, ...id.split("/"))
  const config = (): RunConfig => ({ bun: process.execPath, iscCli: CLI, iscRoot: root, iscConfigHome: join(root, ".config") })
  const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  return {
    root, config,
    async job(id, events, plan = "", planTime) {
      await mkdir(dir(id), { recursive: true })
      await writeFile(join(dir(id), "events.jsonl"), encode(events)); await writeFile(join(dir(id), "plan.md"), plan)
      if (planTime !== undefined) await utimes(join(dir(id), "plan.md"), planTime / 1000, planTime / 1000)
      return dir(id)
    },
    async archive(id, events, plan = "") {
      const [project, name] = id.split("/") as [string, string]
      await mkdir(join(root, project, "_archive"), { recursive: true })
      await writeFile(archivePathOf(dir(id)), tarball([{ name: `${name}/events.jsonl`, data: encode(events) }, { name: `${name}/plan.md`, data: plan }]))
    },
    runner: (env = {}) => (request, signal, onStdout) => run(request, config(), { signal, onStdout, env: { ...base, ...env } }),
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}
