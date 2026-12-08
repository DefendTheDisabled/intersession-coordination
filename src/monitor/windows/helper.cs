// The opted-in, read-only Windows sampler. This file is built as a separate x64 process.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class MemorySampler
{
    const int EnvCap = 256 * 1024, CommandCap = 256, SnapshotCap = 16 * 1024 * 1024, Header = 0xD0;
    internal const int ReportKeys = 1000;
    const long MiB = 1024 * 1024, MaxNumber = 9007199254740991L;
    const long UnixEpochTicks = 621355968000000000L;
    const uint ReadRights = 0x1000 | 0x0010; // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ
    static readonly string[] Keys = { "OPENCODE_SESSION_ID=", "OPENCODE_TOOL_CALL_ID=", "OPENCODE_SERVICE_FILE=" };
    static readonly Regex SessionId = new Regex(@"\Ases_[0-9a-f]{12}[0-9A-Za-z]{14}\z");
    static readonly Regex CommandId = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z");
    static readonly Regex Name = new Regex(@"\A[A-Za-z0-9_. -]+\z");
    static readonly Encoding StrictUnicode = new UnicodeEncoding(false, false, true);

    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int used);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, byte[] buffer, int size, IntPtr used);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr used);
    [DllImport("kernel32.dll")] static extern bool IsWow64Process2(IntPtr process, out ushort machine, out ushort nativeMachine);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long start, out long exit, out long kernel, out long user);
    [DllImport("psapi.dll")] static extern bool GetProcessMemoryInfo(IntPtr process, ref Counters counters, uint size);
    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry process);

    [StructLayout(LayoutKind.Sequential)]
    struct Counters
    {
        public uint Size, Faults;
        public UIntPtr PeakWorking, Working, PeakPaged, Paged, PeakNonPaged, NonPaged, Pagefile, PeakPagefile, Private;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MemoryStatus
    {
        public uint Size, Load;
        public ulong Total, Available, TotalPagefile, AvailablePagefile, TotalVirtual, AvailableVirtual, Extended;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint Size, Usage, Pid;
        public UIntPtr Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    }

    internal sealed class Labels
    {
        public string Home, Session, Command, RawCommand, Reason;
        public string Key { get { return "run:" + Home + ":" + Session + ":" + Command; } }
        public string GroupKey { get { return "run:" + Home + ":" + Session + ":" + RawCommand; } }
    }
    internal static readonly Labels None = new Labels { Reason = "unlabelled" };
    internal static readonly Labels Unreadable = new Labels { Reason = "unreadable" };
    internal static readonly Labels Unattributed = new Labels { Reason = "unattributed" };
    internal sealed class Row
    {
        public uint Pid, Parent;
        public long Start, Bytes;
        public string Name;
        public Labels Labels;
        public string Key { get { return "process:" + Pid + ":" + Start; } }
    }
    internal sealed class Run
    {
        public Labels Labels;
        public readonly List<Row> Members = new List<Row>();
        public long Bytes { get { return Members.Sum(p => p.Bytes); } }
    }
    internal static string SafeName(string name)
    {
        return Name.IsMatch(name) ? name.Substring(0, Math.Min(64, name.Length)) : "(name withheld)";
    }

    static string Hash(string value)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(value))).Replace("-", "").ToLowerInvariant();
    }
    internal static string Digest(string path)
    {
        if (path == null || Regex.IsMatch(path, @"[\x00-\x1f\x7f]") ||
            Regex.IsMatch(path, @"\A[\\/]{2}[?.](?:[\\/]|\z)") ||
            !Regex.IsMatch(path, @"\A(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)") ||
            path.Split('\\', '/').Any(p => p == "." || p == "..")) return null;
        return Hash(path.Replace('/', '\\')).Substring(0, 16);
    }
    internal static Labels ValidateLabels(string session, string command, string path)
    {
        if (session == null && command == null && path == null) return None;
        var home = Digest(path);
        if (home == null || session == null || !SessionId.IsMatch(session) || command == null ||
            Encoding.UTF8.GetByteCount(command) > CommandCap) return Unattributed;
        return new Labels { Home = home, Session = session, RawCommand = command,
            Command = CommandId.IsMatch(command) ? command : "sha256:" + Hash(command) };
    }

    // Only decode values for the exact wanted keys. An empty entry ends the double-NUL-terminated block.
    internal static string[] ParseEnvironment(byte[] buffer, int count, string[] keys)
    {
        if (count < 4 || count > buffer.Length || count > EnvCap || (count & 1) != 0) return null;
        var values = new string[keys.Length];
        for (int i = 0; i < count;)
        {
            int end = i;
            while (end < count && (buffer[end] != 0 || buffer[end + 1] != 0)) end += 2;
            if (end == count) return null;
            if (end == i) return values;
            for (int k = 0; k < keys.Length; k++)
            {
                var key = keys[k];
                if (end - i < key.Length * 2) continue;
                int j = 0;
                for (; j < key.Length; j++)
                    if (buffer[i + j * 2 + 1] != 0 || char.ToUpperInvariant((char)buffer[i + j * 2]) != key[j]) break;
                if (j != key.Length) continue;
                if (values[k] != null) return null;
                int first = i + key.Length * 2;
                try { values[k] = StrictUnicode.GetString(buffer, first, end - first); }
                catch (DecoderFallbackException) { return null; }
            }
            i = end + 2;
        }
        return null;
    }

    static bool NativeX64(IntPtr handle)
    {
        ushort machine, native;
        return IsWow64Process2(handle, out machine, out native) && machine == 0 && native == 0x8664;
    }
    static bool Born(IntPtr handle, long candidate)
    {
        long start, exit, kernel, user;
        return GetProcessTimes(handle, out start, out exit, out kernel, out user) && start == candidate;
    }
    // No target pointer is dereferenced. Every address comes back to the checked OS read on the same read-only handle.
    static bool Read(IntPtr handle, long address, byte[] buffer, int size)
    {
        if (address <= 0 || address > long.MaxValue - size || size <= 0 || size > buffer.Length) return false;
        IntPtr used;
        return ReadProcessMemory(handle, new IntPtr(address), buffer, new IntPtr(size), out used) && used.ToInt64() == size;
    }
    static string[] ReadEnvironment(IntPtr handle, byte[] buffer, string[] keys)
    {
        var pbi = new byte[48];
        if (NtQueryInformationProcess(handle, 0, pbi, pbi.Length, IntPtr.Zero) != 0) return null;
        long peb = BitConverter.ToInt64(pbi, 8);
        if (peb <= 0 || peb > long.MaxValue - 0x20 || !Read(handle, peb + 0x20, buffer, 8)) return null;
        if (!Read(handle, BitConverter.ToInt64(buffer, 0), buffer, 0x3f8)) return null;
        long address = BitConverter.ToInt64(buffer, 0x80), count = BitConverter.ToInt64(buffer, 0x3f0);
        if (count < 4 || count > EnvCap) return null;
        try { return Read(handle, address, buffer, (int)count) ? ParseEnvironment(buffer, (int)count, keys) : null; }
        finally { Array.Clear(buffer, 0, (int)count); }
    }

    // Offsets are for the x64 SystemProcessInformation ABI, checked against documented APIs on our own process.
    internal static List<Row> ParseSnapshot(IntPtr buffer, int capacity, int used)
    {
        if (buffer == IntPtr.Zero || used < Header || used > capacity || used > SnapshotCap) return null;
        var rows = new List<Row>();
        var pids = new HashSet<uint>();
        long first = buffer.ToInt64();
        for (int offset = 0; ;)
        {
            IntPtr entry = IntPtr.Add(buffer, offset);
            int next = Marshal.ReadInt32(entry);
            if (next != 0 && (next < Header || next > used - offset - Header)) return null;
            long pid = Marshal.ReadInt64(entry, 0x50), parent = Marshal.ReadInt64(entry, 0x58);
            long start = Marshal.ReadInt64(entry, 0x20), bytes = Marshal.ReadInt64(entry, 0xC8);
            int length = (ushort)Marshal.ReadInt16(entry, 0x38), max = (ushort)Marshal.ReadInt16(entry, 0x3A);
            long name = Marshal.ReadInt64(entry, 0x40);
            if (length > max || (length & 1) != 0 ||
                (length != 0 && (name < first || name - first > used - length))) return null;
            if (pid < 0 || pid > uint.MaxValue || parent < 0 || parent > uint.MaxValue || start < 0 || bytes < 0 || bytes > MaxNumber)
                return null;
            if (pid != 0)
            {
                if (!pids.Add((uint)pid)) return null;
                rows.Add(new Row { Pid = (uint)pid, Parent = (uint)parent, Start = start, Bytes = bytes,
                    Name = length == 0 ? "(name withheld)" : SafeName(Marshal.PtrToStringUni(new IntPtr(name), length / 2)) });
            }
            if (next == 0) return rows;
            offset += next;
        }
    }
    internal sealed class Snapshot : IDisposable
    {
        int size = 1 << 19;
        IntPtr data = Marshal.AllocHGlobal(1 << 19);
        public List<Row> Read()
        {
            int used, status;
            while ((status = NtQuerySystemInformation(5, data, size, out used)) == unchecked((int)0xC0000004))
            {
                long need = Math.Max(size * 2L, (long)used + 65536L);
                if (need > SnapshotCap) return null;
                data = Marshal.ReAllocHGlobal(data, new IntPtr(need));
                size = (int)need;
            }
            return status == 0 ? ParseSnapshot(data, size, used) : null;
        }
        public void Dispose() { Marshal.FreeHGlobal(data); }
    }

    internal static string SelfCheck(List<Row> rows, byte[] buffer)
    {
        IntPtr self = GetCurrentProcess();
        if (!NativeX64(self)) return "platform";
        var row = rows.FirstOrDefault(r => r.Pid == GetCurrentProcessId());
        if (row == null || !Born(self, row.Start)) return "snapshot-layout";
        var mem = new Counters { Size = (uint)Marshal.SizeOf(typeof(Counters)) };
        if (!GetProcessMemoryInfo(self, ref mem, mem.Size)) return "memory";
        long privateBytes = (long)mem.Private.ToUInt64();
        if (Math.Abs(privateBytes - row.Bytes) > Math.Max(4 * MiB, privateBytes / 4)) return "snapshot-layout";
        var toolhelp = CreateToolhelp32Snapshot(2, 0);
        if (toolhelp == new IntPtr(-1)) return "snapshot-layout";
        try
        {
            var p = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            bool found = false;
            for (bool more = Process32FirstW(toolhelp, ref p); more; more = Process32NextW(toolhelp, ref p))
            {
                if (p.Pid != row.Pid) continue;
                found = p.Parent == row.Parent && SafeName(p.Name) == row.Name;
                break;
            }
            if (!found) return "snapshot-layout";
        }
        finally { CloseHandle(toolhelp); }
        string expected = Environment.GetEnvironmentVariable("SystemRoot");
        var read = ReadEnvironment(self, buffer, new[] { "SYSTEMROOT=" });
        return !String.IsNullOrEmpty(expected) && read != null && read[0] == expected ? null : "environment-layout";
    }

    internal static Labels ReadLabels(Row p, byte[] buffer)
    {
        var h = OpenProcess(ReadRights, false, p.Pid);
        if (h == IntPtr.Zero) return Unreadable;
        try
        {
            if (!NativeX64(h) || !Born(h, p.Start)) return Unreadable;
            var values = ReadEnvironment(h, buffer, Keys);
            return values == null ? Unreadable : ValidateLabels(values[0], values[1], values[2]);
        }
        finally { CloseHandle(h); }
    }
    internal static List<Run> Group(List<Row> rows, Dictionary<uint, Row> byPid = null)
    {
        if (byPid == null) byPid = rows.ToDictionary(p => p.Pid);
        var know = new Dictionary<Row, Labels>();
        var runs = new Dictionary<string, Run>();
        foreach (var row in rows)
        {
            var path = new HashSet<Row>();
            var at = row;
            Labels known;
            while (at.Labels.Reason == "unlabelled" && !know.ContainsKey(at))
            {
                path.Add(at);
                Row parent;
                if (!byPid.TryGetValue(at.Parent, out parent) || path.Contains(parent) || parent.Start > at.Start) break;
                at = parent;
            }
            var inherited = know.TryGetValue(at, out known) ? known : at.Labels;
            foreach (var hop in path) know[hop] = inherited.Reason != null ? None : inherited;
            var label = know.TryGetValue(row, out known) ? known : row.Labels;
            string key = label.Reason != null ? row.Key : label.GroupKey;
            Run run;
            if (!runs.TryGetValue(key, out run)) runs[key] = run = new Run { Labels = label };
            run.Members.Add(row);
        }
        return runs.Values.ToList();
    }

    static bool Image(Row row, string name) { return String.Equals(row.Name, name, StringComparison.OrdinalIgnoreCase); }
    static bool VmName(Row row) { return Image(row, "VmmemWSL") || Image(row, "vmmem"); }
    static bool Docker(Row row)
    {
        return Image(row, "Docker Desktop.exe") || row.Name.StartsWith("com.docker.", StringComparison.OrdinalIgnoreCase);
    }
    static Row WslVm(List<Row> rows, Dictionary<uint, Row> byPid)
    {
        Row named = null, generic = null;
        bool severalGeneric = false;
        foreach (var row in rows)
        {
            if (Image(row, "VmmemWSL")) { if (named != null) return null; named = row; }
            else if (Image(row, "vmmem")) { severalGeneric |= generic != null; generic = row; }
        }
        if (named != null) return named;
        if (generic == null || severalGeneric) return null;
        return rows.Any(row =>
        {
            Row parent;
            return (Image(row, "wslrelay.exe") || Image(row, "wslhost.exe")) &&
                byPid.TryGetValue(row.Parent, out parent) && parent.Start <= row.Start && Image(parent, "wslservice.exe");
        }) ? generic : null;
    }
    internal sealed class WslRise
    {
        uint pid;
        long start;
        bool above;
        internal bool Next(Row vm, long line)
        {
            if (vm == null) return false; // No or ambiguous identity is not a low reading.
            bool over = vm.Bytes > line;
            bool rise = over && (vm.Pid != pid || vm.Start != start || !above);
            pid = vm.Pid;
            start = vm.Start;
            above = over;
            return rise;
        }
    }
    internal static IEnumerable<string> CrossingReports(List<Row> rows, WslRise rise, HashSet<string> seen,
        string home, long line, long available, long sampledAt)
    {
        if (seen.Count > ReportKeys) yield break;
        var byPid = rows.ToDictionary(p => p.Pid);
        var vm = WslVm(rows, byPid);
        // A VM image never belongs to a command, including an ambiguous look-alike and the
        // positively identified VM (reported separately, not summed into any command).
        foreach (var row in rows) if (VmName(row)) row.Labels = Unattributed;
        var runs = Group(rows, byPid);
        if (rise.Next(vm, line))
        {
            var candidates = runs.Where(run => run.Labels.Reason == null &&
                run.Members.Any(row => Image(row, "wsl.exe")) && !run.Members.Any(Docker)).Take(2).ToArray();
            var label = candidates.Length == 1 && candidates[0].Labels.Home == home ? candidates[0].Labels : Unattributed;
            string key = label.Reason != null ? vm.Key : "wsl:" + vm.Key + ":" + label.Session;
            if (seen.Add(key))
            {
                var advisory = new Run { Labels = label };
                advisory.Members.Add(vm);
                yield return Report(advisory, line, available, sampledAt);
            }
        }
        foreach (var run in runs)
        {
            if (seen.Count > ReportKeys) yield break;
            long bytes = run.Bytes;
            if (run.Members[0] == vm || bytes <= line || bytes > MaxNumber) continue;
            string key = run.Labels.Reason != null ? run.Members[0].Key : run.Labels.Key;
            if (seen.Add(key)) yield return Report(run, line, available);
        }
    }

    // Values inserted as strings below already have the strict display-label or identifier grammar.
    internal static string Report(Run run, long line, long available, long sampledAt = 0)
    {
        var fields = run.Labels;
        string owner = fields.Reason != null ? "\"reason\":\"" + fields.Reason + "\"" :
            "\"owner\":{\"home\":\"" + fields.Home + "\",\"session\":\"" + fields.Session + "\",\"command\":\"" + fields.Command + "\"}";
        var top = run.Members.OrderByDescending(p => p.Bytes).ThenBy(p => p.Pid).Take(3)
            .Select(p => "{\"pid\":" + p.Pid + ",\"start\":\"" + p.Start + "\",\"name\":\"" + p.Name + "\"}");
        var source = sampledAt == 0 ? "\"source\":\"windows\"" : "\"source\":\"wsl\",\"sampledAt\":" + sampledAt;
        return "{" + source + ",\"bytes\":" + run.Bytes + ",\"line\":" + line + ",\"available\":" + available +
            "," + owner + ",\"processes\":[" + String.Join(",", top) + "]}";
    }
    internal static long Line(long total, long overrideMiB)
    {
        return overrideMiB == 0 ? (long)Math.Floor(total * 0.45) : overrideMiB * MiB;
    }
    static int Stop(string reason)
    {
        Console.WriteLine("{\"status\":\"" + reason + "\"}");
        return 2;
    }
    static int Main(string[] args)
    {
        long requested;
        int interval;
        if (args.Length != 2 || !Int64.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out requested) ||
            requested < 0 || requested > MaxNumber / MiB ||
            !Int32.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out interval) || interval < 1 || interval > 60000)
            return Stop("input");
        Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
        Console.OutputEncoding = new UTF8Encoding(false);
        new Thread(() =>
        {
            try { using (var input = Console.OpenStandardInput()) while (input.ReadByte() >= 0) { } }
            finally { Environment.Exit(0); }
        }) { IsBackground = true }.Start();
        try
        {
            using (var snapshot = new Snapshot())
            {
                var scratch = new byte[EnvCap];
                var rows = snapshot.Read();
                if (rows == null) return Stop("snapshot-layout");
                string reason = SelfCheck(rows, scratch);
                if (reason != null) return Stop(reason);
                var cache = new Dictionary<string, Labels>();
                var seen = new HashSet<string>();
                var rise = new WslRise();
                string home = Environment.GetEnvironmentVariable("ISC_MONITOR_HOME");
                bool ready = false, warned = false;
                for (;;)
                {
                    var memory = new MemoryStatus { Size = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
                    if (rows != null && GlobalMemoryStatusEx(ref memory) && memory.Total > 0 && memory.Total <= MaxNumber &&
                        memory.Available <= MaxNumber)
                    {
                        long line = Line((long)memory.Total, requested);
                        long sampledAt = (DateTime.UtcNow.Ticks - UnixEpochTicks) / TimeSpan.TicksPerMillisecond;
                        if (!ready) { Console.WriteLine("{\"status\":\"ready\",\"line\":" + line + "}"); ready = true; }
                        var next = new Dictionary<string, Labels>();
                        foreach (var row in rows)
                        {
                            Labels label;
                            row.Labels = cache.TryGetValue(row.Key, out label) ? label : ReadLabels(row, scratch);
                            next[row.Key] = row.Labels;
                        }
                        cache = next;
                        foreach (var report in CrossingReports(rows, rise, seen, home, line, (long)memory.Available, sampledAt))
                            Console.WriteLine(report);
                    }
                    else if (!warned) { Console.WriteLine("{\"status\":\"snapshot\"}"); warned = true; }
                    Thread.Sleep(interval);
                    rows = snapshot.Read();
                }
            }
        }
        catch (EntryPointNotFoundException) { return Stop("platform"); }
        catch { return Stop("sampler"); }
    }
}
