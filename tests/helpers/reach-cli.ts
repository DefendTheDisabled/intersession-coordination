/** Private-process memory module and schedule injection; never imports installed Interlink. */
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import * as store from "../../src/core/store.js";
import * as fs from "node:fs/promises";
import * as reach from "../../src/core/reach.js";
import { nowTs } from "../../src/core/model.js";
import { node, chain } from "./reach-fixtures.js";
const realLock = store.withJobLock, realRead = fs.readFile, realStat = fs.stat;
const script = JSON.parse(process.env.ISC_TEST_SCRIPT ?? "{}"), dir = process.env.ISC_TEST_JOB!;
let changed = false, reads = 0, injecting = false;
const print = (value: unknown) => console.error(`TRACE:${JSON.stringify(value)}`);
const fakePath = join(process.env.XDG_CONFIG_HOME!, "memory-reach.ts");
mock.module(fakePath, () => {
  print({ kind: "import" });
  return { contract: "isc-reach/1",
    async chain(session: string, options: unknown) {
      print({ kind: "chain", session, options });
      if (script.stall) return await new Promise(() => {});
      return script.chains?.[session] ?? chain(node(session));
    },
    async deliver(session: string, line: string, mode: string, prepared: (id: string) => void) {
      print({ kind: "deliver", session, line, mode }); prepared("msg_memory"); return { result: "delivered", messageId: "msg_memory", detail: "admitted" };
    },
    async register(session: string) {
      print({ kind: "register", session }); return { own: { registered: true }, root: { sessionId: script.refusedRoot ? "ses_root" : session, registered: false, reason: script.refusedRoot ? "fixture root refusal" : "caller is a root" } };
    },
  };
});
const realReach = { ...reach };
if (script.routeThrow) mock.module("../../src/core/reach.js", () => ({ ...realReach, routePointers: async () => { throw Error("injected route failure"); } }));
if (script.beforeLock) mock.module("../../src/core/store.js", () => ({ ...store,
  withJobLock: async (...args: Parameters<typeof realLock>) => {
    if (!changed) {
      changed = true;
      await realLock(dir, () => {}, (job) => job.append((seq) => ({ seq, kind: "join", ts: nowTs(), by: script.beforeLock.by, groups: script.beforeLock.groups, start_at: 1 })));
    }
    return realLock(...args);
  },
}));
if (script.watch) mock.module("node:fs/promises", () => ({ ...fs,
  readFile: async (...args: Parameters<typeof realRead>) => {
    const result = await realRead(...args);
    if (!injecting && String(args[0]) === join(dir, "events.jsonl") && ++reads === 2) {
      injecting = true;
      await realLock(dir, () => {}, (job) => job.append((seq) => ({ seq, kind: "message", ts: nowTs(), by: "B@demo:ses_b", tag: "NEED", group: "main", subject: "watch-gap", body: "watch-gap" })));
      injecting = false;
    }
    return result;
  },
  stat: async (...args: Parameters<typeof realStat>) => {
    if (!injecting && String(args[0]) === join(dir, "events.jsonl") && reads >= 3) {
      // End a bounded follow only after the append was re-read and rendered.
      print({ kind: "watch-ended", reads }); process.exit(0);
    }
    return realStat(...args);
  },
}));
await import("../../src/cli/isc.js");
