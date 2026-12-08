#!/bin/bash
# Installs Asterism on this Linux machine for the user running it.
#
#   bash install.sh [--force] [--port N] [--local-only] [--no-autostart] [--hub <pc>]
#
#   --force         update without asking, even if Asterism is running (its sessions end)
#   --port N        use another port than 7420
#   --local-only    never accept connections from other machines (no Tailscale listener)
#   --no-autostart  no systemd service: start Asterism yourself with `asterism start`
#   --hub <pc>      also ask that PC (its Tailscale name) to manage this machine
#
# What it does:
#   - copies the app to ~/.local/lib/asterism and unpacks the bundled Node.js runtime there;
#   - keeps settings, tokens and logs in ~/.local/share/asterism (readable only by you);
#   - adds a systemd user service, asterism.service, that starts Asterism at boot and again
#     if it crashes, as your user, so each CLI sees what it sees in a new SSH login: your
#     PATH, your logins, your config;
#   - turns on lingering for your user, so the service runs while nobody is logged in;
#   - links the `asterism` command into ~/.local/bin;
#   - starts the service and prints the name to add on the PC you work from.
# An update checks the new copy before it stops the running one, and puts the previous one
# back if the new one does not start.
# Run it as the user whose CLIs and logins the agents should use (root works too), never
# with sudo, and from an SSH login rather than a session in Asterism, which it stops.
set -euo pipefail

UNIT="asterism.service" # also in src/daemon/linux.ts
HERE="$(cd "$(dirname "$0")" && pwd -P)"
APP_HOME="$HOME/.local/lib/asterism"
BIN_DIR="$HOME/.local/bin"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/asterism"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MIN_GLIBC="2.28" # the bundled Node.js and terminal library need it

step() { printf '\033[36m==> %s\033[0m\n' "$1"; }
info() { printf '    %s\n' "$1"; }
warn() { printf '\033[33m    %s\033[0m\n' "$1"; }
die() {
  printf '\033[31minstall.sh: %s\033[0m\n' "$1" >&2
  exit 1
}

FORCE=0
PORT=""
LOCAL_ONLY=0
AUTOSTART=1
HUB=""
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --port)
      [ $# -ge 2 ] || die "--port needs a number"
      PORT="$2"
      shift
      ;;
    --local-only) LOCAL_ONLY=1 ;;
    --no-autostart) AUTOSTART=0 ;;
    --hub)
      [ $# -ge 2 ] || die "--hub needs the name of the PC that should manage this machine"
      HUB="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done
if [ -n "$PORT" ]; then
  case "$PORT" in *[!0-9]* | "") die "--port needs a number" ;; esac
  [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65534 ] || die "--port must be between 1024 and 65534 (the next port is used for previews)"
fi
[ -n "$HUB" ] && [ "$LOCAL_ONLY" -eq 1 ] && die "--hub needs remote access over Tailscale; it cannot be combined with --local-only"

# ------------------------------------------------------------------ checks
[ "$(uname -s)" = "Linux" ] || die "this package is for Linux"
[ -f "$HERE/PLATFORM" ] && [ -d "$HERE/app" ] || die "run the install.sh inside the extracted release folder"
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  die "run it without sudo, as the user whose CLIs and logins the agents should use (it installs for that user only)"
fi
WANT="$(sed 's/^linux-//' "$HERE/PLATFORM" | tr -d '[:space:]')"
case "$(uname -m)" in
  x86_64 | amd64) HAVE=x64 ;;
  aarch64 | arm64) HAVE=arm64 ;;
  *) HAVE="$(uname -m)" ;;
esac
[ "$HAVE" = "$WANT" ] || die "this package is for $WANT machines, but this one is $HAVE (download the linux-$HAVE package)"
GLIBC="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)"
[ -n "$GLIBC" ] || die "Asterism needs a Linux with glibc (Ubuntu, Debian, Fedora, RHEL and the like); musl-based systems such as Alpine are not supported"
if [ "$(printf '%s\n%s\n' "$MIN_GLIBC" "$GLIBC" | sort -V | head -n 1)" != "$MIN_GLIBC" ]; then
  die "Asterism needs glibc $MIN_GLIBC or later (this system has $GLIBC)"
