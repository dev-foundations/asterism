# Asterism

Manage many **genuine, interactive** Claude Code and Codex CLI sessions on your Windows
PCs, Macs and Linux servers, the local one and remote ones reached through Tailscale, from
one window.

Each agent runs in a real pseudoterminal on its own machine (ConPTY on Windows, a Unix
PTY on macOS and Linux), exactly as in Windows Terminal, Terminal.app, an SSH session or
the VS Code terminal:
same TUI, colours, slash commands,
permission prompts, keyboard shortcuts, logins, subscriptions and settings. Asterism
only relays your keystrokes and the screen. It never calls an LLM API,
never runs `claude -p` / `codex exec`, never reads provider traffic or credentials and
never types for the agent. If you turn the orchestrator on (it is off by default), one of
your own agents can also read what the others show and tidy them up, through a fixed set
of tools.

## What it does

- **Machines**: this computer plus any Windows PC, Mac or Linux machine (a cloud server,
  for example) on your tailnet. Install Asterism
  on it and add it from **Add machine**, which lists your Tailscale devices running
  Asterism; Tailscale vouches for both ends, so there is no code to copy. A machine can be
  managed from several others. See online/offline status, latency, OS and which agents
  are installed.
- **Sessions**: create (agent, machine, project, working folder, name), rename, move to
  another project, group by machine or project, reconnect, stop, archive (restore later)
  and delete. **Resume** a stopped Claude Code or Codex session and it continues its own
  conversation, even when several share a folder; or start a **New conversation**. Claude Code and Codex CLI work out of the box, with
  PowerShell and Command Prompt on Windows and your login shell on a Mac or Linux; any other
  CLI can be added in `config.json`.
- **Workspace**: tabs and split panes (side by side or stacked, resizable and
  maximisable), with most of the window left to the terminals. A sessions panel on the
  left and a details panel on the right (session details, what needs you, recent
  activity) can be resized or hidden. Also a dashboard with a preview, a machines table,
  a projects view and the archive. Light and dark themes; System by default.
- **Files from your machines**: click a path or `file:///` link an agent prints, and the
  file opens in a pane beside its terminal, read from the machine the agent runs on:
  pages with their images, videos and scripts, images, video and audio (with seeking),
  PDFs and text. **Open in browser** shows the same page as if you were at that machine.
  Each preview runs on its own site, away from Asterism's sign-in.
- **Persistence**: sessions belong to the background service on their machine. Closing
  the window, losing Wi-Fi or a remote link drop never stops them. Reattaching shows the
  exact current screen and its scrollback (the last 3,000 lines, unless
  `terminal.snapshotScrollback` in `config.json` says otherwise).
- **Status**: per session *working / idle / needs you / stopped*. "Needs you" comes
  from the agent's own terminal bell or desktop notification, and raises a toast, an OS
  notification and a taskbar flash. Per machine: online, offline, access denied or
  update needed.
- **Orchestrator** (off until you turn it on): ask one of your agents how the others are
  doing, which ones need you and what they ask, or to be told when one finishes; with the
  `manage` level it also archives the finished ones, starts one session per task with its
  first message, renames them and resumes them after a reboot. It works through
  `asterism mcp`, a fixed list of tools for Claude Code, Codex or any MCP client. It
  never types into a running session or answers its prompts, never stops one that is
  working, and does not see the sessions and projects you hide from it. What a session
  shows goes to that agent's AI provider: see [docs/SECURITY.md](docs/SECURITY.md).
- **Desktop app** for Windows (WebView2) that hands every shortcut to the terminal,
  including the Ctrl+W, Ctrl+T and Ctrl+N a browser tab would keep. The same UI also works
  in a browser, which is how a Mac shows it. A Linux server is managed from the PC you
  work at.

## Install

Build the releases once, then install them on every machine:

