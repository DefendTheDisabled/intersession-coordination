/** TEST ONLY — CP-int-002 T-H8: witnesses immediately before/after ISC, not inference from provider text. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
const key = Symbol.for("isc.host.observation");
type State = { before: Map<string, string>; ids: WeakMap<object, number>; next: number };
const g = globalThis as typeof globalThis & { [key]?: State };
const state = g[key] ??= { before: new Map(), ids: new WeakMap(), next: 0 };
const out = process.env.ISC_HOST_OUT!;
function encode(v: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(v, (_k, value) => {
    if (typeof value === "function") {
      if (!state.ids.has(value)) state.ids.set(value, ++state.next);
      return { functionIdentity: state.ids.get(value) };
    }
    if (value && typeof value === "object") { if (seen.has(value)) return "[same reference]"; seen.add(value); }
    return value;
  });
}
function rows(sessionID: string) {
  const db = new Database(process.env.OPENCODE_DB!, { readonly: true });
  try { return {
    stored: db.query("SELECT id,type,seq,data FROM session_message WHERE session_id=? ORDER BY seq").all(sessionID),
    waiting: db.query("SELECT id,type,delivery,enqueued_seq,payload FROM session_inbox WHERE session_id=? ORDER BY enqueued_seq").all(sessionID),
  }; } finally { db.close(); }
}
export function observer(position: "before" | "after") {
  return { id: `isc-host-${position}`, async setup(ctx: any) {
    if (position === "before" && process.env.ISC_HOST_RESTART === "1") {
      const expected = ["project-a", "project-b"].map((name) => resolve(process.env.HOME!, name));
      const index = expected.findIndex((dir) => dir.toLowerCase() === resolve(ctx.location.directory).toLowerCase());
      if (index !== -1 && !existsSync(join(out, `c12-ready-${index}.json`))) {
        writeFileSync(join(out, `c12-ready-${index}.json`), JSON.stringify({ directory: ctx.location.directory, at: Date.now() }) + "\n", { flag: "wx" });
        const end = Date.now() + 15_000;
        while (![0, 1].every((i) => existsSync(join(out, `c12-ready-${i}.json`)))) {
          if (Date.now() > end) {
            appendFileSync(join(out, "observer-errors.jsonl"), JSON.stringify({ error: "C12 concurrent activation barrier timed out", directory: ctx.location.directory }) + "\n");
            throw new Error("C12 concurrent activation barrier timed out");
          }
          await Bun.sleep(10);
        }
        process.stderr.write(`ISC_HOST_C12_STDERR ${ctx.location.directory}\n`);
        appendFileSync(join(out, "c12-barrier.jsonl"), JSON.stringify({ directory: ctx.location.directory, released: Date.now(), bothReady: true }) + "\n");
      }
    }
    for (const kind of ["context", "compaction"]) await ctx.session.hook(kind, (event: any) => {
      try {
        const id = `${ctx.location.directory}:${event.sessionID}:${kind}`;
        const snapshot = encode({ messages: event.messages, tail: event.tail ?? null, system: event.system, tools: event.tools });
        if (position === "before") state.before.set(id, snapshot);
        else {
          const before = state.before.get(id);
          appendFileSync(join(out, "hooks.jsonl"), JSON.stringify({ at: Date.now(), sessionID: event.sessionID, kind,
            directory: ctx.location.directory, equal: before !== undefined && before === snapshot, before, after: snapshot,
            ...rows(event.sessionID) }) + "\n");
        }
      } catch (error) { appendFileSync(join(out, "observer-errors.jsonl"), JSON.stringify({ error: String(error) }) + "\n"); }
    });
    // Test tool posts via the actual installed CLI while the primary session is in its loop.
    if (position === "after") await ctx.tool.transform((editor: any) => editor.add({ name: "isc_host_step", options: { codemode: false },
      description: "Private ISC host-walk barrier; no real data.",
      input: { type: "object", properties: { job: { type: "string" }, peer: { type: "string" }, subject: { type: "string" } } },
      execute(input: any) {
        if (input.subject) {
          const env: NodeJS.ProcessEnv = { ...process.env, ISC_ROOT: process.env.ISC_HOST_ROOT! };
          delete env.ISC_SESSION;
          const result = Bun.spawnSync([process.execPath, "run", join(process.env.ISC_HOST_PACKET!, "src", "cli", "isc.ts"), "write",
            "--job", input.job, "--uuid", input.peer, "--tag", "STATUS", "--subject", input.subject, "synthetic peer body"], { env });
          if (result.exitCode) throw new Error(`fixture CLI failed: ${result.stderr.toString()}`);
          appendFileSync(join(out, "peer-posts.jsonl"), JSON.stringify({ input, stdout: result.stdout.toString() }) + "\n");
        }
        return { content: "ISC private barrier complete" };
      },
    }));
    appendFileSync(join(out, "activations.jsonl"), JSON.stringify({ position, directory: ctx.location.directory, at: Date.now(),
      packet: process.env.ISC_HOST_PACKET, config: JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME!, "opencode", "isc.jsonc"), "utf8")) }) + "\n");
  } };
}
