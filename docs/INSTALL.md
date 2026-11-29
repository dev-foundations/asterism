# Installing Agent Control Center

Every Windows PC that should run agents gets the same installation. The PC you sit at
also shows the UI and manages the others. Remote PCs are reached only through your
Tailscale network.

## Requirements

| | |
|---|---|
| Windows | 64-bit, with ConPTY: Windows 10 version 1809 or later, Windows 11, Windows Server 2019 or later. **Tested on Windows 11 Pro build 26200 only.** Status signals (bell, notifications, titles) depend on the console host passing them through, which recent builds do |
| Tailscale | Installed and signed in on every PC that should be managed remotely, with the same Tailscale account by default |
| Agents | Claude Code and/or Codex CLI installed and signed in as usual (`claude`, `codex` on PATH). Agent Control Center uses your existing installation and login |
| Desktop app (optional) | .NET 10 Desktop Runtime: `winget install Microsoft.DotNet.DesktopRuntime.10`, and the Microsoft Edge WebView2 Runtime (built into Windows 11). Without them, use the browser UI |
| Building a release | Node.js 22.18+, npm and PowerShell 7 (`npm run package` runs `pwsh`). The .NET 10 SDK for the desktop app |

The release bundles its own copy of the official Node.js runtime, checksum-verified
when the release is built, so the PCs you install on need no Node.js.

## 1. Build the release (once)

In the source folder:

```powershell
npm ci
npm run package
```

Result: `release\AgentControlCenter-<version>-win-x64.zip`.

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
4. Open **Start → Agent Control Center**, or run `acc open` in a new terminal.

What the installer does:

- copies the app to `%LOCALAPPDATA%\Programs\AgentControlCenter`;
- keeps settings, tokens and logs in `%LOCALAPPDATA%\AgentControlCenter`;
- registers a scheduled task **Agent Control Center** that starts the service when *you*
  sign in. It runs as your user (not SYSTEM, not elevated), so each CLI sees exactly
  what it sees in your terminal: your PATH, your login, your config;
- adds `acc` to your user PATH and a Start menu entry;
- starts the service and prints this PC's pairing code.

Options: `-InstallDir <folder>` (give `uninstall.ps1` the same `-InstallDir`), `-Port 7420`,
`-LocalOnly`, `-NoFirewall`, `-NoAutostart`, `-NoShortcuts`, `-NoPath`, `-Force` (do not ask
before stopping a running service during an update).

## 3. Install on a remote PC

1. Copy the zip to the remote PC. Taildrop is convenient:
   ```powershell
   tailscale file cp .\release\AgentControlCenter-0.1.0-win-x64.zip <remote-pc>:
   # on the remote PC:
   tailscale file get $HOME\Downloads
   ```
2. On the remote PC, signed in as the user whose CLIs and logins should be used, unzip
   and run `install.ps1` as above. Approve the firewall prompt.
3. The installer prints a **pairing code** (`ACC1.…`). You can print it again any time
   with `acc pair` on that PC.
4. On the PC you work from: **Add machine** → paste the code → **Test and add**. The
   machine appears online, with its agents and versions.

Checking that the agents work there: run `claude` and `codex` once in a normal terminal
on the remote PC and complete their sign-in. Agent Control Center reuses that login.

### Keep the remote PC available

- The service runs while the user is signed in. A **locked** screen is fine, but
  signing out or rebooting stops it until the next sign-in.
- For an always-on machine, enable Windows automatic sign-in (for example with
  Sysinternals Autologon) and lock the screen.
- Running without any signed-in user is not supported in this version. A task "run
  whether the user is logged on or not" would start the agents without a desktop
  session, and some logins and credential stores behave differently there.

## Using it

- **New session**: pick the machine, the agent (Claude Code, Codex CLI, PowerShell,
  Command Prompt or your own), the working folder (Browse lists the remote machine's
  folders) and a name. *Extra arguments* go straight to the CLI, for example
  `--continue` for Claude Code or `resume` for Codex.
