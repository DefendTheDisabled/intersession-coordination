/** Use the actual handle and listing API except for the one named, observed EACCES case. */
import { mock } from "bun:test";
import * as promises from "node:fs/promises";

const fs = { ...promises };
const target = process.env.ISC_TEST_LIST_DENIED;
const closed = process.env.ISC_TEST_DIR_CLOSED;
const denial = () => Object.assign(new Error("EACCES: permission denied while listing fixture"), { code: "EACCES" });
mock.module("node:fs/promises", () => ({ ...fs,
  async opendir(...args: Parameters<typeof fs.opendir>) {
    const dir = await fs.opendir(...args);
    if (String(args[0]) !== target) return dir;
    return { read: async () => { throw denial(); }, close: async () => {
      await dir.close();
      if (closed) await fs.writeFile(closed, "closed");
    } };
  },
  async readdir(...args: Parameters<typeof fs.readdir>) {
    if (String(args[0]) === target) throw denial();
    return fs.readdir(...args);
  },
}));
