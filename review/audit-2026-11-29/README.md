# Audit of Agent Control Center — 2026-11-29

Whole-project review: four independent reviewers (session core, network/auth, web UI,
scripts/desktop/docs) plus mechanical sweeps (unused code, exports, CSS, dependencies,
build output, test timings) and cross-file checks. The full reviewer reports are next to
this file (`reviewer-*.md`). Their line numbers refer to the code as it was at 11:25,
before the fixes below.

**Result:** typecheck clean (also with `--noUnusedLocals --noUnusedParameters`), build clean,
`npm test` 58/58 passed, 0 skipped, 39 s (baseline: 52/52, 47.6 s). Release rebuilt:
`release\AgentControlCenter-0.1.0-win-x64.zip`, 38,616,429 bytes,
SHA-256 `ED9720AACBFB3E92B8156223786888722BCDBDEE74EDD8160AAA2C1662D956EC`.
The copy installed on this PC is still the previous build.

## Fixed (each verified; "test" = a new test that failed on the old code)

| Area | Fix | Proof |
|---|---|---|
| Data loss | A `config.json` that cannot be parsed (e.g. a hand edit with a trailing comma) was silently replaced with a new machine id, new tokens and no custom agents, also by any `acc` command. Now it is refused with a message naming the file, and left untouched; the service then does not start and `acc status` shows the message (new troubleshooting row in INSTALL.md). | test |
| Security | Rotating the host token left already-open sockets (other hubs, viewers) connected with the old token. Rotation now closes every host-API socket (code 4401, which the UI reconnects from); a socket being closed can no longer send input. | test |
| Crash | A WebSocket request to `//`, or a malformed `%` escape in an attach path, threw an uncaught exception in the upgrade handler (any local process or tailnet peer could send it). Upgrade handlers are now guarded and answer 400; the remote one also has `.catch` and a socket error handler. | test |
| Crash | A text frame `null` (or `42`, `[]`) on an attach socket threw inside the message handler. Frames that are not objects are ignored; events from a host are shape-checked before use. | test |
| Robustness | A machine token with a pasted invisible character, or a host like `1.2.3.4.5`, made `new WebSocket` throw: the link died, the PATCH returned 500 after half-applying the change, and once saved the service would not start. Tokens and hosts are validated, all fields before any change, and the constructor is guarded. | test |
| Crash risk | Stop and Remove at the same time called node-pty `kill()` twice on one console. A second call now waits for the first. | test (concurrency) |
| UI safety | Keys typed after Ctrl+Shift+N went to the agent behind the New session dialog (a stray "y" + Enter could answer a permission prompt). Dialogs now take the focus, block keys aimed at a terminal, and give it back on close unless a new session took it. | e2e test (also types into a new session without clicking) |
| UI | A failed workspace load (signed out, service down) counted as "loaded, empty", so the next change overwrote the saved layout. Nothing is saved before a successful load; it retries when the service is back. | by inspection; existing tests pass |
| UI | Disposed terminal views were put back into the hidden parking area and leaked (with their scrollback). | by inspection; existing tests pass |
| UI | Hidden (parked) terminals measured the hidden parking area and resized their sessions on every settings change or reconnect. | by inspection; existing tests pass |
| UI | Settings → Rotate failed silently; Enter could create a session twice. | by inspection; existing tests pass |
| Security | The sign-in redirect accepted `next=/%09/evil.example`, which browsers turn into `//evil.example`. | test |
| Errors | Malformed `%` in a route, a `null` JSON body and `GET /%00` returned 500; now 400. Static files are streamed with `pipeline` (no crash or leaked handle if the file disappears or the download is aborted). | test |
| Logs | The request-failure log line could include `/auth/login?token=…`; it now logs the path only. | build |
| Security | `powershell.exe`, `reg.exe`, `taskkill.exe` and `rundll32.exe` were started by bare name, which Windows also looks up in the current folder; now full System32 paths. | env read re-checked |
| Shutdown | `acc serve`: a failing close no longer leaves the process running; unhandled rejections are logged with their stack. | build |
| Installer | The sign-in task ran the service — and therefore every session and agent — at **below-normal priority** (task default 7). Now `-Priority 4` (normal). | throwaway task: default → BelowNormal, 4 → Normal |
| Installer | Updating while the desktop window is open, or running the installed copy of `install.ps1`, failed halfway after stopping the service. Both are now refused up front, before anything changes. | mechanisms reproduced in a scratch folder; guards exercised |
| Installer | An apostrophe in the install path (`C:\Users\O'Brien`) broke the elevated firewall command. | parse of the generated command |
| Installer | Windows PowerShell 5.1 read `config.json` as ANSI and wrote non-ASCII text back mangled. | round trip in 5.1 and 7 |
| Packaging | The smoke check never loaded node-pty's native code; it now runs a real console. Stale `dist` output is cleaned first, `package.json` is written without a BOM (and the daemon tolerates one), source maps are stripped from `node_modules` (2.2 MB). | `npm run package` |
| Dead code | Unused exports and helpers (`clampInt` duplicate, `HostApi`/`HubApi` types, `assertMachineId`, protocol `ApiError`/`sessionKey`, `NetworkIcon`, `restartIcon`, `machineSubtitle`, `resetSettings`, `isSignedOutError`, `MachineLink.log`, `.btn.block`); Add machine uses `DEFAULT_PORT`. | compiler |
| Docs | Missing installer options and help (`-InstallDir`, `-NoShortcuts`, `-NoPath`), `acc url`/`acc version`, README test table, PowerShell 7 and WebView2 requirements, `desktop.json` in SECURITY, update/repair instructions, a machine-specific path. | — |
| Tests | A persistence test went from 10 s to 1.6 s (`count 10` in the fixture). | — |

