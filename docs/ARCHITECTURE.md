# Architecture

## In one picture

```
 PC you work from                                            Remote PC (Tailscale)
┌────────────────────────────────────────────────┐          ┌──────────────────────────────────┐
│ Desktop window (WebView2) or browser           │          │ asterism service (same program)   │
│   React UI + xterm.js (WebGL)                  │          │                                   │
│        │ HTTP + WebSocket, 127.0.0.1 only      │          │  host API  /host/v1               │
│        ▼                                       │  WS/HTTP │   ├─ sessions ──► ConPTY ──► claude│
│ asterism service                               │ over the │   │              ConPTY ──► codex │
│   hub API /api ── machine registry, links ─────┼──tailnet─┼──►│   headless xterm per session  │
│   host API /host/v1 (local machine)            │ (token)  │   └─ folder browser, agent info   │
│     └─ sessions ──► ConPTY ──► claude / codex  │          │  listens on its Tailscale IP only │
└────────────────────────────────────────────────┘          └──────────────────────────────────┘
```

Every PC runs the same **service** (`asterism serve`, Node.js + TypeScript). It plays two roles:

- **Host** (every PC): owns the sessions on that PC. Each session is a CLI started inside
  a Windows pseudoconsole through `node-pty`, the terminal layer of VS Code. A headless
  xterm.js instance mirrors every session's screen in memory.
- **Hub** (the PC you sit at): keeps the list of machines, holds a live WebSocket link to
  every host (its own included, over 127.0.0.1), aggregates their state, and serves the UI.
  Terminal sockets from the UI are piped to the right host.

The UI is a React app with one xterm.js instance per open session. The desktop app is a
thin WebView2 window around the same UI. It exists to hand keyboard shortcuts to the
terminal, start the service, sign in, flash the taskbar, and match its title bar to the
UI's theme.

## Why this shape

| Decision | Reason | Rejected |
|---|---|---|
| ConPTY through node-pty 1.1 (prebuilt binaries) | The same stack as VS Code's terminal, which both CLIs support; true console semantics (Ctrl+C, raw mode, resize, alternate screen); cross-platform for later | Raw pipes (not a TTY: CLIs fall back to non-interactive mode); winpty (legacy); writing ConPTY P/Invoke in .NET (no headless terminal emulator for reconnects) |
| Windows' built-in ConPTY, not the bundled `conpty.dll` | The bundled one waits for the terminal to answer a device-attributes query at start-up, so a session started with no viewer attached would hang. The built-in one answers queries itself and passes bell, notification (OSC 9/777) and title sequences through | — |
| Server-side headless xterm + serialize addon | Reattaching (new window, other PC, after a network drop) gets the *exact* screen, scrollback and modes, including full-screen TUIs, instead of a raw byte replay that can start mid-sequence. VS Code uses the same approach for persistent terminals | Raw ring-buffer replay; repaint by resizing |
| One service per PC, hub inside the local service | One program to install everywhere. The local machine goes through exactly the same host API path as remote ones, so the remote path is exercised all the time | A separate hub process; the browser talking to every host directly (CORS, tokens in the browser) |
| The service runs as the signed-in user, started at sign-in | The CLIs keep your PATH, config, logins and credential stores, and Windows security applies as usual | A Windows service as SYSTEM (wrong user profile, needs CreateProcessAsUser and stored credentials) |
| A fresh-terminal environment per session | Each session gets the persisted Machine and User variables from the registry plus the per-logon system values, as a newly opened Windows Terminal tab would. This drops anything the service happened to inherit (for example `CLAUDECODE=1` or `GIT_EDITOR=true` when it was started from inside Claude Code), and picks up CLIs installed after the service started | Inheriting the service's environment |
| Plain HTTP + WebSocket over Tailscale | WireGuard already encrypts and authenticates the network path; the service adds a per-machine bearer token and an optional Tailscale identity check (see SECURITY.md) | TLS with self-signed certificates; Tailscale Serve |

## Session lifecycle

```
create ──► starting ──► running ──(program exits / Stop)──► exited ──(Restart)──► running
                           │                                  │  ▲
                           │                         Archive  │  │ Restore (stays exited)
                           │                                  ▼  │
                           │                              archived ──(Restart)──► running
                           │                                  │
                           └── viewers attach / detach ───────┴── Delete ──► gone
```

