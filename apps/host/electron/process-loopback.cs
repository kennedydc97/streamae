using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

[ComVisible(true)]
public static class ProcessLoopback
{
    private const int AudioClientActivationTypeProcessLoopback = 1;
    private const int ProcessLoopbackInclude = 0;
    private const int ProcessLoopbackExclude = 1;
    private const ushort VtBlob = 0x0041;
    private const int AudclntStreamflagsLoopback = 0x00020000;
    private const int AudclntStreamflagsEventCallback = 0x00040000;
    private const int AudclntStreamflagsAutoConvertPcm = unchecked((int)0x80000000);
    private const int AudclntStreamflagsSrcDefaultQuality = 0x08000000;
    private const int AudclntBufferflagsSilent = 0x2;
    private const int WaveFormatIeeeFloat = 3;
    private const int WaveFormatExtensible = unchecked((int)0xFFFE);
    private const string ProcessLoopbackDevice = @"VAD\Process_Loopback";

    private static readonly Guid IidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid IidAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

    private static readonly Guid IidAgileObject = new Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90");

    public static void Run(uint pid, bool exclude)
    {
        Exception error = null;
        var done = new ManualResetEvent(false);
        var thread = new Thread(() =>
        {
            try
            {
                RoInitialize(1);
                ActivateAndCapture(pid, exclude);
            }
            catch (Exception ex)
            {
                error = ex;
            }
            finally
            {
                done.Set();
            }
        });
        thread.SetApartmentState(ApartmentState.MTA);
        thread.IsBackground = true;
        thread.Start();
        done.WaitOne();
        if (error != null) throw error;
    }

