# Security

Asterism gives terminal access to your machines, so treat every credential it
uses like a password for that machine.

## What it never does

- It never calls an LLM API, uses an agent SDK, or runs agents headless (`claude -p`,
  `codex exec`). The only agent invocation besides the interactive session is
  `<cli> --version`, used to show the installed version.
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
| Remote | `<this PC's Tailscale IPv4>:7420` | Host API, plus `POST /access/v1` and `POST /hub/v1/join` (never the UI or hub API) | Host API: tailnet peers with the host token **and** a passing identity check. Access and join: a passing identity check (both refused when `identityCheck` is `off`) |

Nothing listens on the LAN or public interfaces. On Windows the installer's firewall rule
admits the port only from `100.64.0.0/10`, and only for the bundled `node.exe`. On a Mac
`install.sh` adds no firewall rule: the remote listener is bound to the Tailscale address
alone, and every caller is checked as below (if the macOS firewall is on, it asks once
whether `node` may accept incoming connections). Tailscale ACLs can narrow it further.

## Controls

**Local UI**
- A random 256-bit `uiToken` (in `config.json`) is exchanged once at
  `/auth/login?token=…` for an `HttpOnly; SameSite=Strict` cookie. The desktop app and
  `asterism open` do this for you. Other local users cannot read your `%LOCALAPPDATA%`
  (on a Mac, the data folder is created readable by you only, and its JSON files too).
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
    the same Tailscale user as this machine. Tagged devices are refused unless listed.
  - `allowlist`: only the logins in `tailscale.allowedLogins`.
  - `off`: any tailnet device that has the token.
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
- Each session gets a fresh-terminal environment and never inherits variables from the
  process that started the service.
- The folder browser lists folder names only, and only for authenticated callers, who
  could open a shell anyway.

## Files

`%LOCALAPPDATA%\Asterism\` on Windows, `~/Library/Application Support/Asterism/` on a Mac
(readable only by you, and on Windows by administrators):

| File | Contains |
|---|---|
| `config.json` | Port, tokens, identity-check mode, custom agents |
| `machines.json` | Machines this hub manages, with their host tokens |
| `sessions.json` | Session names, agents, folders, timestamps (no terminal content) |
| `workspace.json` | Tabs and split layout |
| `daemon.json` | How to restart the service (used by the desktop app) |
| `logs/daemon.log` | Lifecycle and connection events (never terminal content or tokens) |
| `logs/service.log` | Mac only: errors the service printed, as launchd captured them |
| `webview2/` | Windows only: the desktop window's browser profile (holds the session cookie) |
| `desktop.json` | Windows only: the desktop window's size and position |

## If something leaks

- **Pairing code / host token leaked**: run `asterism rotate-token` on that machine, then pair
  it again from your hub.
- **`uiToken` leaked**: edit `config.json` and delete `uiToken`; a new one is generated
  at the next start. Then sign in again from the Start menu entry.
- **Shared tailnet**: keep `identityCheck` on `same-user` or use an allow-list, and use
  Tailscale ACLs to limit who can reach port 7420.
