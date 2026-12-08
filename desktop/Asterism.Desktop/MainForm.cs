using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Asterism.Desktop;

/// <summary>The application window: the daemon's web UI hosted in WebView2.</summary>
internal sealed class MainForm : Form
{
    private const string AppTitle = "Asterism";
    // The version comes from the project file, so it cannot fall behind it again.
    private static readonly string UserAgentSuffix = $" AsterismDesktop/{typeof(MainForm).Assembly.GetName().Version?.ToString(3) ?? "0"}";

    // The page's own colours (src/web/styles.css): background, and the icon bar / tab bar for the caption.
    private static readonly Color DarkBackground = Color.FromArgb(0x0A, 0x0E, 0x18);
    private static readonly Color DarkCaption = Color.FromArgb(0x0F, 0x14, 0x22);
    private static readonly Color LightBackground = Color.FromArgb(0xF4, 0xF6, 0xFB);
    private static readonly Color LightCaption = Color.FromArgb(0xFF, 0xFF, 0xFF);
    private static readonly Size MinimumLogicalSize = new(960, 600);
    private static readonly Size DefaultLogicalSize = new(1440, 900);
    private static readonly JsonSerializerOptions MessageJsonOptions = new() { PropertyNameCaseInsensitive = true };

    private readonly DaemonLauncher launcher;
    private readonly string placementPath;
    private readonly WebView2 webView = new() { Dock = DockStyle.Fill };
    private readonly CancellationTokenSource closing = new();
    private readonly bool devToolsEnabled = Environment.GetEnvironmentVariable("ASTERISM_DEVTOOLS") == "1";

    private DaemonEndpoint? endpoint;  // the daemon whose page is (or was last) loaded
    private ulong? appNavigationId;    // latest navigation to the daemon's origin, so its failure can be reported
    private bool starting;
    private bool wasMaximized;
    private string themeChoice;        // "system", "light" or "dark": what the page last reported
    private bool dark;                 // what that choice resolves to now

    public MainForm(DaemonLauncher launcher)
    {
        this.launcher = launcher;
        placementPath = Path.Combine(launcher.DataDir, "desktop.json");
        WindowPlacement? saved = WindowPlacement.Load(placementPath);

        // Until the page reports its theme, use the one it had last time (System by default).
        themeChoice = saved?.Theme is "light" or "dark" ? saved.Theme : "system";
        dark = ResolveDark(themeChoice);

        Text = AppTitle;
        BackColor = dark ? DarkBackground : LightBackground;
        if (LoadAppIcon() is { } icon)
        {
            Icon = icon;
        }

        AutoScaleMode = AutoScaleMode.None; // sizes below are scaled for DPI by hand
        ApplyInitialBounds(saved);

        webView.DefaultBackgroundColor = BackColor;
        webView.KeyDown += OnWebViewKeyDown;
        Controls.Add(webView);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        NativeMethods.SetTitleBarTheme(Handle, dark, dark ? DarkCaption : LightCaption);
        NativeMethods.MarkAsMainWindow(Handle);
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        NativeMethods.UnmarkMainWindow(Handle);
        base.OnHandleDestroyed(e);
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            await InitializeWebViewAsync();
        }
        catch (Exception ex)
        {
            if (closing.IsCancellationRequested)
            {
                return;
            }

            MessageBox.Show(this, $"The embedded browser (WebView2) could not start.\n\n{ex.Message}",
                AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        await StartAsync();
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (WindowState != FormWindowState.Minimized)
        {
            wasMaximized = WindowState == FormWindowState.Maximized;
        }
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        base.OnDpiChanged(e);
        MinimumSize = Fit(ScaleToDpi(MinimumLogicalSize, e.DeviceDpiNew), Screen.FromControl(this).WorkingArea.Size);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel)
        {
            return;
        }

        // Only the window goes away; the daemon and its sessions keep running.
        closing.Cancel();
        Rectangle normal = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        bool maximized = WindowState == FormWindowState.Maximized
            || (WindowState == FormWindowState.Minimized && wasMaximized);
        new WindowPlacement(normal.X, normal.Y, normal.Width, normal.Height, maximized) { Theme = themeChoice }.Save(placementPath);
    }