    private static void ActivateAndCapture(uint pid, bool exclude)
    {
        var handler = new ActivateHandler();
        var activation = new AudioClientActivationParams
        {
            ActivationType = AudioClientActivationTypeProcessLoopback,
            ProcessLoopbackParams = new AudioClientProcessLoopbackParams
            {
                TargetProcessId = pid,
                ProcessLoopbackMode = exclude ? ProcessLoopbackExclude : ProcessLoopbackInclude,
            },
        };

        var paramsSize = Marshal.SizeOf(typeof(AudioClientActivationParams));
        var pParams = Marshal.AllocHGlobal(paramsSize);
        Marshal.StructureToPtr(activation, pParams, false);

        var prop = new PropVariant
        {
            vt = VtBlob,
            blob = new Blob { cbSize = paramsSize, pBlobData = pParams },
        };
        var pProp = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(PropVariant)));
        Marshal.StructureToPtr(prop, pProp, false);

        var iid = IidAudioClient;
        IActivateAudioInterfaceAsyncOperation operation = null;
        try
        {
            var handlerPtr = Marshal.GetComInterfaceForObject(handler, typeof(IActivateAudioInterfaceCompletionHandler));
            int hr;
            try
            {
                hr = ActivateAudioInterfaceAsync(
                    ProcessLoopbackDevice,
                    ref iid,
                    pProp,
                    handlerPtr,
                    out operation);
            }
            finally
            {
                Marshal.Release(handlerPtr);
            }
            if (hr != 0)
            {
                throw new COMException("ActivateAudioInterfaceAsync 0x" + hr.ToString("X8"), hr);
            }
            var started = DateTime.UtcNow;
            while (!handler.Done.WaitOne(15))
            {
                PumpMessages();
                if ((DateTime.UtcNow - started).TotalSeconds > 8)
                {
                    throw new TimeoutException("Timeout ao ativar loopback do processo.");
                }
            }
            if (handler.Error != null) throw handler.Error;
            if (handler.Client == null) throw new InvalidOperationException("IAudioClient não foi criado.");

            Capture(handler.Client);
        }
        finally
        {
            if (operation != null) Marshal.ReleaseComObject(operation);
            Marshal.FreeHGlobal(pProp);
            Marshal.FreeHGlobal(pParams);
        }
    }

    private static readonly Guid IeeeFloatSubFormat = new Guid("00000003-0000-0010-8000-00aa00389b71");

    private struct PcmFormat
    {
        public int Rate;
        public int Channels;
        public int BlockAlign;
        public string Encoding;
        public IntPtr Pointer;
        public bool CoTask;
        public bool Native;
    }

    private static WaveFormatEx StereoPcm16()
    {
        return new WaveFormatEx
        {
            wFormatTag = 1,
            nChannels = 2,
            nSamplesPerSec = 48000,
            wBitsPerSample = 16,
            nBlockAlign = 4,
            nAvgBytesPerSec = 192000,
            cbSize = 0,
        };
    }

    private static void Capture(IAudioClient client)
    {
        // Windows 11 process loopback is 32-bit float. Forcing s16 and then
        // reading those bytes as integers is the sizzling/squeak.
        var format = ChooseCaptureFormat(client);
        int hr;
        bool eventMode;
        if (!TryInitialize(client, format, out hr, out eventMode))
        {
            format = Pcm16Fallback();
            if (!TryInitialize(client, format, out hr, out eventMode))
            {
                throw new COMException("IAudioClient.Initialize 0x" + hr.ToString("X8"), hr);
            }
        }

        var ready = IntPtr.Zero;
        if (eventMode)
        {
            ready = CreateEvent(IntPtr.Zero, false, false, null);
            if (ready == IntPtr.Zero || client.SetEventHandle(ready) != 0)
            {
                ready = IntPtr.Zero;
            }
        }

        Console.Error.WriteLine("STREAMAE_AUDIO " + format.Rate + " " + format.Channels + " " + format.Encoding);
        Console.Error.Flush();

        object captureUnknown;
        var captureIid = IidAudioCaptureClient;
        hr = client.GetService(ref captureIid, out captureUnknown);
        if (hr != 0) throw new COMException("GetService IAudioCaptureClient 0x" + hr.ToString("X8"), hr);
        var capture = (IAudioCaptureClient)captureUnknown;

        var taskIndex = 0;
        AvSetMmThreadCharacteristics("Pro Audio", ref taskIndex);

        hr = client.Start();
        if (hr != 0) throw new COMException("IAudioClient.Start 0x" + hr.ToString("X8"), hr);

        var stdout = Console.OpenStandardOutput();
        var block = Math.Max(1, format.BlockAlign);
        var scratch = new byte[0];
        while (true)
        {
            if (ready != IntPtr.Zero)
            {
                WaitForSingleObject(ready, 40);
            }
            else
            {
                Thread.Sleep(2);
            }

            DrainPackets(capture, stdout, block, ref scratch);
            stdout.Flush();
        }
    }

    private static PcmFormat ChooseCaptureFormat(IAudioClient client)
    {
        IntPtr mix;
        if (client.GetMixFormat(out mix) == 0 && mix != IntPtr.Zero)
        {
            PcmFormat described;
            if (TryDescribeMix(mix, out described))
            {
                described.Pointer = mix;
                described.CoTask = true;
                described.Native = true;
                return described;
            }

            CoTaskMemFree(mix);
        }

        return Pcm16Fallback();
    }

    private static bool TryDescribeMix(IntPtr mix, out PcmFormat format)
    {
        format = new PcmFormat();
        var tag = (ushort)Marshal.ReadInt16(mix, 0);
        var channels = Marshal.ReadInt16(mix, 2);
        var rate = Marshal.ReadInt32(mix, 4);
        var block = Marshal.ReadInt16(mix, 12);
        var bits = Marshal.ReadInt16(mix, 14);
        var cbSize = Marshal.ReadInt16(mix, 16);
        if (channels <= 0 || rate < 8000 || block <= 0) return false;

        var encoding = "";
        if (tag == 3)
        {
            encoding = "f32";
        }
        else if (tag == 0xFFFE && cbSize >= 22)
        {
            var sub = ReadGuid(mix, 24);
            if (sub == IeeeFloatSubFormat || bits >= 32) encoding = "f32";
            else if (bits == 16) encoding = "s16";
        }
        else if (tag == 1 && bits == 16)
        {
            encoding = "s16";
        }
        else if (bits >= 32)
        {
            encoding = "f32";
        }

        if (encoding.Length == 0) return false;
        var expected = channels * (encoding == "f32" ? 4 : 2);
        if (block != expected) return false;

        format.Rate = rate;
        format.Channels = channels;
        format.BlockAlign = block;
        format.Encoding = encoding;
        return true;
    }

    private static Guid ReadGuid(IntPtr pointer, int offset)
    {
        var bytes = new byte[16];
        Marshal.Copy(IntPtr.Add(pointer, offset), bytes, 0, 16);
        return new Guid(bytes);
    }

    private static PcmFormat Pcm16Fallback()
    {
        var wave = StereoPcm16();
        var pointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WaveFormatEx)));
        Marshal.StructureToPtr(wave, pointer, false);
        return new PcmFormat
        {
            Rate = 48000,
            Channels = 2,
            BlockAlign = 4,
            Encoding = "s16",
            Pointer = pointer,
            CoTask = false,
            Native = false,
        };
    }

    private static bool TryInitialize(IAudioClient client, PcmFormat format, out int hr, out bool eventMode)
    {
        try
        {
            var flags = AudclntStreamflagsLoopback | AudclntStreamflagsEventCallback;
            if (!format.Native)
            {
                flags |= AudclntStreamflagsAutoConvertPcm | AudclntStreamflagsSrcDefaultQuality;
            }

            hr = client.Initialize(0, flags, 0, 0, format.Pointer, Guid.Empty);
            if (hr == 0)
            {
                eventMode = true;
                return true;
            }

            var fallback = AudclntStreamflagsLoopback;
            if (!format.Native) fallback |= AudclntStreamflagsAutoConvertPcm;
            hr = client.Initialize(0, fallback, 10000000, 0, format.Pointer, Guid.Empty);
            eventMode = false;
            return hr == 0;
        }
        finally
        {
            if (format.Pointer != IntPtr.Zero)
            {
                if (format.CoTask) CoTaskMemFree(format.Pointer);
                else Marshal.FreeHGlobal(format.Pointer);
            }
        }
    }

    [DllImport("ole32.dll")]
    private static extern void CoTaskMemFree(IntPtr pointer);

    private static void DrainPackets(IAudioCaptureClient capture, Stream stdout, int block, ref byte[] scratch)
    {
        while (true)
        {
            uint frames;
            var hr = capture.GetNextPacketSize(out frames);
            if (hr != 0 || frames == 0) return;

            IntPtr data;
            uint framesAvailable;
            int flags;
            ulong pos;
            ulong qpc;
            hr = capture.GetBuffer(out data, out framesAvailable, out flags, out pos, out qpc);
            if (hr != 0) return;

            var bytes = (int)framesAvailable * block;
            if (bytes > 0)
            {
                if (scratch.Length < bytes) scratch = new byte[bytes];
                if ((flags & AudclntBufferflagsSilent) == 0)
                {
                    Marshal.Copy(data, scratch, 0, bytes);
                }
                else
                {
                    Array.Clear(scratch, 0, bytes);
                }
                stdout.Write(scratch, 0, bytes);
            }

            capture.ReleaseBuffer(framesAvailable);
        }
    }

    [DllImport("user32.dll")]
    private static extern int PeekMessage(out NativeMessage msg, IntPtr hwnd, uint min, uint max, uint remove);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref NativeMessage msg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref NativeMessage msg);

    private static void PumpMessages()
    {
        NativeMessage msg;
        while (PeekMessage(out msg, IntPtr.Zero, 0, 0, 1) != 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeMessage
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int x;
        public int y;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateEvent(IntPtr attributes, bool manualReset, bool initialState, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("avrt.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr AvSetMmThreadCharacteristics(string name, ref int taskIndex);

    [DllImport("combase.dll", PreserveSig = true)]
    private static extern int RoInitialize(int initType);

    [DllImport("mmdevapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        ref Guid riid,
        IntPtr activationParams,
        IntPtr completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    [StructLayout(LayoutKind.Sequential)]
    private struct AudioClientProcessLoopbackParams
    {
        public uint TargetProcessId;
        public int ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AudioClientActivationParams
    {
        public int ActivationType;
        public AudioClientProcessLoopbackParams ProcessLoopbackParams;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        public int cbSize;
        public IntPtr pBlobData;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PropVariant
    {
        [FieldOffset(0)]
        public ushort vt;
        [FieldOffset(8)]
        public Blob blob;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WaveFormatEx
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [ComVisible(true)]
    [Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateAudioInterfaceCompletionHandler
    {
        [PreserveSig]
        int ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    [ComVisible(true)]
    [Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAgileObject
    {
    }

    [ComImport]
    [Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport]
    [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, int streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, Guid audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint bufferFrameCount);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr pFormat, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr deviceFormat);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint numFramesAvailable, out int flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint numFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint numFramesInNextPacket);
    }

    [ComVisible(true)]
    [ClassInterface(ClassInterfaceType.None)]
    public sealed class ActivateHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject, ICustomQueryInterface
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public Exception Error;
        public IAudioClient Client;

        public CustomQueryInterfaceResult GetInterface(ref Guid iid, out IntPtr ppv)
        {
            if (iid == IidAgileObject)
            {
                ppv = Marshal.GetIUnknownForObject(this);
                return CustomQueryInterfaceResult.Handled;
            }

            ppv = IntPtr.Zero;
            return CustomQueryInterfaceResult.NotHandled;
        }

        public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation)
        {
            try
            {
                int hr;
                object result;
                activateOperation.GetActivateResult(out hr, out result);
                if (hr != 0)
                {
                    Error = new COMException("GetActivateResult 0x" + hr.ToString("X8"), hr);
                }
                else
                {
                    Client = (IAudioClient)result;
                }
            }
            catch (Exception ex)
            {
                Error = ex;
            }
            finally
            {
                Done.Set();
            }

            return 0;
        }
    }
}
