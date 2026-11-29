<!-- reviewer report: scripts (agent abf40f3a82ad1d6ba), first hand-back; fields: message -->

I read every file in my area in full and changed nothing. Three files changed under me: scripts/install.ps1, README.md and docs/INSTALL.md were edited by someone else at 11:25:59, during my review. The edits added help for -InstallDir/-NoShortcuts/-NoPath, documented -InstallDir and `acc url`/`acc version`, and completed the README test table. I re-read all three, and the findings below refer to the current versions. The release\ zip is older than these edits.

The worst problem: an update fails partway, with the service already stopped, whenever the desktop window is open. Re-running the installed copy of install.ps1 fails the same way.

## Findings (most severe first)

**1. [broken] Update fails partway when the desktop window is open** — severity high, confidence high
- Location: scripts/install.ps1:98-101 (compare uninstall.ps1:27-28)
- Evidence: `foreach ($file in 'acc.cmd', …, 'AgentControlCenter.exe') { … Copy-Item $from (Join-Path $InstallDir $file) -Force }` with `$ErrorActionPreference = 'Stop'` (l.44). Nothing closes a running AgentControlCenter.exe. Uninstall does: "Anything still running from the install folder (e.g. the desktop window)".
- Why it matters: Windows will not let a running exe be overwritten, so the copy throws. By then the service has been stopped (l.83) and app/ and runtime/ have been replaced (l.94). The config, task, firewall, shortcut and start steps are all skipped, and the service stays down. Updating with the window open is the normal case on the PC you work from.
- Proposed fix: before copying, close processes running from $InstallDir (same filter as uninstall, covered by the existing confirmation prompt), or copy to a temp name and swap it in.

**2. [broken] Re-running the installed install.ps1 stops the service, then fails** — medium-high, high
- Location: install.ps1:46, 74-87, 98-101; the installer copies itself into the PATH folder (l.98, 121-127); INSTALL.md:138 ("re-run `install.ps1 -Force`"); install.ps1:176
- Evidence: `$src = $PSScriptRoot`. Run from %LOCALAPPDATA%\Programs\AgentControlCenter, `Copy-Item` copies acc.cmd onto itself and fails with "Cannot overwrite the item … with itself" (terminating under Stop).
- Why it matters: the documented fix for a missing firewall rule first ends every session (`-Force` skips the prompt). It then aborts before the firewall rule or the service restart. Even from the release folder, fixing only the firewall rule means stopping the service.
- Proposed fix: detect `$src` equal to `$InstallDir` and skip the stop and copy steps. Better, add a firewall-only/repair switch and point the docs and the l.176 warning at it.