fi
case "$HERE/" in "$APP_HOME/"*) die "run the install.sh of the extracted release, not the installed copy" ;; esac
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/app/package.json" | head -n 1)"
# shellcheck source=/dev/null
OS_NAME="$(if [ -r /etc/os-release ]; then . /etc/os-release; fi; printf '%s' "${PRETTY_NAME:-${NAME:-}}")"
[ -n "$OS_NAME" ] || OS_NAME="$(uname -sr)"

# systemctl --user reaches the user's service manager through its runtime folder; a shell
# opened with `su -` has no XDG_RUNTIME_DIR, but the folder exists while the manager runs.
RUNTIME_DIR="/run/user/$(id -u)"
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "$RUNTIME_DIR" ]; then export XDG_RUNTIME_DIR="$RUNTIME_DIR"; fi
user_systemd() { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && systemctl --user show-environment >/dev/null 2>&1; }
if [ "$AUTOSTART" -eq 1 ] && ! { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }; then
  die "this system does not run systemd, which keeps Asterism running. Install with --no-autostart and start it yourself (asterism start)"
fi

# GET a local URL with whatever is there: curl, wget, or bash's own /dev/tcp. Never through a
# proxy: with http_proxy set and no no_proxy, curl and wget would send 127.0.0.1 to it.
http_get() {
  if command -v curl >/dev/null 2>&1; then
    curl --noproxy '*' -fsS -m 2 "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget --no-proxy -q -T 2 -O - "$1" 2>/dev/null
  else
    local rest="${1#http://}" host port path
    host="${rest%%:*}"
    rest="${rest#*:}"
    port="${rest%%/*}"
    path="/${rest#*/}"
    timeout 3 bash -c 'exec 3<>"/dev/tcp/$0/$1" && printf "GET %s HTTP/1.0\r\nHost: %s:%s\r\n\r\n" "$2" "$0" "$1" >&3 && cat <&3' "$host" "$port" "$path" 2>/dev/null | sed '1,/^\r*$/d'
  fi
}
health() { http_get "http://127.0.0.1:$1/healthz" | grep '"app":"asterism"'; }
healthy() { health "$1" >/dev/null; }
port_pid() { health "$1" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p'; }
# Does anything accept connections on this port (an Asterism that does not answer included)?
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# Is this an Asterism service process of this user (running main.js serve)? With a second
# argument, also one run from that main.js.
asterism_pid() { # asterism_pid <pid> [<main.js>]
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ -O "/proc/$1" ] || return 1
  case "$(tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true)" in
    *"${2:-dist/daemon/main.js} serve"*) return 0 ;;
  esac
  return 1
}
# End an Asterism of this user as systemd would: SIGTERM (it ends its sessions in order), then
# SIGKILL if it is still there after 30 seconds.
stop_pid() {
  asterism_pid "$1" || return 0
  kill -TERM "$1" 2>/dev/null || return 0
  local _
  for _ in $(seq 1 120); do
    asterism_pid "$1" || return 0
    sleep 0.25
  done
  kill -KILL "$1" 2>/dev/null || true
}
# A top-level value of a JSON file, read with Node whatever its layout; the default when the
# file or the key is missing. JS is the node to use: the new copy's until it is in place.
json_value() { # json_value <file> <key> <default>
  "$JS" -e '
    const [file, key, fallback] = process.argv.slice(1);
    let v;
    try { v = JSON.parse(require("fs").readFileSync(file, "utf8").trimStart())[key]; } catch {}
    process.stdout.write(v === undefined || v === null ? fallback : String(v));
  ' "$1" "$2" "$3"
}
json_broken() { # the file exists and is not JSON
  [ -e "$1" ] && ! "$JS" -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trimStart())' "$1" 2>/dev/null
}

