// Roblox containment guard for MoonlightWeb host-app streams.
//
// MoonlightWeb opens the Roblox host app on its virtual display ("VDD by MTT")
// and makes that display primary for the stream. Windows puts its taskbar,
// Start menu and every new window there, so without this guard a remote
// viewer could leave Roblox with the Windows key or Alt+Tab and use the
// owner's desktop. This guard runs as the owner in the desktop session and is
// resident from logon (also started by launch-roblox.cmd, which refuses to
// start Roblox while the guard is not running). It acts only while the MTT
// virtual display is present, i.e. while a virtual-display stream is on:
//
//  * covers the virtual display with "Starting Roblox..." until the Roblox
//    window is up, so the desktop is not shown or usable before Roblox;
//  * puts the Roblox window in borderless, topmost fullscreen on that display
//    and keeps it there;
//  * blocks injected (remote) escape shortcuts while the stream is on:
//    Windows keys, Alt+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc, Alt+F4,
//    Alt+Enter, Alt+Space, F11, the Apps key and Print Screen. Physical keys
//    (the owner at the PC) are never blocked;
//  * refuses to send injected keys to any other focused window, so remote
//    typing cannot reach the owner's apps;
//  * blocks injected (remote) mouse button presses and wheel events unless the
//    window under the pointer belongs to Roblox or to the guard cover, so
//    remote clicks cannot reach the owner's windows, the taskbar, the Start
//    menu or a notification. Physical mouse input is never blocked;
//  * takes the stream display back on every tick if another window gets focus
//    there (minimizes app windows, gives focus back to Roblox or the cover);
//    it does not take focus from the owner's windows on a physical screen;
//  * if Roblox closes while the stream is still connected, covers the
//    virtual display with "Roblox closed" and keeps blocking remote escape
//    keys until the stream ends;
//  * closes Roblox when the virtual display goes away (stream ended);
//  * watches MoonlightWeb's sharing board: if an invited-player stream runs
//    while the Roblox virtual display is not present (for example, a guest
//    joined a stream the owner started locally on the desktop), the guard
//    revokes that invitation within about 8 seconds. This is a fail-closed
//    backstop; the owner should still not start local streams while an
//    invitation is live;
//  * watches MoonlightWeb's share state for wrong-PIN attempts: when an
//    active invitation has 3 or more wrong PINs recorded, the guard
//    deactivates that player slot. The invitation then stops working even if
//    the visitor clears the site's browser-side ban. The owner must seal a
//    new invitation to let the visitor in again.
//
// Options (used by tests; nothing starts it with these in normal use):
//   --watch <process name>        target process (default RobloxPlayerBeta)
//   --simulate-virtual            treat the primary screen as the virtual
//                                 display and skip focus operations
//                                 (hidden-desktop test)
//   --simulate-share-stream <n>   treat share slot n as streaming (test)
//   --dry-run-share-watch         log share-watch revocations (stream and
//                                 wrong-PIN) without calling MoonlightWeb (test)
//
// Build: csc.exe /nologo /target:winexe /optimize+ /out:roblox-guard.exe roblox-guard.cs
// (needs System.Web.Extensions.dll, referenced by csc's default response file)

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class RobloxGuard
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int GWL_STYLE = -16;
    private const long WS_POPUP = 0x80000000L;
    private const long WS_VISIBLE = 0x10000000L;
    private const long WS_CAPTION = 0x00C00000L;
    private const long WS_THICKFRAME = 0x00040000L;
    private const long WS_MINIMIZEBOX = 0x00020000L;
    private const long WS_MAXIMIZEBOX = 0x00010000L;
    private const long WS_SYSMENU = 0x00080000L;
    private const long WS_BORDER = 0x00800000L;
    private const long WS_DLGFRAME = 0x00400000L;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_FRAMECHANGED = 0x0020;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint SWP_NOOWNERZORDER = 0x0200;
    private const int SW_RESTORE = 9;
    private const int SW_MINIMIZE = 6;
    private const uint WM_CLOSE = 0x0010;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    // Mouse hook messages that start a press or scroll. Button releases are
    // never blocked, so a press that went through cannot leave a button held.
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_MBUTTONDOWN = 0x0207;
    private const int WM_MOUSEWHEEL = 0x020A;
    private const int WM_XBUTTONDOWN = 0x020B;
    private const int WM_MOUSEHWHEEL = 0x020E;

    // A shared player stream that runs this long without the Roblox virtual
    // display is revoked (unless the guard is engaged on the display).
    private const double ShareGraceSeconds = 8.0;

    // An active invitation with this many wrong PINs recorded by MoonlightWeb
    // is revoked (same limit as the site's 3-wrong-PIN ban).
    private const int SharePinFailureLimit = 3;

    private const string TextStarting = "Starting Roblox...\r\n\r\nPlease wait.";
    private const string TextClosed = "Roblox closed.\r\n\r\nLeave the stream page to end your session.";

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT pt);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT r);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int max);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevices(string device, uint devNum, ref DISPLAY_DEVICE dd, uint flags);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int index);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong32(IntPtr hWnd, int index);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int index, IntPtr value);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    private static extern int SetWindowLong32(IntPtr hWnd, int index, int value);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string name);

    private static LowLevelKeyboardProc _hookProc;
    private static IntPtr _hook = IntPtr.Zero;
    private static LowLevelMouseProc _mouseHookProc;
    private static IntPtr _mouseHook = IntPtr.Zero;
    private static System.Windows.Forms.Timer _timer;
    private static string _target = "RobloxPlayerBeta";
    private static string _logPath;
    private static uint _ownPid;
    private static bool _simulateVirtual;
    private static bool _noFocusOps;
    private static int _simulatedShareSlot = -1;
    private static bool _dryRunShareWatch;
    private static Thread _watchThread;
    private static ManualResetEvent _watchStop;
    private static readonly object _logLock = new object();
    private static readonly HashSet<string> _loggedOnce = new HashSet<string>();

    private static readonly HashSet<uint> _targetPids = new HashSet<uint>();
    private static volatile bool _engaged;
    private static bool _streamKnown;
    private static Screen _streamScreen;
    private static bool _seenWindowThisStream;
    private static bool _closing;
    private static bool _firstTickLogged;
    private static bool _enforcedLogged;
    private static bool _topmostLogged;
    private static bool _focusLogged;
    private static DateTime _virtualMissingSince = DateTime.MinValue;
    private static DateTime _lastTopmostAt = DateTime.MinValue;
    private static DateTime _closeDeadline = DateTime.MinValue;
    private static OverlayForm _overlay;

    // Share watchdog state, touched only by the watch thread.
    private static readonly Dictionary<int, DateTime> _shareStreamSince = new Dictionary<int, DateTime>();
    private static readonly Dictionary<int, DateTime> _shareRetryAfter = new Dictionary<int, DateTime>();
    private static readonly HashSet<int> _pinDryRunLogged = new HashSet<int>();
    private static DateTime _pinWatchWarnAfter = DateTime.MinValue;

    private static void Log(string message)
    {
        try
        {
            lock (_logLock)
            {
                File.AppendAllText(_logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine);
            }
        }
        catch
        {
        }
    }

    private static void LogOnce(string message)
    {
        bool fresh;
        lock (_logLock)
        {
            fresh = _loggedOnce.Add(message);
        }
        if (fresh) Log(message);
    }

    [STAThread]
    private static int Main(string[] args)
    {
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--watch" && i + 1 < args.Length)
            {
                _target = args[i + 1];
                i++;
            }
            else if (args[i] == "--simulate-virtual")
            {
                _simulateVirtual = true;
                _noFocusOps = true;
            }
            else if (args[i] == "--simulate-share-stream" && i + 1 < args.Length)
            {
                int slot;
                if (int.TryParse(args[i + 1], out slot)) _simulatedShareSlot = slot;
                i++;
            }
            else if (args[i] == "--dry-run-share-watch")
            {
                _dryRunShareWatch = true;
            }
        }

        bool createdNew;
        using (Mutex mutex = new Mutex(true, "Local\\RobloxCloudPlayGuard", out createdNew))
        {
            if (!createdNew) return 0;

            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RobloxCloudPlay");
            try
            {
                Directory.CreateDirectory(dir);
                _logPath = Path.Combine(dir, "guard.log");
                FileInfo info = new FileInfo(_logPath);
                if (info.Exists && info.Length > 128 * 1024) File.WriteAllText(_logPath, "");
            }
            catch
            {
                _logPath = Path.Combine(Path.GetTempPath(), "roblox-guard.log");
            }
            _ownPid = (uint)Process.GetCurrentProcess().Id;
            Log("start watch=" + _target + " simulate=" + _simulateVirtual + " pid=" + _ownPid);

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            _hookProc = KeyboardHookCallback;
            _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _hookProc, GetModuleHandle(null), 0);
            if (_hook == IntPtr.Zero)
            {
                Log("hook install failed error=" + Marshal.GetLastWin32Error());
                return 1;
            }
            _mouseHookProc = MouseHookCallback;
            _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseHookProc, GetModuleHandle(null), 0);
            if (_mouseHook == IntPtr.Zero)
            {
                Log("mouse hook install failed error=" + Marshal.GetLastWin32Error());
                UnhookWindowsHookEx(_hook);
                _hook = IntPtr.Zero;
                return 1;
            }

            // The share watchdog talks only to MoonlightWeb on this machine,
            // whose certificate is self-signed. The process has no app.config,
            // so enable TLS 1.2 explicitly.
            ServicePointManager.SecurityProtocol =
                SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11 | SecurityProtocolType.Tls;
            ServicePointManager.ServerCertificateValidationCallback =
                delegate(object sender, X509Certificate certificate, X509Chain chain, SslPolicyErrors errors)
                {
                    HttpWebRequest r = sender as HttpWebRequest;
                    if (r == null || r.RequestUri == null) return false;
                    return r.RequestUri.Host == "127.0.0.1" || r.RequestUri.Host == "localhost";
                };
            _watchStop = new ManualResetEvent(false);
            _watchThread = new Thread(ShareWatchLoop);
            _watchThread.IsBackground = true;
            _watchThread.Name = "ShareWatch";
            _watchThread.Start();

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 150;
            _timer.Tick += delegate { Tick(); };
            _timer.Start();
            Log("guard ready");

            try
            {
                Application.Run(new ApplicationContext());
            }
            finally
            {
                _timer.Stop();
                _timer.Dispose();
                if (_watchStop != null) _watchStop.Set();
                if (_overlay != null)
                {
                    try
                    {
                        _overlay.Close();
                        _overlay.Dispose();
                    }
                    catch
                    {
                    }
                    _overlay = null;
                }
                if (_mouseHook != IntPtr.Zero)
                {
                    UnhookWindowsHookEx(_mouseHook);
                    _mouseHook = IntPtr.Zero;
                }
                UnhookWindowsHookEx(_hook);
                _hook = IntPtr.Zero;
                Log("exit");
            }
        }
        return 0;
    }

    private static void Tick()
    {
        try
        {
            if (!_firstTickLogged)
            {
                _firstTickLogged = true;
                Log("first tick");
            }
            DateTime now = DateTime.UtcNow;
            Screen virtualScreen = _simulateVirtual ? Screen.PrimaryScreen : FindVirtualScreen();

            if (virtualScreen != null)
            {
                if (!_streamKnown)
                {
                    _streamKnown = true;
                    _seenWindowThisStream = false;
                    _closing = false;
                    _enforcedLogged = false;
                    _topmostLogged = false;
                    _focusLogged = false;
                    Log("virtual display detected bounds=" + virtualScreen.Bounds);
                }
                _streamScreen = virtualScreen;
                _virtualMissingSince = DateTime.MinValue;
                ActiveTick(now, virtualScreen);
                return;
            }

            if (_streamKnown)
            {
                if (_virtualMissingSince == DateTime.MinValue) _virtualMissingSince = now;
                if ((now - _virtualMissingSince).TotalSeconds < 4.0)
                {
                    // The display is being re-applied (mode change) or turned off.
                    // Keep blocking remote keys until it settles.
                    _engaged = true;
                    return;
                }
                EndStream(now);
                return;
            }

            IdleTick(now);
        }
        catch (Exception ex)
        {
            Log("tick error: " + ex.Message);
        }
    }

    private static void ActiveTick(DateTime now, Screen screen)
    {
        RefreshTargetPids();
        IntPtr win = FindTargetWindow();
        bool overlayVisible = _overlay != null && _overlay.Visible;

        if (win != IntPtr.Zero)
        {
            if (!_seenWindowThisStream)
            {
                _seenWindowThisStream = true;
                Log("target window found");
            }
            if (overlayVisible)
            {
                bool guardHadFocus = IsOwnForeground();
                _overlay.Hide();
                if (guardHadFocus) ForceForeground(win);
            }
            EnforceFullscreen(win, screen, now);
        }
        else
        {
            ShowOverlay(screen, _seenWindowThisStream ? TextClosed : TextStarting);
        }
        _engaged = true;

        // Take the stream display back from any other window that has focus
        // there. This runs every tick, whether or not remote input arrived, so
        // a window opened at the PC (Start menu, Task View, a dialog) cannot
        // sit on the stream. The owner's windows on a physical screen are not
        // touched.
        IntPtr fg = GetForegroundWindow();
        if (fg != IntPtr.Zero && !IsSafeForeground(fg) && IsOnScreen(fg, screen))
        {
            if (IsAppWindow(fg)) ShowWindow(fg, SW_MINIMIZE);
            IntPtr back = IntPtr.Zero;
            if (_overlay != null && _overlay.Visible) back = _overlay.Handle;
            else if (win != IntPtr.Zero) back = win;
            if (back != IntPtr.Zero) ForceForeground(back);
            if (!_focusLogged)
            {
                _focusLogged = true;
                Log("took the stream display back from another window");
            }
        }
    }

    private static void EndStream(DateTime now)
    {
        _streamKnown = false;
        _engaged = false;
        _virtualMissingSince = DateTime.MinValue;
        if (_overlay != null && _overlay.Visible) _overlay.Hide();
        RefreshTargetPids();
        IntPtr win = FindTargetWindow();
        _seenWindowThisStream = false;
        if (win != IntPtr.Zero)
        {
            _closing = true;
            _closeDeadline = now.AddSeconds(2.5);
            Log("virtual display gone; asking Roblox to close");
            PostMessage(win, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        }
        else
        {
            Log("virtual display gone; idle");
        }
    }

    private static void IdleTick(DateTime now)
    {
        _engaged = false;
        if (_overlay != null && _overlay.Visible) _overlay.Hide();
        if (!_closing) return;

        RefreshTargetPids();
        IntPtr win = FindTargetWindow();
        if (win != IntPtr.Zero && now < _closeDeadline) return;

        if (win != IntPtr.Zero)
        {
            KillTargets();
            Log("Roblox killed after virtual display ended");
        }
        else
        {
            Log("Roblox closed after virtual display ended");
        }
        _closing = false;
    }

    private static void KillTargets()
    {
        try
        {
            foreach (Process p in Process.GetProcessesByName(_target))
            {
                try
                {
                    p.Kill();
                }
                catch
                {
                }
            }
        }
        catch
        {
        }
    }

    private static Screen FindVirtualScreen()
    {
        foreach (Screen screen in Screen.AllScreens)
        {
            DISPLAY_DEVICE dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(screen.DeviceName, 0, ref dd, 0)) continue;
            string id = ((dd.DeviceID ?? "") + " " + (dd.DeviceString ?? "")).ToUpperInvariant();
            if (id.Contains("MTT1337") || id.Contains("VDD BY MTT") || id.Contains("MOONLIGHTWEB"))
            {
                return screen;
            }
        }
        return null;
    }

    private static void RefreshTargetPids()
    {
        _targetPids.Clear();
        try
        {
            foreach (Process p in Process.GetProcessesByName(_target))
            {
                try
                {
                    _targetPids.Add((uint)p.Id);
                }
                catch
                {
                }
            }
        }
        catch
        {
        }
    }

    private static IntPtr FindTargetWindow()
    {
        if (_targetPids.Count == 0) return IntPtr.Zero;
        IntPtr best = IntPtr.Zero;
        long bestArea = 0;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (!_targetPids.Contains(pid)) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            long w = Math.Max(0, r.Right - r.Left);
            long ht = Math.Max(0, r.Bottom - r.Top);
            long area = w * ht;
            if (area > bestArea)
            {
                bestArea = area;
                best = h;
            }
            return true;
        }, IntPtr.Zero);
        return bestArea > 0 ? best : IntPtr.Zero;
    }

    private static long GetStyle(IntPtr hWnd)
    {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_STYLE).ToInt64() & 0xFFFFFFFFL;
        return (uint)GetWindowLong32(hWnd, GWL_STYLE);
    }

    private static void SetStyle(IntPtr hWnd, long style)
    {
        if (IntPtr.Size == 8)
        {
            SetWindowLongPtr64(hWnd, GWL_STYLE, new IntPtr(style & 0xFFFFFFFFL));
        }
        else
        {
            SetWindowLong32(hWnd, GWL_STYLE, unchecked((int)(uint)style));
        }
    }

    private static void EnforceFullscreen(IntPtr win, Screen screen, DateTime now)
    {
        if (IsIconic(win))
        {
            ShowWindow(win, SW_RESTORE);
        }
        Rectangle b = screen.Bounds;
        RECT r;
        GetWindowRect(win, out r);
        long style = GetStyle(win);
        bool fills = r.Left == b.Left && r.Top == b.Top && r.Right == b.Right && r.Bottom == b.Bottom;
        bool borderless = (style & (WS_CAPTION | WS_THICKFRAME | WS_BORDER)) == 0;
        if (!fills || !borderless)
        {
            long next = style & ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU | WS_BORDER | WS_DLGFRAME);
            next = (next | WS_POPUP | WS_VISIBLE) & 0xFFFFFFFFL;
            SetStyle(win, next);
            SetWindowPos(win, HWND_TOPMOST, b.Left, b.Top, b.Width, b.Height,
                SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOOWNERZORDER);
            _lastTopmostAt = now;
            if (!_enforcedLogged)
            {
                _enforcedLogged = true;
                Log("Roblox set to borderless fullscreen on " + b);
            }
        }
        else if ((now - _lastTopmostAt).TotalSeconds >= 1.0)
        {
            SetWindowPos(win, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            _lastTopmostAt = now;
            if (!_topmostLogged)
            {
                _topmostLogged = true;
                Log("Roblox kept topmost");
            }
        }
    }

    private static bool IsOwnForeground()
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return false;
        uint fgPid;
        GetWindowThreadProcessId(fg, out fgPid);
        return fgPid == _ownPid;
    }

    private static bool IsSafeForeground(IntPtr fg)
    {
        if (fg == IntPtr.Zero) return true;
        uint fgPid;
        GetWindowThreadProcessId(fg, out fgPid);
        return fgPid == _ownPid || _targetPids.Contains(fgPid);
    }

    private static bool IsOnScreen(IntPtr hWnd, Screen screen)
    {
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return false;
        int cx = (r.Left + r.Right) / 2;
        int cy = (r.Top + r.Bottom) / 2;
        return cx >= screen.Bounds.Left && cx < screen.Bounds.Right &&
               cy >= screen.Bounds.Top && cy < screen.Bounds.Bottom;
    }

    private static bool IsAppWindow(IntPtr hWnd)
    {
        StringBuilder cls = new StringBuilder(128);
        GetClassName(hWnd, cls, cls.Capacity);
        string name = cls.ToString();
        if (name.StartsWith("Shell_", StringComparison.OrdinalIgnoreCase)) return false;
        if (name.Equals("Progman", StringComparison.OrdinalIgnoreCase)) return false;
        if (name.Equals("WorkerW", StringComparison.OrdinalIgnoreCase)) return false;
        if (name.StartsWith("Windows.UI.Core", StringComparison.OrdinalIgnoreCase)) return false;
        if (name.StartsWith("ApplicationManager_", StringComparison.OrdinalIgnoreCase)) return false;
        return true;
    }

    private static void ForceForeground(IntPtr target)
    {
        if (_noFocusOps || target == IntPtr.Zero) return;
        IntPtr fg = GetForegroundWindow();
        if (fg == target) return;
        uint fgPid;
        uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
        uint me = GetCurrentThreadId();
        bool attached = false;
        if (fgThread != 0 && fgThread != me)
        {
            attached = AttachThreadInput(me, fgThread, true);
        }
        try
        {
            SetForegroundWindow(target);
        }
        finally
        {
            if (attached) AttachThreadInput(me, fgThread, false);
        }
    }

    private static void ShowOverlay(Screen screen, string text)
    {
        if (_overlay == null)
        {
            _overlay = new OverlayForm();
        }
        Rectangle b = screen.Bounds;
        _overlay.SetText(text);
        if (_overlay.Visible)
        {
            if (_overlay.Bounds != b) _overlay.Bounds = b;
            return;
        }
        _overlay.Bounds = b;
        _overlay.Show();
        _overlay.Bounds = b;
        if (!_noFocusOps)
        {
            _overlay.Activate();
            ForceForeground(_overlay.Handle);
        }
        _overlay.Refresh();
        Log("cover shown on virtual display bounds=" + b + (text == TextClosed ? " (closed)" : ""));
    }

    private static bool IsEscapeKey(int vk, bool alt, bool ctrl)
    {
        if (vk == 0x5B || vk == 0x5C) return true; // left/right Windows key
        if (vk == 0x5D) return true; // Apps key
        if (vk == 0x2C) return true; // Print Screen
        if (vk == 0x7B) return true; // F11
        if (vk == 0x09 && alt) return true; // Alt+Tab, Ctrl+Alt+Tab
        if (vk == 0x1B && (alt || ctrl)) return true; // Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc
        if (vk == 0x73 && alt) return true; // Alt+F4
        if (vk == 0x0D && alt) return true; // Alt+Enter
        if (vk == 0x20 && alt) return true; // Alt+Space
        return false;
    }

    private static bool ShouldBlockInjected(int vk, bool injected, bool alt, bool ctrl, bool foreignForeground)
    {
        if (!injected) return false;
        if (IsEscapeKey(vk, alt, ctrl)) return true;
        return foreignForeground;
    }

    // Remote mouse presses and wheel events may only reach Roblox or the
    // guard's own cover. Physical mouse input is never filtered.
    private static bool ShouldBlockInjectedMouse(bool injected, bool pressOrWheel, bool foreignTarget)
    {
        return injected && pressOrWheel && foreignTarget;
    }

    private static bool IsMousePressMessage(int msg)
    {
        return msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN ||
               msg == WM_XBUTTONDOWN || msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL;
    }

    private static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0 && _engaged)
            {
                KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                bool injected = (info.flags & 0x12) != 0; // LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED
                if (injected)
                {
                    bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
                    bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
                    bool foreign = !IsSafeForeground(GetForegroundWindow());
                    if (ShouldBlockInjected((int)info.vkCode, injected, alt, ctrl, foreign))
                    {
                        return (IntPtr)1;
                    }
                }
            }
        }
        catch
        {
        }
        return CallNextHookEx(_hook, nCode, wParam, lParam);
    }

    private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0 && _engaged)
            {
                int msg = wParam.ToInt32();
                if (IsMousePressMessage(msg))
                {
                    MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    bool injected = (info.flags & 0x03) != 0; // LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED
                    if (injected)
                    {
                        IntPtr at = WindowFromPoint(info.pt);
                        bool foreignTarget = at == IntPtr.Zero || !IsSafeForeground(at);
                        if (ShouldBlockInjectedMouse(injected, true, foreignTarget))
                        {
                            return (IntPtr)1;
                        }
                    }
                }
            }
        }
        catch
        {
        }
        return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
    }

    // ── Share watchdog ──────────────────────────────────────────────────────
    // The invitation flow starts Roblox on the MoonlightWeb virtual display.
    // MoonlightWeb also lets an invited player join a stream the owner started
    // on the same host; multi_session_enabled:false does not change that path.
    // If a shared player slot streams while the Roblox virtual display is not
    // present, the guard revokes that invitation. Fail closed: a false alarm
    // only ends the invitation.

    private static void ShareWatchLoop()
    {
        while (true)
        {
            if (_watchStop != null && _watchStop.WaitOne(1000)) return;
            try
            {
                ShareWatchTick(DateTime.UtcNow);
            }
            catch (Exception ex)
            {
                LogOnce("share watch error: " + ex.Message);
            }
        }
    }

    private static void ShareWatchTick(DateTime now)
    {
        RevokeSlotsWithPinFailures(now);
        if (_engaged)
        {
            _shareStreamSince.Clear();
            return;
        }
        List<int> streaming = FetchStreamingShareSlots();
        if (streaming == null) return;
        if (_simulatedShareSlot >= 2 && !streaming.Contains(_simulatedShareSlot))
            streaming.Add(_simulatedShareSlot);

        List<int> gone = new List<int>();
        foreach (KeyValuePair<int, DateTime> kv in _shareStreamSince)
        {
            if (!streaming.Contains(kv.Key)) gone.Add(kv.Key);
        }
        foreach (int s in gone)
        {
            _shareStreamSince.Remove(s);
            Log("share watch: slot " + s + " stream ended before revoke");
        }

        foreach (int s in streaming)
        {
            DateTime since;
            if (!_shareStreamSince.TryGetValue(s, out since))
            {
                since = now;
                _shareStreamSince[s] = since;
                Log("share watch: slot " + s + " is streaming without the Roblox display");
            }
            if ((now - since).TotalSeconds < ShareGraceSeconds) continue;
            DateTime retryAfter;
            if (_shareRetryAfter.TryGetValue(s, out retryAfter) && now < retryAfter) continue;
            if (_dryRunShareWatch)
            {
                Log("share watch dry-run: would revoke slot " + s);
                _shareStreamSince.Remove(s);
                continue;
            }
            if (DeactivateShareSlot(s))
            {
                Log("share watch: revoked slot " + s + " invitation (no Roblox display for " + (int)ShareGraceSeconds + " s)");
                _shareStreamSince.Remove(s);
                _shareRetryAfter.Remove(s);
            }
            else
            {
                _shareRetryAfter[s] = now.AddSeconds(10);
            }
        }
    }

    private static List<int> FetchStreamingShareSlots()
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://127.0.0.1/api/share/status");
            req.Method = "GET";
            req.Timeout = 2000;
            req.ReadWriteTimeout = 2000;
            req.KeepAlive = false;
            req.Proxy = null;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                string body = reader.ReadToEnd();
                string parseError;
                object[] arr = ParseShareSlots(body, out parseError);
                if (arr == null)
                {
                    LogOnce("share watch: status read failed: " + parseError);
                    return null;
                }
                List<int> streaming = new List<int>();
                foreach (object o in arr)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d == null) continue;
                    object slotObj, streamObj, stateObj;
                    if (!d.TryGetValue("slot", out slotObj) || !d.TryGetValue("streaming", out streamObj)) continue;
                    int slot = Convert.ToInt32(slotObj);
                    if (slot < 2) continue;
                    bool isStreaming = streamObj is bool && (bool)streamObj;
                    string state = d.TryGetValue("state", out stateObj) ? Convert.ToString(stateObj) : "";
                    if (isStreaming && state != "off") streaming.Add(slot);
                }
                LogOnce("share watch: connected");
                return streaming;
            }
        }
        catch (Exception ex)
        {
            LogOnce("share watch: status read failed: " + ex.Message);
            return null;
        }
    }

    // Both share-state readers take the "slots" array out of a MoonlightWeb
    // JSON document (the status reply or share.json).
    private static object[] ParseShareSlots(string json, out string error)
    {
        error = null;
        try
        {
            JavaScriptSerializer js = new JavaScriptSerializer();
            Dictionary<string, object> root = js.DeserializeObject(json) as Dictionary<string, object>;
            if (root == null)
            {
                error = "unexpected share state format";
                return null;
            }
            object slotsObj;
            if (!root.TryGetValue("slots", out slotsObj) || !(slotsObj is object[]))
            {
                error = "share state has no slots";
                return null;
            }
            return (object[])slotsObj;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return null;
        }
    }

    // If share.json cannot be read or no longer has the expected layout, the
    // wrong-PIN revoke is off until it can. Repeat that warning at most every
    // 5 minutes so a silent fail-open cannot hide in the log for long.
    private static void WarnPinWatch(string message)
    {
        DateTime now = DateTime.UtcNow;
        if (now < _pinWatchWarnAfter) return;
        _pinWatchWarnAfter = now.AddMinutes(5);
        Log(message);
    }

    // MoonlightWeb records the wrong-PIN count of each active invitation in
    // its share state (slots[].activation.pinFailures). The count rises with
    // every wrong PIN, stays through the PIN lockout, and resets on a correct
    // PIN or a new activation. The file is in the owner's profile (%APPDATA%),
    // which this guard can read because it runs as the owner.
    private static Dictionary<int, int> FetchSharePinFailures()
    {
        try
        {
            string path = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                "MoonlightWeb", "MoonlightWeb", "share.json");
            string body;
            using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader reader = new StreamReader(fs, Encoding.UTF8))
            {
                body = reader.ReadToEnd();
            }
            string parseError;
            object[] arr = ParseShareSlots(body, out parseError);
            if (arr == null)
            {
                WarnPinWatch("share watch: pin watch cannot read share state: " + parseError);
                return null;
            }
            Dictionary<int, int> failures = new Dictionary<int, int>();
            foreach (object o in arr)
            {
                Dictionary<string, object> d = o as Dictionary<string, object>;
                if (d == null) continue;
                object slotObj, actObj;
                if (!d.TryGetValue("slot", out slotObj) || !d.TryGetValue("activation", out actObj)) continue;
                int slot = Convert.ToInt32(slotObj);
                if (slot < 2) continue;
                Dictionary<string, object> act = actObj as Dictionary<string, object>;
                if (act == null) continue;
                object failObj;
                if (!act.TryGetValue("pinFailures", out failObj) || failObj == null)
                {
                    WarnPinWatch("share watch: pin watch cannot read pinFailures for slot " + slot + " (share.json layout changed?)");
                    return null;
                }
                int count = Convert.ToInt32(failObj);
                if (count > 0) failures[slot] = count;
            }
            LogOnce("share watch: pin watch connected");
            return failures;
        }
        catch (Exception ex)
        {
            WarnPinWatch("share watch: pin watch cannot read share state: " + ex.Message);
            return null;
        }
    }

    private static void RevokeSlotsWithPinFailures(DateTime now)
    {
        Dictionary<int, int> failures = FetchSharePinFailures();
        if (failures == null) return;
        foreach (KeyValuePair<int, int> kv in failures)
        {
            int slot = kv.Key;
            int count = kv.Value;
            if (count < SharePinFailureLimit) continue;
            DateTime retryAfter;
            if (_shareRetryAfter.TryGetValue(slot, out retryAfter) && now < retryAfter) continue;
            if (_dryRunShareWatch)
            {
                if (_pinDryRunLogged.Add(slot))
                {
                    Log("share watch dry-run: would revoke slot " + slot + " invitation (" + count + " wrong PINs)");
                }
                continue;
            }
            if (DeactivateShareSlot(slot))
            {
                Log("share watch: revoked slot " + slot + " invitation (" + count + " wrong PINs)");
                _shareStreamSince.Remove(slot);
                _shareRetryAfter.Remove(slot);
            }
            else
            {
                _shareRetryAfter[slot] = now.AddSeconds(10);
            }
        }
    }

    private static bool DeactivateShareSlot(int slot)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(
                "https://127.0.0.1/api/share/slots/" + slot + "/deactivate");
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 3000;
            req.ReadWriteTimeout = 3000;
            req.KeepAlive = false;
            req.Proxy = null;
            req.ServicePoint.Expect100Continue = false;
            byte[] data = Encoding.UTF8.GetBytes("{}");
            req.ContentLength = data.Length;
            using (Stream rs = req.GetRequestStream())
            {
                rs.Write(data, 0, data.Length);
            }
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            {
                int code = (int)resp.StatusCode;
                if (code >= 200 && code < 300) return true;
                LogOnce("share watch: revoke slot " + slot + " answered " + code);
                return false;
            }
        }
        catch (Exception ex)
        {
            LogOnce("share watch: revoke slot " + slot + " failed: " + ex.Message);
            return false;
        }
    }

    private sealed class OverlayForm : Form
    {
        private readonly Label _label;

        public OverlayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = Color.FromArgb(8, 10, 18);
            Text = "Starting Roblox";
            _label = new Label();
            _label.Text = TextStarting;
            _label.Dock = DockStyle.Fill;
            _label.TextAlign = ContentAlignment.MiddleCenter;
            _label.ForeColor = Color.FromArgb(220, 224, 240);
            _label.Font = new Font("Segoe UI", 24f, FontStyle.Regular);
            Controls.Add(_label);
        }

        public void SetText(string text)
        {
            if (_label.Text != text) _label.Text = text;
        }
    }
}