```powershell
npm ci
npm run package          # -> release\Asterism-0.9.0-win-x64.zip
npm run package:mac      # -> release\Asterism-0.9.0-macos-arm64.tar.gz (builds on Windows too)
npm run package:linux    # -> release\Asterism-0.9.0-linux-x64.tar.gz and -linux-arm64 (needs Docker)
```

On each Windows PC, unzip the release and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

On each Mac (Apple Silicon, macOS 13.5 or later), in Terminal:

```bash
tar -xzf Asterism-0.9.0-macos-arm64.tar.gz
bash Asterism-0.9.0-macos-arm64/install.sh
```

On each Linux machine (x64 or ARM64, with systemd: Ubuntu 22.04 or later, Debian 12 or
later and the like), over SSH as the user that should run the agents:

```bash
tar -xzf Asterism-0.9.0-linux-x64.tar.gz
bash Asterism-0.9.0-linux-x64/install.sh
```

The PC you work from then shows everything under **Start → Asterism**. Install it the
same way on every other machine, then add them from **Machines → Add machine**. The full
guide, including remote PCs, Macs, Linux servers, updates, uninstalling and troubleshooting, is in
[docs/INSTALL.md](docs/INSTALL.md).

## Develop

Requires Node.js ≥ 22.18 (24 LTS recommended), PowerShell 7 for `npm run package`, and, for
the desktop app, the .NET 10 SDK.

```powershell
npm ci
npm run build            # daemon (tsc) + UI (Vite)
npm run dev              # daemon from source on 127.0.0.1:7420 (allows the Vite origin)
npm run dev:web          # UI with hot reload on http://localhost:5173
node src/daemon/main.ts url   # the service's own sign-in link; for the Vite page, open it on localhost:5173
npm test                 # unit + integration (real ConPTY or Unix PTY) + UI smoke test
npm run typecheck
```

## Tests

`npm test` runs on Windows, macOS and Linux against real pseudoterminals. Nothing is mocked.
Run `npm run build` first: the UI test drives the built UI in headless Edge and is skipped
when `dist/web` or Edge is missing (so it runs on Windows). The shell tests use PowerShell
on Windows and `/bin/sh` on macOS and Linux.

