using System.Diagnostics;
using Microsoft.Web.WebView2.Core;

namespace AgentControlCenter.Desktop;

internal static class Program
{
    private const string AppTitle = "Agent Control Center";
    private const string MutexName = @"Local\AgentControlCenter.Desktop";
    private const string RuntimeDownloadUrl = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

    [STAThread]
    private static void Main()
    {
        using var instanceMutex = new Mutex(initiallyOwned: false, MutexName);
        if (!TryAcquire(instanceMutex, TimeSpan.Zero))
        {
            if (NativeMethods.ActivateMainWindow(TimeSpan.FromSeconds(5)))
            {
                return;
            }

            // No window showed up: the other instance is probably exiting, so take over once it has.
            if (!TryAcquire(instanceMutex, TimeSpan.FromSeconds(5)))
            {
                return;
            }
        }

        try
        {
            ApplicationConfiguration.Initialize();
            if (!IsWebView2RuntimeAvailable() || ResolveDataDir() is not { } dataDir)
            {
                return;
            }

            Application.Run(new MainForm(new DaemonLauncher(dataDir, AppContext.BaseDirectory)));
        }
        finally
        {
            instanceMutex.ReleaseMutex();
        }
    }

    private static bool TryAcquire(Mutex mutex, TimeSpan timeout)
    {
        try
        {
            return mutex.WaitOne(timeout);
        }
        catch (AbandonedMutexException)
        {
            return true; // a previous instance crashed; the mutex is ours now
        }
    }

    private static string? ResolveDataDir()
    {
        try
        {
            string dataDir = DaemonLauncher.ResolveDataDir();
            Directory.CreateDirectory(dataDir);
            return dataDir;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            MessageBox.Show($"The Agent Control Center data folder cannot be used.\n\n{ex.Message}",
                AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return null;
        }
    }

    private static bool IsWebView2RuntimeAvailable()
    {
        try
        {
            if (!string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()))
            {
                return true;
            }
        }
        catch (WebView2RuntimeNotFoundException)
        {
            // Fall through to the install prompt.
        }
        catch (Exception ex)
        {
            // For example WebView2Loader.dll failed to load: a packaging problem, not a missing runtime.
            MessageBox.Show($"Agent Control Center could not load WebView2.\n\n{ex.Message}",
                AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return false;
        }

        DialogResult answer = MessageBox.Show(
            "Agent Control Center needs the Microsoft Edge WebView2 Runtime, which is not installed.\n\n" +
            $"Get it from {RuntimeDownloadUrl}\n\nOpen the download page now?",
            AppTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Error);
        if (answer == DialogResult.Yes)
        {
            Process.Start(new ProcessStartInfo(RuntimeDownloadUrl) { UseShellExecute = true })?.Dispose();
        }

        return false;
    }
}