**3. [broken] Firewall command breaks on paths containing an apostrophe** — medium, high
- Location: install.ps1:161-164, 167, 170
- Evidence: `"Get-NetFirewallApplicationFilter -Program '$node' …"` and `"-Program '$node' -Profile Any"` are built into a string and run through `Invoke-Expression` or `powershell.exe -Command`.
- Why it matters: a profile such as C:\Users\O'Brien\…, or an -InstallDir containing `'`, causes a parse error. In the hidden elevated window it fails silently. The user only gets the generic "Other machines cannot reach this PC" warning, and every re-run fails the same way.
- Proposed fix: escape with `$node.Replace("'","''")`, or pass the values as arguments to an -EncodedCommand script block instead of building a string.

**4. [broken] PATH edits change the user PATH from REG_EXPAND_SZ to REG_SZ** — medium, high
- Location: install.ps1:122-125; uninstall.ps1:41-45
- Evidence: `[Environment]::GetEnvironmentVariable('Path','User')` returns the expanded value, and `SetEnvironmentVariable(…,'User')` writes it back as REG_SZ. Uninstall rewrites PATH every time, even when the entry was never added (`-NoPath`).
- Why it matters: every `%VAR%` entry is frozen at its current value. Examples: the default `%USERPROFILE%\AppData\Local\Microsoft\WindowsApps`, nvm-windows' `%NVM_HOME%;%NVM_SYMLINK%`, `%JAVA_HOME%\bin`. Later changes to those variables stop reaching PATH, and undefined ones stay literal. This silently damages a developer's environment, and both install and uninstall do it.
- Proposed fix: read HKCU\Environment\Path with `DoNotExpandEnvironmentNames` and write it back as `RegistryValueKind.ExpandString`. Broadcast WM_SETTINGCHANGE, and write only when something actually changes.

**5. [inefficient] The sign-in task runs the service and every session at below-normal priority** — medium, high (seen on this PC)
- Location: install.ps1:138-139
- Evidence: `New-ScheduledTaskSettingsSet …` has no `-Priority`, so it defaults to 7, which is BELOW_NORMAL. On this PC the task's conhost.exe (pid 34024) and node.exe (26184) are BelowNormal. So are a live session's conhost.exe and pwsh.exe, because child processes inherit the priority class.
- Why it matters: agents and the builds and tests they run lose CPU whenever the PC is busy. When the desktop app or `acc start` starts the service instead, it runs at Normal, so behaviour depends on who started it.
- Proposed fix: add `-Priority 4`. The task is re-registered with `-Force`, so the next install fixes existing PCs.

**6. [broken] Windows PowerShell 5.1: install corrupts non-ASCII text in config.json** — medium, high
- Location: install.ps1:61, 111-116
- Evidence: `(Get-Content $cfgPath -Raw) -replace '^\uFEFF','' | ConvertFrom-Json` (the regex holds a literal U+FEFF), then `[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 8), $utf8)`.
- Why it matters: the daemon writes UTF-8 without a BOM (config.ts:65). In 5.1, Get-Content reads BOM-less files as ANSI, so a custom agent path like C:\Users\José or a non-ASCII allowedLogins entry becomes "JosÃ©". That text is written back as UTF-8 on every install or update, and the documented command is `powershell …`, which is 5.1. Separately, the script has no BOM, so 5.1 reads its literal U+FEFF as "ï»¿". The BOM strip is dead code in both versions anyway, because Get-Content already removes BOMs.
- Proposed fix: use `Get-Content -Raw -Encoding UTF8` and drop the replace. To confirm, add a custom agent named "Código" and run `powershell -File install.ps1`.

**7. [broken] Windows PowerShell 5.1: package.ps1 builds a release that reports version 0.0.0; the pwsh requirement is undocumented** — medium, high
- Location: package.ps1:63; src/daemon/daemon.ts:21-27; package.json:23; INSTALL.md:15; README.md:57
- Evidence: `… | Set-Content … -Encoding utf8` writes a BOM in 5.1. APP_VERSION does `JSON.parse(fs.readFileSync(…,'utf8'))` without stripping it (config.ts:55 does strip it). The version falls back to '0.0.0' and the smoke check throws.
- Why it matters: packaging only works under PowerShell 7. `npm run package` hard-codes `pwsh`, but neither the INSTALL nor the README requirements mention it, and stock Windows has no pwsh.
- Proposed fix: write the file with `UTF8Encoding($false)`, strip a BOM in APP_VERSION, and list PowerShell 7 as a build requirement.

**8. [broken] The packaging smoke check never loads node-pty's native code** — medium, high
- Location: package.ps1:114-115
- Evidence: `require('<stage>/…/node-pty'); console.log('node-pty loads')`. In node-pty, lib/index.js:51 is `exports.native = (process.platform !== 'win32' ? loadNativeModule('pty').module : null)`, and conpty.node loads lazily in the WindowsPtyAgent constructor (windowsPtyAgent.js:40-43).
- Why it matters: a missing or corrupt conpty.node or conpty_console_list.node, or an over-eager prune, still passes. The check reports success it hasn't verified.
- Proposed fix: require `prebuilds/win32-x64/conpty.node` and `conpty_console_list.node` explicitly, or spawn `cmd /c exit 3` through node-pty and check the exit code.

**9. [inconsistent] Minimum Windows build: installer and docs say 1809 "for ConPTY", but node-pty only uses ConPTY from build 18309** — medium, high
- Location: install.ps1:67-68; INSTALL.md:11; README.md:105-106; node-pty windowsPtyAgent.js:37-38; session.ts:213, 306
- Evidence: the installer throws below build 17763 ("required for ConPTY"). node-pty has `if (this._useConpty === undefined || this._useConpty === true) { this._useConpty = this._getWindowsBuildNumber() >= 18309; }`. session.ts still tells xterm `windowsPty: { backend: 'conpty' }`.
- Why it matters: on Windows 10 1809 and Server 2019 (both build 17763), sessions silently run on winpty. The built-in-ConPTY behaviour ARCHITECTURE.md depends on (bell, notification and title passthrough, no start-up hang) doesn't apply, and xterm is told the wrong backend.
- Proposed fix: either require build 18309 everywhere and drop winpty from the release, or pass the real backend to xterm and document winpty as a degraded mode.

**10. [inconsistent] Development uses the production data folder and port; the README's dev sign-in link targets the wrong origin** — medium-low, high
- Location: package.json:12; README.md:62-64; .gitignore:8; DaemonLauncher.cs:156-162; main.ts:92
- Evidence: `"dev": "node src/daemon/main.ts serve --dev"` sets no ACC_HOME, so it uses %LOCALAPPDATA%\AgentControlCenter and port 7420. `serve` always writes daemon.json. `.acc-dev/` is ignored but nothing creates it. The README's `node src/daemon/main.ts url` prints `http://127.0.0.1:7420/auth/login…`.
- Why it matters:
  - The dev PC also runs the installed service (INSTALL.md), so `npm run dev` just exits "already running".
  - The Vite UI then talks to the installed daemon, which isn't in dev mode. It refuses writes and WebSockets from http://localhost:5173 with 403.
  - If the dev daemon does run, it overwrites the real install's daemon.json and sessions.json. The installed desktop app would later relaunch the dev source, because daemon.json takes priority over the installed layout.
  - The printed link sets the cookie for 127.0.0.1, not for localhost:5173, so it doesn't sign in the dev UI.
