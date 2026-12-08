# Changelog

## 0.9.0 — 2026-12-08

- **Ask one of your agents about the others: the orchestrator.** Instead of looking at
  each session yourself, ask an agent *how are my sessions doing?*, *which ones need me?*,
  *archive the ones that have finished*, or *tell me when this one is done*. It is off
  until you turn it on in `config.json` on the PC you work from, at one of two levels.
  With `read`, an agent that runs `asterism mcp` (Claude Code, Codex or any MCP client)
  lists your machines and sessions, reads what a session shows, waits for one to change
  and points you to it. With `manage` it also starts agent sessions with their first
  message, on the machines you list, and renames, moves, stops, archives, restores,
  resumes and deletes sessions. See INSTALL.md, *The orchestrator*.
- **Security: read SECURITY.md, *The orchestrator*, before you turn it on.** What your
  sessions show goes to the orchestrating agent's AI provider when it reads them. It is a
  fixed list of twelve tools, never the hub API. It cannot type into a running session or
  answer what it asks, stop or archive a session that is working, delete one that is not
  archived, start a shell, or start anything on a machine you did not list. The first
  message of a session it starts is the one text that reaches an agent without your
  keyboard: where an agent profile turns the permission prompts off, that is as good as
  running commands there. A program that already runs as you on that PC is not held back
  by any of this.
- **Hide from the orchestrator**, in a session's menu, and the eye next to a project on
  the Projects page: a hidden session or project is neither listed, read nor changed by
  it. The items appear once the orchestrator is on.
- **Settings → Orchestrator** shows the level, where it may start sessions and what is
  hidden, and follows `config.json` without a restart. Sessions it started, stopped or
  archived carry a mark in the lists and on the Archive page, and the activity feed says
  what it did. A session it points you to is offered in a notice with **Open**; the window
  stays where it was, so what you are typing does not land in another session.
- Every call is written to `logs/orchestrator.log` with its arguments, never with what a
  screen showed.
- Other machines need no setting. One on 0.9.0 or later gives its screen directly and
  takes a first message; an older one is read through its transcript and gets none.
- For other hubs and tools: `GET /host/v1/sessions/:id/screen?lines=N` returns the last
  lines a session shows as text, and `POST /host/v1/sessions` takes `prompt`, an agent's
  first message (features `screen` and `prompt`).