- **Tabs and splits**: split buttons in each pane header, `Alt+Shift+=` / `Alt+Shift+-`,
  drag the divider, maximise a pane. Closing a pane or tab never stops the session.
- **Reconnect**: open the session again from the tree or the dashboard. If the network
  drops, the view reconnects by itself and shows the exact current screen.
- **Stop / Restart / Remove** from the pane menu (`…`) or a right-click in the lists.
- **Copy and paste**: select and press Ctrl+C (or right-click) to copy; Ctrl+V or
  right-click to paste text. Keys such as Alt+V reach the CLI untouched. An agent that
  pastes images reads the clipboard of the machine *it* runs on, as over SSH (not
  verified yet with the agents' image paste).

Shortcut keys handled by the app: Ctrl+Shift+N (new session), Ctrl+Shift+W (close
pane), Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+Shift+1…9, Alt+Shift+= / Alt+Shift+-,
Alt+Arrow (only when there is a pane in that direction). Every other key reaches the
CLI. In a browser tab, Ctrl+W/T/N belong to the browser, so use the desktop app.

## Update

Build or download the new release and run its `install.ps1` again, from the extracted
release folder (the installed copy refuses to update itself). Close the Agent Control
Center window first: the installer will not replace the app while it runs. It stops the
running service first; sessions on that PC end and show as stopped, ready to restart.
Settings, tokens and paired machines are kept.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\AgentControlCenter\uninstall.ps1"
# add -RemoveData to also delete settings, tokens, the machine list and logs
```

## Command line

```
acc open           open the UI in your browser (signs you in)
acc url            print the sign-in link instead of opening it
acc status         service, Tailscale and session status
acc pair           print this PC's pairing code
acc rotate-token   invalidate the pairing code (managing PCs must pair again)
acc start | stop   start the service / stop it (ends this PC's sessions)
acc serve          run the service in the foreground (what the sign-in task runs)
acc version        print the installed version
```

## Troubleshooting

| Symptom | What to check |
|---|---|
| Machine shows **Offline** | Is the remote PC on and signed in? `tailscale status` on both. Is the service running there (`acc status`)? Does the firewall rule exist (`Get-NetFirewallRule -DisplayName 'Agent Control Center (Tailscale only)'`)? If the administrator prompt was declined during install, re-run `install.ps1 -Force` from the extracted release folder and approve it. That also removes *block* rules Windows adds when someone clicks Cancel on a firewall alert for "Node.js JavaScript Runtime"; those would otherwise override the allow rule |
| Machine shows **Access denied** | The token changed (`acc rotate-token`, reinstall with removed data): pair again, or paste the new token in the machine's details. The error also explains a Tailscale identity refusal. See `tailscale.identityCheck` in SECURITY.md |
| "Port 7420 is used by another program" | Set `"port"` in `%LOCALAPPDATA%\AgentControlCenter\config.json` (or `install.ps1 -Port 7431`) |
| Agent shows **Not installed** | The CLI is not on the PATH a new terminal gets. Install it, then check with `where claude` in a *new* terminal. Agent Control Center rereads the PATH without a restart |
| The window says **Sign in** | Open it from the Start menu entry or run `acc open` |
| The service does not start, or `acc` says **config.json is not valid JSON** | A hand edit broke `%LOCALAPPDATA%\AgentControlCenter\config.json`; the message gives the position. Fix it, or delete the file to start over with a new identity and tokens (other PCs must pair again). The service never overwrites a file it cannot read |
| Logs | `%LOCALAPPDATA%\AgentControlCenter\logs\daemon.log`. Never contains terminal content or tokens |

## Adding other CLI agents

Add entries to `agents` in `%LOCALAPPDATA%\AgentControlCenter\config.json` and restart
the service (`acc stop`, then `acc start`, or sign out and in):

```json
"agents": [
  { "id": "gemini", "name": "Gemini CLI", "vendor": "Google", "command": "gemini" },
  { "id": "claude", "name": "Claude Code (Opus)", "command": "claude", "args": ["--model", "opus"] }
]
```

An entry with a built-in id (`claude`, `codex`, `pwsh`, `cmd`) replaces that profile.
