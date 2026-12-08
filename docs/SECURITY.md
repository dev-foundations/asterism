# Security

Asterism gives terminal access to your machines, so treat every credential it
uses like a password for that machine.

## What it never does

- It never calls an LLM API, uses an agent SDK, or runs agents headless (`claude -p`,
  `codex exec`). Agents always run as interactive sessions, with your arguments plus the
  ones that choose the conversation (see *Resuming conversations*). The only other agent
  invocation is `<cli> --version`, used to show the installed version.
- It never reads, proxies or stores provider traffic, API keys, OAuth tokens or
  subscriptions. Each CLI talks to its provider directly, with its own credentials, from
  the machine it runs on.
- It never types into an agent or answers its prompts. Input comes only from your
  keyboard and paste, plus the standard automatic replies a terminal sends to device
  queries; with several viewers, only the active viewer's replies are passed on.
- It never writes terminal content to disk. Scrollback lives in the service's memory; the
  transcript export is a file you download explicitly.

## Network exposure

| Listener | Address | Serves | Who gets in |
|---|---|---|---|
| Local | `127.0.0.1:7420` | UI, hub API, host API | The UI with the session cookie; `asterism` and the hub with tokens |
| Remote | `<this PC's Tailscale IPv4>:7420` | Host API, plus `POST /access/v1`, `POST /hub/v1/join` and `GET /healthz` (the app's name and version; never the UI or hub API) | Host API: tailnet peers with the host token **and** a passing identity check. Access and join: a passing identity check (both refused when `identityCheck` is `off`). `/healthz`: a passing identity check, so any tailnet device when it is `off`. A request from a web page (one with an `Origin` header) is refused in every case |
| Previews | `127.0.0.1:7421` and `[::1]:7421` (`previewPort`, default port + 1) | Files of the folders you preview, read-only, at `http://p<label>.localhost:7421/` | Programs on this computer that know a preview's address, while it is active (see below) |

Nothing listens on the LAN or public interfaces. On Windows the installer's firewall rule
admits the port only from `100.64.0.0/10`, and only for the bundled `node.exe` of the
account that installed it. On a Mac
`install.sh` adds no firewall rule: the remote listener is bound to the Tailscale address
alone, and every caller is checked as below (if the macOS firewall is on, it asks once
whether `node` may accept incoming connections). On Linux `install.sh` adds no firewall
rule either, for the same reason; with `ufw` on, it prints the rule that admits your
Tailscale devices (`ufw allow in on tailscale0 to any port 7420 proto tcp`). Tailscale ACLs
can narrow it further.

## Controls

**Local UI**
- A random 256-bit `uiToken` (in `config.json`) is exchanged once at
  `/auth/login?token=…` for an `HttpOnly; SameSite=Strict` cookie. The desktop app and
  `asterism open` do this for you. Other local users cannot read your `%LOCALAPPDATA%`
  (on a Mac or Linux, the data folder is created readable by you only, and its JSON files
  too). On a shared Linux server, other users can connect to `127.0.0.1:7420` like any
  local port, but without the tokens they get only the app's version (`/healthz`) and the
  page that says to sign in.
- Every request must carry `Host: 127.0.0.1:<port>` or `localhost:<port>`, which defeats
  DNS-rebinding pages.
- WebSocket upgrades and state-changing requests must come from the UI's own origin.
  Browsers let any web page open a WebSocket to 127.0.0.1, and the Origin check is what
  stops a malicious page.
- Strict Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff`, no referrer.

**Remote hosts**
- **Network**: the caller's source address must be a Tailscale address. Tailscale
  (WireGuard) encrypts and authenticates the device.
- **Identity** (`tailscale.identityCheck` in `config.json`):
  - `same-user` (default): `tailscale whois` must show that the calling device belongs to
    the same Tailscale user as this machine, or to a login listed in
    `tailscale.allowedLogins` (how a tagged server, which has no user, says who may manage
    it).
  - `allowlist`: only the logins in `tailscale.allowedLogins`.
  - `off`: any tailnet device that has the token.
  - A tagged calling device has no login, so `same-user` and `allowlist` always refuse it.
- **No web pages**: a request with an `Origin` header is refused, whatever its identity or
  token. Browsers add that header to every POST and every WebSocket; a hub and
  `asterism join` never send it. A page open in a browser on one of your own devices does
  pass the identity check (the request really comes from that device), and this is what
  keeps such a page from asking the machine for its host token. The `Host` header is not
  checked on this listener: a machine is reached by its name, its tailnet name or its
  address.
- **Token**: a random 256-bit `hostToken` per machine, checked in constant time. The
  pairing code carries it. Rotate it with `asterism rotate-token`; every hub then has to pair
  again.
- **Adding by name** (**Add machine** → a device or its name): the hub asks the machine's
  Tailscale listener for access (`POST /access/v1`). The machine hands over its host token
  only after the identity check above (never with `identityCheck: off`), so in practice
  the token protects against everything except your own Tailscale devices.
- **Joining** (`asterism join <hub>`, `install.ps1 -Hub`, `install.sh --hub`): the machine sends its own port and
  host token to the hub's Tailscale listener. The hub accepts it only after the identity
  check above (never with `identityCheck: off`), then connects back to the address the
  request came from, so a caller can only register itself, never point the hub elsewhere.
  Joining again (new token) updates the same entry.

**Process**
- Runs as the signed-in user with a standard (non-elevated) token; there is no SYSTEM
  service. On a Mac it is a LaunchAgent in your login session, and `install.sh` never asks
  for an administrator password.
- On Linux it is a systemd user service of the user who installed it: no system-wide unit,
  no root. Lingering keeps it running with nobody logged in; turning lingering on can need
  root once (`loginctl enable-linger <user>`), and the installer prints that command
  rather than asking for a password. `install.sh` refuses to run under `sudo`. Installing
  as root works, but then every agent runs as root; the installer warns.
- Each session gets a fresh-terminal environment, built from your saved variables
  (Windows) or your login shell (macOS, Linux) and not from whatever started the service.
  From the service it keeps only the per-logon system values and the variables that say
  who you are; if neither source can be read, it uses the service's environment without
  the markers of a nested agent session (see ARCHITECTURE.md).
- The folder browser lists folder names only, and only for authenticated callers, who
  could open a shell anyway.

**Resuming conversations**

So that Resume continues a session's own conversation, the machine that runs the session
learns that conversation's id, and only that:
- **What it adds when launching.** Claude Code: `--session-id <a new random id>` (unless your
  arguments already choose a conversation), `--resume <id>` to continue it, `--resume` for
  its list. Codex: `resume <id>`, or `resume` for its list.
- **Claude Code.** While a session runs, its process record `~/.claude/sessions/<pid>.json`,
  keeping only `sessionId`, `cwd` and `startedAt`. When Claude Code was started through a
  wrapper (an npm `claude.cmd`), the other `<pid>.json` records there, to find it. Never the
  `.key` files in that folder, and never the conversations in `~/.claude/projects`.
- **Codex.** The first line of the conversation files Codex started while the session ran
  (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, chosen by the start time in their
  name), keeping only the id, the folder and whether it is an interactive conversation
  (`source`); files of other folders are then ignored. That line also holds Codex's own
  instructions; they are parsed in memory and dropped. The rest of the file, the
  conversation, is never read.
- **Enter.** The service notes when Enter is pressed in a session (never what was typed).
  The times stay in memory; only whether it happened is saved with the session, to know
  whether its conversation may have begun.
- **Where the id stays.** In `sessions.json` on that machine. Hubs only learn what Resume
  will do (`exact`, `list` or `fresh`), never the id.

**File previews**

- A previewed page runs on its own site, `p<label>.localhost`, never on the UI's
  `127.0.0.1`. The browser therefore never sends the UI's sign-in cookie with the page's
  requests (it is `SameSite=Strict`, and this is another site), and the page cannot read
  the UI's storage. The UI's API also refuses other origins, and a preview can only be
  framed by the UI (`frame-ancestors`). The UI test runs a hostile page that tries to
  read the UI's data, open a session, post a form and open the events socket, and checks
  on the service's side that none of these requests carried the cookie.
- What a page can still do is what any web page can: run its scripts, keep its own
  storage, and call the internet. It reads only files in its own folder and the folders
  below it (so a page at a project's top level can read the whole project), never hidden
  ones (`.env`, `.git`, `.ssh`…), checked both on the path asked for and on where it really
  leads, so a link or junction inside the folder cannot reach them or anything outside.
  When the folder is broad (the home folder or what holds it, a drive root, Desktop,
  Documents, Downloads, or a folder inside a hidden one) only the file itself is served.
- In the desktop window, a page framed there can open your browser only when you click a
  link in it. WebView2 turns Edge's popup blocker off, so the window ignores new-window
  requests that no click started. A framed page cannot navigate the window either (no
  `allow-top-navigation`), and the window ignores its messages: they are accepted only
  from Asterism's own pages.
- The label is an HMAC of the machine and the folder with a key in `preview.key`, so a
  folder keeps the same address (its pages keep their saved settings) and the address
  cannot be guessed. It answers only for 12 hours after the UI last opened it (the open
  pane renews it). If a page calls an outside server, the address travels in the
  `Origin` header; the listener accepts loopback connections only.
- The files come from their machine through the host API (`POST /host/v1/files/resolve`,
  `GET /host/v1/files`), with the host token and identity check like every other host
  call, so previews add nothing on the Tailscale listener.

## Files

`%LOCALAPPDATA%\Asterism\` on Windows, `~/Library/Application Support/Asterism/` on a Mac,
`~/.local/share/asterism/` on Linux (readable only by you, and on Windows by
administrators). On Linux, what the service prints to stderr goes to your journal
(`journalctl --user -u asterism`).

| File | Contains |
|---|---|
| `config.json` | Port, tokens, identity-check mode, custom agents |
| `machines.json` | Machines this hub manages, with their host tokens |
| `sessions.json` | Session names, agents, arguments, projects, folders, timestamps, the id of each agent session's conversation (no terminal content) |
| `machines.json.bad-<time>`, `sessions.json.bad-<time>` | Only after that list could not be used when the service started: the file as it was, kept for you to recover (the machines one holds host tokens too). Delete it when you no longer need it |
| `workspace.json` | Tabs and split layout |
| `daemon.json` | How to restart the service (used by the desktop app) |
| `preview.key` | Key that gives each previewed folder its own stable address |
| `logs/daemon.log` | Lifecycle and connection events (never terminal content or tokens) |
| `logs/service.log` | Mac only: errors the service printed, as launchd captured them |
| `webview2/` | Windows only: the desktop window's browser profile (holds the session cookie) |
| `desktop.json` | Windows only: the desktop window's size and position |

## If something leaks

- **Pairing code / host token leaked**: run `asterism rotate-token` on that machine, then pair
  it again from your hub.
- **`uiToken` leaked**: run `asterism stop` first, then delete `uiToken` from
  `config.json` and run `asterism start`: a new one is generated. Sign in again from the
  Start menu entry or with `asterism open`. In that order: the running service keeps
  accepting the old token until it stops, and with the token already deleted `asterism`
  can no longer tell it to.
- **Shared tailnet**: keep `identityCheck` on `same-user` or use an allow-list, and use
  Tailscale ACLs to limit who can reach port 7420.
- **A Windows PC shared by different people**: each account runs its own Asterism, but
  the identity check sees Tailscale devices and users, not Windows accounts. With
  `same-user`, every account's Asterism accepts the devices of the Tailscale user the PC
  is signed in with. An account whose agents that person should not drive sets
  `identityCheck` to `allowlist` with its own logins in `allowedLogins`, or `-LocalOnly`.