# ------------------------------------------------------------------ what to put back on failure
# Nothing outside the new copy changes until the running service is stopped. From then on a
# failure starts the previous version again, as it was: its files, config.json and unit.
NEW="$APP_HOME.new.$$"
OLD="$APP_HOME.old.$$"
UNDO="$APP_HOME.undo.$$"
STAGE=prepare # prepare, stopped (the service is stopped), swapped (the new copy is in place), finished
JS=""
WAS_RUNNING=0
UNIT_ENABLED=0
OLD_VERSION=""
put_back() {
  [ -d "$OLD" ] || return 0 # a first install has nothing to go back to
  step "Putting Asterism ${OLD_VERSION:-} back"
  if user_systemd; then systemctl --user stop "$UNIT" >/dev/null 2>&1; fi
  # The new copy, started without systemd. Read without node, which would not ignore a second
  # Ctrl-C (it resets ignored signals when it starts); the daemon writes daemon.json itself.
  stop_pid "$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$DATA_DIR/daemon.json" 2>/dev/null | head -n 1)"
  rm -rf "$APP_HOME"
  mv "$OLD" "$APP_HOME"
  if [ -f "$UNDO/config.json" ]; then cp -p "$UNDO/config.json" "$DATA_DIR/config.json"; fi
  if [ -f "$UNDO/$UNIT" ]; then
    mkdir -p "$UNIT_DIR"
    cp -p "$UNDO/$UNIT" "$UNIT_DIR/$UNIT"
    if user_systemd; then
      systemctl --user daemon-reload >/dev/null 2>&1
      if [ "$UNIT_ENABLED" -eq 1 ]; then
        systemctl --user enable "$UNIT" >/dev/null 2>&1
      else
        systemctl --user disable "$UNIT" >/dev/null 2>&1
      fi
    fi
  elif [ -f "$UNIT_DIR/$UNIT" ]; then
    if user_systemd; then systemctl --user disable "$UNIT" >/dev/null 2>&1; fi
    rm -f "$UNIT_DIR/$UNIT"
    if user_systemd; then systemctl --user daemon-reload >/dev/null 2>&1; fi
  fi
}
start_previous() { # only if it was running when this installer began
  [ "$WAS_RUNNING" -eq 1 ] || return 0
  if [ -f "$UNIT_DIR/$UNIT" ] && user_systemd; then
    systemctl --user reset-failed "$UNIT" >/dev/null 2>&1
    systemctl --user start "$UNIT" >/dev/null 2>&1
  else
    "$APP_HOME/asterism" start >/dev/null 2>&1
  fi
  local _
  # config.json is the previous one again (put back, or never changed): its port is CURRENT_PORT.
  for _ in $(seq 1 60); do
    healthy "$CURRENT_PORT" && break
    sleep 0.5
  done
  if healthy "$CURRENT_PORT"; then
    warn "Asterism ${OLD_VERSION:-} runs again, as before this update (its sessions ended)."
  else
    warn "Asterism ${OLD_VERSION:-} did not start either: see $DATA_DIR/logs/daemon.log and: journalctl --user -u $UNIT"
  fi
}
on_exit() {
  local status=$?
  # Finish putting things back even if Ctrl-C is pressed again, the connection drops or the
  # output goes nowhere: signals ignored here (not caught) are ignored by the commands run
  # below too, so a second Ctrl-C cannot end an rm or mv half way.
  trap '' HUP INT TERM PIPE
  trap - EXIT
  set +e
  if [ "$STAGE" = swapped ]; then put_back; fi
  # Before the new copy goes: until the swap, its node is the one that reads config.json.
  case "$STAGE" in stopped | swapped) start_previous ;; esac
  rm -rf "$NEW" "$UNDO"
  exit "$status"
}
trap on_exit EXIT
# Ctrl-C, or the SSH connection dropping, ends the installer through on_exit too, which bash
# would otherwise do with a status of 0 (or, for Ctrl-C, not at all while a command runs).
# The next signal is ignored from then on, so it cannot end on_exit before it begins.
trap 'trap "" HUP INT TERM PIPE; exit 129' HUP
trap 'trap "" HUP INT TERM PIPE; exit 130' INT
trap 'trap "" HUP INT TERM PIPE; exit 143' TERM