| Suite | What it proves |
|---|---|
| `test/integration/interactive.test.ts` | Keystrokes and special keys reach the program; truecolour output and the alternate screen render; resizing reaches the program; bell, notifications and titles become status; exit codes; restart; a real PowerShell (Windows) or POSIX shell (macOS, Linux) session; terminate ends the process; Stop and Remove at the same time; a restart that overlaps another restart or a delete launches nothing extra; frames that are not messages are ignored; unknown agents and missing folders are refused; a program that prints is working while someone types into it; a program that cannot be launched says so at a restart as at the start, and keeps its conversation; on Windows, an agent that npm installed (a batch file, here the one npm writes) is not started in a folder with a node program of its own, which would run in its place; on Windows, a program that ends gives its console back, and what it left running there ends with it |
| `test/integration/simultaneous.test.ts` | Two viewers of one session see the same screen and can both type; the active viewer sets the size; a viewer in the UI that stops reading is brought up to date by the host instead of being sent everything, and one that leaves meanwhile is detached at once; six sessions run in parallel without crosstalk; every event subscriber is informed |
| `test/integration/persistence.test.ts` | A program keeps running with no viewer and is reattached as the same process; shell state survives a dropped connection; restored screen and scrollback are identical; the same through the hub; ephemeral sessions; session records survive a service restart; `sessions.json` is written only when what it holds changes; a `sessions.json` or `machines.json` that cannot be used (cut short, of the wrong shape, held by another program) is kept aside and never written over, and an unusable entry is dropped alone |
| `test/integration/remote.test.ts` | A hub adds a machine by name, getting its token from the machine when Tailscale vouches for the hub (refused otherwise); a machine joins a hub in one request; a hub adds a second daemon by pairing code (token auth), drives its sessions, survives link drops, shows it offline and back online, removes it; token rotation locks out the old token, closes sockets opened with it and keeps this PC online, and a rotation that cannot be saved changes nothing; tokens or hosts that cannot form a request are refused; wrong tokens, non-tailnet callers, cross-site pages, DNS rebinding and off-site sign-in redirects are refused; the listener for other machines serves neither the UI nor the hub API and refuses whatever a web page sends; malformed requests and WebSocket upgrades get 400, on both listeners; sign-in hands the token to the page and sets no cookie, and the cookie of 0.8 and earlier signs nothing in, over HTTP or a WebSocket, while the token as a subprotocol does and is never echoed; `/healthz` proves the service holds the UI token, on this computer's listener only; a terminal of a machine that cannot be reached, or of a session that is gone, is closed with the reason; the terminals of a machine end when it stops answering, is reached another way or is removed; a caller on this computer itself is not let in by its Tailscale identity alone |
| `test/integration/machine-boundary.test.ts` | With a stand-in for a machine that is faulty or hostile: a description of itself that cannot be read keeps it out, sessions that cannot be read are left out alone and the log says so, an answer that is not a session is that machine's error; its name is one line; answers, refusals and events are read up to a length; a machine that answers "ask there instead" gets no other machine's token; a request that changes a session is given longer than a question |
| `test/integration/cli.test.ts` | The `asterism` command as a real process: `status` of a running service and of none; a command that cannot go on ends with one line and exit code 1, also after it asked the service twice; `url` with nothing on the port; against a program that says it is Asterism and cannot prove it is this account's (or proves it wrongly, or is another program), every command (`serve` and, but on Windows, `open` included) sends it nothing but the challenge and says what holds the port, and `url` still writes config.json |
| `test/integration/archive.test.ts` | A working session is archived only when the caller confirms (409 otherwise), then its program stops; idle and stopped sessions are archived at once; restore brings a session back stopped with its screen; restarting an archived session restores it; the same through the hub; archived sessions, temporary ones included, survive a service restart |
| `test/integration/resume.test.ts` | With a fake Claude Code and Codex that keep conversations as they do: each session continues its own conversation, even two in one folder; a session nobody typed in starts afresh with a new id, and one that got a message without a keystroke (Remote Control) is continued; `/clear` and a pick from the list are followed; a conversation that cannot be continued opens the agent's list, and is forgotten once the list has stayed up; an agent that cannot start at all keeps the conversation (also one nobody typed in) for the next Resume; New conversation drops the arguments that pick a conversation; a hub without a mode gets the old Restart and the hub passes the mode on; Codex's conversation is found after its first message and resumed with `resume <id>`; two Codex sessions in one folder get the list; conversations survive a service restart, older sessions get the list |
| `test/integration/flow.test.ts` | A backed-up viewer never slows the program: it is skipped, then resynced with a snapshot that contains what it missed |
| `test/integration/previews.test.ts` | A page gets its own site, framed only by the UI, and loads the files next to it; the link resolver keeps the longest candidate that is a file; byte ranges, revalidation and HEAD, as video needs; hidden files, links out of the folder, odd names and foreign hosts are refused; a viewer that leaves stops the transfer; a busy preview port does not stop the service; the address stays the same after a restart |
| `test/integration/orchestrator.test.ts` | The orchestrator is off until config.json says otherwise, and the level changes without a restart; `read` lists and reads and is refused every tool that changes a session; only the tools of the list exist, each with its own arguments; a screen is read as plain text between markers the program cannot have printed; a wait answers when the state arrives, when the time is up, or when the caller goes away, and says which sessions reached it; an `orchestrator.json` that cannot be used turns the orchestrator off and is left as it is; Resume launches a session again as its user made it, but never one the user gave arguments of its own (the user's own Resume does); hidden sessions and projects are neither listed, read nor changed; it starts agents only, on the machines listed, never a shell, at most twenty a minute, also when asked at the same moment; a first message reaches Claude Code and Codex as one argument exactly as written, is not sent again by Resume, and cannot be an option or a command; a session it has just started is not idle, and a wait for idle does not answer at once; a working session is neither stopped nor archived, and only an archived one is deleted; every call is in its own log with its arguments, never with what a screen showed; marks and the hidden list survive a restart, after which the sessions it ended say so and a resumed one continues its own conversation; a machine on an older version is read through its transcript; another machine is reached through the hub |
| `test/integration/mcp.test.ts` | `asterism mcp` as a real child process, driven over stdin and stdout: the handshake and the revision without one, the fixed tool list with its schemas and hints, a session started, read, waited for, archived and deleted through it; a refusal by the service is a failed tool call that says why; a cancelled wait stops the service waiting; lines that are not messages; it reads config.json at each call, never writes it and does not start the service; what answers on the port proves it is this user's Asterism before a call is sent to it; it ends when its input ends; on Windows, behind a batch file as the installed `asterism.cmd` is |
| `test/unit/core.test.ts` | Pairing codes, tailnet address ranges, the clean session environment, command resolution and quoting, which node programs in a folder a batch file would run (any extension of PATHEXT, .js included), on Windows every argument reaches the program behind a batch file as written and none runs as a command (with the real cmd.exe), terminal-report detection, token comparison, the proof a service gives that it holds the UI token (a vector worked out apart from the code), machine-host validation, a broken config.json is refused and never overwritten, one saved with a byte order mark is read; who Tailscale's answer lets in under each identity rule; what a machine may say about itself and its sessions; error answers of any shape; a log that cannot be rotated goes on logging; a save that fails leaves no file behind; on macOS and Linux, data and log folders are for their owner only |
| `test/unit/resume.test.ts` | Which commands get Claude Code's or Codex's resume rules, custom rules, where the arguments go, the arguments that already choose a conversation, UUIDv7 times, Claude Code's process records (never its `.key` files) and Codex's conversation files (id, folder and source only) |
| `test/unit/platforms.test.ts` | Where data lives per OS; on a Mac, the login shell's environment without the shell's own state or nested-session markers, a UTF-8 locale, the fallback PATH, the probe's output parsing, and a shell that hangs; built-in shells per OS; finding the Tailscale CLI on a Mac, also when Tailscale is installed after the service started; Mac paths in breadcrumbs and shortened paths; the macOS archive keeps permissions and long paths; on a Mac also node-pty's helper and staying awake while sessions run; on Linux, the service's runtime folder and session bus reach the sessions with a UTF-8 locale, the systemd unit's place, finding the user's service manager from a `su -` shell, `asterism start` clearing a tripped start limit, the distribution's name from `/etc/os-release`, finding the Tailscale CLI, a tagged Tailscale device, the PATH the login shell starts from, and variables that differ only in case; the Windows build number is read on Windows only; the Linux package's terminal library needs nothing newer than glibc 2.28 and GCC 8's C++ runtime, and a symbol list without a glibc version is refused |
| `test/unit/previews.test.ts` | File links in a terminal (links and paths that Claude Code and Codex break over lines, lines the terminal wrapped, what is not a file link), paths from links per OS, which folders a page may read, byte ranges, kinds of file, and preview labels: stable per machine and folder, kept across restarts, active only when opened |
| `test/unit/orchestrator.test.ts` | What a first message may be, and which programs take one; how a screen and a list of sessions are cut to size; the tool list, its levels and what clients keep of its descriptions; a tool's arguments; the orchestrator's block in config.json (read at every call, kept when the service saves, off when broken, never written over while half-edited); the names the UI and the orchestrator share for a session's state, project and hiding, and the one state they name differently (launched, nothing printed yet) |
| `test/e2e/resume.test.ts` | A stopped agent session shows Resume and New conversation (its pane and its menu), a stopped shell Restart; Resume continues the conversation |
| `test/e2e/previews.test.ts` | A clicked path opens beside the terminal; the page works but never gets the sign-in |
| `test/e2e/signin.test.ts` | Another program on this computer that the browser opens is sent nothing of the sign-in; the cookie older versions signed in with is deleted and no longer signs in; the sign-in link shows a page of this site only, and its token leaves the address |
| `test/e2e/orchestrator.test.ts` | Settings shows the orchestrator's level, also when config.json changes under an open window, and why it is off when `orchestrator.json` cannot be used; a session or a project is hidden and shown again from the UI, and is then out of the orchestrator's sight; a session it points to is offered in a notice while the keyboard stays where it was; what it started, stopped and archived is marked and said in the feed |
| `test/e2e/ui-smoke.test.ts` | Headless Edge signs in, creates a session from the UI and types into it, checks that keys typed in a dialog never reach the terminal, reloads, and finds the same session and screen; side panels, one resize per drag, the theme; Archive asks only for a working session and Undo puts it back in its pane, Delete always asks, archived sessions only on the Archive page (after Projects in the icon bar), which restores them and deletes all; grouping by project, a project's `+`, New session and Move to project with existing projects; New session with two machines, switching to an agent the other machine has; a session behind a maximized pane comes into view when opened, and Maximize keeps the keyboard; a session started here stays in its pane when news of another machine comes before its own; New session opens whatever the browser kept as recent folders |

## Layout

```
src/shared/protocol.ts   wire types shared by the daemon and the UI
src/daemon/              the per-machine service (host API, hub, ConPTY / Unix PTY sessions,
                         the orchestrator and `asterism mcp`)
src/web/                 React + xterm.js UI
desktop/                 WebView2 desktop window (.NET 10, Windows)
scripts/                 package.ps1, install.ps1, uninstall.ps1, build-desktop.ps1 (Windows);
                         package-macos.ts, targz.ts, install.sh, uninstall.sh (macOS);
                         package-linux.ts, symbolVersions.ts, install-linux.sh,
                         uninstall-linux.sh (Linux)
test/                    unit, integration (real pseudoterminals) and UI tests; helpers.ts and
                         standInHost.ts (a machine that misbehaves on purpose) serve them
docs/                    INSTALL, ARCHITECTURE, SECURITY
```

## Limits of this MVP

- Windows (x64), macOS on Apple Silicon and Linux (x64 and ARM64, glibc 2.28 or later,
  systemd). Not yet: Intel Macs, musl-based Linux (Alpine). No desktop window on a Mac or
  Linux: the UI opens in the browser, and a Linux server is managed from another machine.
- Sessions end when the service on their machine stops, you sign out or the machine
  reboots (an update stops it too). They are listed as stopped, and **Resume** continues
  each agent's own conversation; when Asterism cannot tell which one it was (two Codex
  sessions in one folder at the same time, sessions from before 0.7.0), the agent's list
  opens instead.
- A remote Windows PC or Mac needs a signed-in user (a locked screen is fine); a Linux
  server needs nobody logged in.
- Tested on Windows 11 Pro (build 26200), macOS 26.7 (Apple Silicon) and Ubuntu 24.04 with
  systemd (x64, under WSL). The Linux release was also installed and run without systemd in
  containers: Ubuntu 22.04 and 26.04, Debian 12 and 13, Fedora 45 and AlmaLinux 8 (x64),
  and Ubuntu 24.04 and Debian 12 on ARM64 under emulation. Not yet on a real Linux server.
  Windows 10 1809+, Server 2019+ and macOS 13.5 to 15 should work but have not been tried.
- Pasting images into an agent reads the clipboard of the machine the agent runs on, as
  over SSH (not verified yet).
- Previews show files, not running web servers: a page an agent serves with `npm run dev`
  on another machine is not reachable from here yet. Markdown shows as plain text.
- The orchestrator sees what a session shows on its screen, not the agent's own history of
  the conversation, and Asterism has no "finished" state: the orchestrating agent judges
  that from the screen and can be wrong. It cannot type into a running session, and it
  is reached only from the PC you work from. Tried with Claude Code on Windows; not yet
  with a Codex session, nor with the real agents on a Mac or Linux.
