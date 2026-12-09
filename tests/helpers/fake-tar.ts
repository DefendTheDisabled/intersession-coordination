/**
 * A stand-in for tar that records the environment it was given and, for the operations its folder's `tar-fail.txt`
 * names (`-czf`, `-tzf`, `-xzOf`, `-xzf`, or `all`), fails with an error message that repeats the `ISC_CANARY` variable
 * it received and the literal text of `tar-canary.txt`, as a tar that prints stray bytes of its memory would. Every
 * other operation is passed to the real tar. Each run appends the environment to `tar-env.txt` and what it printed to
 * `tar-said.txt`.
 *
 * ISC finds tar at `%SystemRoot%\System32\tar.exe` on Windows and as `tar` on PATH elsewhere, so a child process run with
 * `env` below uses the stand-in. On Windows it is compiled with the .NET Framework's C# compiler; without that compiler
 * the stand-in cannot be made and `skip` says why.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface FakeTar {
  /** The folder holding the stand-in and its control and record files. */
  folder: string;
  /** Variables that make a child process use the stand-in. */
  env: Record<string, string>;
  /** The executable itself. */
  exe: string;
}

const SOURCE = String.raw`using System;
using System.Collections;
using System.Diagnostics;
using System.IO;
using System.Text;

class FakeTar {
  static string Quote(string s) {
    if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return s;
    var b = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in s) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { b.Append('\\', slashes * 2 + 1); b.Append('"'); slashes = 0; continue; }
      b.Append('\\', slashes); slashes = 0; b.Append(c);
    }
    b.Append('\\', slashes * 2); b.Append('"');
    return b.ToString();
  }
  static string Read(string dir, string name) { var p = Path.Combine(dir, name); return File.Exists(p) ? File.ReadAllText(p).Trim() : ""; }
  static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    var env = new StringBuilder("--- " + string.Join(" ", args) + "\n");
    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) env.Append(e.Key).Append('=').Append(e.Value).Append('\n');
    File.AppendAllText(Path.Combine(dir, "tar-env.txt"), env.ToString());
    string op = args.Length > 0 ? args[0] : "";
    bool fail = false;
    foreach (var f in Read(dir, "tar-fail.txt").Split(new[] { '\n', '\r', ' ' }, StringSplitOptions.RemoveEmptyEntries)) if (f == op || f == "all") fail = true;
    if (fail) {
      string said = "tar.exe: " + (Environment.GetEnvironmentVariable("ISC_CANARY") ?? "-") + ": " + Read(dir, "tar-canary.txt") +
        ": Couldn't visit directory: x\ntar.exe: Error exit delayed from previous errors.\n";
      File.AppendAllText(Path.Combine(dir, "tar-said.txt"), said);
      Console.Error.Write(said);
      return 1;
    }
    string real = Read(dir, "tar-real.txt");
    var psi = new ProcessStartInfo(real) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
    var parts = new string[args.Length];
    for (int i = 0; i < args.Length; i++) parts[i] = Quote(args[i]);
    psi.Arguments = string.Join(" ", parts);
    psi.EnvironmentVariables["SystemRoot"] = Path.GetDirectoryName(Path.GetDirectoryName(real));
    var p = Process.Start(psi);
    var copy = System.Threading.Tasks.Task.Run(() => { using (var o = Console.OpenStandardOutput()) p.StandardOutput.BaseStream.CopyTo(o); });
    string err = p.StandardError.ReadToEnd();
    copy.Wait();
    p.WaitForExit();
    Console.Error.Write(err);
    return p.ExitCode;
  }
}
`;

const SCRIPT = `#!/bin/sh
d=$(dirname "$0")
{ echo "--- $*"; env; } >> "$d/tar-env.txt"
if [ -f "$d/tar-fail.txt" ] && grep -qx -e "$1" -e all "$d/tar-fail.txt"; then
  said="tar: \${ISC_CANARY:--}: $(cat "$d/tar-canary.txt" 2>/dev/null): Couldn't visit directory: x"
  printf '%s\\n' "$said" >> "$d/tar-said.txt"
  printf '%s\\n' "$said" >&2
  exit 1
fi
exec "$(cat "$d/tar-real.txt")" "$@"
`;

const compile = (csc: string, out: string, source: string) => new Promise<string | null>((resolve) =>
  execFile(csc, ["/nologo", "/target:exe", `/out:${out}`, source], { windowsHide: true },
    (err, stdout) => resolve(err ? `csc failed: ${String(stdout).trim() || err.message}` : null)));

/** Makes the stand-in under `base`, or says why it cannot. */
export async function makeFakeTar(base: string, literal: string): Promise<FakeTar | { skip: string }> {
  if (process.platform === "win32") {
    const windir = process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows";
    const csc = join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    if (!existsSync(csc)) return { skip: `no C# compiler at ${csc} to build the stand-in tar` };
    const real = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    const sysroot = join(base, "sysroot"), folder = join(sysroot, "System32");
    await mkdir(folder, { recursive: true });
    const source = join(base, "faketar.cs");
    await writeFile(source, SOURCE);
    const failed = await compile(csc, join(folder, "tar.exe"), source);
    if (failed) return { skip: failed };
    await writeFile(join(folder, "tar-real.txt"), real);
    await writeFile(join(folder, "tar-canary.txt"), literal);
    return { folder, env: { SystemRoot: sysroot }, exe: join(folder, "tar.exe") };
  }
  const real = Bun.which("tar");
  if (!real) return { skip: "no tar on PATH to pass operations to" };
  const folder = join(base, "bin");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "tar"), SCRIPT);
  await chmod(join(folder, "tar"), 0o755);
  await writeFile(join(folder, "tar-real.txt"), real);
  await writeFile(join(folder, "tar-canary.txt"), literal);
  return { folder, env: { PATH: `${folder}:${process.env.PATH ?? ""}` }, exe: join(folder, "tar") };
}
