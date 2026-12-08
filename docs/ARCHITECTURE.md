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

- **Host** (every PC, Mac or Linux machine): owns the sessions on that machine. Each
  session is a CLI started inside a pseudoterminal through `node-pty`, the terminal layer
  of VS Code (Windows' ConPTY, or a Unix PTY on macOS and Linux). A headless xterm.js
  instance mirrors every session's screen in memory.
- **Hub** (the PC you sit at): keeps the list of machines, holds a live WebSocket link to
  every host (its own included, over 127.0.0.1), aggregates their state, and serves the UI.
  Terminal sockets from the UI are piped to the right host.

The UI is a React app with one xterm.js instance per open session. The desktop app is a
thin WebView2 window around the same UI (Windows only; a Mac or a Linux desktop opens the
UI in the browser). It exists to hand keyboard shortcuts to the terminal, start the
service, sign in, flash the taskbar, and match its title bar to the UI's theme.

## Why this shape

| Decision | Reason | Rejected |
|---|---|---|
| ConPTY through node-pty 1.1 (prebuilt binaries) | The same stack as VS Code's terminal, which both CLIs support; true console semantics (Ctrl+C, raw mode, resize, alternate screen); cross-platform for later | Raw pipes (not a TTY: CLIs fall back to non-interactive mode); winpty (legacy); writing ConPTY P/Invoke in .NET (no headless terminal emulator for reconnects) |
| Windows' built-in ConPTY, not the bundled `conpty.dll` | The bundled one waits for the terminal to answer a device-attributes query at start-up, so a session started with no viewer attached would hang. The built-in one answers queries itself and passes bell, notification (OSC 9/777) and title sequences through | — |
| Server-side headless xterm + serialize addon | Reattaching (new window, other PC, after a network drop) gets the *exact* screen, scrollback and modes, including full-screen TUIs, instead of a raw byte replay that can start mid-sequence. VS Code uses the same approach for persistent terminals | Raw ring-buffer replay; repaint by resizing |
| One service per PC, hub inside the local service | One program to install everywhere. The local machine goes through exactly the same host API path as remote ones, so the remote path is exercised all the time | A separate hub process; the browser talking to every host directly (CORS, tokens in the browser) |
| The service runs as the signed-in user, started at sign-in | The CLIs keep your PATH, config, logins and credential stores, and Windows security applies as usual. On macOS a LaunchAgent in your login session: the login keychain (Claude Code's sign-in) and your privacy settings apply | A Windows service as SYSTEM (wrong user profile, needs CreateProcessAsUser and stored credentials); a macOS LaunchDaemon (no keychain, no login session) |
| A fresh-terminal environment per session | Each session gets the persisted Machine and User variables from the registry plus the per-logon system values, as a newly opened Windows Terminal tab would. On macOS it gets what the user's login shell exports, as a new Terminal window would: `$SHELL -l -i` is run from a clean environment and prints `env -0` between markers (cached for a minute; launchd alone gives only `/usr/bin:/bin:/usr/sbin:/sbin`). This drops anything the service happened to inherit (for example `CLAUDECODE=1` or `GIT_EDITOR=true` when it was started from inside Claude Code), and picks up CLIs installed after the service started | Inheriting the service's environment |
| Plain HTTP + WebSocket over Tailscale | WireGuard already encrypts and authenticates the network path; the service adds a per-machine bearer token and an optional Tailscale identity check (see SECURITY.md) | TLS with self-signed certificates; Tailscale Serve |
| The orchestrator is a fixed list of tools behind a stdio bridge (`asterism mcp`), written by hand | The `uiToken` the bridge signs in with opens the whole hub API, so the bridge and the service each know the twelve tools and nothing else. Stdio needs no new listener and puts no token in an agent's settings. The protocol part is a few hundred lines, so there is no new dependency | A tool that passes requests on to the hub API; an MCP endpoint over HTTP in the service; an MCP SDK |

## Session lifecycle

```
create ──► starting ──► running ──(program exits / Stop)──► exited ──(Resume / New conversation / Restart)──► running
                           │                                  │  ▲
                           │                         Archive  │  │ Restore (stays exited)
                           │                                  ▼  │
                           │                              archived ──(Resume / Restart)──► running
                           │                                  │
                           └── viewers attach / detach ───────┴── Delete ──► gone
```

An agent session (Claude Code, Codex) is launched again with **Resume** (its own
conversation) or **New conversation**; a shell with **Restart**. See *Resuming
conversations* below.

- **When the program ends.** Its console ends with it, whether it ended by itself or was
  stopped: on Windows the service gives the pseudoconsole back (`releaseConsole` in
  `session.ts`; node-pty does that only in `kill()`, and a program that ended by itself
  used to leave a `conhost.exe` and a thread in the service until the service stopped).
  What the program left running on that console ends too, as when a terminal window is
  closed. On macOS and Linux the service does no more than a terminal window that closes
  (at **Stop** the program gets SIGHUP), and what a shell put in the background follows
  that shell's own rules. Measured on Linux: bash passes the hangup on to its jobs at
  **Stop** and leaves them running at its `exit`; `sh` (dash) leaves them running at both;
  what was started with `nohup` or `setsid` lives on after either. zsh, the Mac's shell,
  was not measured; its `HUP` option, on by default, is documented to hang up running jobs
  when it exits. A relaunch gets a new console.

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
  2.5 s: what comes within 0.35 s of a key does not make a quiet session busy, and a busy
  one stays busy for as long as it prints, also while someone types into it. `attention`
  means a BEL, OSC 9 or OSC 777 notification since the last keystroke.
  The title comes from OSC 0/2. These are standard terminal signals; the service never
  scrapes the screen. (The orchestrator's `read_screen` hands a screen's text to the agent
  that asked for it; no status comes from that text.)
- **Stop** closes the pseudoconsole, like closing a terminal window: on Windows every
  program attached to the console gets CTRL_CLOSE, on macOS and Linux the program gets
  SIGHUP. If it is still there after 5 s, the process tree (its process group on macOS and
  Linux) is killed.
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
  elsewhere do not affect them. If the service stops (an update, signing out of a Windows
  PC or a Mac, a reboot), the programs end with it: Windows closes their consoles, and on
  macOS and Linux their pseudoterminals close. The session records stay (`sessions.json`)
  and reappear as stopped, with Resume for agents (their conversations are remembered) and
  Restart for shells. Scrollback is kept in memory only. A `sessions.json` or
  `machines.json` the service cannot use when it starts is never written over: it is kept as
  `<name>.bad-<time>` and the service starts without it; an entry it cannot use is dropped
  alone, after the same copy.

## Protocol

Shared types live in [`src/shared/protocol.ts`](../src/shared/protocol.ts).

- Host API (`/host/v1`, bearer `hostToken`): `GET info`, `GET|POST sessions`,
  `GET|PATCH|DELETE sessions/:id`, `POST sessions/:id/restart` (`{mode: 'resume' | 'new'}`;
  no mode launches the saved command as before 0.7.0), `POST sessions/:id/terminate`,
  `POST sessions/:id/archive` (`{force}`; 409 `session-working` without it) and
  `POST sessions/:id/restore`, `GET sessions/:id/transcript`,
  `GET sessions/:id/screen?lines=N` (the last lines it shows, as text), `GET fs?path=`,
  `POST files/resolve` (`{candidates}`: the longest that is a file) and
  `GET|HEAD files?root&path[&only]` (one file of a folder, read-only, with byte ranges).
  `POST sessions` also takes `prompt`, an agent's first message.
  WebSockets: `events` (hello + session changes) and `sessions/:id/attach?cols&rows`.
  `info.features` lists what a host can do beyond protocol 1 (`archive` from 0.5.0,
  `files` and `resume` from 0.7.0, `screen` and `prompt` from 0.9.0), so
  a hub can manage machines on older versions without a protocol bump.
- Attach socket: JSON text frames for control (`attached`, `reset`, `resize`, `session`,
  `exit` from the server; `input`, `resize`, `focus` from the client) and binary frames
  for terminal bytes. After `attached` or `reset` the client resets its terminal to the
  given size and writes every following binary frame in order.
- Hub API (`/api`, UI token: the page sends it in the `Authorization` header, and for a socket
  as a second subprotocol, `UI_SOCKET_PROTOCOL`; no cookie, which a browser would send to every
  port of 127.0.0.1; see `src/web/lib/signin.ts`): machines CRUD and reconnect; the session calls the UI makes (create,
  change, restart, terminate, archive, restore, delete, transcript, the terminal itself)
  and `fs`, passed on to the machine under `/api/machines/:mid/...`; `events` socket (full state, then per-machine updates);
  workspace layout (tabs and splits) stored by the service, so it survives reloads and is
  shared between the desktop app and the browser. `POST /api/machines/:mid/previews`
  (`{candidates}`) resolves a file on that machine and returns its preview address.
  `POST /api/orchestrator/tools/:name` (`{arguments, client}`, answered with `{text}`) is
  the one route `asterism mcp` calls, and `PUT /api/orchestrator/hidden` is the UI's, for
  what the orchestrator must not see. The `events` socket also sends `orchestrator` (the
  level, what is hidden, the marks) and `show-session`.

## Resuming conversations

Claude Code and Codex keep their conversations themselves, several per folder. The host
remembers which one belongs to each session (`conversation` in `sessions.json`, on that
machine only; hubs see just `resume: exact | list | fresh`), so Resume continues that one and
never "the latest in this folder" (`claude -c`, `codex resume --last`). Each agent has a
recipe ([`src/daemon/conversations.ts`](../src/daemon/conversations.ts)); custom agents can
name one or bring their own (`resume` in `config.json`).

| | Claude Code | Codex |
|---|---|---|
| New conversation | `--session-id <new uuid>` (documented): the host chooses the id | Its own id (a UUIDv7, made when the program starts) |
| Learning the id | Its process record `~/.claude/sessions/<pid>.json` (`sessionId`), read every 3 s while it runs, so `/clear`, `/resume` and a pick from its list are followed. Through an npm `.cmd` shim the pid differs: the record with the host's id, or the only new one in the folder | The conversation file Codex writes at the first message, `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`: its first line gives the folder and `source: cli`, its id the start time. It must have begun when this session's program started or at an Enter in it, and no other Codex session in the folder may match it too |
| Resume | `--resume <id>` after the other arguments | `resume <id>` before them (a subcommand) |
| Not known | `--resume` alone: its list for the folder | `resume` alone: its list for the folder |

- **A known id is always tried**, even if nothing was typed in the session: Claude Code's
  Remote Control can add messages from claude.ai or a phone.
- **Nothing to continue.** If that resume ends by itself within 15 s with an error and no
  Enter was pressed in the session (nor a first message given in its arguments), the
  conversation never had a message (`claude --resume <id>` says "No conversation found"):
  the agent starts again with a new id, quietly. A Codex session before its first message
  has no id yet and simply starts again.
- **Gone.** Otherwise, the conversation was deleted or moved: the host opens the agent's
  list and sets `resumeFailedAt` so the UI can say why (on Windows the new console clears
  the screen).
- **Or the agent cannot start at all.** A mistake in its settings or a broken update also
  ends a resume at once, so the id is forgotten only once the launch that follows (the
  list, or the new conversation) has stayed up: it is still running 15 s later, or ended
  any other way. If it ends at once too, the agent was at fault, not the conversation: the
  id stays (a new conversation started in place of one believed empty gives it back), and
  the next Resume tries it again. Until then the saved `sessions.json` keeps the id.
- **Arguments.** The session's own arguments are kept, except the ones that already
  choose a conversation (`--continue`, `--resume`, `--session-id`, `--fork-session`; a
  Codex `resume` or `fork` subcommand), which Resume and New conversation replace. Created
  with such arguments, a session runs them as typed and its conversation is learnt as above.
- **When the service stops**, the host reads the records one last time before closing the
  consoles: Claude Code deletes its record when it exits.

## File previews

1. The terminal underlines paths and `file:///` links (also OSC 8 hyperlinks). Agents
   break a long path over lines themselves and indent the rest, and the terminal may
   wrap a line too, so the link provider joins both into candidates.
2. A click sends the candidates to the hub, which asks the session's machine
   (`files/resolve`) which one is a file, and gets its canonical folder.
3. The hub derives the folder's label (HMAC of machine + folder) and returns
   `http://p<label>.localhost:<previewPort>/<name>`. The pane frames that address next
   to the session's terminal, which keeps the keyboard.
4. The hub's preview listener (loopback only) maps the label back to the machine and
   folder and streams each file from the machine's `GET files`: byte ranges pass
   through for video, only the answer's headers are timed, and a viewer that leaves
   stops the read on the machine.

Each preview is its own site, so the browser keeps the UI's storage, and with it the UI's
sign-in, away from it (see SECURITY.md). Images, video, PDFs and text are shown in the same frame, by the
browser itself; the UI's own page loads nothing from a machine.

## The orchestrator

One of your agents can ask about the other sessions, and manage them if you allow it
(what it may and may not do is in SECURITY.md). Three pieces:

```
 agent (Claude Code, Codex…)            asterism service on the PC you work from
   │ MCP on stdin / stdout             ┌───────────────────────────────────────────┐
   ▼                                   │                                           │
 asterism mcp ── POST /api/orchestrator/tools/<name> ──► Orchestrator ── links ────┼──► machines
 mcp.ts: decides nothing               │ 127.0.0.1, uiToken     orchestrator.ts:   │   (host API)
                                       │                        every rule         │
                                       └───────────────────────────────────────────┘
```

- **`asterism mcp`** ([`src/daemon/mcp.ts`](../src/daemon/mcp.ts)) is an MCP server on
  stdin and stdout, written by hand: JSON-RPC, one message a line. It lists the tools of
  [`orchestratorTools.ts`](../src/daemon/orchestratorTools.ts) and passes each call to the
  local service, reading the port and the `uiToken` from `config.json` at every call. It
  writes nothing, starts nothing and keeps no connection open. It speaks the revisions
  with a handshake (`initialize`, 2024-11-05 to 2025-11-25) and the one without
  (2026-07-28: every request names its version, and `server/discover` describes the
  server). A call the client cancels, or a client that goes away, ends the request to the
  service.
- **The route.** `POST /api/orchestrator/tools/:name` hands the call to the
  `Orchestrator` ([`orchestrator.ts`](../src/daemon/orchestrator.ts)). It reads the level
  from `config.json` at that moment, checks the arguments against the tool's schema and
  the tool's own rules, and then uses the hub's links to the machines, as the UI's
  requests do. The answer is text for the agent: JSON for a list, a framed block for a
  screen, a sentence for a change. A refusal is an HTTP error whose message says what the
  user can do about it; the bridge passes it on as a failed tool call.
- **States.** `needs_you`, `working`, `idle`, `starting`, `stopped`, `unreachable`, from
  the function the UI's status pills use (`sessionTone` in `protocol.ts`), with one
  difference (`stateOf` in `orchestrator.ts`): a program that was launched and has printed
  nothing since is `starting`, where the UI shows a moment of Idle above an empty screen.
  An agent would read `idle` as "nothing to do", and `wait_for_sessions` would take a
  session it has just started for one that is done. On Windows this covers only the
  first moment: the pseudoterminal sends requests of its own when it opens (`ESC[?9001h`
  and `ESC[?1004h`, 0.1 s after the launch on Windows 11), the machine counts them as
  output, and so a session there is `working` for its first 2.5 s and `idle` after that,
  even above a screen that is still empty. The rule about ending a program is the
  machine's own (`isWorking`) and does not change: a session that is `starting` in this
  sense can be stopped or archived. There is no "finished": the tools say so, and the
  agent reads the screen to judge.
- **Reading a screen.** `GET sessions/:id/screen?lines=N` (feature `screen`): the host
  waits until the headless terminal has parsed what it received (`term.write('', cb)`),
  then gives the last lines as plain text: scrollback and screen, or only the full-screen
  view while the program draws on the alternate screen (Claude Code and Codex do, and
  nothing lies above that view). At most 400 lines and 20,000 characters, cut from the
  top. A host without the feature gives its whole transcript, and the hub cuts it the same
  way.
- **Lists** stay small enough to remain in the agent's conversation: at most 100 sessions
  and about 36,000 characters an answer, with a line that says how many were left out.
- **Waiting.** `wait_for_sessions` keeps its request open and looks again whenever a
  machine reports a change (the hub's `machine` event) or is removed; nothing polls. It
  answers at once when a session is already in a wanted state (`met: true`, with
  `reached`), and with `met: false` when its time is up (45 s unless asked otherwise,
  300 s at most: clients end a tool call after a time of their own) or when one of its
  sessions is deleted or hidden meanwhile (`no_longer_there`).
- **A first message.** `POST sessions` takes `prompt` (feature `prompt`). The host checks
  it (`promptProblem`) and gives it to that launch only, as the last argument, after the
  ones that choose the conversation (`claude --session-id <id> "<message>"`); the
  session's saved arguments never hold it, so Resume cannot repeat it. A batch file (an npm
  `claude.cmd`) is started through `cmd.exe`, which reads the command line before the
  program does: `quoteBatchArg` doubles quotes and takes the meaning out of `%`, `cmd.exe`
  runs with `/v:OFF`, and a line break is refused, so the message arrives as written and
  nothing in it runs. The arguments typed in **New session** go the same way. `cmd.exe`
  also looks in the session's folder first for the `node` that npm's batch file runs, so
  `Session.start` launches no batch file in a folder that holds `node` with any extension
  of `PATHEXT` (`batchLaunchProblem`): every launch, Resume and Restart too. `.js` counts as
  well: npm's batch file takes it out of `PATHEXT`, and its `endLocal` puts it back before
  `cmd.exe` looks for `node`.
- **Changes are known at once.** After a call that changes a session, the hub puts the
  machine's answer into its own state (`MachineLink.remember`) without waiting for the
  machine's event, so the next `list_sessions` already shows it.
- **Marks and what is hidden** live in `orchestrator.json` on the hub, by
  `<machine id>/<session id>`. A mark follows what happens next: the one for archiving
  goes when the session is restored, the one for stopping when it runs again, and
  everything about a session goes with the session. What a machine sent just before a
  change can arrive after the answer that reported it, so a mark younger than 3 s is
  judged a moment later. A removed machine's marks go with it; what was hidden there is
  kept, for the day the machine is added again. Only a missing file means "nothing
  hidden": one that cannot be read, or does not hold its two lists, turns the
  orchestrator off (`problem` in the view), is never written over, and is read again at
  every call until it can be used.
- **For the UI.** `state.orchestrator` and the `orchestrator` event carry the level,
  `createOn`, what is hidden, the marks and that `problem`; `show-session` asks the open
  windows to offer a session. `config.json` is watched (every 2 s), so a level edited by hand shows in an
  open window.
- **The log** is a second logger, on `logs/orchestrator.log`. A call's arguments go
  there, and of what it learned only counts and ids: never text from a session.

## On macOS

The protocol, the hub and the UI are the same on every platform; a Windows hub manages a
Mac like any PC. What differs on a Mac (`env.ts`, `agents.ts`, `macos.ts`, `install.sh`):

- **Start and stop**: a LaunchAgent with `KeepAlive` only after a failure (so
  `asterism stop`, which exits cleanly, is not undone) and `ProcessType Interactive`
  (normal priority for the service and the agents it starts; without it launchd
  throttles the job). `asterism start` goes through launchd; `asterism stop` asks the
  service itself to exit.
- **Environment**: the login shell's exports, as above, all of them but the markers of a
  nested agent (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and the like) and `ASTERISM_*`, with
  a UTF-8 `LANG` when the shell sets none (from the system language, as Terminal does). If
  the shell fails or takes more than 10 seconds, the service's own environment plus
  `~/.local/bin`, Homebrew and `/usr/local/bin`, and the shell is tried again after 10
  minutes.
- **Built-in agents**: Claude Code, Codex and the user's login shell (`$SHELL -l`), in
  place of PowerShell and Command Prompt.
- **Tailscale**: the CLI is looked up in the usual places as well as on PATH (launchd's
  PATH has none of them). The app's own binary acts as the CLI only when it thinks a shell
  started it, so the service sets `TAILSCALE_BE_CLI=1`; without it every identity check
  fails.
- **node-pty**: every session starts through node-pty's `spawn-helper`, which the npm
  package ships without the executable bit; the service fixes it at start-up (and
  `install.sh` sets it).
- **Sleep**: while at least one session runs, `caffeinate -i -w <service pid>` keeps the Mac
  from idle-sleeping, which would drop it off Tailscale (`keepAwake` in `config.json`).
- **Packaging**: `package-macos.ts` builds the tarball on any OS, with the Unix
  permissions written into the archive, and ships the official Node.js tarball unpacked
  only on the Mac by `install.sh`, so its permissions and code signature stay intact.

## On Linux

Linux works like a Mac. What differs (`linux.ts`, `env.ts`, `install-linux.sh`,
`package-linux.ts`):

- **Start and stop**: a systemd user service, `~/.config/systemd/user/asterism.service`.
  `Restart=on-failure`, so `asterism stop`, which exits cleanly, is not undone.
  `KillMode=mixed`: only the service gets the stop signal, so it ends its sessions in order
  and keeps what Resume needs; anything still running afterwards is killed.
  `OOMPolicy=continue`: a session's program killed for lack of memory does not stop the
  service (systemd's default since 243 would). `TasksMax=infinity`: every session runs in
  this one unit, so systemd's default per service (15%) would be shared by all of them;
  like a login session, the unit has no limit of its own, and the user's slice caps both. A
  start limit (5 in 60 s) ends the retries of a start that cannot succeed; `asterism start`
  and the installer run `reset-failed` before they start it. Lingering
  (`loginctl enable-linger`) starts the user's service manager at boot and keeps it after
  logout. `asterism start` goes through systemd when the unit exists. A shell opened with
  `su -` has no `XDG_RUNTIME_DIR`, so the CLI finds the user's bus in `/run/user/<uid>`
  itself.
- **Environment**: the login shell's exports, as on a Mac (`bash -l -i`, so `~/.profile`
  and `~/.bashrc`), plus `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` from the service.
  `LANG` comes from the service when it is UTF-8; otherwise sessions get `C.UTF-8`.
- **Built-in agents**: Claude Code, Codex and the login shell, as on a Mac. The OS name
  comes from `/etc/os-release`.
- **Tailscale**: `tailscale whois` and `status` work without root. A server enrolled with
  a tagged key has no Tailscale user, so the same-user check refuses it, with a reason
  that points to `tailscale.allowedLogins`.
- **No browser**: on a server, `asterism open` says where to use Asterism from instead.
- **node-pty**: the npm package has no Linux binaries. `package-linux.ts` compiles
  `pty.node` in a container on AlmaLinux 8, for x64 and for ARM64 (under emulation). Glibc
  2.28 there is also Node.js 24's own floor. The script then checks with `objdump` that the
  binary needs no newer glibc or C++ runtime (`symbolVersions.ts`; a list with no glibc
  version means the listing failed, and is refused too), and caches it. On Linux, node-pty
  calls `forkpty` directly, so there is no `spawn-helper`.
- **Packaging**: as for the Mac, a tarball that carries the official Node.js release.
- **Updates**: `install.sh` prepares the new copy beside the installed one (the runtime's
  checksum, the app runs, the terminal library loads) and reads `config.json` as JSON
  before it stops anything. It finds a running service by systemd, by `daemon.json` and by
  the port (never through a proxy), and refuses when it runs inside one of its sessions
  (its cgroup, or the service among its parent processes). After the stop it swaps the
  folders; the previous copy, `config.json` and the unit are kept until the new version
  answers, and put back, with the service started again if it ran, when it does not, also
  after Ctrl-C or a dropped SSH connection. The Mac's `install.sh` follows the same order
  up to the swap (launchd's "loaded" is not "running", so it asks `daemon.json` and the
  port); there the previous copy is kept and the installer prints how to put it back.

## Extending

- **Another CLI agent**: add a profile to `agents` in `config.json` (id, name, vendor,
  kind, command, args, env, resume). What the core knows about Claude Code and Codex is
  their icons and how each resumes a conversation (the recipes in `conversations.ts`);
  another CLI names one of those recipes or brings its own.
- **Intel Macs**: a `--x64` package and a test. **Alpine and other musl systems**: a
  Node.js and node-pty built for musl.
- **Sessions that survive a service restart**: move `SessionManager` into a separate
  long-lived process (the "pty host" pattern) behind the same interface.
- **More for the orchestrator**: a tool is an entry in `orchestratorTools.ts` and a method
  in `orchestrator.ts`. Typing into a running session and reaching the orchestrator from
  another device were left out of this first version on purpose: each needs its own level
  and its own rules in SECURITY.md first. Two things are left out for good. It does not
  answer another agent's permission prompt: that prompt is where you decide, and it would
  be answered on the strength of text that a screen can fake. And it does not read the
  agents' own conversation files: they hold everything an agent has read, far more than a
  screen shows, and hiding a session would no longer keep it out.
