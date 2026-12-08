import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Do not inherit agent labels, provider credentials, proxy policy, BUN_OPTIONS or Node preload options. */
export function systemEnv(env = process.env): NodeJS.ProcessEnv {
  const system = /^(SystemRoot|WINDIR|SystemDrive|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => system.test(key)));
}
const failure = -1;
type Pipe = ChildProcessWithoutNullStreams["stdin"] | ChildProcessWithoutNullStreams["stdout"];
function unref(pipe: Pipe | null): void { (pipe as (Pipe & { unref?: () => void }) | null)?.unref?.(); }

export function child(bin: string, args: string[], options: {
  cwd?: string; env?: NodeJS.ProcessEnv; output?: boolean; input?: string | "sample";
} = {}) {
  const proc = spawn(bin, args, { cwd: options.cwd, env: options.env ?? systemEnv(),
    windowsHide: true, stdio: [options.input === undefined ? "ignore" : "pipe", options.output ? "pipe" : "ignore", "ignore"] });
  const exited = new Promise<number>((resolve) => {
    proc.once("exit", (code) => resolve(code ?? failure));
    proc.on("error", () => { if (proc.pid === undefined) resolve(failure); });
  });
  proc.stdin?.on("error", () => {});
  proc.stdout?.on("error", () => {});
  proc.unref();
  unref(proc.stdin);
  unref(proc.stdout);
  if (options.input !== undefined && options.input !== "sample") proc.stdin?.end(options.input);
  return {
    pid: proc.pid, exited, output: proc.stdout,
    close: () => { proc.stdout?.destroy(); proc.stdin?.destroy(); },
  };
}