    private void ApplyInitialBounds(WindowPlacement? saved)
    {
        StartPosition = FormStartPosition.Manual;
        Rectangle workArea = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(Point.Empty, DefaultLogicalSize);
        MinimumSize = Fit(ScaleToDpi(MinimumLogicalSize, DeviceDpi), workArea.Size);

        if (saved is { IsOnScreen: true })
        {
            Bounds = saved.Bounds;
            WindowState = saved.Maximized ? FormWindowState.Maximized : FormWindowState.Normal;
            return;
        }

        Size size = Fit(ScaleToDpi(DefaultLogicalSize, DeviceDpi), workArea.Size);
        Bounds = new Rectangle(
            workArea.X + (workArea.Width - size.Width) / 2,
            workArea.Y + (workArea.Height - size.Height) / 2,
            size.Width,
            size.Height);
    }

    private async Task InitializeWebViewAsync()
    {
        CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(
            userDataFolder: Path.Combine(launcher.DataDir, "webview2"));
        await webView.EnsureCoreWebView2Async(environment);

        CoreWebView2 core = webView.CoreWebView2;
        CoreWebView2Settings settings = core.Settings;
        settings.AreBrowserAcceleratorKeysEnabled = false; // Ctrl+W/T/N/R/F/L, F5, Ctrl+Tab... belong to the page (the terminal, or the app's own shortcuts)
        settings.IsZoomControlEnabled = false;
        settings.IsPinchZoomEnabled = false;
        settings.IsSwipeNavigationEnabled = false;
        settings.IsStatusBarEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.AreDefaultContextMenusEnabled = true;
        settings.AreDevToolsEnabled = devToolsEnabled;
        settings.UserAgent += UserAgentSuffix;

        core.NavigationStarting += OnNavigationStarting;
        core.NavigationCompleted += OnNavigationCompleted;
        core.NewWindowRequested += OnNewWindowRequested;
        core.PermissionRequested += OnPermissionRequested;
        core.WebMessageReceived += OnWebMessageReceived;
        core.ProcessFailed += OnProcessFailed;
    }

    /// <summary>Shows the loading page, makes sure the daemon is healthy, then signs in.</summary>
    private async Task StartAsync()
    {
        // One attempt at a time: a double-clicked Retry must not launch two daemons.
        if (starting || closing.IsCancellationRequested)
        {
            return;
        }

        starting = true;
        try
        {
            ShowPage(Pages.Loading(dark));
            DaemonEndpoint started = await launcher.EnsureRunningAsync(closing.Token);
            if (closing.IsCancellationRequested)
            {
                return;
            }

            endpoint = started;
            webView.CoreWebView2.Navigate(started.LoginUrl);
        }
        catch (OperationCanceledException) when (closing.IsCancellationRequested)
        {
            // The window closed while waiting for the daemon.
        }
        catch (DaemonException ex)
        {
            ShowError(ex.Title, ex.Message);
        }
        catch (Exception ex)
        {
            ShowError("Asterism could not start", ex.Message);
        }
        finally
        {
            starting = false;
        }
    }

    private void ShowPage(string html)
    {
        if (!closing.IsCancellationRequested)
        {
            webView.CoreWebView2?.NavigateToString(html);
        }
    }

    private void ShowError(string title, string detail) => ShowPage(Pages.Error(title, detail, dark));

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (IsInlinePage(e.Uri))
        {
            // The loading and error pages only make sense when we show them, not via Back/Forward.
            e.Cancel = e.NavigationKind == CoreWebView2NavigationKind.BackOrForward;
            return;
        }

        if (IsAppUri(e.Uri))
        {
            appNavigationId = e.NavigationId;
            return;
        }