# ------------------------------------------------------------------ the new copy, checked before anything stops
step "Preparing Asterism $VERSION"
NODE_TGZS=("$HERE"/runtime/node-v*-linux-*.tar.gz)
NODE_TGZ="${NODE_TGZS[0]}"
[ -f "$NODE_TGZ" ] || die "the bundled Node.js runtime is missing from $HERE/runtime; nothing was changed"
(cd "$HERE/runtime" && sha256sum -c SHA256SUMS >/dev/null 2>&1) || die "the bundled Node.js runtime is damaged (checksum mismatch); nothing was changed"
mkdir -p "$(dirname "$APP_HOME")"
rm -rf "$NEW"
mkdir -p "$NEW/runtime"
cp -R "$HERE/app" "$NEW/app"
tar -xzf "$NODE_TGZ" -C "$NEW/runtime" --strip-components 1 --no-same-owner
# Only the node binary is needed, not npm and the headers.
rm -rf "$NEW/runtime/include" "$NEW/runtime/lib" "$NEW/runtime/share" "$NEW/runtime/bin/npm" "$NEW/runtime/bin/npx" "$NEW/runtime/bin/corepack"
cp "$HERE/uninstall.sh" "$NEW/uninstall.sh"
cat >"$NEW/asterism" <<EOF
#!/bin/sh
exec "$APP_HOME/runtime/bin/node" "$APP_HOME/app/dist/daemon/main.js" "\$@"
EOF
# Permissions do not survive every way of copying the release.
chmod 755 "$NEW/asterism" "$NEW/uninstall.sh" "$NEW/runtime/bin/node"
JS="$NEW/runtime/bin/node"
"$JS" "$NEW/app/dist/daemon/main.js" version >/dev/null || die "this package does not run on this system (see the error above); nothing was changed"
# The terminal library is the one native part: make sure it loads here before going on.
(cd "$NEW/app" && "$JS" -e 'require("node-pty")') || die "the terminal library (node-pty) does not load on this system (see the error above); nothing was changed"

# ------------------------------------------------------------------ the running copy
if json_broken "$DATA_DIR/config.json"; then
  die "$DATA_DIR/config.json is not valid JSON (a hand edit?). Fix it, or move it away to start over with a new identity and tokens (other machines then add this one again); nothing was changed"
fi
CURRENT_PORT="$(json_value "$DATA_DIR/config.json" port 7420)"
case "$CURRENT_PORT" in '' | *[!0-9]*) CURRENT_PORT=7420 ;; esac
NEW_PORT="${PORT:-$CURRENT_PORT}"
# Ask systemd, the service's own record (daemon.json: its pid, and the port it listens on even
# when config.json was edited since) and the port; a proxy or a reformatted config.json no
# longer hide a running service.
UNIT_STATE=inactive
UNIT_PID=""
if user_systemd; then
  UNIT_STATE="$(systemctl --user show "$UNIT" -p ActiveState --value 2>/dev/null || true)"
  UNIT_PID="$(systemctl --user show "$UNIT" -p MainPID --value 2>/dev/null || true)"
  if systemctl --user is-enabled --quiet "$UNIT" 2>/dev/null; then UNIT_ENABLED=1; fi
