using System.Net;

namespace AgentControlCenter.Desktop;

/// <summary>Inline pages shown with NavigateToString while the daemon's UI is unavailable.</summary>
internal static class Pages
{
    public static string Loading() => Layout("""
        <div class="spinner" role="progressbar" aria-label="Starting"></div>
        <h1>Starting Agent Control Center&hellip;</h1>
        """);

    public static string Error(string title, string detail) => Layout($$"""
        <h1>{{Encode(title)}}</h1>
        <p>{{Encode(detail)}}</p>
        <button id="retry" autofocus>Retry</button>
        <script>
          const retry = () => window.chrome.webview.postMessage({ type: 'retry' });
          document.getElementById('retry').addEventListener('click', retry);
          // The host disables browser reload keys, so make them mean Retry here.
          addEventListener('keydown', (e) => {
            if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) {
              e.preventDefault();
              retry();
            }
          });
        </script>
        """);

    // HTML-encodes the text; spans between backticks (commands such as `acc start`) become <code>.
    private static string Encode(string text)
    {
        string[] parts = WebUtility.HtmlEncode(text).Split('`');
        return string.Concat(parts.Select((part, i) => i % 2 == 1 ? $"<code>{part}</code>" : part));
    }

    private const string Logo = """
        <svg width="56" height="56" viewBox="0 0 64 64" aria-hidden="true">
          <defs>
            <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#4F46E5"/><stop offset="1" stop-color="#7C3AED"/>
            </linearGradient>
          </defs>
          <rect width="64" height="64" rx="14" fill="url(#g)"/>
          <path d="M16 21 27 32 16 43M33 43h15" fill="none" stroke="#fff" stroke-width="6"
                stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        """;

    private static string Layout(string body) => $$"""
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <title>Agent Control Center</title>
        <style>
          :root { color-scheme: dark; }
          html, body { height: 100%; margin: 0; }
          body {
            display: grid;
            place-items: center;
            background: #0B0F19;
            color: #E5E7EB;
            font: 14px/1.5 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
            user-select: none;
            cursor: default;
          }
          main {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 16px;
            max-width: 560px;
            padding: 32px;
            text-align: center;
          }
          h1 { margin: 0; font-size: 18px; font-weight: 600; }
          p { margin: 0; color: #9CA3AF; overflow-wrap: anywhere; user-select: text; }
          code {
            padding: 1px 6px;
            border-radius: 4px;
            background: #1F2937;
            color: #E5E7EB;
            font-family: "Cascadia Mono", Consolas, monospace;
          }
          button {
            margin-top: 8px;
            padding: 8px 22px;
            border: 0;
            border-radius: 6px;
            background: #4F46E5;
            color: #fff;
            font: inherit;
            font-weight: 600;
            cursor: pointer;
          }
          button:hover { background: #6366F1; }
          button:focus-visible { outline: 2px solid #A5B4FC; outline-offset: 2px; }
          .spinner {
            width: 24px;
            height: 24px;
            border: 3px solid #1F2937;
            border-top-color: #7C3AED;
            border-radius: 50%;
            animation: spin .8s linear infinite;
          }
          @keyframes spin { to { transform: rotate(360deg); } }
        </style>
        </head>
        <body>
        <main>
        {{Logo}}
        {{body}}
        </main>
        </body>
        </html>
        """;
}
