# Asterism

Manage many **genuine, interactive** Claude Code and Codex CLI sessions on your Windows
machines, the local one and remote ones reached through Tailscale, from one window.

Each agent runs in a real Windows pseudoconsole (ConPTY) on its own machine, exactly as
in Windows Terminal or the VS Code terminal: same TUI, colours, slash commands,
permission prompts, keyboard shortcuts, logins, subscriptions and settings. Asterism
only relays your keystrokes and the screen. It never calls an LLM API,
never runs `claude -p` / `codex exec`, never reads provider traffic or credentials and
never types for the agent.

## What it does

- **Machines**: this PC plus any Windows PC on your tailnet. Install Asterism on a PC and
  add it from **Add machine**, which lists your Tailscale devices running Asterism; Tailscale
  vouches for both ends, so there is no code to copy. A PC can be managed from several others. See online/offline status, latency, OS and which
  agents are installed.
- **Sessions**: create (agent, machine, project, working folder, name), rename, move to
  another project, group by machine or project, reconnect, stop, restart, archive
  (restore later) and delete. Claude Code, Codex CLI, PowerShell and Command Prompt work
  out of the box; any other CLI can be added in `config.json`.
- **Workspace**: tabs and split panes (side by side or stacked, resizable and
  maximisable), with most of the window left to the terminals. A sessions panel on the
  left and a details panel on the right (session details, what needs you, recent
  activity) can be resized or hidden. Also a dashboard with a preview, a machines table,
  a projects view and the archive. Light and dark themes; System by default.
- **Persistence**: sessions belong to the background service on their machine. Closing
  the window, losing Wi-Fi or a remote link drop never stops them. Reattaching shows the
  exact current screen and scrollback.
- **Status**: per session *working / idle / needs you / stopped*. "Needs you" comes
  from the agent's own terminal bell or desktop notification, and raises a toast, an OS
  notification and a taskbar flash. Per machine: online, offline, access denied or
  update needed.
- **Desktop app** (WebView2) that hands every shortcut to the terminal, including the
  Ctrl+W, Ctrl+T and Ctrl+N a browser tab would keep. The same UI also works in a
  browser.

## Install

Build a release once, then install it on every PC:

```powershell
npm ci
npm run package          # -> release\Asterism-0.5.1-win-x64.zip
```

On each Windows PC, unzip the release and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The PC you work from then shows everything under **Start → Asterism**. Install
it the same way on every other PC, then add them from **Machines → Add machine**. The full guide, including
remote PCs, updates, uninstalling and troubleshooting, is in
[docs/INSTALL.md](docs/INSTALL.md).

## Develop

Requires Node.js ≥ 22.18 (24 LTS recommended), PowerShell 7 for `npm run package`, and, for
the desktop app, the .NET 10 SDK.

```powershell
npm ci
npm run build            # daemon (tsc) + UI (Vite)
npm run dev              # daemon from source on 127.0.0.1:7420 (allows the Vite origin)
npm run dev:web          # UI with hot reload on http://localhost:5173
node src/daemon/main.ts url   # sign-in URL for the dev UI
npm test                 # unit + integration (real ConPTY) + UI smoke test
npm run typecheck
```

## Tests

`npm test` runs on Windows against real pseudoconsoles. Nothing is mocked. Run
`npm run build` first: the UI test drives the built UI in headless Edge and is skipped
when `dist/web` or Edge is missing.

| Suite | What it proves |
|---|---|
| `test/integration/interactive.test.ts` | Keystrokes and special keys reach the program; truecolour output and the alternate screen render; resizing reaches the program; bell, notifications and titles become status; exit codes; restart; a real PowerShell session; terminate ends the process; Stop and Remove at the same time; frames that are not messages are ignored; unknown agents and missing folders are refused |
| `test/integration/simultaneous.test.ts` | Two viewers of one session see the same screen and can both type; the active viewer sets the size; six sessions run in parallel without crosstalk; every event subscriber is informed |
| `test/integration/persistence.test.ts` | A program keeps running with no viewer and is reattached as the same process; PowerShell state survives a dropped connection; restored screen and scrollback are identical; the same through the hub; ephemeral sessions; session records survive a service restart |
| `test/integration/remote.test.ts` | A hub adds a machine by name, getting its token from the machine when Tailscale vouches for the hub (refused otherwise); a machine joins a hub in one request; a hub adds a second daemon by pairing code (token auth), drives its sessions, survives link drops, shows it offline and back online, removes it; token rotation locks out the old token, closes sockets opened with it and keeps this PC online; tokens or hosts that cannot form a request are refused; wrong tokens, non-tailnet callers, cross-site pages, DNS rebinding and off-site sign-in redirects are refused; malformed requests and WebSocket upgrades get 400; sign-in sets an HttpOnly SameSite cookie |
| `test/integration/archive.test.ts` | A working session is archived only when the caller confirms (409 otherwise), then its program stops; idle and stopped sessions are archived at once; restore brings a session back stopped with its screen; restarting an archived session restores it; the same through the hub; archived sessions, temporary ones included, survive a service restart |
| `test/integration/flow.test.ts` | A backed-up viewer never slows the program: it is skipped, then resynced with a snapshot that contains what it missed |
| `test/unit/core.test.ts` | Pairing codes, tailnet address ranges, the clean session environment, command resolution and quoting, terminal-report detection, token comparison, machine-host validation, a broken config.json is refused and never overwritten |
| `test/e2e/ui-smoke.test.ts` | Headless Edge signs in, creates a session from the UI and types into it, checks that keys typed in a dialog never reach the terminal, reloads, and finds the same session and screen; side panels, one resize per drag, the theme; Archive asks only for a working session and Undo puts it back in its pane, Delete always asks, archived sessions only on the Archive page (after Projects in the icon bar), which restores them and deletes all; grouping by project, a project's `+`, New session and Move to project with existing projects; New session with two machines |

## Layout

```
src/shared/protocol.ts   wire types shared by the daemon and the UI
src/daemon/              the per-machine service (host API, hub, ConPTY sessions)
src/web/                 React + xterm.js UI
desktop/                 WebView2 desktop window (.NET 10)
scripts/                 package.ps1, install.ps1, uninstall.ps1, build-desktop.ps1
test/                    unit, integration (real ConPTY) and UI tests
docs/                    INSTALL, ARCHITECTURE, SECURITY
```

## Limits of this MVP

- Windows only for now. The architecture is ready for Linux and macOS (node-pty already
  supports them), but those backends have not been built.
- Sessions end when the service on their machine stops, you sign out or the PC
  reboots. They are listed as stopped with a one-click restart; `claude --continue` or
  `codex resume` in *Extra arguments* brings the conversation back.
- A remote PC needs a signed-in user; a locked screen is fine.
- Tested on Windows 11 Pro (build 26200). Windows 10 1809+ and Server 2019+ have ConPTY
  but have not been tried.
- Pasting images into an agent reads the clipboard of the machine the agent runs on, as
  over SSH (not verified yet).