fi
[ "$UNIT_PID" != 0 ] || UNIT_PID=""
RECORDED_PID="$(json_value "$DATA_DIR/daemon.json" pid "")"
asterism_pid "$RECORDED_PID" || RECORDED_PID=""
RECORDED_PORT="$CURRENT_PORT"
if [ -n "$RECORDED_PID" ]; then RECORDED_PORT="$(json_value "$DATA_DIR/daemon.json" port "$CURRENT_PORT")"; fi
case "$RECORDED_PORT" in '' | *[!0-9]*) RECORDED_PORT="$CURRENT_PORT" ;; esac
# The ports the running service holds: its own and the one for previews.
OWN_PORTS=" $RECORDED_PORT $((RECORDED_PORT + 1)) $(json_value "$DATA_DIR/config.json" previewPort "") "
HEALTH_PID="$(port_pid "$CURRENT_PORT" || true)"
if [ "$HEALTH_PID" != "$RECORDED_PID" ] && ! asterism_pid "$HEALTH_PID" "$APP_HOME/app/dist/daemon/main.js"; then HEALTH_PID=""; fi
SERVICE_PIDS=" $UNIT_PID $RECORDED_PID $HEALTH_PID "
# A unit that is starting or restarting (a start that keeps failing) has no sessions to ask
# about, but must stop before its files change.
case "$UNIT_STATE" in inactive | failed | "") SERVICE_UP=0 ;; *) SERVICE_UP=1 ;; esac
if [ -n "$RECORDED_PID" ] || [ -n "$HEALTH_PID" ]; then
  WAS_RUNNING=1
elif [ "$UNIT_STATE" = active ] && asterism_pid "$UNIT_PID"; then
  # Running with no record and no answer yet, or a start that is failing: systemd calls both
  # active. One that fails ends within a second.
  sleep 2
  if asterism_pid "$UNIT_PID"; then WAS_RUNNING=1; fi
fi
if [ -d "$APP_HOME" ]; then OLD_VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$APP_HOME/app/package.json" 2>/dev/null | head -n 1 || true)"; fi

# The port the new copy will use must be free once this installation's service has stopped.
OTHER_PID="$(port_pid "$NEW_PORT" || true)"
if [ -n "$OTHER_PID" ]; then
  case "$SERVICE_PIDS" in
    *" $OTHER_PID "*) ;;
    *)
      if asterism_pid "$OTHER_PID"; then
        die "another Asterism of yours (pid $OTHER_PID), not the one installed in $APP_HOME, is using port $NEW_PORT. Stop it and try again; nothing was changed."
      fi
      die "port $NEW_PORT is used by another Asterism (another user's, or the host's under WSL). Choose another with --port; nothing was changed."
      ;;
  esac
elif port_open "$NEW_PORT"; then
  # Not an Asterism that answers; this installation's own only if its service runs and holds it.
  case "$OWN_PORTS" in *" $NEW_PORT "*) OWN=1 ;; *) OWN=0 ;; esac
  if [ "$OWN" -eq 0 ] || { [ "$WAS_RUNNING" -eq 0 ] && [ "$SERVICE_UP" -eq 0 ]; }; then
    die "port $NEW_PORT is used by another program. Stop it, or choose another port with --port; nothing was changed."
  fi
fi

# Run from a session of the service it updates, this installer would end with it, halfway.
inside_service() {
  case "$(cat /proc/self/cgroup 2>/dev/null || true)" in *"/$UNIT"*) return 0 ;; esac
  local pid=$$ _
  for _ in $(seq 1 64); do
    pid="$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null || true)"
    case "$pid" in '' | 0 | 1) return 1 ;; esac
    case "$SERVICE_PIDS" in *" $pid "*) return 0 ;; esac
  done
  return 1
}
if { [ "$WAS_RUNNING" -eq 1 ] || [ "$SERVICE_UP" -eq 1 ]; } && inside_service; then
  die "this runs inside a session of Asterism, which the update stops, and this installer with it. Run it from an SSH login instead; nothing was changed."
