# Installing Asterism

Every Windows PC, Mac and Linux machine that should run agents gets the same installation. The PC you
sit at also shows the UI and manages the others. Remote machines are reached only
through your Tailscale network.

## Requirements

| | |
|---|---|
| Windows | 64-bit, with ConPTY: Windows 10 version 1809 or later, Windows 11, Windows Server 2019 or later. **Tested on Windows 11 Pro build 26200 only.** Status signals (bell, notifications, titles) depend on the console host passing them through, which recent builds do |
| macOS | macOS 13.5 or later on Apple Silicon (M1 or later). **Tested on macOS 26.7 only.** No administrator rights needed. See [section 4](#4-install-on-a-mac) |
| Linux | x64 or ARM64, with systemd and glibc 2.28 or later: Ubuntu 22.04 or later, Debian 12 or later and the like (not Alpine). **Tested with systemd on Ubuntu 24.04 (x64, under WSL); installed and run in containers of Ubuntu 22.04 to 26.04, Debian 12 and 13, Fedora and AlmaLinux 8, and on ARM64 under emulation. Not yet on a real server.** No administrator rights needed, except possibly once to let the service run while you are logged out. See [section 5](#5-install-on-a-linux-server) |
| Tailscale | Installed and signed in on every machine that should be managed remotely, with the same Tailscale account by default |
| Agents | Claude Code and/or Codex CLI installed and signed in as usual (`claude`, `codex` on PATH). Asterism uses your existing installation and login |
| Desktop app (optional, Windows) | .NET 10 Desktop Runtime: `winget install Microsoft.DotNet.DesktopRuntime.10`, and the Microsoft Edge WebView2 Runtime (built into Windows 11). Without them, use the browser UI |
| Building a release | Node.js 22.18+, npm and PowerShell 7 (`npm run package` runs `pwsh`). The .NET 10 SDK for the desktop app. `npm run package:mac` needs only Node.js and npm, on Windows or macOS. `npm run package:linux` also needs Docker: it compiles the terminal library in a container (ARM64 under emulation) |

Each release bundles its own copy of the official Node.js runtime, checksum-verified
when the release is built, so the machines you install on need no Node.js.

## 1. Build the release (once)

In the source folder:

```powershell
npm ci
npm run package          # Windows
npm run package:mac      # macOS (Apple Silicon); runs on Windows too
npm run package:linux    # Linux (x64 and ARM64); needs Docker
```

Result: `release\Asterism-<version>-win-x64.zip`,
`release\Asterism-<version>-macos-arm64.tar.gz`, and
`release\Asterism-<version>-linux-x64.tar.gz` and `-linux-arm64.tar.gz`.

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
- registers a scheduled task **Asterism (*your account*)** that starts the service when *you*
  sign in. It runs as your user (not SYSTEM, not elevated), so each CLI sees exactly
  what it sees in your terminal: your PATH, your login, your config;
- adds `asterism` to your user PATH and a Start menu entry;
- starts the service and prints the name to add this PC with from another one.

Options: `-InstallDir <folder>` (give `uninstall.ps1` the same `-InstallDir`), `-Port 7420`,
`-LocalOnly`, `-Hub <pc>` (section 3), `-NoFirewall`, `-NoAutostart`, `-NoShortcuts`,
`-NoPath`, `-Force` (do not ask before stopping a running service during an update).

### Several Windows accounts on one PC

Each account that should run agents installs Asterism itself, signed in as that account. It
gets its own copy, settings, sign-in task and firewall rule, and installing, updating or
uninstalling it leaves the other accounts' Asterism alone.

- One account at a time can run it on a port. While another account's service holds the
  port (switching users keeps that account signed in, and its service running),
  `install.ps1` says so and changes nothing, and this account's service cannot start. This
  account's window, `asterism` commands and agents' tools then say that an Asterism that is
  not this account's holds the port, and send it nothing that signs in. To
  run both at once, give one of them its own port (`install.ps1 -Port 7430`) and add it to
  the PC you work from with `asterism join <pc>` from that account: a name typed in **Add
  machine** reaches port 7420 only.
- When the PC you work from is this same PC (the other account's Asterism), use the
  pairing code instead: `asterism pair` in the account to add, then **Add machine →
  Pairing code** in the other. From the same computer Tailscale cannot tell which account
  is asking, so `asterism join` and adding by name are refused there.
- The Tailscale identity check knows devices and their Tailscale users, not Windows
  accounts: by default every account's Asterism on the PC accepts the devices of the
  Tailscale user the PC is signed in with. On a PC shared by different people, see
  `tailscale.identityCheck` in SECURITY.md.

## 3. Install on a remote PC

1. Copy the zip to the remote PC. Taildrop is convenient:
   ```powershell
   tailscale file cp .\release\Asterism-0.9.0-win-x64.zip <remote-pc>:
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
   curl -fLO https://github.com/dev-foundations/asterism/releases/download/v0.9.0/Asterism-0.9.0-macos-arm64.tar.gz
   tar -xzf Asterism-0.9.0-macos-arm64.tar.gz
   bash Asterism-0.9.0-macos-arm64/install.sh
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

## 5. Install on a Linux server

For an always-on machine such as a cloud server: x64 or ARM64 (for example Hetzner's
x86 and Arm plans), with systemd and glibc 2.28 or later. Ubuntu 24.04 LTS is the system
it was tested on; Ubuntu 22.04 or later, Debian 12 or later and other systemd
distributions install the same way. Alpine (musl) is not supported.

1. Connect to the server with SSH. Asterism and every agent it starts run as the user you
   install it as. A regular user is safer than root: create one with `adduser`, give it
   your SSH key, and log in as that user (not with `su`).
2. Install Tailscale and sign it in **as yourself**; `tailscale up` prints a link to open:
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
   A server enrolled with a tagged auth key belongs to the tag, not to you: see
   [Tagged servers](#tagged-servers).
3. Install Claude Code and/or Codex as that user and sign in once (`claude`, `codex`), or
   do it later from a session in Asterism: the sign-in link opens on the PC you work from.
4. Download and install the release (`linux-arm64` on Arm servers):
   ```bash
   curl -fLO https://github.com/dev-foundations/asterism/releases/download/v0.9.0/Asterism-0.9.0-linux-x64.tar.gz
   tar -xzf Asterism-0.9.0-linux-x64.tar.gz
   bash Asterism-0.9.0-linux-x64/install.sh
   ```
   Without `sudo`: the installer refuses it. At the end it prints the name to use on the PC
   you work from.
5. On the PC you work from: **Machines → Add machine**, as for a Windows PC.

What the installer does:

- copies the app to `~/.local/lib/asterism`, with its own Node.js runtime unpacked from
  the official release it carries (checksum-verified), and checks that the terminal
  library loads on this system;
- keeps settings, tokens and logs in `~/.local/share/asterism` (readable only by you);
- adds a systemd user service, `~/.config/systemd/user/asterism.service`, that starts
  Asterism at boot and again if it crashes. It runs as you, so each CLI gets what a new SSH
  login gets: the PATH and settings of your login shell (`~/.profile`, `~/.bashrc`), your
  logins and your config;
- turns on *lingering* for your user (`loginctl enable-linger`), which starts your
  services at boot and keeps them running after you log out. Where the system does not let
  a user do that, it prints the one command to run as root;
- links the `asterism` command into `~/.local/bin`;
- adds no firewall rule: the service listens for other machines only on the server's
  Tailscale address and checks every caller (see SECURITY.md). If `ufw` is on, it prints
  the rule that lets your Tailscale devices in.

Options: `--port N`, `--local-only`, `--no-autostart` (no service, for systems without
systemd: start it with `asterism start`), `--hub <pc>`, `--force` (do not ask before
stopping a running service during an update).

Installing as root works too, and the installer says what it means: every agent runs as
root (Claude Code then also refuses to skip its permission prompts).

A server has no browser: use Asterism from the PC you work at.

### Keep the server available

- Lingering keeps the service running with nobody logged in and starts it at boot. After a
  reboot the server shows **Online** again once Tailscale is up (Asterism tries the
  Tailscale address every 15 seconds).
- `systemctl --user status asterism` and `journalctl --user -u asterism` show the service.
- Sessions end when the service stops (`asterism stop`, an update, a reboot); **Resume**
  continues each Claude Code or Codex conversation.
- When the server runs out of memory and the kernel kills a program of one session (a
  build, a test run), that program ends alone: the service and the other sessions keep
  running. This needs systemd 243 or later; older ones (RHEL 8 has 239) ignore the setting
  and do not stop the service for it either.
- Sessions have no limit on processes of their own, as with your SSH logins; your user's
  limit, which those logins share, still applies.
- If the service fails to start 5 times in a minute (a hand edit that broke `config.json`,
  another program on its port), systemd stops trying: fix the cause, then `asterism start`.

### Tagged servers

A server enrolled with a tagged auth key (`--advertise-tags`) belongs to the tag, so the
default identity check (same Tailscale user) has nothing to compare callers with, and
adding it fails with *This machine is a tagged Tailscale device*. On the server, list the
logins that may manage it under `tailscale` in `~/.local/share/asterism/config.json`, then
`asterism stop` and `asterism start`:

```json
"tailscale": { "identityCheck": "same-user", "allowedLogins": ["you@example.com"] }
```

Then add it from **Add machine**. `--hub` and `asterism join` do not work from a tagged
server: the PC you work from refuses tagged callers.

## Using it

- **New session** (`+` in the tab bar or the sessions panel): pick the agent (Claude
  Code, Codex CLI, PowerShell, Command Prompt or your login shell on a Mac or Linux, or your own), the project and the folder
  (Browse lists the remote machine's folders); the machine too when you have more than
  one. The project list offers your existing projects: choosing one fills in its latest
  folder on that machine, and a folder already used by a project selects that project.
  Otherwise the session starts a new project named after its folder, or one you name.
  Enter starts it. *Advanced options* holds the name, extra arguments that go straight
  to the CLI (for example `--model opus` for Claude Code or `--search` for Codex), whether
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
- **Stop / Restart / Archive / Delete** from the pane menu (`…`), the details panel or a
  right-click in the lists; Archive and Delete also from the buttons on a session's row
  in the sessions panel (shown on hover and on the active session).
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
- **Ask an agent about your sessions**: one of your agents can tell you how the others
  are doing, and tidy them up if you allow it. It is off until you turn it on: see *The
  orchestrator* below.
- **Theme**: Settings → Theme: System (follows the computer's light or dark mode), Light
  or Dark. The desktop window's title bar follows it.
- **Copy and paste**: select and press Ctrl+C (or right-click) to copy; Ctrl+V or
  right-click to paste text. Keys such as Alt+V reach the CLI untouched. An agent that
  pastes images reads the clipboard of the machine *it* runs on, as over SSH (not
  verified yet with the agents' image paste).

Shortcut keys handled by the app: Ctrl+Shift+N or Ctrl+Shift+T (new session),
Ctrl+Shift+W (close pane), Ctrl+Shift+B (sessions panel), Ctrl+Tab / Ctrl+Shift+Tab,
Ctrl+Shift+1…9, Alt+Shift+= / Alt+Shift+-, Alt+Arrow (only when there is a pane in that
direction), Ctrl+Shift+C and Ctrl+Shift+V (copy and paste) and Ctrl+mouse wheel (font
size). Every other key reaches the CLI. In a browser tab, Ctrl+W/T/N belong to the browser,
so use the desktop app.

## The orchestrator

Instead of looking at each session yourself, ask one of your agents about the others:
*how are my sessions doing?*, *which ones need me, and what do they ask?*, *archive the
ones that have finished*, *tell me when the build is done*, *start one session for each
of these tasks*. That agent gets a fixed set of tools from Asterism, through a small
program it starts itself, `asterism mcp` (an MCP server).

It is off until you turn it on. Read SECURITY.md, *The orchestrator*, first: while it is
on, what your sessions show goes to that agent's AI provider, and at the `manage` level
the agent can start, stop and archive sessions.

**1. Turn it on**, on the PC you work from. In its `config.json`
(`%LOCALAPPDATA%\Asterism\` on Windows, `~/Library/Application Support/Asterism/` on a
Mac, `~/.local/share/asterism/` on Linux) add one of these:

```json
"orchestrator": { "level": "read" }
```

```json
"orchestrator": { "level": "manage", "createOn": ["davinci", "build-server"] }
```

- `read`: it lists your machines and sessions, reads what a session shows, waits for a
  session to change, and points you to one.
- `manage`: it also starts, renames, moves to a project, stops, archives, restores,
  resumes and deletes sessions. `createOn` lists the machines where it may start them, by
  the name the Machines page shows; without it, it starts none. Two machines with the
  same name are listed by their ids instead, which the orchestrator's `list_machines`
  gives.

Do not restart the service for this (that would end this PC's sessions): the file is read
at every call, and **Settings → Orchestrator** shows the new level within seconds. Keep
the file valid JSON; while it is not, the orchestrator is off.

**2. Hide what it must not see**, before any agent has the tools: **Hide from the
orchestrator** in a session's menu, or the eye next to a project on the Projects page.
**Settings → Orchestrator** lists what is hidden.

**3. Give an agent the tools**, on the PC you work from (`asterism mcp` talks to the
Asterism of the computer it runs on, and sees the machines that one manages).

Claude Code, for every folder (`--scope user`):

```powershell
claude mcp add --scope user asterism -- asterism.cmd mcp     # Windows
claude mcp add --scope user asterism -- asterism mcp         # macOS, Linux
```

or, for one project, in its `.mcp.json`:

```json
{ "mcpServers": { "asterism": { "command": "asterism.cmd", "args": ["mcp"] } } }
```

Codex:

```powershell
codex mcp add asterism -- asterism.cmd mcp                   # Windows
codex mcp add asterism -- asterism mcp                       # macOS, Linux
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.asterism]
command = "asterism.cmd"                  # "asterism" on macOS and Linux
args = ["mcp"]
default_tools_approval_mode = "writes"    # ask before the tools that are not read-only
```

On Windows, write `asterism.cmd` and not `asterism`: not every agent finds a `.cmd` by its
bare name, as a terminal does. If an agent cannot start it that way, give it `cmd` as the
command with the arguments `/c asterism.cmd mcp`, or the full path,
`%LOCALAPPDATA%\Programs\Asterism\asterism.cmd`.
`claude mcp list` says whether it connects. Any other MCP client that starts a program
and talks to it over standard input and output works the same way. (Checked with Claude
Code 2.1 on Windows. Codex 0.174 accepts the command and the settings above; a Codex
session that uses the tools has not been tried yet.)

**4. Let your agent keep asking before it changes something.** Reading and changing are
separate tools for that reason. In Claude Code, allow the ones that only read, in
`~/.claude/settings.json`, and it will ask before each of the others:

```json
{
  "permissions": {
    "allow": [
      "mcp__asterism__list_machines",
      "mcp__asterism__list_sessions",
      "mcp__asterism__read_screen",
      "mcp__asterism__wait_for_sessions"
    ]
  }
}
```

Do not allow `mcp__asterism` as a whole, or `mcp__asterism__*`: that covers
`create_session`, `stop_session`, `archive_session` and `delete_session` too. In Codex,
`default_tools_approval_mode = "writes"` (above) does the same. An agent that runs with
its permission prompts turned off asks nothing, whatever you allow here: while you use
such an agent as orchestrator, keep the level at `read`.

**What to ask, and what to expect**

- *How are my sessions doing? Which ones need me?* It lists them and reads their screens.
  When one waits for you, it says what it asks; *show me that one* puts a notice with
  **Open** in your window. It cannot answer for you: it never types into a session.
- *Archive the ones that have finished* (`manage`). Asterism has no "finished" state: the
  agent judges from what a screen says, tells you what it went by, and can be wrong.
  Nothing is lost: **Restore** on the Archive page brings a session back, and it deletes
  only when you ask for that, and only what is already archived. A session that is
  working is never stopped or archived by it.
- *Tell me when the build session is done.* It waits, 45 seconds at a time unless it asks
  for more (5 minutes at most), and looks again. Codex ends a tool call after 60 seconds;
  for longer waits raise `tool_timeout_sec` under `[mcp_servers.asterism]`. Claude Code
  waits far longer by default (`MCP_TOOL_TIMEOUT`).
- *Start a Claude Code session for each of these tasks in D:\work\site on davinci*
  (`manage`, and the machine in `createOn`). Each one starts with its task as its first
  message. Only Claude Code and Codex take a first message, and the machine must run
  Asterism 0.9.0 or later. In a folder it has not worked in before, an agent may first ask
  you whether to trust it.
- *Resume everything that was running*, after an update or a reboot (`manage`). It goes by
  the stopped sessions that say they ended because the Asterism service stopped, and by
  how long ago: one you left stopped after an earlier update says the same, with an older
  time. Each agent continues its own conversation where Asterism knows it; where it opens
  the agent's list instead, you choose there. A session you started with arguments of its
  own (**New session**) is left to you: they would go with the launch again.

A session it started, stopped or archived carries a small robot mark in the lists.
**Settings → Orchestrator** shows the level, where it may start sessions and what is
hidden; every call, with its arguments, is in `logs\orchestrator.log` in the data folder.

**To turn it off**, set `"level": "off"` or delete the block: the next call is refused. To
take the tools away from the agent as well: `claude mcp remove asterism`, or
`codex mcp remove asterism`.

## Update

Build or download the new release and run its `install.ps1` again, from the extracted
release folder (the installed copy refuses to update itself), in a terminal that Asterism
did not open: run from a session in Asterism, which the update stops, it refuses. It
checks `config.json` and the port first, and stops nothing if one of them is wrong. Close
the Asterism window first: the installer will not replace the app while it runs. It stops the
running service first; sessions on that PC end and show as stopped. **Resume** continues
each Claude Code or Codex conversation (sessions started before 0.7.0 open the agent's
list instead). Settings, tokens and paired machines are kept. Updating from 0.8.0 or
earlier renames the sign-in task from **Asterism** to **Asterism (*your account*)**; the
firewall rule is kept under its old name, so there is no administrator prompt. Updating
from 0.8.1 or earlier also moves the `asterism` command on your PATH to a folder of its
own (`bin` in the program folder): before, `asterism` in a terminal started the desktop
window instead of the command. Open a new terminal after the update.

Coming from **Agent Control Center 0.1** (Asterism's former name)? Run the new
`install.ps1` the same way: it removes the old service, sign-in task, Start menu entry,
PATH entry and firewall rule, and moves its settings, tokens and machines to Asterism.

On a Mac, download the new release and run its `install.sh` the same way, from Terminal or
an SSH login: run from a session in Asterism, which the update stops, it refuses. It
checks the new copy, `config.json` and the port first, and stops nothing if one of them is
wrong. It asks before stopping the running service; with nobody to answer (a script, no
terminal) it stops only with `--force`. The sessions on that Mac end and show as stopped.
If the new version does not start, the previous copy is kept, and the installer prints
the commands that put it back. Settings, tokens and machines are kept.

On a Linux server, the same: download the new release and run its `install.sh` from an
SSH login (from a session in Asterism it refuses). It checks the new copy, `config.json`
and the port before it stops anything. It asks before stopping the running service; with
nobody to answer (a script, no terminal) it stops only with `--force`. The sessions on that
server end and show as stopped. If the new version does not start, or the installer is
interrupted (Ctrl-C, the SSH connection dropping), it puts the previous version back as it
was (its files, `config.json` and the service) and starts it again if it was running.
Settings, tokens and machines are kept.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Asterism\uninstall.ps1"
# add -RemoveData to also delete settings, tokens, the machine list and logs
```

Run it in a terminal that Asterism did not open: from a session of the service it removes,
it refuses.

On a Mac:

```bash
bash ~/.local/share/asterism/uninstall.sh
# add --remove-data to also delete settings, tokens, the machine list and logs
```

On a Linux server:

```bash
bash ~/.local/lib/asterism/uninstall.sh
# add --remove-data to also delete settings, tokens, the machine list and logs
```

Lingering stays as it is, since other services of yours may need it; `loginctl
disable-linger "$USER"` turns it off.

## Command line

```
asterism open           open the UI in your browser (signs you in)
asterism url            print the sign-in link instead of opening it
asterism status         service, Tailscale and session status
asterism pair           print this PC's pairing code
asterism rotate-token   invalidate the pairing code (managing PCs must pair again)
asterism start | stop   start the service / stop it (ends this PC's sessions)
asterism join <pc>      let the PC you work from (its Tailscale name) manage this one
asterism serve          run the service in the foreground (what the sign-in task or service runs)
asterism mcp            the orchestrator's tools for an agent: an agent runs it, not you (see The orchestrator)
asterism version        print the installed version
asterism help           list these commands
```

On a Mac, `asterism start` goes through launchd, so the LaunchAgent keeps managing the
service, and `asterism stop` ends it cleanly, so launchd does not start it again: it stays
stopped until `asterism start` or the next login.

On Linux, `asterism start` starts the systemd service when it is installed, and `asterism
stop` ends it cleanly, so systemd does not start it again; it stays stopped until `asterism
start` or the next boot. `systemctl --user start|stop|status asterism` work too. On a
server without a desktop, `asterism open` says to use the PC you work from instead.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Machine shows **Offline** | Is the remote PC on and signed in? `tailscale status` on both. Is the service running there (`asterism status`)? Does the firewall rule exist (`Get-NetFirewallRule -DisplayName 'Asterism*'`)? If the administrator prompt was declined during install, re-run `install.ps1 -Force` from the extracted release folder and approve it. That also removes *block* rules Windows adds when someone clicks Cancel on a firewall alert for "Node.js JavaScript Runtime"; those would otherwise override the allow rule |
| Machine shows **Access denied** | The token changed (`asterism rotate-token`, reinstall with removed data): pair again, or paste the new token in the machine's details. The error also explains a Tailscale identity refusal. See `tailscale.identityCheck` in SECURITY.md |
| `asterism join` or `asterism pair` says that remote access is turned off (`bindTailscale`) | The PC was installed with `-LocalOnly` (`--local-only` on a Mac or Linux), and installing again without it keeps that choice. Set `"bindTailscale": true` in `config.json`. On Windows, then run `install.ps1` again: it keeps that setting, restarts the service and creates the firewall rule that lets Tailscale addresses in (restarting the service alone leaves the firewall closed). On a Mac or Linux, restart the service (`asterism stop`, then `asterism start`) |
| "Port 7420 is used by another program" | Set `"port"` in `%LOCALAPPDATA%\Asterism\config.json` (or `install.ps1 -Port 7431`; on a Mac or Linux, `install.sh --port 7431`) |
| `asterism` says the port **answers as Asterism, but not as this account's**, the window says **Another Asterism is using this port**, or an agent's Asterism tool says it **is not this user's** | Another account on this computer runs its Asterism on that port (on Windows, switching users keeps that account's running), or an Asterism older than 0.9.0 still runs there. It was sent nothing that signs in. Sign that account out, or give this account a port of its own (`install.ps1 -Port 7430`; on a Mac or Linux, `install.sh --port 7430`). An older Asterism of this account itself, left running by an update, ends when the computer restarts |
| A file link says **Previews are not available right now** | Previews use the next port (7421) on this computer only, and another program has it. `daemon.log` says so; Asterism retries every 30 seconds. To move them, set `"previewPort"` in `config.json` and restart the service |
| On a Mac, a file says **macOS did not let Asterism read this folder** | Documents, Desktop and Downloads need your permission: on the Mac, allow `node` in System Settings → Privacy & Security → Files and Folders (or Full Disk Access), then click Try again |
| Agent shows **Not installed** | The CLI is not on the PATH a new terminal gets. Install it, then check with `where claude` in a *new* terminal. Asterism rereads the PATH without a restart |
| The window or a browser tab says **Sign in** | Open it from the Start menu entry or run `asterism open`. A browser that 0.8 or earlier signed in asks once after the update: the page no longer signs in with a cookie |
| The service does not start, or `asterism` says **config.json is not valid JSON** | A hand edit broke `%LOCALAPPDATA%\Asterism\config.json`; the message gives the position. Fix it, or delete the file to start over with a new identity and tokens (other PCs must pair again). The service never overwrites a file it cannot read |
| After a restart the sessions, or the other machines, are gone, and `sessions.json.bad-<time>` or `machines.json.bad-<time>` sits in the same folder | The service could not use that list when it started (cut short by a power failure, held by another program, a hand edit) and kept it under that name as it was; `daemon.log` says why. To bring it back: `asterism stop`, put the copy back in place of the new file (fix it first if it is not valid JSON), then `asterism start`. When only some entries could not be used, the others were kept and the copy holds them all |
| A Mac shows **Offline** | Is the Mac awake and logged in, with Tailscale running? `asterism status` on the Mac. `launchctl print gui/$(id -u)/io.github.dev-foundations.asterism` says whether the LaunchAgent runs; `~/Library/Application Support/Asterism/logs/` holds `daemon.log` and `service.log` |
| Adding a Mac fails with **whois failed** | Tailscale must be running on the Mac. Asterism uses the Tailscale app's own command-line tool (or `/usr/local/bin/tailscale`, `/opt/homebrew/bin/tailscale`) |
| On a Mac, an agent shows **Not installed** | Asterism reads the PATH from your login shell, as a new Terminal window does (`~/.zprofile`, `~/.zshrc`). Check `command -v claude` in a *new* Terminal window. If your shell's start-up files fail or take more than 10 seconds, `daemon.log` says so and Asterism uses the usual folders instead (`~/.local/bin`, Homebrew, `/usr/local/bin`) |
| On a Mac, every session fails with **posix_spawnp failed** | node-pty's helper lost its permissions. The service fixes them when it starts (`asterism stop`, then `asterism start`); reinstalling also does |
| A Linux server shows **Offline** | Is the server up, with Tailscale connected (`tailscale status`)? On the server, as the user Asterism was installed for: `asterism status` and `systemctl --user status asterism`; `journalctl --user -u asterism` and `~/.local/share/asterism/logs/daemon.log` say why it stopped. If it stops when you log out, lingering is off: `loginctl enable-linger "$USER"` (if that is refused, as root: `loginctl enable-linger <user>`). With `ufw` on: `sudo ufw allow in on tailscale0 to any port 7420 proto tcp` |
| On Linux, the service stays stopped and `journalctl --user -u asterism` ends with **Start request repeated too quickly** | It failed to start 5 times in a minute, so systemd stopped trying; the lines before, and `daemon.log`, say why (often a hand edit that broke `config.json`, or another program on the port). Fix that, then `asterism start`, which clears the failed state first. `systemctl --user start asterism` alone is refused for the rest of that minute: run `systemctl --user reset-failed asterism` before it |
| On Linux, `systemctl --user` says **Failed to connect to bus** | The shell came from `su` or `sudo -u`, which start no user session. Log in over SSH as that user instead. The `asterism` command finds the service by itself while the service runs |
| On Linux, an agent shows **Not installed** | Asterism reads the PATH from your login shell, as a new SSH login does (`~/.profile`, `~/.bashrc`). Check `command -v claude` in a *new* SSH session. If your shell's start-up files fail or take more than 10 seconds, `daemon.log` says so and Asterism uses the usual folders instead (`~/.local/bin`, `/usr/local/bin`) |
| On Windows, `asterism status` (or any other command) opens the Asterism window and prints nothing | Up to 0.8.1 the installer put the program folder on your PATH, and there Windows starts `Asterism.exe` before `asterism.cmd`. From 0.9.0 the command has a folder of its own on the PATH (`bin`): update, then open a new terminal. On an older install, type `asterism.cmd status` |
| On Windows, an agent says the `asterism` tools **failed to connect** | It was given `asterism` as the command. Not every agent finds `asterism.cmd` by that name, and in a session started before the update to 0.9.0 the name still starts the desktop window. Register `asterism.cmd` instead (*The orchestrator*, step 3) |
| An agent's Asterism tool answers **The orchestrator is turned off on this computer** | Add the `orchestrator` block to `config.json` on the PC you work from (*The orchestrator*, step 1). No restart is needed. If it is there, check that the file is valid JSON and that the level is `read` or `manage` |
| An agent's Asterism tool answers **Asterism is not running on this computer** | The agent runs on a computer, or under an account, whose Asterism service is stopped: `asterism start` there. The tools belong on the PC you work from |
| Logs | `%LOCALAPPDATA%\Asterism\logs\daemon.log` (on a Mac, `~/Library/Application Support/Asterism/logs/daemon.log`; on Linux, `~/.local/share/asterism/logs/daemon.log`, and crashes in `journalctl --user -u asterism`). Never contains terminal content or tokens |

## Adding other CLI agents

Add entries to `agents` in `config.json` (`%LOCALAPPDATA%\Asterism\` on Windows,
`~/Library/Application Support/Asterism/` on a Mac, `~/.local/share/asterism/` on Linux)
and restart the service (`asterism stop`, then `asterism start`):

```json
"agents": [
  { "id": "gemini", "name": "Gemini CLI", "vendor": "Google", "command": "gemini" },
  { "id": "claude", "name": "Claude Code (Opus)", "command": "claude", "args": ["--model", "opus"] }
]
```

An entry with a built-in id (`claude`, `codex`; `pwsh` and `cmd` on Windows, `shell` on a
Mac or Linux) replaces that profile.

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

A **first message** from the orchestrator (*The orchestrator*, above) is given only to
Claude Code and Codex, as the last argument of the launch: an entry whose command is
named `claude` or `codex` (in any folder, with or without `.cmd` or `.exe`), one that
replaces the built-in `claude` or `codex` id (a wrapper script, for example, which then
has to pass that argument on), or one with `"resume": "claude"` or `"codex"`. No other
entry is ever given one, and no shell. The orchestrator starts a
session with a profile's own arguments and cannot add any: an entry whose arguments turn
the agent's permission prompts off lets a first message act without asking (SECURITY.md).