## For review (ranked; nothing below was changed)

Severity is the reviewers' estimate unless marked verified. IDs point into the reviewer
reports (A = session, N = network, W = web, D = scripts/desktop/docs).

### Worth doing next
1. **A4 — possible leak per exited session (unverified).** When a program exits by itself, node-pty's output worker thread and probably a `conhost.exe` stay alive for the service's lifetime. Measure: count conhost/threads after N exits in a test daemon; fix by disposing the worker or `useConptyDll: true`.
2. **W5 — opening the Dashboard resizes a running session.** The preview attaches as the newest viewer, which drives the terminal size. Needs a passive-viewer mode (an optional attach parameter; both machines must be updated).
3. **D4 — the installer and uninstaller turn the user PATH from REG_EXPAND_SZ into REG_SZ**, freezing `%VAR%` entries. On this PC the user PATH is REG_SZ now (which installer did it cannot be shown). Fix: read/write `HKCU\Environment\Path` with `DoNotExpandEnvironmentNames` / `ExpandString` and broadcast the change.
4. **Periodic PowerShell (X11/N14/A9/A11).** Every 30 s the host-info refresh starts `powershell.exe` (env cache 10 s) and `tailscale status` (cache 15 s): ~2,900 each per day per PC. Registry values are also expanded against the service's stale environment, and a failed read silently falls back to the inherited environment. Proposal: long cache for the periodic refresh and a fresh read only on create/restart; read the registry without PowerShell, unexpanded, and expand in JS.
5. **N5 — any 100.64.0.0/10 address is taken as the Tailscale address** (carrier-grade NAT, NetBird, NordVPN Meshnet use it too): the host API would listen there. Take the address from `tailscale status` or the Tailscale adapter instead.
6. **A2/A3 — terminal fidelity.** Restart may overwrite the previous run's last screen (`?1049l` restores the cursor); a reattached viewer loses SGR mouse mode (1006/1016) and the scroll region.
7. **N6 — terminal proxies never notice a dead remote end** (frozen pane until you type) and are not closed when a machine is removed or its token changes.
8. **A12 — `.cmd` launches use MSVC quoting**: `&`, `%` or `"` in a path or in Extra arguments break or run extra commands (e.g. `C:\Users\R&D\...`).
9. **D9 — Windows 10 1809 / Server 2019 run on winpty, not ConPTY** (node-pty uses ConPTY from build 18309). Decide: require 18309+ (installer check, docs, prune winpty) or document winpty as degraded.
10. **N8 — the long-lived UI token is the cookie value and travels in URLs** (history, `acc url`); cookies are shared with every other local web server. Proposal: exchange it once for a revocable session id; one-time sign-in nonce.
11. **A6 — non-persistent sessions** that are never attached, or exit while attached, live forever.
12. **A7/A8 — `sessions.json` is rewritten synchronously up to twice a second** for changes that are not saved (busy/idle, titles, viewers); a failed rename leaves temp files and is not retried.
13. **N10 — the hub's 10 s request timeout is shorter than stopping a hung program (up to ~18 s)**: Stop reports "unreachable" although it later succeeds.

### Installer, desktop app and packaging
- D11 `uninstall.ps1` run without `-InstallDir` from a custom install folder reports success but leaves it running; D13 re-running with `-NoAutostart`/`-NoShortcuts`/`-NoPath`/`-LocalOnly` does not undo earlier choices; D14 uninstall deletes right after force-killing (locked files abort it); D15 each failed health probe can take ~2 s (start failure reported after minutes); D16 the browser-fallback shortcut flashes a console; D17 `install.ps1`/`uninstall.ps1` sit on PATH (typing `uninstall` runs it); D10 `npm run dev` uses the installed service's data folder and port.
- Desktop: D12 a signed-out window cannot sign in again without restarting (the page never sends `retry`); D21 the shell handles a `title` message the page never sends; D22 version `0.1.0` repeated (csproj, User-Agent, docs); D23 a WebView2 browser-process crash leaves a blank window; D24 `DaemonLauncher` suggests `acc start` (output is discarded; `acc serve` shows the error); D26 minimum size computed for the primary monitor's DPI.
- Packaging: D18 a failed desktop build aborts the whole release; D19 the Node zip is fully extracted into a never re-verified cache and `latest-v24.x` floats; D20 `conpty.dll`/`OpenConsole.exe` (unused with `useConptyDll: false`) and `node-addon-api` still ship.

