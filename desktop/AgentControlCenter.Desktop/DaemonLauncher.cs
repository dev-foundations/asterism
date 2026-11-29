using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentControlCenter.Desktop;

/// <summary>A healthy daemon the window can sign in to.</summary>
internal sealed record DaemonEndpoint(int Port, string UiToken)
{
    public string LoginUrl => $"http://127.0.0.1:{Port}/auth/login?token={Uri.EscapeDataString(UiToken)}&next=%2F";

    // Only the literal 127.0.0.1 origin is the app; "localhost" or another port counts as external.
    public bool IsAppUri(Uri uri) =>
        uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttp && uri.Host == "127.0.0.1" && uri.Port == Port;
}

/// <summary>A startup failure with a title and explanation for the error page.</summary>
internal sealed class DaemonException(string title, string message) : Exception(message)
{
    public string Title { get; } = title;
}

/// <summary>Finds, starts and health-checks the local Agent Control Center daemon.</summary>
internal sealed class DaemonLauncher(string dataDir, string exeDir)
{
    public const int DefaultPort = 7420;

    private static readonly TimeSpan StartTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(250);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        AllowTrailingCommas = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        NumberHandling = JsonNumberHandling.AllowReadingFromString,
    };

    // Loopback only: no proxy, and a short connect timeout because Windows retries a refused connection for
    // about two seconds, while a listening loopback port accepts immediately.
    private static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        ConnectTimeout = TimeSpan.FromMilliseconds(500),
    })
    {
        Timeout = TimeSpan.FromSeconds(2),
    };

    public string DataDir { get; } = dataDir;

    public static string ResolveDataDir()
    {
        string? home = Environment.GetEnvironmentVariable("ACC_HOME");
        return string.IsNullOrWhiteSpace(home)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentControlCenter")
            : Path.GetFullPath(home);
    }

    /// <summary>Returns the endpoint of a healthy daemon, starting the daemon first if needed.</summary>
    public async Task<DaemonEndpoint> EnsureRunningAsync(CancellationToken cancellationToken)
    {
        bool started = false;
        var elapsed = Stopwatch.StartNew();
        while (true)
        {
            // A probe starts every 250 ms, or as soon as a slower probe returns.
            Task interval = Task.Delay(PollInterval, cancellationToken);

            // Re-read each time: the daemon writes config.json on its first run, and its port may not be the default.
            DaemonConfig config = ReadConfig();
            bool healthy = await IsHealthyAsync(config.Port, cancellationToken);
            if (healthy && config.UiToken is { } token)
            {
                return new DaemonEndpoint(config.Port, token);
            }

            if (!healthy && !started)
            {
                StartDaemon();
                started = true;
                elapsed.Restart();
            }
            else if (elapsed.Elapsed >= StartTimeout)
            {
                throw StartTimedOut(healthy, config.Port);
            }

            await interval;
        }
    }

    private DaemonConfig ReadConfig()
    {
        ConfigJson? json = ReadJson<ConfigJson>(Path.Combine(DataDir, "config.json"));
        int port = json?.Port is int value and > 0 and <= 65535 ? value : DefaultPort;
        string? token = json?.UiToken is { Length: > 0 } uiToken ? uiToken : null;
        return new DaemonConfig(port, token);
    }

    private static async Task<bool> IsHealthyAsync(int port, CancellationToken cancellationToken)
    {
        try
        {
            using HttpResponseMessage response = await Http.GetAsync($"http://127.0.0.1:{port}/healthz", cancellationToken);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                return false;
            }

            string body = await response.Content.ReadAsStringAsync(cancellationToken);
            return JsonSerializer.Deserialize<HealthJson>(body, JsonOptions)?.App == "agent-control-center";
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested
            && ex is HttpRequestException or JsonException or OperationCanceledException)
        {
            // Not listening yet, too slow, or something other than the daemon owns the port.
            return false;
        }
    }

    private void StartDaemon()
    {
        DaemonCommand command = FindCommand() ?? throw new DaemonException(
            "Agent Control Center service not found",
            "Run `acc start` or reinstall Agent Control Center.");

        var startInfo = new ProcessStartInfo(command.Node)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = command.WorkingDirectory,
        };
        startInfo.ArgumentList.Add(command.Entry);
        foreach (string arg in command.Args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        try
        {
            // No wait and no job object: the daemon and its sessions must outlive this window.
            Process.Start(startInfo)?.Dispose();
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            throw new DaemonException("Could not start the Agent Control Center service", $"{command.Node}: {ex.Message}");
        }
    }

    private DaemonCommand? FindCommand()
    {
        // 1. The launch descriptor the daemon rewrites on every start.
        DescriptorJson? descriptor = ReadJson<DescriptorJson>(Path.Combine(DataDir, "daemon.json"));
        if (descriptor is { Node: { Length: > 0 } node, Entry: { Length: > 0 } entry } && File.Exists(node) && File.Exists(entry))
        {
            string workingDirectory = Directory.Exists(descriptor.Cwd) ? descriptor.Cwd : Path.GetDirectoryName(entry)!;
            return new DaemonCommand(node, entry, descriptor.Args ?? ["serve"], workingDirectory);
        }

        // 2. The installed layout next to this executable.
        string appDir = Path.Combine(exeDir, "app");
        string bundledNode = Path.Combine(exeDir, "runtime", "node.exe");
        string bundledEntry = Path.Combine(appDir, "dist", "daemon", "main.js");
        if (File.Exists(bundledNode) && File.Exists(bundledEntry))
        {
            return new DaemonCommand(bundledNode, bundledEntry, ["serve"], appDir);
        }

        return null;
    }

    private DaemonException StartTimedOut(bool healthy, int port) => healthy
        ? new DaemonException(
            "Agent Control Center is not ready",
            $"The service is running, but {Path.Combine(DataDir, "config.json")} has no uiToken.")
        : new DaemonException(
            "Agent Control Center did not start",
            $"Nothing answered on http://127.0.0.1:{port} within {StartTimeout.TotalSeconds:0} seconds. Try `acc start` in a terminal to see what went wrong.");

    // Missing, locked or half-written files read as null: the daemon may be rewriting them while we poll.
    private static T? ReadJson<T>(string path) where T : class
    {
        try
        {
            // Share delete/write access so the daemon's write-and-rename never fails because of us.
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return JsonSerializer.Deserialize<T>(stream, JsonOptions);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    private readonly record struct DaemonConfig(int Port, string? UiToken);

    private sealed record DaemonCommand(string Node, string Entry, IReadOnlyList<string> Args, string WorkingDirectory);

    private sealed record ConfigJson(int? Port, string? UiToken);

    private sealed record DescriptorJson(string? Node, string? Entry, string[]? Args, string? Cwd);

    private sealed record HealthJson(string? App);
}