- **Viewers.** Any number of viewers (WebSockets) can attach. On attach the service takes
  a snapshot of the headless terminal *at the current stream position*: `term.write('',
  cb)` guarantees everything earlier has been parsed. It sends `attached` (size and info),
  the snapshot, and then live output. Output that arrives while the snapshot is being made
  is queued for that viewer, so nothing is lost or duplicated.
- **Size.** One pseudoconsole has one size. The viewer the person is using (most recent
  attach, focus or keystroke) sets it, like tmux's "latest" policy. Other viewers follow,
  and the UI offers "fit to this view".
- **Slow viewers** never slow the program down. A viewer more than 4 MB behind stops
  getting live output and receives a fresh snapshot once it has caught up. If the headless
  terminal itself falls 8 MB behind, the pseudoconsole is paused, which is ordinary flow
  control.
- **Status.** `busy` means output that is not just the echo of a keystroke in the last
  2.5 s. `attention` means a BEL, OSC 9 or OSC 777 notification since the last keystroke.
  The title comes from OSC 0/2. These are standard terminal signals; the service never
  scrapes the screen.
- **Stop** closes the pseudoconsole, like closing a terminal window: every program
  attached to the console gets CTRL_CLOSE. If the program is still there after 5 s, the
  process tree is killed.
- **Archive** marks the record archived (`archivedAt`, kept in `sessions.json`, temporary
  sessions included) and stops the program as Stop does, also from *running*. The host
  refuses to archive a session that is working right now (starting, or output in the
  last 2.5 s) unless the request says `force`, so the UI asks first even if what it
  showed was out of date. Archived sessions stay in the host's list; the UI shows them
  only on its Archive page, never in the other lists or in a pane. **Restore** clears the mark (the session stays exited);
  Restart also clears it, so a hub before 0.5 can bring one back. **Delete** removes the
  record for good.
- **Persistence boundary.** Sessions live as long as the service process on their
  machine. Closing the UI, network loss, sleep on the viewing PC or a hub restart
  elsewhere do not affect them. If the service stops, you sign out or the PC reboots,
  Windows closes the consoles. The session records stay (`sessions.json`) and reappear as
  stopped with Restart. Scrollback is kept in memory only.

## Protocol

Shared types live in [`src/shared/protocol.ts`](../src/shared/protocol.ts).

- Host API (`/host/v1`, bearer `hostToken`): `GET info`, `GET|POST sessions`,
  `GET|PATCH|DELETE sessions/:id`, `POST sessions/:id/restart|terminate`,
  `POST sessions/:id/archive` (`{force}`; 409 `session-working` without it) and
  `POST sessions/:id/restore`, `GET sessions/:id/transcript`, `GET fs?path=`.
  WebSockets: `events` (hello + session changes) and `sessions/:id/attach?cols&rows`.
  `info.features` lists what a host can do beyond protocol 1 (`archive` from 0.5.0), so
  a hub can manage machines on older versions without a protocol bump.
- Attach socket: JSON text frames for control (`attached`, `reset`, `resize`, `session`,
  `exit` from the server; `input`, `resize`, `focus` from the client) and binary frames
  for terminal bytes. After `attached` or `reset` the client resets its terminal to the
  given size and writes every following binary frame in order.
- Hub API (`/api`, UI cookie): machines CRUD and reconnect; every session call proxied to
  `/api/machines/:mid/...`; `events` socket (full state, then per-machine updates);
  workspace layout (tabs and splits) stored by the service, so it survives reloads and is
  shared between the desktop app and the browser.

## Extending

- **Another CLI agent**: add a profile to `agents` in `config.json` (id, name, command,
  args, env). Nothing in the core is specific to Claude Code or Codex, apart from the
  icons.
- **Linux / macOS**: node-pty already provides Unix pseudoterminals. What remains is
  per-platform code in three places: environment composition (`env.ts`: login-shell
  environment instead of the registry), the autostart unit (systemd user service /
  launchd agent instead of the scheduled task), and the firewall step. `isTailnetAddress`,
  the protocol and the UI are platform-neutral.
- **Sessions that survive a service restart**: move `SessionManager` into a separate
  long-lived process (the "pty host" pattern) behind the same interface.