fi
if [ "$WAS_RUNNING" -eq 1 ] && [ "$FORCE" -ne 1 ]; then
  if [ -t 0 ]; then
    read -r -p "Asterism is running. Updating restarts it and ends the sessions running on this machine. Continue? [y/N] " answer
    case "$answer" in y | Y | yes | s | S | si) ;; *) die "cancelled; nothing was changed" ;; esac
  else
    die "Asterism is running. Run again with --force to update it (the sessions running on this machine end); nothing was changed."
  fi
fi

# ------------------------------------------------------------------ stop it
mkdir -p "$UNDO"
if [ -f "$DATA_DIR/config.json" ]; then cp -p "$DATA_DIR/config.json" "$UNDO/config.json"; fi
if [ -f "$UNIT_DIR/$UNIT" ]; then cp -p "$UNIT_DIR/$UNIT" "$UNDO/$UNIT"; fi
STAGE=stopped
if [ "$WAS_RUNNING" -eq 1 ] || [ "$SERVICE_UP" -eq 1 ]; then step "Stopping the running service"; fi
if user_systemd; then systemctl --user stop "$UNIT" 2>/dev/null || true; fi
# A copy started without systemd (asterism start, asterism serve).
for pid in $SERVICE_PIDS; do stop_pid "$pid"; done
for _ in $(seq 1 40); do
  port_open "$NEW_PORT" || break
  sleep 0.25
done
if port_open "$NEW_PORT"; then die "port $NEW_PORT is still in use after Asterism stopped; the update was not installed"; fi

# ------------------------------------------------------------------ files
step "Installing Asterism $VERSION into $APP_HOME"
STAGE=swapped
if [ -d "$APP_HOME" ]; then mv "$APP_HOME" "$OLD"; fi
mv "$NEW" "$APP_HOME"
NODE="$APP_HOME/runtime/bin/node"
MAIN="$APP_HOME/app/dist/daemon/main.js"
JS="$NODE"

mkdir -p "$BIN_DIR"
ln -sf "$APP_HOME/asterism" "$BIN_DIR/asterism"

# ------------------------------------------------------------------ configuration
step "Configuring"
mkdir -p "$DATA_DIR/logs"
chmod 700 "$DATA_DIR"
# The service creates config.json with fresh tokens; then the options are applied. url writes it
# before it looks at the port. When an Asterism that is not this account's holds the port the file
# names (the one an install moving to --port leaves), url refuses to print the sign-in link, which
# is not needed here: what it says on stderr is shown only if config.json is still not there.
said="$(ASTERISM_HOME="$DATA_DIR" "$NODE" "$MAIN" url 2>&1 >/dev/null)" || true
[ -f "$DATA_DIR/config.json" ] || die "could not create $DATA_DIR/config.json${said:+: $said}"
if [ -n "$PORT" ] || [ "$LOCAL_ONLY" -eq 1 ]; then
  "$NODE" -e '
    const fs = require("fs");
    const [file, port, localOnly] = process.argv.slice(1);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (port) cfg.port = Number(port);
    if (localOnly === "1") cfg.bindTailscale = false;
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  ' "$DATA_DIR/config.json" "$PORT" "$LOCAL_ONLY"
fi
PORT="$(json_value "$DATA_DIR/config.json" port 7420)"
REMOTE="$(json_value "$DATA_DIR/config.json" bindTailscale true)"
info "Data and logs: $DATA_DIR"
info "Port: $PORT; remote access over Tailscale: $([ "$REMOTE" = true ] && echo on || echo off)"

