using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Asterism.Desktop;

/// <summary>Win32 helpers: title bar theme, taskbar flashing and single-instance activation.</summary>
internal static class NativeMethods
{
    // Window property that lets a second instance find the main window regardless of its title.
    private const string MainWindowMarker = "Asterism.Desktop.MainWindow";

    private const int SW_RESTORE = 9;
    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    private const int DWMWA_CAPTION_COLOR = 35;
    private const uint FLASHW_STOP = 0;
    private const uint FLASHW_TRAY = 0x2;
    private const uint FLASHW_TIMERNOFG = 0xC;
    private const uint SWP_NOSIZE = 0x1;
    private const uint SWP_NOMOVE = 0x2;
    private const uint SWP_NOZORDER = 0x4;
    private const uint SWP_NOACTIVATE = 0x10;
    private const uint SWP_FRAMECHANGED = 0x20;
    private const uint SWP_NOOWNERZORDER = 0x200;

    /// <summary>Light or dark title bar (caption buttons and text) with the given caption colour.</summary>
    public static void SetTitleBarTheme(IntPtr hwnd, bool dark, Color caption)
    {
        // Failures are expected on Windows 10, where these attributes are partly or wholly unsupported.
        int enabled = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
        int colorRef = caption.R | (caption.G << 8) | (caption.B << 16);
        _ = DwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, ref colorRef, sizeof(int));
        // A change while the window is shown is only painted after a frame change (Windows 10 in particular).
        SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
    }

    /// <summary>Whether Windows is set to the light app mode (Settings, Personalization, Colors).</summary>
    public static bool AppsUseLightTheme()
    {
        try
        {
            using RegistryKey? key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int value && value != 0;
        }
        catch (Exception ex) when (ex is System.Security.SecurityException or UnauthorizedAccessException or IOException)
        {
            return false; // unknown: keep the dark look the app always had
        }
    }

    public static void MarkAsMainWindow(IntPtr hwnd) => SetProp(hwnd, MainWindowMarker, new IntPtr(1));

    public static void UnmarkMainWindow(IntPtr hwnd) => RemoveProp(hwnd, MainWindowMarker);

    /// <summary>Restores and focuses the window of the instance that is already running.</summary>
    public static bool ActivateMainWindow(TimeSpan timeout)
    {
        // The running instance may still be creating its window, so look for it for a little while.
        long deadline = Environment.TickCount64 + (long)timeout.TotalMilliseconds;
        while (true)
        {
            IntPtr hwnd = FindMainWindow();
            if (hwnd != IntPtr.Zero)
            {
                if (IsIconic(hwnd))
                {
                    ShowWindow(hwnd, SW_RESTORE);
                }

                // Allowed because this freshly launched process holds the user's foreground rights.
                SetForegroundWindow(hwnd);
                return true;
            }

            if (Environment.TickCount64 >= deadline)
            {
                return false;
            }

            Thread.Sleep(100);
        }
    }

    public static bool IsForeground(IntPtr hwnd) => GetForegroundWindow() == hwnd;

    public static void FlashUntilForeground(IntPtr hwnd) => Flash(hwnd, FLASHW_TRAY | FLASHW_TIMERNOFG);

    public static void StopFlashing(IntPtr hwnd) => Flash(hwnd, FLASHW_STOP);

    private static void Flash(IntPtr hwnd, uint flags)
    {
        var info = new FLASHWINFO
        {
            cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(),
            hwnd = hwnd,
            dwFlags = flags,
            uCount = uint.MaxValue,
        };
        FlashWindowEx(ref info);
    }

    private static IntPtr FindMainWindow()
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((hwnd, _) =>
        {
            if (GetProp(hwnd, MainWindowMarker) == IntPtr.Zero)
            {
                return true;
            }

            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FlashWindowEx(ref FLASHWINFO info);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr hwnd, int command);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetProp(IntPtr hwnd, string name, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetProp(IntPtr hwnd, string name);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr RemoveProp(IntPtr hwnd, string name);
}
