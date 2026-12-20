// Roblox containment guard for MoonlightWeb host-app streams.
//
// MoonlightWeb opens the Roblox host app on its virtual display ("VDD by MTT")
// and makes that display primary for the stream. Windows puts its taskbar,
// Start menu and every new window there, so without this guard a remote
// viewer could leave Roblox with the Windows key or Alt+Tab and use the
// owner's desktop. This guard runs as the owner in the desktop session and is
// resident from logon (also started by launch-roblox.cmd if it is not
// running). It acts only while the MTT virtual display is present, i.e. while
// a virtual-display stream is on:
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
//    typing cannot reach the owner's apps, and takes the stream display back
//    if another window opens on it; it does not take focus from the owner's
//    windows on a physical screen;
//  * if Roblox closes while the stream is still connected, covers the
//    virtual display with "Roblox closed" and keeps blocking remote escape
//    keys until the stream ends;
//  * closes Roblox when the virtual display goes away (stream ended).
//
// Options (used by tests; nothing starts it with these in normal use):
//   --watch <process name>   target process (default RobloxPlayerBeta)
//   --simulate-virtual       treat the primary screen as the virtual display
//                            and skip focus operations (hidden-desktop test)
//
// Build: csc.exe /nologo /target:winexe /out:roblox-guard.exe roblox-guard.cs

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class RobloxGuard
{
    private const int WH_KEYBOARD_LL = 13;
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

    private const string TextStarting = "Starting Roblox...\r\n\r\nPlease wait.";
    private const string TextClosed = "Roblox closed.\r\n\r\nLeave the stream page to end your session.";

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
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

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
    private static System.Windows.Forms.Timer _timer;
    private static string _target = "RobloxPlayerBeta";
    private static string _logPath;
    private static uint _ownPid;
    private static bool _simulateVirtual;
    private static bool _noFocusOps;

    private static readonly HashSet<uint> _targetPids = new HashSet<uint>();
    private static bool _engaged;
    private static bool _streamKnown;
    private static Screen _streamScreen;
    private static bool _seenWindowThisStream;
    private static bool _closing;
    private static bool _wantRefocus;
    private static bool _firstTickLogged;
    private static bool _enforcedLogged;
    private static bool _topmostLogged;
    private static bool _focusLogged;
    private static DateTime _virtualMissingSince = DateTime.MinValue;
    private static DateTime _lastTopmostAt = DateTime.MinValue;
    private static DateTime _closeDeadline = DateTime.MinValue;
    private static OverlayForm _overlay;

    private static void Log(string message)
    {
        try
        {
            File.AppendAllText(_logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine);
        }
        catch
        {
        }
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

            _hookProc = HookCallback;
            _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _hookProc, GetModuleHandle(null), 0);
            if (_hook == IntPtr.Zero)
            {
                Log("hook install failed error=" + Marshal.GetLastWin32Error());
                return 1;
            }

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

        if (_overlay != null && _overlay.Visible)
        {
            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero && !IsSafeForeground(fg) && IsOnScreen(fg, screen) && IsAppWindow(fg))
            {
                ForceForeground(_overlay.Handle);
            }
        }

        if (_wantRefocus)
        {
            _wantRefocus = false;
            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero && !IsSafeForeground(fg) && IsOnScreen(fg, screen))
            {
                if (IsAppWindow(fg)) ShowWindow(fg, SW_MINIMIZE);
                if (_overlay != null && _overlay.Visible)
                {
                    ForceForeground(_overlay.Handle);
                }
                else if (win != IntPtr.Zero)
                {
                    ForceForeground(win);
                }
                if (!_focusLogged)
                {
                    _focusLogged = true;
                    Log("took the stream display back from another window");
                }
            }
        }
    }

    private static void EndStream(DateTime now)
    {
        _streamKnown = false;
        _engaged = false;
        _wantRefocus = false;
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
        _wantRefocus = false;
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

    private static bool ShouldBlockInjected(int vk, bool injected, bool alt, bool ctrl, bool foreignForeground, out bool wantRefocus)
    {
        wantRefocus = false;
        if (!injected) return false;
        wantRefocus = foreignForeground;
        if (IsEscapeKey(vk, alt, ctrl)) return true;
        return foreignForeground;
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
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
                    bool wantRefocus;
                    if (ShouldBlockInjected((int)info.vkCode, injected, alt, ctrl, foreign, out wantRefocus))
                    {
                        if (wantRefocus) _wantRefocus = true;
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
