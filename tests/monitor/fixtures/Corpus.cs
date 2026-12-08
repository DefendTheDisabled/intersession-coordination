using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class Corpus
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static object At(Dictionary<string, object> row, string key, object fallback = null)
    {
        object value;
        return row.TryGetValue(key, out value) ? value : fallback;
    }
    static void Require(bool yes, string why) { if (!yes) throw new Exception(why); }
    static List<MemorySampler.Row> Rows(IEnumerable items, string session, string path)
    {
        var rows = new List<MemorySampler.Row>();
        foreach (Dictionary<string, object> item in items)
        {
            var reason = At(item, "reason") as string;
            var command = At(item, "command") as string;
            var label = reason == "unreadable" ? MemorySampler.Unreadable :
                command == null && reason == null ? MemorySampler.None :
                  MemorySampler.ValidateLabels((string)At(item, "session", session), command, (string)At(item, "home", path));
            rows.Add(new MemorySampler.Row { Pid = Convert.ToUInt32(item["pid"]), Parent = Convert.ToUInt32(item["parent"]),
                Start = Int64.Parse((string)item["start"]), Bytes = Convert.ToInt64(item["bytes"]),
                Name = MemorySampler.SafeName((string)item["name"]), Labels = label });
        }
        return rows;
    }
    static int WslCases(Dictionary<string, object> data, string session, string path, long limit, long available)
    {
        Require(MemorySampler.ReportKeys == Convert.ToInt32(data["keys"]), "C# and holder agree on the lifetime frame budget");
        foreach (IEnumerable sequence in (IEnumerable)data["cases"])
        {
            var rise = new MemorySampler.WslRise();
            var seen = new HashSet<string>();
            var frames = new List<string>();
            long at = 1800000000000L;
            foreach (IEnumerable sample in sequence)
                frames.Add("[" + String.Join(",", MemorySampler.CrossingReports(Rows(sample, session, path),
                    rise, seen, MemorySampler.Digest(path), limit, available, at++)) + "]");
            Console.WriteLine("[" + String.Join(",", frames) + "]");
        }
        return 0;
    }
    static int Main(string[] args)
    {
        System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
        var data = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(args[0]));
        var path = (string)data["path"];
        var session = (string)data["session"];
        var limit = MemorySampler.Line(Convert.ToInt64(data["total"]), Convert.ToInt64(data["override"]));
        if (data.ContainsKey("cases")) return WslCases(data, session, path, limit, Convert.ToInt64(data["available"]));
        Require(limit == Convert.ToInt64(data["line"]), "memory line");
        Require(MemorySampler.Line(10240, 1) == 1048576, "explicit memory line");
        var knobs = new [] { "OPENCODE_SESSION_ID=", "OPENCODE_TOOL_CALL_ID=", "OPENCODE_SERVICE_FILE=" };
        var env = Encoding.Unicode.GetBytes(knobs[0] + session + "\0" + knobs[1] + "provider:foo\0OTHER=fixture_env_sentinel\0" + knobs[2] + path + "\0\0");
        var values = MemorySampler.ParseEnvironment(env, env.Length, knobs);
        Require(values.SequenceEqual(new [] { session, "provider:foo", path }), "environment extraction");
        Require(MemorySampler.ParseEnvironment(env, env.Length - 2, knobs) == null, "unterminated environment");
        Require(MemorySampler.ParseEnvironment(env, env.Length + 2, knobs) == null, "length exceeds environment buffer");
        Require(MemorySampler.ParseEnvironment(env, env.Length - 1, knobs) == null, "odd environment count");
        Require(MemorySampler.ParseEnvironment(new byte[262148], 262148, knobs) == null, "oversize environment");
        var badWidth = (byte[])env.Clone();
        badWidth[knobs[0].Length * 2] = 0x00;
        badWidth[knobs[0].Length * 2 + 1] = 0xd8; // unpaired UTF-16 lead, followed by ordinary text
        Require(MemorySampler.ParseEnvironment(badWidth, badWidth.Length, knobs) == null, "invalid encoding");
        Require(MemorySampler.Digest(path.Replace('\\','/')) == MemorySampler.Digest(path), "Windows separators");
        Require(MemorySampler.Digest("C:\\one\\..\\fixture") == null && MemorySampler.Digest("C:relative") == null, "Windows origin grammar");
        Require(MemorySampler.ValidateLabels(session, new string('a',256), path).Reason == null &&
                MemorySampler.ValidateLabels(session, new string('a',257), path).Reason == "unattributed", "command byte boundary");
        Require(MemorySampler.ValidateLabels(session, "provider:foo", path).Command.StartsWith("sha256:"), "redact provider display");
        Require(MemorySampler.SafeName("my img.exe") == "my img.exe" && MemorySampler.SafeName("invalid/name") == "(name withheld)", "display name");
        using (var own = Process.GetCurrentProcess())
        using (var snapshot = new MemorySampler.Snapshot())
        {
            var scratch = new byte[256 * 1024];
            var rows = snapshot.Read();
            Require(rows != null && MemorySampler.SelfCheck(rows, scratch) == null, "real own-process ABI check");
            var current = rows.Single(p => p.Pid == own.Id);
            Require(MemorySampler.ReadLabels(current, scratch).Session == session, "own process at exact sampled birth");
            current.Start--;
            Require(MemorySampler.ReadLabels(current, scratch).Reason == "unreadable", "same PID at wrong sampled birth");
            Require(MemorySampler.SelfCheck(rows, scratch) == "snapshot-layout", "self-check rejects wrong birth");
        }
        // Both the physical allocation and the declared buffer bounds are known. The bad declared
        // length is confusable but never needs to touch storage outside this test's own buffer.
        var memory = Marshal.AllocHGlobal(512);
        try
        {
            Marshal.Copy(new byte[512], 0, memory, 512);
            Marshal.WriteInt64(memory, 0x50, 3);
            Marshal.WriteInt64(memory, 0x20, 27);
            Marshal.WriteInt64(memory, 0xC8, 300);
            Require(MemorySampler.ParseSnapshot(memory, 208, 208).Single().Pid == 3, "one complete process record");
            Require(MemorySampler.ParseSnapshot(memory, 207, 208) == null, "declared capacity");
            Require(MemorySampler.ParseSnapshot(memory, 208, 207) == null, "truncated process record");
            Marshal.WriteInt32(memory, 0, 290);
            Require(MemorySampler.ParseSnapshot(memory, 208, 208) == null, "out of range next record");
            Marshal.WriteInt32(memory, 0, 0);
            Marshal.WriteInt16(memory, 0x38, 2);
            Marshal.WriteInt16(memory, 0x3A, 2);
            Marshal.WriteInt64(memory, 0x40, memory.ToInt64() + 208);
            Require(MemorySampler.ParseSnapshot(memory, 208, 208) == null, "out of range image in otherwise valid row");
            var random = new Random(41);
            for (int i = 0; i < 300; i++)
            {
                var corrupt = new byte[512];
                random.NextBytes(corrupt);
                // A randomly populated, invalid record chain must be refused without reading past this allocation.
                Marshal.Copy(corrupt, 0, memory, corrupt.Length);
                Marshal.WriteInt32(memory, 0, i % 2 == 0 ? Int32.MaxValue - i : -i);
                Require(MemorySampler.ParseSnapshot(memory, 512, 512) == null, "fuzzed invalid chain");
                Require(MemorySampler.ParseEnvironment(corrupt, i * 2 + 1, knobs) == null, "fuzzed invalid environment extent");
            }
        }
        finally { Marshal.FreeHGlobal(memory); }

        foreach (Dictionary<string, object> snap in (IEnumerable)data["snapshots"])
        {
            var rows = Rows((IEnumerable)snap["processes"], session, path);
            var runs = MemorySampler.Group(rows).OrderBy(r => r.Members[0].Pid).ToArray();
            Console.WriteLine(Json.Serialize(runs.Select(r => r.Members.Select(p => p.Pid).ToArray()).ToArray()));
            foreach (var run in runs)
                if (run.Bytes > limit) Console.WriteLine(MemorySampler.Report(run, limit, Convert.ToInt64(data["available"])));
            Console.WriteLine("END");
        }
        return 0;
    }
}