        e.Cancel = true;
        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out Uri? uri) && IsWebUri(uri))
        {
            OpenInBrowser(uri);
        }
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        // Cancelled navigations (external links, superseded loads) are not failures.
        if (e.IsSuccess || starting || e.NavigationId != appNavigationId
            || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled)
        {
            return;
        }

        string reason = e.HttpStatusCode > 0 ? $" (HTTP {e.HttpStatusCode})"
            : e.WebErrorStatus != CoreWebView2WebErrorStatus.Unknown ? $" ({e.WebErrorStatus})"
            : "";
        ShowError("Can't reach Asterism",
            $"The page failed to load{reason}. The service may have stopped; Retry starts it again.");
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true; // never open a second WebView window
        // WebView2 turns Edge's popup blocker off: without this, a page framed in the window (a file
        // preview) could open your browser at any address without a click.
        if (!e.IsUserInitiated)
        {
            return;
        }

        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out Uri? uri) && IsWebUri(uri))
        {
            OpenInBrowser(uri);
        }
    }

    private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        bool allowed = IsAppUri(e.Uri)
            && e.PermissionKind is CoreWebView2PermissionKind.ClipboardRead or CoreWebView2PermissionKind.Notifications;
        e.State = allowed ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        PageMessage? message;
        try
        {
            message = JsonSerializer.Deserialize<PageMessage>(e.WebMessageAsJson, MessageJsonOptions);
        }
        catch (JsonException)
        {
            return;
        }

        if (message?.Type == "retry")
        {
            // Only while our own error page is the window's page: never from the app, nor
            // from a page framed in it (file previews).
            if (IsInlinePage(e.Source) && IsInlinePage(webView.CoreWebView2?.Source ?? string.Empty))
            {
                _ = StartAsync();
            }

            return;
        }

        // Everything else must come from the daemon's page.
        if (message is null || !IsAppUri(e.Source))
        {
            return;
        }

        switch (message.Type)
        {
            case "attention":
                OnAttention(message.Active == true);
                break;
            case "title":
                Text = string.IsNullOrWhiteSpace(message.Text) ? AppTitle : $"{message.Text.Trim()} — {AppTitle}";
                break;
            case "theme":
                OnTheme(message.Choice, message.Resolved);
                break;
            case "openExternal":
                if (Uri.TryCreate(message.Url, UriKind.Absolute, out Uri? url) && IsWebUri(url))
                {
                    OpenInBrowser(url);
                }

                break;
        }
    }

    private void OnProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs e)
    {
        if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
        {
            ShowError("The page stopped unexpectedly", "Retry reloads it. Your sessions keep running in the service.");
        }
    }

    /// <summary>The page applied a theme: paint the title bar and background to match, and remember the choice.</summary>
    private void OnTheme(string? choice, string? resolved)
    {
        themeChoice = choice is "light" or "dark" ? choice : "system";
        bool nowDark = resolved switch
        {
            "dark" => true,
            "light" => false,
            _ => ResolveDark(themeChoice),
        };
        if (nowDark == dark)
        {
            return;
        }

        dark = nowDark;
        BackColor = dark ? DarkBackground : LightBackground;
        webView.DefaultBackgroundColor = BackColor;
        if (IsHandleCreated)
        {
            NativeMethods.SetTitleBarTheme(Handle, dark, dark ? DarkCaption : LightCaption);
        }
    }

    private static bool ResolveDark(string choice) => choice switch
    {
        "dark" => true,
        "light" => false,
        _ => !NativeMethods.AppsUseLightTheme(),
    };

    private void OnAttention(bool active)
    {
        if (!active)
        {
            NativeMethods.StopFlashing(Handle);
        }
        else if (!NativeMethods.IsForeground(Handle))
        {
            NativeMethods.FlashUntilForeground(Handle);
        }
    }

    private void OnWebViewKeyDown(object? sender, KeyEventArgs e)
    {
        // Browser accelerators are off, so F12 has to be wired up by hand when DevTools are enabled.
        if (devToolsEnabled && e.KeyData == Keys.F12)
        {
            webView.CoreWebView2?.OpenDevToolsWindow();
            e.Handled = true;
        }
    }

    private bool IsAppUri(string? uri) =>
        endpoint is not null && Uri.TryCreate(uri, UriKind.Absolute, out Uri? parsed) && endpoint.IsAppUri(parsed);

    // NavigateToString content shows up as about:blank or a data: URI depending on the runtime version.
    private static bool IsInlinePage(string uri) =>
        uri == "about:blank" || uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase);

    private static bool IsWebUri(Uri uri) => uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps;

    private static void OpenInBrowser(Uri uri)
    {
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            // No default browser registered; nothing useful to do.
        }
    }

    private static Icon? LoadAppIcon()
    {
        using Stream? stream = typeof(MainForm).Assembly.GetManifestResourceStream("Asterism.app.ico");
        return stream is null ? null : new Icon(stream);
    }

    private static Size ScaleToDpi(Size logical, int dpi) => new(logical.Width * dpi / 96, logical.Height * dpi / 96);

    private static Size Fit(Size size, Size limit) => new(Math.Min(size.Width, limit.Width), Math.Min(size.Height, limit.Height));

    private sealed record PageMessage(string? Type, bool? Active, string? Text, string? Url, string? Choice, string? Resolved);
}
