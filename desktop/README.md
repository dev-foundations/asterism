# Asterism desktop window

A small native Windows window (WinForms + WebView2) that hosts the daemon's web UI. It exists for one reason: in a
browser tab, shortcuts such as Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+R, Ctrl+F, Ctrl+L, F5 and Ctrl+Tab belong to the
browser; here browser accelerator keys are disabled, so they reach the page: the terminal gets them, except the
few the app uses itself (Ctrl+Tab and Ctrl+Shift+Tab change tab; the list is in Settings).

It is optional. The same UI works in any browser at `http://127.0.0.1:{port}`. Closing the window never stops the
daemon; sessions keep running.

## Build

```powershell
pwsh -File scripts/build-desktop.ps1
```

This produces `dist/desktop/Asterism.exe`, a framework-dependent single-file exe for win-x64. The machine
that runs it needs the [.NET 10 Desktop Runtime](https://dotnet.microsoft.com/download/dotnet/10.0) and the
[Microsoft Edge WebView2 Runtime](https://go.microsoft.com/fwlink/p/?LinkId=2124703), which ships with Windows 11.
Building needs the .NET 10 SDK.

`desktop/tools/make-icon.ps1` regenerates `Asterism.Desktop/app.ico` and `assets/icon-256.png`.

## Contract with the daemon

- **Data dir:** `%ASTERISM_HOME%` if set, otherwise `%LOCALAPPDATA%\Asterism`.
- **`config.json`** (written by the daemon): reads `port` (default 7420) and `uiToken`; other fields are ignored.
- **`daemon.json`** (rewritten by the daemon on every start): `node`, `entry`, `args`, `cwd` are used to start the
  daemon again. If it is missing or its `node`/`entry` files no longer exist, the window falls back to the installed
  layout `<exeDir>\runtime\node.exe <exeDir>\app\dist\daemon\main.js serve` (working dir `<exeDir>\app`).
- **Health:** `GET http://127.0.0.1:{port}/healthz?challenge={32 random hex digits}` must return 200 with
  `"app": "asterism"` and `"proof"`: the lowercase hex HMAC-SHA256 of `asterism-healthz-v1:{challenge}`, keyed with
  the UTF-8 `uiToken` (`ServiceProof.cs`, the same as `src/daemon/ownService.ts`). Only this account's service can
  make it, so the window signs in to nothing else.
- **Sign-in:** the window navigates to `/auth/login?token={uiToken}&next=%2F`; the daemon answers with the page, which
  keeps the token in its own storage (in the `webview2` profile), sends it with each request, and shows `/`.
- **Page to host messages** (`window.chrome.webview.postMessage(obj)`; unknown types are ignored):
  - `{ "type": "attention", "active": true, "count": 2 }`: flashes the taskbar button while the window is in the
    background (`active: false` stops it).
  - `{ "type": "title", "text": "..." }`: window title becomes `"{text} — Asterism"` (just
    `Asterism` when `text` is empty).
  - `{ "type": "openExternal", "url": "https://..." }`: opens http/https URLs in the default browser.
  - `{ "type": "theme", "choice": "system", "resolved": "dark" }`: the page's theme choice (`system`, `light` or
    `dark`) and what it resolved to. The title bar (light or dark mode, caption colour) and the window background
    follow `resolved`; `choice` is saved so the next start paints the right colours before the page loads.
  - `{ "type": "retry" }`: used by the window's own error page to run the startup sequence again.

## Behavior

- One instance per user session (mutex `Local\Asterism.Desktop`); launching again focuses the open window.
- Startup: read `config.json`; if nothing answers on `/healthz`, start the daemon (hidden, detached, not tied to the
  window), poll every 250 ms for up to 20 s re-reading `config.json`, then sign in once the proof checks out. An
  Asterism without the proof (another account's, or one older than 0.9.0) or another program on the port stops it
  there, with an error page that says which. Failures show an error page with Retry.
- Only `http://127.0.0.1:{port}` loads as the window's page; file previews load in frames inside it, from
  `http://p<label>.localhost:{previewPort}`. Other http/https links go to the default browser, and so does
  `window.open` when a click started it (a page that opens a window by itself is ignored); other schemes are blocked.
  Clipboard read and notifications are allowed for the app origin only.
- Window bounds, maximized state and the last theme choice are saved to `desktop.json` in the data dir. Before
  the page reports a theme, the window uses that choice (System follows the Windows app mode). WebView2 data lives
  in `<dataDir>\webview2`.
- Set `ASTERISM_DEVTOOLS=1` to enable DevTools (F12 or the context menu's Inspect).