- **Security: the page no longer signs in with a cookie.** The cookie that 0.8 and earlier
  signed the page in with held the UI token itself, and a browser sends a cookie for
  `127.0.0.1` to every port of it: any program on this computer that the browser opened on
  another port received the token that opens your sessions (a development server, a port
  that a container or WSL publishes, another account's program). The page now keeps the
  token in its own storage, which the browser keeps apart for each port, and sends it with
  each request. A browser tab signed in by an older version asks once more: open it from
  the desktop app or run `asterism open`. The desktop window signs in as before.
- **Security: another account of this PC is no longer taken for you.** With remote access
  on, Tailscale names the PC's owner for a connection from the PC to its own Tailscale
  address, whichever account of the PC makes it. So any account of the PC could ask your
  service for the token that opens your sessions, and get it. A caller on the same PC is
  now refused there: two accounts of one PC pair with the pairing code.
- **Security: `asterism`, the desktop window and the agents' tools sign in to your own
  service only.** Before they send the UI token, the service on the port must prove that
  it holds it. Another account's Asterism on that port, or any other program there, is
  sent nothing that signs in. So a 0.9.0 command or window refuses a service older than
  0.9.0: update both together, as the installers do.
- Fix, on Windows: **arguments for an agent installed as a batch file reach it as
  written.** An npm `claude.cmd` or `codex.cmd` is started through `cmd.exe`, which reads
  the command line before the program does. An argument with a quote in it (from *Advanced
  options* in New session, or a profile in `config.json`) could arrive changed, and what
  followed the quote could run as a command of its own; `%NAME%` was replaced by that
  variable's value. Arguments are now quoted for `cmd.exe` itself. One with a line break,
  which `cmd.exe` would cut, is refused with a message that says so.
- Fix, on Windows: **an agent installed as a batch file does not start in a folder that
  holds a `node` of its own.** An npm `claude.cmd` or `codex.cmd` starts Node by name, and
  `cmd.exe` looks in the session's folder first, so a `node.exe`, `node.cmd` or `node.js`
  there (any extension in `PATHEXT`) would run instead, with the agent's arguments. The
  session now says so and starts nothing, at Resume and Restart too: move or rename that
  file, or start the agent in another folder.
- Fix, on Windows: **what a program leaves running in its console ends when the program
  ends**, as when a terminal window is closed (until now, only at Stop). And each program
  that ends gives its console back: the service grew by about 10 MB with each one until it
  restarted.
- Fix, on Windows: **`asterism` in a terminal runs the command, not the window.** The
  installer put the program folder on your PATH, and that folder holds both `asterism.cmd`
  and the desktop window, `Asterism.exe`. Windows starts an `.exe` before a `.cmd` of the
  same name, so `asterism status`, `asterism pair` and the others opened the window and
  printed nothing. The command now has a folder of its own, `bin` in the program folder,
  and that is the one on your PATH: updating replaces the old entry, uninstalling removes
  either. Open a new terminal after the update.
- Installing on Windows: `install.ps1` and `uninstall.ps1` refuse to run in a terminal
  inside Asterism, as the Mac and Linux installers already did (they stop the service, and
  that terminal with it). `install.ps1` refuses a `config.json` it cannot read, before it
  stops anything, and a port outside 1024 to 65534 (which the Mac installer now refuses
  too: previews use the next port). Entries of your PATH such as `%USERPROFILE%\tools`
  stay as written (they were saved with today's value). Under Windows PowerShell 5.1, a
  warning from `asterism stop` no longer ends the installer half-way, nor does one from
  `tailscale` change the name it prints. `uninstall.ps1` ends only the programs of its own
  folder (it also ended those of a folder whose name began the same).
- The orchestrator does not resume a session started with arguments of its own (from
  *Advanced options* in New session): it would run them again without you. Your own
  **Resume** is unchanged. While `orchestrator.json` cannot be read, the orchestrator is
  off and Settings → Orchestrator says why (it ran with nothing hidden, and the next change
  wrote over the file). Calls made at the same moment no longer pass the limit of 20 new
  sessions a minute, and `wait_for_sessions` says when a session is gone or hidden.
- A hub with other machines: a terminal of a machine that cannot be reached no longer
  fails inside the service, and the pane tries again; terminals of a machine that goes
  away or is removed end, and come back with it. What a machine sends is checked: one
  whose description cannot be read shows as *error* instead of blanking the window.
  Create, stop and restart there wait up to 25 s (was 10 s). `GET /api/machines/:mid/info`
  is gone.
- **Fixes:** Restart of a session whose program cannot start says why and keeps the
  session's conversation (it answered *Internal error*, and replaced it); a session that
  prints while you type stays *working*; a session just started no longer vanishes from
  its pane when news of another machine comes first; recent folders saved in an unexpected
  shape no longer blank the window at New session; Rotate token refuses while
  `config.json` cannot be read; the log goes on when its rotation fails; on Windows, a
  failing `asterism` command ends with its message and exit code 1 (Node crashed); on a
  Mac or Linux, log folders and files are readable by you only, as the data folder is;
  `asterism join` on a PC installed local-only says what to change.

## 0.8.1 — not released on its own: these changes ship in 0.9.0

- **Several Windows accounts on one PC.** Each account can install its own Asterism: the
  sign-in task is named for the account (**Asterism (*account*)**), its firewall rule is
  found by the `node.exe` it admits rather than by name, and installing, updating or
  uninstalling for one account leaves the others' alone. Until now a second account's
  install stopped halfway with *Access is denied* (the first account's task had the same
  name), and uninstalling for one account removed the other's firewall rule. One account
  at a time can run it on a port: while another account's service holds it, `install.ps1`
  says so and changes nothing, instead of offering to stop it and failing 30 seconds
  later. See INSTALL.md, *Several Windows accounts on one PC*.
- Updating from 0.8.0 or earlier renames this account's sign-in task. A firewall rule that
  already admits the installed copy is kept under its old name, so there is no
  administrator prompt.

## 0.8.0 — 2026-12-05

Also brings everything listed under 0.7.0 below, which was not released on its own.
**Security: update every machine** (see 0.7.0).

- **Run sessions on a Linux server.** A cloud server (for example Hetzner's x86 or Arm
  plans) is managed from the PC you work at, like a remote PC or a Mac. x64 and ARM64,
  with systemd and glibc 2.28 or later: Ubuntu 22.04 or later, Debian 12 or later, Fedora,
  RHEL 8 and its rebuilds; not Alpine. `install.sh` installs it for the user who runs it,
  without root, as a systemd user service with lingering, so it starts at boot and keeps
  running with nobody logged in. See INSTALL.md, section 5.
- Sessions get what a new SSH login gets: the login shell's PATH and settings, the
  user's runtime folder and session bus, and a UTF-8 locale.
- `asterism start` goes through systemd, also from a shell opened with `su -`, and
  `asterism stop` keeps the service stopped. On a server without a desktop, `asterism open`
  says where to use Asterism from.
- A program of one session killed for lack of memory ends alone; the service and the other
  sessions keep running (systemd 243 or later). Sessions have no limit on processes of
  their own, as with SSH logins. A service that fails to start 5 times in a minute is left
  stopped until `asterism start`, instead of being tried again every 3 seconds for ever.
- The machine list shows the distribution's name (from `/etc/os-release`).
- A server enrolled with a tagged Tailscale key is refused with a reason that says what to
  set (`tailscale.allowedLogins`), instead of a bare identity error.
- Releases: `npm run package:linux` builds both Linux packages. It compiles the terminal
  library in Docker against the oldest supported glibc and checks what it needs; a build
  whose needs it cannot list is refused, not passed.
- Fixes, on every system:
  - A `sessions.json` or `machines.json` that could not be read when the service started
    (cut short by a power failure, held by another program, a hand edit) was taken for an
    empty list, and the next save wrote over it: every session, or every machine with its
    token, was gone. It is now kept beside it as it was (`sessions.json.bad-<time>`),
    `daemon.log` says why, and INSTALL.md says how to bring it back. A list of the wrong
    shape no longer stops the service from starting, and an entry it cannot use is dropped
    alone.
  - A Resume that ended at once because the agent itself could not start (a mistake in its
    settings, a broken update) made Asterism forget the conversation: from then on Resume
    opened the agent's list, also after the cause was fixed. The conversation is now
    forgotten only when the list that opens in its place stays up; if that ends at once too,
    the next Resume continues the conversation.
  - Tailscale installed after the service started is found without restarting the
    service. Until now, adding that machine failed with *whois failed*.
  - A Restart or Resume that overlapped a Delete of the same session could start the
    program for a session that no longer existed. Two at once now answer the second with
    *Session is still running* instead of an internal error.
  - `install.sh --port` or `--hub` without a value says what is missing (Mac and Linux).
  - Updating with `install.sh` (Mac and Linux) checks the package, `config.json` and the
    port before it stops anything; a download cut short, or a runtime that cannot run there,
    used to end every session and then stop the update. A running service is now also found
    with `http_proxy` set (curl sent `127.0.0.1` to the proxy), after the port in
    `config.json` was changed, and whatever the file's indentation; it used to be stopped
    without asking. The previous copy is removed only once the new version answers: on
    Linux the installer puts it back, and starts it again if it was running, when the new
    one does not start or the installer is interrupted; on a Mac it says how to put it back.
    Run from a session in Asterism, which the update would stop, the installer refuses.
  - `sessions.json` is written only when what it holds changes, not at every change of a
    session's status.
  - SECURITY.md: the steps for a leaked `uiToken` now work (the old ones left the token
    valid and locked `asterism` out), and the identity-check modes are described as they
    behave.
  - Opening a session, or a file, that sat behind a maximized pane of its tab did nothing
    you could see: the tab stayed on the maximized pane. It now comes into view. Maximize
    and Restore leave the keyboard in the terminal.
  - On a Mac or Linux machine, variables whose names differ only in case (`http_proxy`
    and `HTTP_PROXY`) are both kept; one used to replace the other.
  - On a Mac or Linux machine, sessions get every variable your login shell exports but
    the markers of a nested Claude Code or Codex session. Settings such as `NPM_TOKEN`,
    `npm_config_*`, `GIT_EDITOR` or `TERM_PROGRAM` in `~/.zshrc` or `~/.profile` used to
    be left out, so a project `.npmrc` that reads `${NPM_TOKEN}` worked in Terminal and
    failed in a session.
  - On Windows, `USERNAME` in a session is your user name. Since 0.3.0 it was `SYSTEM`,
    the value Windows keeps for the whole machine, so anything that takes your account
    from it went wrong: a scheduled task registered for `$env:USERDOMAIN\$env:USERNAME`
    failed, and Python's `getpass.getuser()` answered `SYSTEM`.
  - A viewer that left while its connection was backed up stayed attached to the session
    for 30 more seconds.
  - A token rotation that cannot be saved now changes nothing. It used to leave This
    computer refusing its own hub until the service restarted.
  - Terminals of a machine that is not Windows are never treated as Windows consoles
    (the third number of a Linux kernel version was read as a Windows build).

## 0.7.0 — not released on its own: these changes ship in 0.8.0

- **Security: update every machine.** The listener for other machines refuses whatever a
  web page sends (any request with an `Origin` header; hubs and `asterism join` send none).
  In 0.3.0 to 0.6.0, a page open in a browser on one of your own Tailscale devices passed
  the identity check and could have asked a machine for its access token. See SECURITY.md.
- **See the files your agents make, from the PC you work at.** A path or `file:///` link
  in a session's terminal is clickable: the file opens in a pane beside the terminal, read
  from the machine the session runs on. Pages load the images, videos, scripts and fonts
  of their folder, and keep their saved settings; images, video and audio (with seeking),
  PDFs and text show as well, and other files download. The terminal keeps the keyboard.
  **Open in browser** shows the same page in your browser, as if you were at that machine.
- Links that Claude Code or Codex split over several lines (they wrap long paths
  themselves) are joined, and the machine says which path exists.
- Each preview runs on its own site (`p<label>.localhost:7421`, this computer only), so a
  page never gets Asterism's sign-in. Hidden files, links out of the folder and, for broad
  folders such as the home folder or Desktop, the files next to the page are never served.
  See SECURITY.md.
- Desktop window: a page can open your browser only when you click a link in it (WebView2
  has no popup blocker), and the window's messages are accepted only from Asterism's own pages.
- A machine on 0.6 or older is managed as before; showing its files needs 0.7.0 there.
- **Resume continues the conversation.** A stopped Claude Code or Codex session (after
  Stop, an update or a reboot) offers **Resume**, which continues that session's own
  conversation, never "the latest in this folder", so sessions that share a folder each
  get theirs back. **New conversation** sits beside it and in the session's menu; shells
  keep Restart.
  - Claude Code gets the conversation's id from Asterism at launch (`--session-id`), and
    Asterism follows its process record, so `/clear` and `/resume` inside it are followed.
    Codex's conversation is found from the file Codex writes at the first message.
  - When Asterism does not know the conversation (a session from before 0.7.0, two Codex
    sessions in one folder at the same time) or it is gone, Resume opens the agent's own
    list for that folder. A session nobody typed in starts again.
  - What it reads to know the conversation (ids and folders only, never the conversation)
    is in SECURITY.md. The id stays on the machine that runs the session.
  - The New session dialog no longer suggests `--continue` or `resume` as arguments.
  - Needs 0.7.0 on the machine that runs the session; older machines keep Restart.

## 0.6.0 — 2026-12-01

- **Macs.** Asterism runs on macOS 13.5 or later on Apple Silicon, and a Mac is added
  from **Machines → Add machine** like a Windows PC. `Asterism-0.6.0-macos-arm64.tar.gz`
  installs with `bash install.sh` and no administrator password: the app goes to
  `~/.local/share/asterism`, settings and logs to `~/Library/Application Support/Asterism`,
  and a LaunchAgent starts the service at login (and again after a crash). On the Mac
  itself the UI opens in the browser (`asterism open`).
- On a Mac, sessions get what a new Terminal window gets: the PATH and the rest of your
  login shell's settings (`~/.zprofile`, `~/.zshrc`), a UTF-8 locale, and your keychain,
  so Claude Code starts signed in. Your login shell (zsh) is the built-in shell there, in
  place of PowerShell and Command Prompt.
- While a session runs, the Mac does not go to sleep (the display still does), so it
  stays reachable from the PC you work from; `"keepAwake": false` in `config.json` turns
  this off.
- The UI: Mac paths in the folder browser and in shortened paths, a Mac icon in the
  machine lists, the system's name and version ("macOS 26.7"), and New session switches
  to an agent the chosen machine has.
- `npm run package:mac` builds the Mac release on Windows or macOS. The tests run on both.
- Nothing changes for Windows PCs, and the protocol is the same: 0.5 and 0.6 manage each
  other. Update the PC you work from to 0.6.0 so its folder browser shows a Mac's paths
  properly.

## 0.5.1 — 2026-11-30

- **Archive is a page of its own**, right after Projects in the icon bar: the archived
  sessions with their project, machine and when they were archived, a search, **Restore**
  and Delete on each one, and **Delete all…**. Its tooltip says how many there are.
- The sessions panel no longer shows archived sessions, grouped by machine or by
  project; its `⋯` menu keeps **Archive stopped sessions**, and the notice after
  archiving points to the Archive page.

## 0.5.0 — 2026-11-30

- **Archive sessions, restore them later.** Archive stops the program and moves the
  session to *Archived* at the bottom of the sessions panel; **Restore** brings it back,
  stopped. It asks first only when the session is *Working*; otherwise it is done at once
  and the notice offers **Undo**, which also puts it back in its pane. The machine checks
  again, so an agent that started working after the click still asks.
- **Delete** (formerly Remove) is for good and always asks; it says so when it would stop
  an agent that is working. **Delete all…** empties *Archived* with one question, and
  **Archive stopped sessions** in the panel's `⋯` menu (or a group's right-click menu)
  clears the sessions that ended with a restart in one click.
- Archive and Delete are on every session row of the sessions panel (on hover and on the
  active session), in the session menus, the pane banner of a stopped session and the
  details panel. `Delete` on a session in the panel deletes it too, after asking.
- **Projects up front.** A **Machines | Projects** switch at the top of the sessions panel.
  Each project's `+` is always visible and starts a session in that project, in its
  latest folder. New session has a **Project** list (no longer under Advanced options)
  with your existing projects: choosing one fills in its folder, and a folder that
  already belongs to a project selects it. **Move to project…** in the session menu and
  in the details panel.
- Archived sessions are kept on the machine that runs them (temporary ones too), so every
  window and PC sees the same archive. A machine still on 0.4 or older cannot archive
  until it is updated, and shows archived sessions as stopped ones; the protocol is
  unchanged, so 0.5.0 and 0.4.0 PCs still manage each other.

## 0.4.0 — 2026-11-30

- **More room for the terminals.** An icon bar replaces the navigation column and the
  top bar is gone. A thin status bar shows the machines, Tailscale, and the focused
  session's folder and size. At 1600×900 a single terminal grows from 130×39 to 158×47
  characters, or 191×47 with the sessions panel hidden.
- **Two side panels**, each resizable (drag its edge; double-click restores the width),
  hideable and remembered per window. **Sessions** on the left: filter, group by machine
  or project, Ctrl+Shift+B to show or hide it. **Details** on the right, closed at first:
  the focused session, what needs you, and recent activity. In narrow windows the panels
  open over the terminals.
- Dragging a panel edge or a divider resizes each session once, when you let go, so the
  agents no longer redraw at every step.
- **A smaller New session dialog**: the agent and the folder (and the machine, when there
  are several). Name, project, arguments, keep running and start in the background are
  under **Advanced options**. Enter starts the session, and the last agent and machine
  are remembered.
- **Theme: System by default**, with Light and Dark still available; settings saved by
  0.3 switch to System once. No colour flash on load, and the desktop app's title bar and
  start-up screen follow the theme.
- One-line pane headers; tabs and dividers that work from the keyboard; one colour per
  session state everywhere; text contrast of at least 4.5:1.
- The app opens on **Sessions**, a banner says when the service can't be reached, and the
  Dashboard preview waits for you to pick a session (attaching to one resizes it).
- Only the UI and the desktop app changed: a 0.4.0 PC and a 0.3.0 PC can manage each
  other.

## 0.3.0 — 2026-11-29

- **Add a machine by name.** Install Asterism the same way on every PC (no options), then
  add it from any other one: **Machines → Add machine** lists your Tailscale devices and
  marks the ones running Asterism. No pairing code to carry around: the machine hands its
  access token only to devices that Tailscale identifies as yours (`POST /access/v1`).
- A machine can be managed from several PCs at once, and adding it again after a
  reinstall refreshes the entry instead of duplicating it.
- `asterism join <pc>` and `install.ps1 -Hub <pc>`: a machine nobody sits at can register
  itself with a PC instead.
- The installer ends by saying which name to add, waits up to 30 s for a running service
  to stop (and ends it if it does not), and replaces an Agent Control Center 0.1 install
  in place, keeping its identity, tokens and machines.
- `asterism help` lists every command.

## 0.2.0 — 2026-11-29

- Renamed from Agent Control Center to **Asterism**: command `asterism`, `Asterism.exe`,
  data in `%LOCALAPPDATA%\Asterism`, pairing codes `AST1.`, repository
  `dev-foundations/asterism`. MIT licence.
- Audit fixes: a broken `config.json` is refused instead of replaced; rotating the host
  token disconnects sockets opened with the old one; malformed requests can no longer
  crash the service; the sign-in task runs at normal priority (it ran every session below
  normal); keys typed after opening a dialog no longer reach the terminal behind it; and
  more (see `review/audit-2026-11-29/README.md`).

## 0.1.0 — 2026-11-29

- First version: genuine interactive Claude Code, Codex CLI and shell sessions in Windows
  pseudoconsoles, managed locally and on other Windows PCs over Tailscale, with tabs,
  split panes, a desktop app and a per-user installer.
