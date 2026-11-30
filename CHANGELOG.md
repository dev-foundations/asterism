# Changelog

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
