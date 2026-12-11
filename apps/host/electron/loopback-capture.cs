using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.Wave;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length > 0 && args[0] == "--list")
            {
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.Write(ListSessionsJson());
                return 0;
            }

            uint pid;
            if (args.Length >= 2 && args[0] == "--pid" && uint.TryParse(args[1], out pid))
            {
                ProcessLoopback.Run(ResolveAppRoot(pid), false);
                return 0;
            }

            if (args.Length >= 2 && args[0] == "--exclude-pid" && uint.TryParse(args[1], out pid))
            {
                ProcessLoopback.Run(ResolveAppRoot(pid), true);
                return 0;
            }

            // Device loopback follows one playback endpoint. On Windows 11 that endpoint is often
            // a silent virtual device (hands-free, Sonar, HDMI) while the game plays elsewhere.
            // Excluding this helper captures every other process, independent of the output device.
            try
            {
                ProcessLoopback.Run((uint)Process.GetCurrentProcess().Id, true);
                return 0;
            }
            catch
            {
                RunDeviceLoopback();
                return 0;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("STREAMAE_AUDIO_ERROR " + ex.Message);
            return 1;
        }
    }

    private static void RunDeviceLoopback()
    {
        using (var enumerator = new MMDeviceEnumerator())
        {
            var device = ChooseRenderDevice(enumerator);
            using (var capture = device == null ? new WasapiLoopbackCapture() : new WasapiLoopbackCapture(device))
            {
                PumpCapture(capture);
            }
        }
    }

    internal static void PumpCapture(WasapiLoopbackCapture capture)
    {
        var format = capture.WaveFormat;
        var packed24 = format.BitsPerSample == 24 && format.Channels > 0 && format.BlockAlign >= format.Channels * 3;
        var encoding = packed24 ? "s16" : SampleEncoding(format);
        Console.Error.WriteLine("STREAMAE_AUDIO " + format.SampleRate + " " + format.Channels + " " + encoding);
        Console.Error.Flush();

        var stdout = Console.OpenStandardOutput();
        var pcm = new byte[0];
        capture.DataAvailable += (sender, args) =>
        {
            if (args.BytesRecorded <= 0) return;
            if (!packed24)
            {
                stdout.Write(args.Buffer, 0, args.BytesRecorded);
                return;
            }

            var channels = format.Channels;
            var frame = format.BlockAlign;
            var bytesPerSample = frame / channels;
            var frames = args.BytesRecorded / frame;
            var size = frames * channels * 2;
            if (pcm.Length < size) pcm = new byte[size];
            var dst = 0;
            for (var i = 0; i < frames; i++)
            {
                var frameStart = i * frame;
                for (var channel = 0; channel < channels; channel++)
                {
                    var offset = frameStart + channel * bytesPerSample;
                    var hi = bytesPerSample >= 4 ? offset + 2 : offset + 1;
                    var sample = (short)(args.Buffer[hi] | (args.Buffer[hi + 1] << 8));
                    pcm[dst++] = (byte)(sample & 0xff);
                    pcm[dst++] = (byte)((sample >> 8) & 0xff);
                }
            }

            stdout.Write(pcm, 0, size);
        };
        capture.StartRecording();
        Thread.Sleep(Timeout.Infinite);
    }

    internal static string ListSessionsJson()
    {
        var seen = new HashSet<uint>();
        var items = new List<string>();
        var parents = ProcessParents();
        using (var enumerator = new MMDeviceEnumerator())
        {
            var primary = ChooseRenderDevice(enumerator);
            if (primary != null)
            {
                CollectSessions(primary, seen, items, parents);
            }

            foreach (MMDevice device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
            {
                if (primary != null && device.ID == primary.ID) continue;
                CollectSessions(device, seen, items, parents);
            }
        }

        AppendRunningComms(seen, items, parents);
        return "[" + string.Join(",", items.ToArray()) + "]";
    }

    private static readonly Guid IeeeFloatSubFormat = new Guid("00000003-0000-0010-8000-00aa00389b71");

    private static string SampleEncoding(WaveFormat format)
    {
        if (format == null) return "s16";
        if (format.Encoding == WaveFormatEncoding.IeeeFloat) return "f32";
        var extensible = format as WaveFormatExtensible;
        if (extensible != null && extensible.SubFormat == IeeeFloatSubFormat) return "f32";
        // WASAPI mix format is 32-bit float even when the tag is EXTENSIBLE and NAudio
        // does not surface the subtype. Treating those bytes as s16 is loud noise.
        if (format.BitsPerSample >= 32) return "f32";
        return "s16";
    }

    private static void AppendRunningComms(HashSet<uint> seen, List<string> items, Dictionary<uint, uint> parents)
    {
        // Windows 11 drops idle mixer sessions, so Discord can be open and still absent
        // from WASAPI. The process list is what makes "sem Discord" show up anyway.
        var names = new[]
        {
            "Discord", "DiscordPTB", "DiscordCanary", "DiscordDevelopment",
            "slack", "Teams", "ms-teams", "Zoom", "WhatsApp", "Telegram",
        };
        foreach (var name in names)
        {
            Process[] processes;
            try
            {
                processes = Process.GetProcessesByName(name);
            }
            catch
            {
                continue;
            }

            foreach (var process in processes)
            {
                try
                {
                    var exe = process.ProcessName ?? "";
                    if (exe.Length == 0) continue;
                    var rootPid = ResolveAppRoot((uint)process.Id, exe, parents);
                    if (!seen.Add(rootPid)) continue;
                    items.Add(
                        "{\"pid\":" + rootPid
                        + ",\"name\":" + Json(FriendlyName("", exe))
                        + ",\"exe\":" + Json(exe)
                        + "}");
                }
                catch
                {
                }
                finally
                {
                    process.Dispose();
                }
            }
        }
    }

    private static void CollectSessions(
        MMDevice device,
        HashSet<uint> seen,
        List<string> items,
        Dictionary<uint, uint> parents)
    {
        AudioSessionManager manager;
        try
        {
            manager = device.AudioSessionManager;
        }
        catch
        {
            return;
        }

        SessionCollection sessions;
        try
        {
            sessions = manager.Sessions;
        }
        catch
        {
            return;
        }

        for (var i = 0; i < sessions.Count; i++)
        {
            try
            {
                var session = sessions[i];
                var pid = session.GetProcessID;
                if (pid == 0) continue;
                if ((Process.GetCurrentProcess().Id == (int)pid)) continue;

                var exe = "";
                var title = session.DisplayName ?? "";
                try
                {
                    var process = Process.GetProcessById((int)pid);
                    exe = process.ProcessName ?? "";
                    if (exe.Equals("electron", StringComparison.OrdinalIgnoreCase) ||
                        exe.Equals("Streamae", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (string.IsNullOrWhiteSpace(title))
                    {
                        title = string.IsNullOrWhiteSpace(process.MainWindowTitle)
                            ? exe
                            : process.MainWindowTitle;
                    }
                }
                catch
                {
                    if (string.IsNullOrWhiteSpace(title)) title = "App " + pid;
                }

                var rootPid = string.IsNullOrEmpty(exe) ? pid : ResolveAppRoot(pid, exe, parents);
                if (!seen.Add(rootPid)) continue;

                items.Add(
                    "{\"pid\":" + rootPid
                    + ",\"name\":" + Json(FriendlyName(title, exe))
                    + ",\"exe\":" + Json(exe)
                    + "}");
            }
            catch
            {
                // Windows 11 exposes system sessions whose GetProcessId fails.
                // One of those used to abort the whole mixer list.
            }
        }
    }

    private static string FriendlyName(string title, string exe)
    {
        if (!string.IsNullOrWhiteSpace(exe))
        {
            if (exe.IndexOf("Discord", StringComparison.OrdinalIgnoreCase) >= 0) return "Discord";
            if (exe.Equals("ms-teams", StringComparison.OrdinalIgnoreCase) || exe.Equals("Teams", StringComparison.OrdinalIgnoreCase)) return "Teams";
            if (exe.Equals("slack", StringComparison.OrdinalIgnoreCase)) return "Slack";
            if (exe.Equals("chrome", StringComparison.OrdinalIgnoreCase)) return "Google Chrome";
            if (exe.Equals("msedge", StringComparison.OrdinalIgnoreCase)) return "Microsoft Edge";
            if (exe.Equals("firefox", StringComparison.OrdinalIgnoreCase)) return "Firefox";
            if (exe.Equals("spotify", StringComparison.OrdinalIgnoreCase)) return "Spotify";
        }

        if (!string.IsNullOrWhiteSpace(title)) return title;
        return string.IsNullOrWhiteSpace(exe) ? "Aplicativo" : exe;
    }

    private static string Json(string value)
    {
        var text = value ?? "";
        var builder = new StringBuilder(text.Length + 2);
        builder.Append('"');
        foreach (var ch in text)
        {
            switch (ch)
            {
                case '\\': builder.Append("\\\\"); break;
                case '"': builder.Append("\\\""); break;
                case '\b': builder.Append("\\b"); break;
                case '\f': builder.Append("\\f"); break;
                case '\n': builder.Append("\\n"); break;
                case '\r': builder.Append("\\r"); break;
                case '\t': builder.Append("\\t"); break;
                default:
                    if (ch < 0x20)
                    {
                        builder.Append("\\u");
                        builder.Append(((int)ch).ToString("x4"));
                    }
                    else
                    {
                        builder.Append(ch);
                    }
                    break;
            }
        }
        builder.Append('"');
        return builder.ToString();
    }

    internal static MMDevice ChooseRenderDevice(MMDeviceEnumerator enumerator)
    {
        MMDevice fallback = null;
        try
        {
            fallback = enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            if (!IsSkippedOutput(fallback.FriendlyName)) return fallback;
        }
        catch
        {
        }

        try
        {
            var consoleDevice = enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Console);
            if (!IsSkippedOutput(consoleDevice.FriendlyName)) return consoleDevice;
            fallback = fallback ?? consoleDevice;
        }
        catch
        {
        }

        foreach (MMDevice device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
        {
            if (IsSkippedOutput(device.FriendlyName)) continue;
            return device;
        }

        return fallback;
    }

    private static bool IsSkippedOutput(string name)
    {
        if (string.IsNullOrEmpty(name)) return false;
        return name.IndexOf("Voicemod", StringComparison.OrdinalIgnoreCase) >= 0
            || name.IndexOf("VB-Audio", StringComparison.OrdinalIgnoreCase) >= 0
            || name.IndexOf("CABLE Input", StringComparison.OrdinalIgnoreCase) >= 0
            || name.IndexOf("Steam Streaming", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static uint ResolveAppRoot(uint pid)
    {
        string exe;
        try
        {
            exe = Process.GetProcessById((int)pid).ProcessName ?? "";
        }
        catch
        {
            return pid;
        }

        return string.IsNullOrEmpty(exe) ? pid : ResolveAppRoot(pid, exe, ProcessParents());
    }

    private static uint ResolveAppRoot(uint pid, string exe, Dictionary<uint, uint> parents)
    {
        return PreferredTreeRoot(exe, WalkSameExe(pid, exe, parents), parents);
    }

    private static uint WalkSameExe(uint pid, string exe, Dictionary<uint, uint> parents)
    {
        var current = pid;
        var guard = new HashSet<uint>();
        while (guard.Add(current))
        {
            uint parentId;
            if (!parents.TryGetValue(current, out parentId) || parentId == 0 || parentId == current)
            {
                return current;
            }

            try
            {
                var parentName = Process.GetProcessById((int)parentId).ProcessName ?? "";
                if (!parentName.Equals(exe, StringComparison.OrdinalIgnoreCase))
                {
                    return current;
                }
            }
            catch
            {
                return current;
            }

            current = parentId;
        }

        return current;
    }

    private static uint PreferredTreeRoot(string exe, uint fallback, Dictionary<uint, uint> parents)
    {
        Process[] processes;
        try
        {
            processes = Process.GetProcessesByName(exe);
        }
        catch
        {
            return fallback;
        }

        uint best = 0;
        var bestStart = DateTime.MaxValue;
        foreach (var process in processes)
        {
            try
            {
                var id = (uint)process.Id;
                uint parentId;
                var parentSame = false;
                if (parents.TryGetValue(id, out parentId) && parentId != 0)
                {
                    try
                    {
                        var parentName = Process.GetProcessById((int)parentId).ProcessName ?? "";
                        parentSame = parentName.Equals(exe, StringComparison.OrdinalIgnoreCase);
                    }
                    catch
                    {
                    }
                }

                if (parentSame) continue;
                if (process.StartTime >= bestStart) continue;
                bestStart = process.StartTime;
                best = id;
            }
            catch
            {
            }
            finally
            {
                process.Dispose();
            }
        }

        return best != 0 ? best : fallback;
    }

    private static Dictionary<uint, uint> ProcessParents()
    {
        var map = new Dictionary<uint, uint>();
        var snap = CreateToolhelp32Snapshot(0x2, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;

        try
        {
            var entry = new ProcessEntry32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
            if (!Process32First(snap, ref entry)) return map;
            do
            {
                map[entry.th32ProcessID] = entry.th32ParentProcessID;
                entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
            }
            while (Process32Next(snap, ref entry));
        }
        finally
        {
            CloseHandle(snap);
        }

        return map;
    }

    private const int MaxPath = 260;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct ProcessEntry32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxPath)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry32 entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry32 entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