- Proposed fix: make `dev` use `ACC_HOME=.acc-dev` and a different port (with ACC_DEV_DAEMON to match), and document `http://localhost:5173/auth/login?token=…`.

**11. [broken] uninstall.ps1 reports success while a custom-folder install keeps running** — medium-low, high
- Location: uninstall.ps1:9, 25, 28, 43, 47-48, 56
- Evidence: `$InstallDir` defaults to %LOCALAPPDATA%\Programs\AgentControlCenter even when the script runs from another install folder.
- Why it matters: run without -InstallDir, it removes the task, firewall rule and shortcut. It does not stop the service or remove the files or PATH entry, yet prints "Agent Control Center was removed." Updating such an install without -InstallDir fails with "did not stop". After a manual stop, it installs a second copy, and the old PATH entry stays first, so `acc` runs the old version. INSTALL.md:55-56 now asks users to repeat -InstallDir, but nothing enforces or remembers it.
- Proposed fix: default to `$PSScriptRoot` when it contains runtime\node.exe. In install, find the current folder from the existing task or daemon.json.

**12. [inconsistent] The desktop window can get stuck signed out** — medium-low, medium-high
- Location: src/web/App.tsx:126; Program.cs:16-21; MainForm.cs:282-286; SECURITY.md:82-83; INSTALL.md:142
- Evidence: the signed-out page says "Open the Agent Control Center desktop app, or run acc open". SECURITY.md says "Then sign in again from the Start menu entry". Launching the app a second time only brings the existing window to the front, and the page never sends the shell's `{type:'retry'}` message, which is what signs in again.
- Why it matters: after a uiToken or port change while the window is open, the documented remedy does nothing. The user has to close the window and reopen it.
- Proposed fix: when running in the desktop app, have the signed-out page send `retry`, or add a "Sign in again" button that does.

**13. [broken] Opt-out switches don't undo an earlier install; old top-level files survive updates** — low-medium, high
- Location: install.ps1:98-101, 121, 131, 147, 181, 187
- Evidence: `if (-not $NoAutostart) { …Register-ScheduledTask… }` has no else branch. The same holds for -NoShortcuts, -NoPath and -LocalOnly (the firewall rule). Top-level files are copied, not mirrored.
- Why it matters: re-running with -NoAutostart still leaves the sign-in task in place, which contradicts its description. After updating to a release built with -SkipDesktop, the old AgentControlCenter.exe stays and the Start menu entry still points to it.
- Proposed fix: add else branches that remove the task, shortcut, PATH entry or rule, and delete top-level files the new release doesn't contain.

**14. [broken] uninstall deletes files right after force-killing processes** — low-medium, medium
- Location: uninstall.ps1:28, 48, 52 (`Stop` preference at l.13)
- Evidence: `Stop-Process -Force` doesn't wait, and `Remove-Item -Recurse -Force` follows. The desktop app's msedgewebview2.exe processes live outside $InstallDir, so they survive briefly and hold files in <dataDir>\webview2.
- Why it matters: a locked file aborts the script midway, most likely with -RemoveData. Data is half-deleted and no success message appears. Also, if the calling shell's working folder is inside the install folder, the folder itself can't be deleted.
- Proposed fix: wait for the killed processes to exit, retry the removals, and report anything left over.

