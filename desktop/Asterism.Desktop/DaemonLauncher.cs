using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Asterism.Desktop;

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

/// <summary>Finds, starts and health-checks the local Asterism daemon.</summary>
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
    // about two seconds, while a listening loopback port accepts immediately. A redirect is an answer like any
    // other: it is not followed.
    private static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        UseProxy = false,
        AllowAutoRedirect = false,
        ConnectTimeout = TimeSpan.FromMilliseconds(500),
    })
    {
        Timeout = TimeSpan.FromSeconds(2),
    };

    public string DataDir { get; } = dataDir;

    public static string ResolveDataDir()
    {
        string? home = Environment.GetEnvironmentVariable("ASTERISM_HOME");
        return string.IsNullOrWhiteSpace(home)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Asterism")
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
            OnPort found = await ProbeAsync(config.Port, config.UiToken, cancellationToken);
            if (found == OnPort.Ours)
            {
                return new DaemonEndpoint(config.Port, config.UiToken!);
            }

            // With the token to check against, something else on the port is final: the window signs in to
            // this account's service only, and waiting would not change who holds the port.
            if (config.UiToken is not null && found is OnPort.OtherAsterism or OnPort.OtherProgram)
            {
                throw NotOurs(found, config.Port);
            }

            bool answers = found != OnPort.None;
            if (!answers && !started)
            {
                StartDaemon();
                started = true;
                elapsed.Restart();
            }
            else if (elapsed.Elapsed >= StartTimeout)
            {
                throw StartTimedOut(answers, config.Port);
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

    /// <summary>What answers on the port: this account's service, an Asterism that does not prove it is, another program, or nothing.</summary>
    private enum OnPort { None, Ours, OtherAsterism, OtherProgram }

    /// <summary>Asks the service on the port to prove it holds this account's UI token (see <see cref="ServiceProof"/>).</summary>
    private static async Task<OnPort> ProbeAsync(int port, string? uiToken, CancellationToken cancellationToken)
    {
        string challenge = ServiceProof.NewChallenge();
        try
        {
            using HttpResponseMessage response = await Http.GetAsync($"http://127.0.0.1:{port}/healthz?challenge={challenge}", cancellationToken);
            string body = await response.Content.ReadAsStringAsync(cancellationToken);
            HealthJson? health = response.StatusCode == HttpStatusCode.OK ? JsonSerializer.Deserialize<HealthJson>(body, JsonOptions) : null;
            if (health?.App != "asterism")
            {
                return OnPort.OtherProgram;
            }

            return uiToken is not null && ServiceProof.Matches(uiToken, challenge, health.Proof) ? OnPort.Ours : OnPort.OtherAsterism;
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            // Not listening yet, or too slow: nothing answers. Any other failure (an answer that is not
            // JSON, or not in a character set .NET reads) comes from something that is not the service.
            return ex is HttpRequestException or IOException or OperationCanceledException ? OnPort.None : OnPort.OtherProgram;
        }
    }

    private DaemonException NotOurs(OnPort found, int port) => found == OnPort.OtherAsterism
        ? new DaemonException(
            "Another Asterism is using this port",
            $"What answers on http://127.0.0.1:{port} says it is Asterism, but it could not prove it is yours, so this window did not sign in to it. "
            + "It may be another Windows account's Asterism on this PC, or a version older than 0.9.0. "
            + $"Stop that one, or give this account a port of its own (\"port\" in {Path.Combine(DataDir, "config.json")}).")
        : new DaemonException(
            $"Port {port} is used by another program",
            $"Asterism is set to listen on port {port}, and another program answers there. Change \"port\" in {Path.Combine(DataDir, "config.json")}, or stop that program.");

    private void StartDaemon()
    {
        DaemonCommand command = FindCommand() ?? throw new DaemonException(
            "Asterism service not found",
            "Run `asterism start` or reinstall Asterism.");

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
            throw new DaemonException("Could not start the Asterism service", $"{command.Node}: {ex.Message}");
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

    private DaemonException StartTimedOut(bool answers, int port) => answers
        ? new DaemonException(
            "Asterism is not ready",
            $"The service is running, but {Path.Combine(DataDir, "config.json")} has no uiToken.")
        : new DaemonException(
            "Asterism did not start",
            $"Nothing answered on http://127.0.0.1:{port} within {StartTimeout.TotalSeconds:0} seconds. Try `asterism start` in a terminal to see what went wrong.");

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

    private sealed record HealthJson(string? App, string? Proof);
}
