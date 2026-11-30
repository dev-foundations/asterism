using System.Net;

namespace Asterism.Desktop;

/// <summary>Inline pages shown with NavigateToString while the daemon's UI is unavailable.</summary>
internal static class Pages
{
    public static string Loading(bool dark) => Layout(dark, """
        <div class="spinner" role="progressbar" aria-label="Starting"></div>
        <h1>Starting Asterism&hellip;</h1>
        """);

    public static string Error(string title, string detail, bool dark) => Layout(dark, $$"""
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

    // HTML-encodes the text; spans between backticks (commands such as `asterism start`) become <code>.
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

    // Same palette as the app (src/web/styles.css), so the window does not change colour when the page loads.
    private static string Palette(bool dark) => dark
        ? "color-scheme: dark; --bg: #0A0E18; --text: #E7EAF3; --muted: #9AA3BA; --code: #1A2135; --track: #20283F; --accent: #5B5EF0; --accent-hover: #5154E6; --focus: #8F95FF;"
        : "color-scheme: light; --bg: #F4F6FB; --text: #141A2C; --muted: #566079; --code: #E6EAF5; --track: #CFD5E3; --accent: #5457E8; --accent-hover: #4346D8; --focus: #4346D8;";

    private static string Layout(bool dark, string body) => $$"""
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <title>Asterism</title>
        <style>
          :root { {{Palette(dark)}} }
          html, body { height: 100%; margin: 0; }
          body {
            display: grid;
            place-items: center;
            background: var(--bg);
            color: var(--text);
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
          p { margin: 0; color: var(--muted); overflow-wrap: anywhere; user-select: text; }
          code {
            padding: 1px 6px;
            border-radius: 4px;
            background: var(--code);
            color: var(--text);
            font-family: "Cascadia Mono", Consolas, monospace;
          }
          button {
            margin-top: 8px;
            padding: 8px 22px;
            border: 0;
            border-radius: 6px;
            background: var(--accent);
            color: #fff;
            font: inherit;
            font-weight: 600;
            cursor: pointer;
          }
          button:hover { background: var(--accent-hover); }
          button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
          .spinner {
            width: 24px;
            height: 24px;
            border: 3px solid var(--track);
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