**15. [inefficient] The service-start wait is about 9x longer than intended** — low, medium
- Location: install.ps1:57-59, 208-209 (main.ts:77-80 has the same pattern)
- Evidence: each probe is `Invoke-RestMethod … -TimeoutSec 2`, inside an 80 × 250 ms loop.
- Why it matters: on Windows a refused loopback connection takes about 2 s (DaemonLauncher.cs:41-42 works around exactly this). A service that fails to start is reported after about 3 minutes instead of 20 seconds.
- Proposed fix: loop against a time deadline, with a short TCP connect probe before the HTTP call.

**16. [broken] The browser-fallback Start menu entry opens a console window** — low, medium
- Location: install.ps1:190-196
- Evidence: `TargetPath = $node; Arguments = "…main.js" open; WindowStyle = 7`
- Why it matters: this is the default on any PC without the .NET 10 Desktop Runtime. Every click shows a console, or a Windows Terminal window when that is the default terminal, while `acc open` waits. The sign-in task avoids exactly this with `conhost --headless`.
- Proposed fix: point the shortcut at `conhost.exe --headless "<node>" "<main>" open`.

**17. [unneeded] install.ps1 and uninstall.ps1 sit in the PATH folder** — low, medium
- Location: install.ps1:98, 103, 121-127
- Evidence: both scripts are copied into the install folder and unblocked, and that folder is added to PATH.
- Why it matters: in PowerShell with RemoteSigned, typing `uninstall` anywhere runs it, with no confirmation. This also makes finding 2 easy to trigger.
- Proposed fix: put only acc.cmd on PATH (for example a `bin\` subfolder).

**18. [broken] A failed desktop build aborts the whole release, though the desktop app is optional** — low, medium
- Location: package.ps1:39-47
- Evidence: the script only checks that `dotnet` exists, and build-desktop.ps1 throws on any failure.
- Why it matters: a machine with only an older SDK (for example .NET 8) fails with NETSDK1045 and produces no release.
- Proposed fix: check `dotnet --list-sdks` for 10.x and warn and skip otherwise, or document `npm run package -- -SkipDesktop`.

**19. [inefficient] Node runtime: the whole zip is extracted and the extraction is never re-checked** — low, high
- Location: package.ps1:94-97
- Evidence: `if (-not (Test-Path $extract)) { Expand-Archive … }`, then node.exe is copied from that cached folder.
- Why it matters: about 9,400 files are unpacked to use two, which is slow with 5.1's Expand-Archive. An interrupted or modified cache folder is reused and shipped unchecked, because only the zip is hashed. Old versions pile up in the cache, and `latest-v24.x` means two builds of the same app version can ship different Node runtimes.
- Proposed fix: extract only node.exe and LICENSE straight from the verified zip with ZipFile, and optionally pin or record the Node version.

**20. [unneeded] The release ships node-pty files nothing loads** — low, high
- Location: package.ps1:75-79; session.ts:306-307
- Evidence: the daemon sets `useConptyDll: false`, yet the release keeps `prebuilds/win32-x64/conpty/OpenConsole.exe` (1.1 MB) and `conpty.dll`. It also keeps node-addon-api (421 KB of build-time headers) and binding.gyp. The winpty files (about 0.85 MB) are only used below build 18309 (finding 9).
- Proposed fix: prune these in the same step.

**21. [inconsistent] The `title` message is handled and documented but never sent** — low, high
- Location: MainForm.cs:299-301; desktop/README.md:36-37; src/web/lib/desktop.ts:37-40
- Evidence: the page only sends `attention` and `openExternal`. It sets `document.title`, but the shell doesn't listen for title changes (DocumentTitleChanged).
- Why it matters: the window and taskbar title never show the attention count or page title, as the browser tab does.
- Proposed fix: subscribe to DocumentTitleChanged and remove `title` from the contract, or have the page send it.

**22. [inconsistent] The version string is repeated and the desktop version is never synced** — low, high
- Location: package.json:3; AgentControlCenter.Desktop.csproj:13; MainForm.cs:13; build-desktop.ps1:20-28; README.md:41; INSTALL.md:63
- Evidence: `<Version>0.1.0</Version>`, `" AgentControlCenterDesktop/0.1.0"` (nothing reads this User-Agent suffix), and hard-coded `…-0.1.0-win-x64.zip`. build-desktop.ps1 never passes `-p:Version`.
- Why it matters: after a version bump, the exe and its User-Agent still say 0.1.0, and the doc examples go stale.
- Proposed fix: pass `-p:Version=$version` from package.ps1, derive or drop the User-Agent suffix, and write `<version>` in the docs.

**23. [broken] A WebView2 browser-process crash leaves a dead, blank window** — low, medium
- Location: MainForm.cs:312-318
- Evidence: only `RenderProcessExited` is handled; `BrowserProcessExited` and `RenderProcessUnresponsive` are ignored.
- Why it matters: after a browser-process crash the window stays blank with no Retry, and the error page can't be shown.
- Proposed fix: recreate the WebView2 control, or show a native message and restart the app.

**24. [docs] Smaller doc mismatches** — low, high
- Items not in the release: the README image `review/agents/02-claude-and-codex.png` (README:13) and the ARCHITECTURE link `../src/shared/protocol.ts` (ARCHITECTURE:79).
- INSTALL.md:22 hard-codes `D:\Development\AgentControlCenter`.
- SECURITY.md:64-76: the Files table omits `desktop.json`, which the desktop app writes.
- INSTALL.md:14 omits the WebView2 Runtime requirement (missing on Server 2019 and some Windows 10).
- DaemonLauncher.cs:182: "Try `acc start` … to see what went wrong" — `acc start` runs the service detached with output discarded; `acc serve` would show the error.
- install.ps1:22 says `-NoFirewall` means other machines can't reach this PC. But clicking Allow on Windows' firewall prompt creates a broad "Node.js JavaScript Runtime" rule, and uninstall never removes it.

**25. [unneeded] Dead code, redundant work and unused ignore rules** — low, high
- install.ps1:82 `$runningMain` duplicates `$main`.
- install.ps1:104 `$global:LASTEXITCODE = 0` is never read.
- install.ps1:61: the BOM replace is dead code (finding 6).
- package.json:17 `typecheck` runs `tsc -p tsconfig.json --noEmit`, which is a subset of the tsconfig.test.json check, so daemon sources are type-checked twice.
- .gitignore: `coverage/` (no coverage tool installed), `.vite/` (Vite caches in node_modules/.vite), `.acc-dev/` (nothing creates it).
- `dist/` is never cleaned before packaging, so a deleted source file's .js would still ship. There are none today.

**26. [broken] The initial minimum window size uses the system DPI** — low, low
- Location: MainForm.cs:118-124
- Evidence: `MinimumSize = Fit(ScaleToDpi(MinimumLogicalSize, DeviceDpi), workArea.Size)` runs in the constructor, before the window exists, using the primary screen. The saved bounds may be on another monitor.
- Why it matters: when the window reopens on a monitor with a different DPI, the minimum size is wrong until the next DPI change. This needs a mixed-DPI test to confirm.
- Proposed fix: recompute it once the window handle exists, from that monitor's DPI.

## Checked and fine
- **Parsing:** all five .ps1 scripts parse with no errors in both Windows PowerShell 5.1 and PowerShell 7.6.
- **Constants agree** across PowerShell, C#, TypeScript and the docs: task name, firewall rule name, shortcut name, install and data folders, ACC_HOME, port 7420, the health check's app id, and the daemon.json fields (node, entry, args, cwd).
- **Elevated firewall command line:** apart from apostrophes (finding 3), it survives `Start-Process`'s unquoted argument joining, because it contains no double quotes and `-Command` rejoins the pieces.
- **Install steps:** robocopy /MIR error handling, the task principal (Interactive, not elevated) and the `conhost --headless` quoting are correct.
- **`npm ci --omit=dev` with the trimmed package.json:** it passes npm's lockfile check.
- **Node download:** the SHA-256 check against SHASUMS256.txt is correct.
- **Desktop app (C#):**
  - Single-instance mutex: acquired and released on the same thread, and handles an abandoned mutex.
  - Startup: cancellation and exception handling are right, and the HTTP client skips proxies with a short connect timeout.
  - Config reads don't conflict with the daemon's write-and-rename.
  - WebView2: settings, F12 handling and navigation filtering (only 127.0.0.1:port stays in the window) are fine, and new windows go to the browser.
  - Permissions are limited to the app origin, and the error-page HTML is encoded.
  - Window placement: the on-screen check is sound.
  - Taskbar flashing: the FlashWindowEx constants and EnumWindows callback are correct.
  - Transcript export: it uses a blob download, so the navigation filter doesn't block it.
- **ARCHITECTURE.md:** routes, the 4 MB / 8 MB / 5 s limits and the data file names match the code.
- **INSTALL.md:** the shortcut list matches shortcuts.ts.
- **README test table:** now matches the test files.
- **desktop/README contract:** matches config.json, daemon.json, /healthz and /auth/login; its only gap is `title` (finding 21).
- **make-icon.ps1:** writes a correct ICO and is referenced in desktop/README.