# ------------------------------------------------------------------ start
LINGER_OK=1
if [ "$AUTOSTART" -eq 1 ]; then
  step "Starting Asterism now and at every boot (systemd user service $UNIT)"
  # Lingering starts this user's service manager at boot and keeps it running after the
  # last login ends; without it the service and every agent stop when you log out.
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]; then
    # Allowed for your own user on most systems. Where polkit wants a password, fail at once
    # (the warning below gives the root command) instead of waiting at a hidden prompt.
    loginctl --no-ask-password enable-linger "$(id -un)" >/dev/null 2>&1 || true
  fi
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]; then
    LINGER_OK=0
  fi
  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
    # Lingering has just started the manager: its runtime folder appears in a moment.
    for _ in $(seq 1 20); do [ -S "$RUNTIME_DIR/bus" ] && break; sleep 0.25; done
    if [ -d "$RUNTIME_DIR" ]; then export XDG_RUNTIME_DIR="$RUNTIME_DIR"; fi
  fi
  if ! user_systemd; then
    if [ "$LINGER_OK" -eq 0 ]; then
      die "systemd cannot run services for $(id -un) yet. As root, run:  loginctl enable-linger $(id -un)   then run this installer again."
    fi
    die "cannot reach the systemd user service manager for $(id -un) (log in again over SSH and run this installer again, or use --no-autostart)"
  fi
  unit_value() { printf '%s' "$1" | sed -e 's/%/%%/g' -e 's/\\/\\\\/g' -e 's/"/\\"/g'; } # inside "..."
  unit_path() { printf '%s' "$1" | sed -e 's/%/%%/g'; }
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_DIR/$UNIT" <<EOF
[Unit]
Description=Asterism: interactive Claude Code and Codex sessions, managed from your other machines
Documentation=https://github.com/dev-foundations/asterism
# A start that cannot succeed (config.json broken by a hand edit, another program on the
# port) is tried 5 times in a minute, then left stopped until "asterism start".
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
ExecStart="$(unit_value "$NODE")" "$(unit_value "$MAIN")" serve
WorkingDirectory=$(unit_path "$DATA_DIR")
Environment="ASTERISM_HOME=$(unit_value "$DATA_DIR")"
# Restart after a crash; "asterism stop" ends it with success and it stays stopped.
Restart=on-failure
RestartSec=3
# A program of one session killed for lack of memory (a build, a test run) ends alone;
# systemd's default would stop the service, and every session with it. Older systemd
# (before 243) does not know the setting and never stopped the service for it.
OOMPolicy=continue
# No task limit of its own, like a login session: systemd's default for a user service (15%
# of the system's) would be shared by every agent session, as they all run inside this one.
# The user's own limit, which their logins share too, still applies.
TasksMax=infinity
# Only the service gets the stop signal, so it ends its sessions in order and keeps what
# Resume needs; anything still running afterwards is killed.
KillMode=mixed
TimeoutStopSec=30
StandardOutput=null
StandardError=journal

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT" >/dev/null 2>&1 || die "systemctl could not enable $UNIT_DIR/$UNIT"
  # After 5 failed starts in a minute systemd refuses to start it at all until this.
  systemctl --user reset-failed "$UNIT" 2>/dev/null || true
  systemctl --user restart "$UNIT" || die "systemctl could not start $UNIT (see: journalctl --user -u $UNIT)"
else
  step "Starting Asterism now (no service: --no-autostart)"
  if [ -f "$UNIT_DIR/$UNIT" ]; then
    if user_systemd; then
      systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true
    fi
    rm -f "$UNIT_DIR/$UNIT"
    if user_systemd; then systemctl --user daemon-reload || true; fi
  fi
  "$APP_HOME/asterism" start >/dev/null
fi
for _ in $(seq 1 60); do healthy "$PORT" && break; sleep 0.5; done
healthy "$PORT" || die "Asterism $VERSION did not start; see $DATA_DIR/logs/daemon.log and: journalctl --user -u $UNIT"
RUNNING="$(health "$PORT" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p' || true)"
[ "$RUNNING" = "$VERSION" ] || die "port $PORT answers as Asterism $RUNNING, not $VERSION"
# It runs: only now is the previous copy no longer needed.
STAGE=finished
rm -rf "$OLD" "$UNDO"

