# Changelog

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
