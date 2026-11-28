/**
 * A job that could not be read is not a job that is empty, missing or invalid: nothing may be inferred from it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IscError } from "../../src/core/errors.js";
import { checkLiveJob } from "../../src/core/paths.js";
import { replayFile } from "../../src/core/replay.js";

const by = "Writer@demo:ses_w";
const ts = "2026-01-01T00:00:00.000+00:00";
const LOG = `${JSON.stringify({ seq: 1, kind: "job_open", ts, by })}\n${JSON.stringify({ seq: 2, kind: "join", ts, by, groups: ["main"], start_at: 1 })}\n`;
const POSIX_USER = process.platform !== "win32" && process.getuid?.() !== 0;

let root: string, dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "isc-live-job-"));
  dir = join(root, "demo", "j");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "events.jsonl"), LOG);
  await writeFile(join(dir, "plan.md"), "# plan\n");
});
afterEach(async () => {
  for (const f of ["events.jsonl", "plan.md"]) await chmod(join(dir, f), 0o600).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

describe("'not found' that does not show nothing is there", () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";
  test("a job folder that is a link leading nowhere is unknown, where a missing one does not exist", async () => {
    expect(await checkLiveJob(join(root, "demo", "gone"))).toMatchObject({ ok: false, reason: "job directory does not exist" });
    await symlink(join(root, "elsewhere"), join(root, "demo", "linked"), LINK);
    await expect(stat(join(root, "demo", "linked"))).rejects.toMatchObject({ code: "ENOENT" }); // calibration: it reads as "not found"
    const r = await checkLiveJob(join(root, "demo", "linked"));
    expect(r).toMatchObject({ ok: false, unknown: true });
    expect((r as { reason: string }).reason).toContain("is a link or junction that leads nowhere");
  });

  test("a log that is a link leading nowhere is an error to replay, where a missing log replays as empty", async () => {
    expect((await replayFile(join(dir, "absent.jsonl"))).events).toHaveLength(0);
    await symlink(join(root, "elsewhere"), join(dir, "linked"), LINK);
    const log = join(dir, "linked", "events.jsonl");
    await expect(readFile(log)).rejects.toMatchObject({ code: "ENOENT" }); // calibration: it reads as "not found"
    await expect(replayFile(log)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

describe("a log that is there but could not be read", () => {
  test("replays as an error, while a missing log still replays as empty", async () => {
    expect((await replayFile(join(dir, "missing.jsonl"))).events).toEqual([]);
    const err = await replayFile(dir).catch((e) => e); // a folder: reading it fails
    expect(err).toBeInstanceOf(IscError);
    expect((err as IscError).code).toBe("INTERNAL");
    expect((err as IscError).message).toContain(`could not read ${dir}`);
  });

  test("makes the job unknown, not invalid; a readable job is live", async () => {
    expect((await checkLiveJob(dir)).ok).toBe(true);
    const r = await checkLiveJob(dir, async () => { throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); });
    expect(r).toEqual({ ok: false, unknown: true, reason: "events.jsonl could not be read: EIO: i/o error, read" });
    expect(await checkLiveJob(join(root, "demo", "gone"))).toEqual({ ok: false, reason: "job directory does not exist" });
  });

  test.if(POSIX_USER)("an events.jsonl the user cannot read makes the job unknown", async () => {
    await chmod(join(dir, "events.jsonl"), 0o000);
    const r = await checkLiveJob(dir);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ unknown: true });
    expect((r as { reason: string }).reason).toMatch(/^events\.jsonl could not be read: /);
  });
});

describe("a plan is readable only if it can be opened for reading", () => {
  test.if(POSIX_USER)("a regular plan.md the user cannot open makes the job unknown; the same plan, readable, is live", async () => {
    await chmod(join(dir, "plan.md"), 0o000);
    expect((await stat(join(dir, "plan.md"))).isFile()).toBe(true); // calibration: the old check saw a regular file
    const r = await checkLiveJob(dir);
    expect(r).toMatchObject({ ok: false, unknown: true });
    expect((r as { reason: string }).reason).toMatch(/^plan\.md could not be opened for reading: /);
    await chmod(join(dir, "plan.md"), 0o600);
    expect((await checkLiveJob(dir)).ok).toBe(true);
  });

  test("a plan.md that is a folder is invalid, not unknown", async () => {
    await rm(join(dir, "plan.md"));
    await mkdir(join(dir, "plan.md"));
    expect(await checkLiveJob(dir)).toEqual({ ok: false, reason: "plan.md is not a regular file" });
  });
});