# ------------------------------------------------------------------ summary
echo
printf '\033[32mAsterism %s is installed and running on %s.\033[0m\n' "$VERSION" "$OS_NAME"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    # Ubuntu's and Debian's ~/.profile add ~/.local/bin at login once it exists, so a new
    # login is all it takes there. Ask the login shell instead of guessing from its files.
    # shellcheck disable=SC2016
    LOGIN_PATH="$(timeout 5 "${SHELL:-/bin/sh}" -l -c 'printf "%s" "$PATH"' </dev/null 2>/dev/null || true)"
    case ":$LOGIN_PATH:" in
      *":$BIN_DIR:"*) echo "  (The asterism command works from your next login; until then run $BIN_DIR/asterism.)" ;;
      *) echo "  ($BIN_DIR is not on this shell's PATH: run $BIN_DIR/asterism, or add the folder to PATH in ~/.profile.)" ;;
    esac ;;
esac
if [ "$AUTOSTART" -eq 1 ] && [ "$LINGER_OK" -eq 0 ]; then
  echo
  warn "Lingering is off for $(id -un), so Asterism and its sessions stop when you log out."
  warn "To keep it running with nobody logged in, run as root:  loginctl enable-linger $(id -un)"
fi
if [ "$(id -u)" -eq 0 ]; then
  echo
  warn "Asterism runs as root here, and so does every agent it starts: they can change anything"
  warn "on this machine. A regular user is safer (Claude Code also refuses to skip its"
  warn "permission prompts as root)."
fi
if [ -r /etc/ufw/ufw.conf ] && grep -qi '^ENABLED=yes' /etc/ufw/ufw.conf && [ "$REMOTE" = true ]; then
  echo
  warn "The ufw firewall is on: let Tailscale peers reach Asterism with"
  warn "  sudo ufw allow in on tailscale0 to any port $PORT proto tcp"
fi

TS_JSON=""
if [ "$REMOTE" = true ]; then
  for cli in "$(command -v tailscale 2>/dev/null || true)" /usr/bin/tailscale /usr/local/bin/tailscale; do
    [ -n "$cli" ] && [ -x "$cli" ] || continue
    TS_JSON="$("$cli" status --json 2>/dev/null || true)"
    [ -n "$TS_JSON" ] && break
  done
fi
ts_self() { # ts_self name|tagged
  printf '%s' "$TS_JSON" | "$NODE" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const self = JSON.parse(s).Self || {};
        process.stdout.write(process.argv[1] === "tagged" ? ((self.Tags || []).length ? "yes" : "") : (self.DNSName || "").split(".")[0]);
      } catch {}
    });' "$1" 2>/dev/null || true
}
TS_NAME="$(ts_self name)"
TAGGED="$(ts_self tagged)"
if [ "$TAGGED" = yes ]; then
  echo
  warn "This machine is a tagged Tailscale device, so it has no Tailscale user to compare callers"
  warn "with. To manage it from your PC, list your Tailscale login in \"allowedLogins\" under"
  warn "\"tailscale\" in $DATA_DIR/config.json, then: asterism stop; asterism start"
fi
if [ -n "$HUB" ]; then
  echo
  step "Asking $HUB to manage this machine"
  if "$APP_HOME/asterism" join "$HUB"; then
    printf '\033[32m  Done: open Asterism on %s and this machine is in its list.\033[0m\n' "$HUB"
  else
    echo "  Not joined yet. Fix the reason above, then run:  asterism join $HUB"
  fi
elif [ "$REMOTE" = true ]; then
  echo
  if [ -n "$TS_NAME" ]; then
    printf "\033[33mTo use this machine from your PC: open Asterism there, Machines > Add machine, and add '%s'.\033[0m\n" "$TS_NAME"
  else
    printf '\033[33mTailscale is not running here: install it and sign in (tailscale up), then add this machine from Machines > Add machine on the PC you work from.\033[0m\n'
  fi
else
  echo "  Remote access is off (--local-only): open it on this machine with  asterism open"
fi
