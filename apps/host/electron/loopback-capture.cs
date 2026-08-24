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
                Console.Write(ListSessionsJson());
                return 0;
            }

            uint pid;
            if (args.Length >= 2 && args[0] == "--pid" && uint.TryParse(args[1], out pid))
            {
                ProcessLoopback.Run(pid, false);
                return 0;
            }

            if (args.Length >= 2 && args[0] == "--exclude-pid" && uint.TryParse(args[1], out pid))
            {
                ProcessLoopback.Run(pid, true);
                return 0;
            }

            RunDeviceLoopback();
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("STREAMAE_AUDIO_ERROR " + ex.Message);
            return 1;
        }
    }

    private static void RunDeviceLoopback()
    {
        var device = ChooseRenderDevice();
        using (var capture = device == null ? new WasapiLoopbackCapture() : new WasapiLoopbackCapture(device))
        {
            PumpCapture(capture);
        }
    }

    internal static void PumpCapture(WasapiLoopbackCapture capture)
    {
        var format = capture.WaveFormat;
        var encoding = format.Encoding == WaveFormatEncoding.IeeeFloat ? "f32" : "s16";
        Console.Error.WriteLine("STREAMAE_AUDIO " + format.SampleRate + " " + format.Channels + " " + encoding);
        Console.Error.Flush();

        var stdout = Console.OpenStandardOutput();
        capture.DataAvailable += (sender, args) =>
        {
            if (args.BytesRecorded <= 0) return;
            stdout.Write(args.Buffer, 0, args.BytesRecorded);
        };
        capture.StartRecording();
        Thread.Sleep(Timeout.Infinite);
    }

    internal static string ListSessionsJson()
    {
        var seen = new HashSet<uint>();
        var items = new List<string>();
        using (var enumerator = new MMDeviceEnumerator())
        {
            MMDevice device;
            try
            {
                device = ChooseRenderDevice() ?? enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            }
            catch
            {
                return "[]";
            }

            var sessions = device.AudioSessionManager.Sessions;
            for (var i = 0; i < sessions.Count; i++)
            {
                var session = sessions[i];
                var pid = session.GetProcessID;
                if (pid == 0 || !seen.Add(pid)) continue;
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

                items.Add(
                    "{\"pid\":" + pid
                    + ",\"name\":" + Json(FriendlyName(title, exe))
                    + ",\"exe\":" + Json(exe)
                    + "}");
            }
        }

        return "[" + string.Join(",", items.ToArray()) + "]";
    }

    private static string FriendlyName(string title, string exe)
    {
        if (!string.IsNullOrWhiteSpace(exe))
        {
            if (exe.Equals("Discord", StringComparison.OrdinalIgnoreCase)) return "Discord";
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
        return "\"" + (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    internal static MMDevice ChooseRenderDevice()
    {
        using (var enumerator = new MMDeviceEnumerator())
        {
            var devices = enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active);
            MMDevice fallback = null;
            foreach (MMDevice device in devices)
            {
                var name = device.FriendlyName ?? "";
                if (name.IndexOf("Voicemod", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    continue;
                }

                fallback = fallback ?? device;
                if (name.IndexOf("JBL", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    name.IndexOf("Realtek", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return device;
                }
            }

            return fallback ?? enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
        }
    }
}