### Network and security, smaller
N9 servers have no `'error'` listener after they start listening · N13 tagged Tailscale devices can never pass `allowedLogins` despite the message · N16 the Tailscale listener sync can hang on open WebSockets and overlap · N17 a rejected hub handshake waits for the response body · N18 the first `hello` waits for the slow refresh (PowerShell + version probes) · N19 `whois` failures are cached 60 s, there is no in-flight sharing, and a missing Tailscale CLI is cached until restart · N20 `hello` does not check the machine id · N21 `reconnectNow()` keeps the status `online` (this also makes the reconnect and rotation tests unable to fail: N12, N15) · N23 add-machine errors classified by regex · N25 500s inside route handlers are not logged · N26 the 413 answer is probably never delivered · N27 `machines.json` save unguarded · N28 `hello` promise without catch · N29 drive probes keep running after their timeout · N30 the proxy pauses a private ws socket · N31 refused callers are logged without a rate limit · N32–N34, N40, N44 small shape and consistency gaps.

### Web UI, smaller
W6 shortcuts the browser reserves in a normal tab (Ctrl+Shift+N/W/T, Ctrl+Tab) are documented as working; Ctrl+Shift+W closes the browser window (unverified here) · W7 the signed-out screen flickers to the app every 5 s, and "connecting" shows as "Service unreachable" · W9 workspace shortcuts act on the hidden workspace from other pages · W12 desktop app and browser overwrite each other's saved layout · W13 light terminal theme inside a dark frame · W14 shortcuts matched by physical key: on a Spanish layout Alt+Shift+= / Alt+Shift+- are not on the labelled keys · W15 focus lost after closing/splitting a pane · W16 resync uses `term.reset()`, which keeps a half-parsed sequence · W17 attention: toasts for old alerts on every load, taskbar flash re-posted on every hub event, notification permission asked without a click · W18 status labels/colours differ between views · W19 "New session in this project" drops the project · W20 a transcript that happens to be valid JSON is exported wrongly · W21 avoidable re-renders and WebGL contexts kept for hidden terminals · W22 keyboard dead ends; a machine dialog stays "open" (shortcuts disabled) if the machine is removed.

### Session core, smaller
A13 a custom agent's `env` is merged case-sensitively (`PATH` and `Path`) · A14 a failed log rotation silently stops logging · A16 create and restart validate differently · A17 attaching to a session being removed can hang · A18 forced termination keeps the old output subscription · A19 Shift/Ctrl/Alt+F3 are treated as a cursor-position report · A20 a 0×0 resize is clamped and applied; restored records are not validated · A21 `acc stop` prints "stopped" after 10 s although shutdown can take ~18 s · A22 transcripts split wrapped lines; reattach scrollback (3,000) is smaller than the terminal's (5,000) · A23 `config.json` fields are not type-checked (`"bindTailscale": "false"` is true) · A24 the version probe ignores the profile's args · A25 busy/attention heuristics (a bell caused by your own keystroke raises attention).

### Tests
W8 the UI test runs whatever is in `dist/web` and skips silently without it (run `npm run build` first) · A10 the PowerShell colour assertion matches the typed command, not the output · N11 the Tailscale-listener test only proves the source-address check · A27 the ephemeral-session test waits a real 15 s (make the grace period an option) and several fixed sleeps · A28 helper gaps (stale-line matches, wide characters, temp dirs) · M14 the UI test keeps debugging scaffolding from the reload bug · N46/N47 an Origin test without timeout, weak assertions, tests that depend on earlier ones.

### Still present, no longer needed
`focusTerminal()`/`hasSelection()` in terminal.ts, `api.putWorkspace`, `ApiError.code`, the `treeHidden` setting, `.dot.running` and `--info` in styles.css, the attach message type `error` (never sent), `TailnetPeer.self`, `PairingPayload.dns`, route `GET /api/machines/:mid/info`, `Session.clientCount`, `AgentRegistry.profiles()`, `LaunchSpec.resolvedPath`, `$runningMain` and `$global:LASTEXITCODE = 0` in install.ps1, the `.gitignore` entries `.acc-dev/`, `coverage/`, `.vite/`. (Wire and file formats were left alone on purpose.)

### Files
- `review/ui-first-look/*` duplicates `review/mvp/*` (same images); `review/agents/02` and `03` duplicate `review/mvp/01` and `02`.
- `test-results/ui-smoke-after-reload.png` is a leftover from an earlier failing run (ignored by git).
- The screenshots in `review/` (one is embedded in README.md) show the Windows user name, the tailnet e-mail and a Tailscale IP: check before publishing. The reviewer reports in this folder contain none of these.
- With a broken `config.json`, `install.ps1` stops at "Could not create config.json" after it has already stopped the service; fix the file first.
- `npm outdated`: lucide-react 1.83 → 1.84; `@types/node` stays on 24 on purpose (Node 24 runtime). `npm audit`: no vulnerabilities.

## Not checkable here
The real remote path to a second PC; the update path end to end (it would end the sessions on this PC); the firewall rule (needs the administrator prompt); uninstall; Windows 10; the desktop app's shortcuts, notifications and taskbar flash; A4 and W6 (claims not measured).
