# Installing Asterism

Every Windows PC and Mac that should run agents gets the same installation. The PC you
sit at also shows the UI and manages the others. Remote machines are reached only
through your Tailscale network.

## Requirements

| | |
|---|---|
| Windows | 64-bit, with ConPTY: Windows 10 version 1809 or later, Windows 11, Windows Server 2019 or later. **Tested on Windows 11 Pro build 26200 only.** Status signals (bell, notifications, titles) depend on the console host passing them through, which recent builds do |
| macOS | macOS 13.5 or later on Apple Silicon (M1 or later). **Tested on macOS 26.7 only.** No administrator rights needed. See [section 4](#4-install-on-a-mac) |
| Tailscale | Installed and signed in on every machine that should be managed remotely, with the same Tailscale account by default |
| Agents | Claude Code and/or Codex CLI installed and signed in as usual (`claude`, `codex` on PATH). Asterism uses your existing installation and login |
| Desktop app (optional, Windows) | .NET 10 Desktop Runtime: `winget install Microsoft.DotNet.DesktopRuntime.10`, and the Microsoft Edge WebView2 Runtime (built into Windows 11). Without them, use the browser UI |
| Building a release | Node.js 22.18+, npm and PowerShell 7 (`npm run package` runs `pwsh`). The .NET 10 SDK for the desktop app. `npm run package:mac` needs only Node.js and npm, on Windows or macOS |

Each release bundles its own copy of the official Node.js runtime, checksum-verified
when the release is built, so the machines you install on need no Node.js.

## 1. Build the release (once)

In the source folder:

```powershell
npm ci
npm run package          # Windows
npm run package:mac      # macOS (Apple Silicon); runs on Windows too
```

Result: `release\Asterism-<version>-win-x64.zip` and
`release\Asterism-<version>-macos-arm64.tar.gz`.

## 2. Install on the PC you work from

1. Unzip the release anywhere.
2. In the extracted folder run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
   (`-ExecutionPolicy Bypass` applies to this one command only. It is needed because
   the script comes from a zip.)
3. Approve the single administrator prompt. It creates a firewall rule that admits the
   service port **only from Tailscale addresses** (100.64.0.0/10). Use `-LocalOnly` if
   this PC should never be managed from elsewhere; then no prompt appears.
4. Open **Start → Asterism**, or run `asterism open` in a new terminal.

What the installer does:

- copies the app to `%LOCALAPPDATA%\Programs\Asterism`;
- keeps settings, tokens and logs in `%LOCALAPPDATA%\Asterism`;
- registers a scheduled task **Asterism** that starts the service when *you*
  sign in. It runs as your user (not SYSTEM, not elevated), so each CLI sees exactly
  what it sees in your terminal: your PATH, your login, your config;
- adds `asterism` to your user PATH and a Start menu entry;
- starts the service and prints this PC's pairing code.

Options: `-InstallDir <folder>` (give `uninstall.ps1` the same `-InstallDir`), `-Port 7420`,
`-LocalOnly`, `-NoFirewall`, `-NoAutostart`, `-NoShortcuts`, `-NoPath`, `-Force` (do not ask
before stopping a running service during an update).

## 3. Install on a remote PC

1. Copy the zip to the remote PC. Taildrop is convenient:
   ```powershell
   tailscale file cp .\release\Asterism-0.7.0-win-x64.zip <remote-pc>:
   # on the remote PC:
   tailscale file get $HOME\Downloads
   ```
2. On the remote PC, signed in as the user whose CLIs and logins should be used and to
   Tailscale with the same account as the PC you work from, unzip and run `install.ps1`
   as above (no options needed). Approve the firewall prompt. At the end it prints the
   name to use, e.g. `nestor`.
3. On the PC you work from: **Machines → Add machine**. It lists your Tailscale devices
   and marks the ones running Asterism: click **Add**, or type the name. The machine
   appears online, with its agents and versions. Do the same on any other PC that should
   manage it too: a machine can be in several lists at once.

No code is needed because the machine asks Tailscale who is adding it and hands over its
access token only to your own devices (see `tailscale.identityCheck` in SECURITY.md). For
a machine on another Tailscale account, use its pairing code (`asterism pair` there, then
**Add machine → Pairing code**). For a machine nobody will sit at, `install.ps1 -Hub <pc>`
(or `asterism join <pc>` later) makes it show up on that PC without opening the app.
Checking that the agents work there: run `claude` and `codex` once in a normal terminal
on the remote PC and complete their sign-in. Asterism reuses that login.

### Keep the remote PC available

- The service runs while the user is signed in. A **locked** screen is fine, but
  signing out or rebooting stops it until the next sign-in.
- For an always-on machine, enable Windows automatic sign-in (for example with
  Sysinternals Autologon) and lock the screen.
- Running without any signed-in user is not supported in this version. A task "run
  whether the user is logged on or not" would start the agents without a desktop
  session, and some logins and credential stores behave differently there.

## 4. Install on a Mac

On the Mac, logged in as the user whose CLIs and logins should be used, with the Tailscale
app running and signed in with the same account as the PC you work from:

1. Check that the agents work in Terminal: run `claude` (and `codex`) once and complete
   their sign-in. Asterism reuses that login.
2. In Terminal, download and install the release (replace the version with the latest one
   on the [releases page](https://github.com/dev-foundations/asterism/releases)):
   ```bash
   cd ~/Downloads
   curl -fLO https://github.com/dev-foundations/asterism/releases/download/v0.7.0/Asterism-0.7.0-macos-arm64.tar.gz
   tar -xzf Asterism-0.7.0-macos-arm64.tar.gz
   bash Asterism-0.7.0-macos-arm64/install.sh
   ```
   No administrator password is needed. A copy downloaded with a browser works too:
   the installer removes the quarantine mark from what it installs. At the end it prints
   the name to use on the PC you work from.
3. On the PC you work from: **Machines → Add machine**, as for a Windows PC.

What the installer does:

- copies the app to `~/.local/share/asterism`, with its own Node.js runtime unpacked from
  the official release it carries (checksum-verified);
- keeps settings, tokens and logs in `~/Library/Application Support/Asterism` (readable
  only by you);
- adds a LaunchAgent, `~/Library/LaunchAgents/io.github.dev-foundations.asterism.plist`,
  that starts the service when you log in and again if it crashes. It runs as you, so each
  CLI gets what a new Terminal window gets: the PATH and settings of your login shell
  (`~/.zprofile`, `~/.zshrc`), your keychain (where Claude Code keeps its sign-in) and your
  privacy settings;
- links the `asterism` command into `~/.local/bin` (Claude Code's installer puts that
  folder on your PATH; otherwise the installer says so);
- adds no firewall rule: the service listens for other machines only on the Mac's
  Tailscale address and checks every caller (see SECURITY.md). If the macOS firewall is
  on and asks whether "node" may accept incoming connections, click **Allow**.

Options: `--port N`, `--local-only`, `--no-autostart`, `--hub <pc>`, `--force` (do not ask
before stopping a running service during an update).

On a Mac the UI opens in the browser: `asterism open`. There is no desktop window.

### Keep the Mac available

- The service runs while you are logged in. A locked screen is fine; logging out or
  restarting stops it until the next login. For an always-on Mac, turn on automatic login
  (System Settings → Users & Groups; not available with FileVault).
- A sleeping Mac drops off Tailscale. While at least one session runs, Asterism keeps the
  Mac from sleeping (the display still turns off). To reach it at any time, also stop it
  from sleeping on its own in System Settings (Energy, or Battery → Options on a laptop).
  `"keepAwake": false` in `config.json` turns Asterism's part off.
- The first time an agent opens a folder in Documents, Desktop or Downloads, macOS may ask
  on the Mac's screen whether "node" may access it. Until someone answers on the Mac, the
  agent cannot read that folder; projects elsewhere (for example `~/Projects`) are not
  affected.

## Using it

- **New session** (`+` in the tab bar or the sessions panel): pick the agent (Claude
  Code, Codex CLI, PowerShell, Command Prompt or your login shell on a Mac, or your own), the project and the folder
  (Browse lists the remote machine's folders); the machine too when you have more than
  one. The project list offers your existing projects: choosing one fills in its latest
  folder on that machine, and a folder already used by a project selects that project.
  Otherwise the session starts a new project named after its folder, or one you name.
  Enter starts it. *Advanced options* holds the name, extra arguments that go straight
  to the CLI (for example `--continue` for Claude Code or `resume` for Codex), whether
  it keeps running when you close the window, and starting it in the background. The
  dialog remembers the last agent and machine.
- **Projects**: the switch at the top of the sessions panel groups it by **Machines** or
  **Projects**. Each project's `+` starts a session in it (same machine and folder as its
  latest session). **Move to project…** in a session's menu, or the pencil next to the
  project in the details panel, moves a session to another project.
- **Panels**: the sessions panel (left) lists every machine and its sessions, or every
  project; the details panel (right, the button at the end of the tab bar) shows the
  focused session, the sessions that need you and recent activity. Drag a panel's edge
  to resize it (double-click for the default width) or hide it; `Ctrl+Shift+B` or the
  Sessions icon shows and hides the sessions panel. In a narrow window the panels open
  over the terminals instead. Dragging a panel edge or a divider resizes the sessions
  once, when you let go.
- **Tabs and splits**: split buttons in each pane header (shown on hover),
  `Alt+Shift+=` / `Alt+Shift+-`, drag the divider, maximise a pane. Right-click a tab
  for its session's actions. Closing a pane or tab never stops the session.
- **Reconnect**: open the session again from the sessions panel or the dashboard. If
  the network drops, the view reconnects by itself and shows the exact current screen.
- **Stop / Restart / Archive / Delete** from the buttons on a session's row in the
  sessions panel (shown on hover and on the active session), the pane menu (`…`), the
  details panel or a right-click in the lists.
  - **Archive** puts a session away: its program stops, and it leaves the sessions panel
    for the **Archive** page (the icon after Projects on the left edge). It asks first
    only when the session is *Working*; otherwise the notice offers **Undo**. On the
    Archive page, **Restore** brings a session back to the list, stopped (with its screen
    while the service keeps running), the trash button deletes it, and **Delete all…**
    empties the archive. The sessions panel's `⋯` menu archives every stopped session at
    once.
  - **Delete** removes a session and its screen for good, and always asks. `Delete` on a
    session in the panel does the same.
  - A machine still on Asterism 0.4 or older cannot archive until it is updated; Delete
    works everywhere.
- **Resume** a stopped Claude Code or Codex session (after Stop, an update or a reboot):
  it continues that session's own conversation, even when other sessions share its
  folder. **New conversation**, beside it and in the session's menu, starts another one.
  If Asterism does not know the conversation (a session from before 0.7.0, two Codex
  sessions in one folder at once, or one that was deleted), Resume opens the agent's own
  list of conversations for that folder, and you choose. A session in which nothing was
  typed yet simply starts again. Shells keep **Restart**. The machine must run Asterism
  0.7.0 or later; see SECURITY.md for what it reads to know the conversation.
- **Files from a session**: a path or `file:///` link an agent prints is underlined when
  you point at it; click it to see the file in a pane beside the terminal, read from the
  machine the session runs on. Pages (with the images, videos and scripts in their
  folder), images, video and audio (with seeking), PDFs and text are shown; other files
  download. The terminal keeps the keyboard, so you can ask the agent for a change and
  click the link again to see it. A link the agent split over several lines works too.
  The pane's buttons reload it, open it in your browser (the same page, as on the
  machine), copy the path, maximise or close it. Each session has one preview pane: its
  next file replaces the last one. The machine must run Asterism 0.7.0 or later.
- **Theme**: Settings → Theme: System (follows the computer's light or dark mode), Light
  or Dark. The desktop window's title bar follows it.
- **Copy and paste**: select and press Ctrl+C (or right-click) to copy; Ctrl+V or
  right-click to paste text. Keys such as Alt+V reach the CLI untouched. An agent that
  pastes images reads the clipboard of the machine *it* runs on, as over SSH (not
  verified yet with the agents' image paste).

Shortcut keys handled by the app: Ctrl+Shift+N (new session), Ctrl+Shift+W (close
pane), Ctrl+Shift+B (sessions panel), Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+Shift+1…9,
Alt+Shift+= / Alt+Shift+-, Alt+Arrow (only when there is a pane in that direction).
Every other key reaches the CLI. In a browser tab, Ctrl+W/T/N belong to the browser,
so use the desktop app.

## Update

Build or download the new release and run its `install.ps1` again, from the extracted
release folder (the installed copy refuses to update itself). Close the Asterism window
first: the installer will not replace the app while it runs. It stops the
running service first; sessions on that PC end and show as stopped. **Resume** continues
each Claude Code or Codex conversation (sessions started before 0.7.0 open the agent's
list instead). Settings, tokens and paired machines are kept.

Coming from **Agent Control Center 0.1** (Asterism's former name)? Run the new
`install.ps1` the same way: it removes the old service, sign-in task, Start menu entry,
PATH entry and firewall rule, and moves its settings, tokens and machines to Asterism.

On a Mac, download the new release and run its `install.sh` the same way. It asks before
stopping the running service (`--force` does not ask); the sessions on that Mac end and
show as stopped. Settings, tokens and machines are kept.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Asterism\uninstall.ps1"
# add -RemoveData to also delete settings, tokens, the machine list and logs
```

On a Mac:

```bash
bash ~/.local/share/asterism/uninstall.sh
# add --remove-data to also delete settings, tokens, the machine list and logs
```

## Command line

```
asterism open           open the UI in your browser (signs you in)
asterism url            print the sign-in link instead of opening it
asterism status         service, Tailscale and session status
asterism pair           print this PC's pairing code
asterism rotate-token   invalidate the pairing code (managing PCs must pair again)
asterism start | stop   start the service / stop it (ends this PC's sessions)
asterism serve          run the service in the foreground (what the sign-in task runs)
asterism version        print the installed version
```

On a Mac, `asterism start` and `stop` go through launchd, so the LaunchAgent keeps
managing the service; a service you stopped stays stopped until `asterism start` or the
next login.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Machine shows **Offline** | Is the remote PC on and signed in? `tailscale status` on both. Is the service running there (`asterism status`)? Does the firewall rule exist (`Get-NetFirewallRule -DisplayName 'Asterism (Tailscale only)'`)? If the administrator prompt was declined during install, re-run `install.ps1 -Force` from the extracted release folder and approve it. That also removes *block* rules Windows adds when someone clicks Cancel on a firewall alert for "Node.js JavaScript Runtime"; those would otherwise override the allow rule |
| Machine shows **Access denied** | The token changed (`asterism rotate-token`, reinstall with removed data): pair again, or paste the new token in the machine's details. The error also explains a Tailscale identity refusal. See `tailscale.identityCheck` in SECURITY.md |
| "Port 7420 is used by another program" | Set `"port"` in `%LOCALAPPDATA%\Asterism\config.json` (or `install.ps1 -Port 7431`) |
| A file link says **Previews are not available right now** | Previews use the next port (7421) on this computer only, and another program has it. `daemon.log` says so; Asterism retries every 30 seconds. To move them, set `"previewPort"` in `config.json` and restart the service |
| On a Mac, a file says **macOS did not let Asterism read this folder** | Documents, Desktop and Downloads need your permission: on the Mac, allow `node` in System Settings → Privacy & Security → Files and Folders (or Full Disk Access), then click Try again |
| Agent shows **Not installed** | The CLI is not on the PATH a new terminal gets. Install it, then check with `where claude` in a *new* terminal. Asterism rereads the PATH without a restart |
| The window says **Sign in** | Open it from the Start menu entry or run `asterism open` |
| The service does not start, or `asterism` says **config.json is not valid JSON** | A hand edit broke `%LOCALAPPDATA%\Asterism\config.json`; the message gives the position. Fix it, or delete the file to start over with a new identity and tokens (other PCs must pair again). The service never overwrites a file it cannot read |
| A Mac shows **Offline** | Is the Mac awake and logged in, with Tailscale running? `asterism status` on the Mac. `launchctl print gui/$(id -u)/io.github.dev-foundations.asterism` says whether the LaunchAgent runs; `~/Library/Application Support/Asterism/logs/` holds `daemon.log` and `service.log` |
| Adding a Mac fails with **whois failed** | Tailscale must be running on the Mac. Asterism uses the Tailscale app's own command-line tool (or `/usr/local/bin/tailscale`, `/opt/homebrew/bin/tailscale`) |
| On a Mac, an agent shows **Not installed** | Asterism reads the PATH from your login shell, as a new Terminal window does (`~/.zprofile`, `~/.zshrc`). Check `command -v claude` in a *new* Terminal window. If your shell's start-up files fail or take more than 10 seconds, `daemon.log` says so and Asterism uses the usual folders instead (`~/.local/bin`, Homebrew, `/usr/local/bin`) |
| On a Mac, every session fails with **posix_spawnp failed** | node-pty's helper lost its permissions. The service fixes them when it starts (`asterism stop`, then `asterism start`); reinstalling also does |
| Logs | `%LOCALAPPDATA%\Asterism\logs\daemon.log` (on a Mac, `~/Library/Application Support/Asterism/logs/daemon.log`). Never contains terminal content or tokens |

## Adding other CLI agents

Add entries to `agents` in `%LOCALAPPDATA%\Asterism\config.json` and restart
the service (`asterism stop`, then `asterism start`, or sign out and in):

```json
"agents": [
  { "id": "gemini", "name": "Gemini CLI", "vendor": "Google", "command": "gemini" },
  { "id": "claude", "name": "Claude Code (Opus)", "command": "claude", "args": ["--model", "opus"] }
]
```

An entry with a built-in id (`claude`, `codex`, `pwsh`, `cmd`) replaces that profile.

**Resume** works for any entry whose command is `claude` or `codex` (wherever it is
installed). For another CLI, `"resume"` tells Asterism how it continues a conversation:
`"claude"` or `"codex"` to use those rules, `false` for none (Restart), or the CLI's own
arguments with `{id}` where the conversation id goes:

```json
{ "id": "my-agent", "command": "my-agent", "resume": { "pin": ["--session", "{id}"], "exact": ["--resume", "{id}"], "list": ["--resume"] } }
```

`pin` starts a conversation with an id Asterism chooses (without it, such an agent's Resume
opens its list), `exact` continues one, `list` opens its own list; `"at": "start"` puts
them before the other arguments, as a subcommand.
