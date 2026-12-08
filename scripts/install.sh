#!/bin/bash
# Installs Asterism on this Mac for the user running it. No administrator rights needed.
#
#   bash install.sh [--force] [--port N] [--local-only] [--no-autostart] [--hub <pc>]
#
#   --force         update without asking, even if Asterism is running (its sessions end)
#   --port N        use another port than 7420
#   --local-only    never accept connections from other machines (no Tailscale listener)
#   --no-autostart  do not start Asterism at login (no LaunchAgent)
#   --hub <pc>      also ask that PC (its Tailscale name) to manage this Mac
#
# What it does:
#   - copies the app to ~/.local/share/asterism and unpacks the bundled Node.js runtime there;
#   - keeps settings, tokens and logs in ~/Library/Application Support/Asterism;
#   - adds a LaunchAgent that starts the service when you log in, as your user, so each
#     CLI sees what it sees in Terminal: your PATH, your login, your config;
#   - links the `asterism` command into ~/.local/bin;
#   - starts the service and prints the name to add on the PC you work from.
# An update checks the new copy before it stops the running one; if the new one does not
# start, the previous one is kept and the installer says how to go back to it.
set -euo pipefail

LABEL="io.github.dev-foundations.asterism" # also in src/daemon/macos.ts
HERE="$(cd "$(dirname "$0")" && pwd -P)"
APP_HOME="$HOME/.local/share/asterism"
BIN_DIR="$HOME/.local/bin"
DATA_DIR="$HOME/Library/Application Support/Asterism"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

step() { printf '\033[36m==> %s\033[0m\n' "$1"; }
info() { printf '    %s\n' "$1"; }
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
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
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
[ "$(uname -s)" = "Darwin" ] || die "this package is for macOS"
[ -f "$HERE/PLATFORM" ] && [ -d "$HERE/app" ] || die "run the install.sh inside the extracted release folder"
WANT="$(sed 's/^darwin-//' "$HERE/PLATFORM" | tr -d '[:space:]')"
HAVE="$(uname -m)"
[ "$HAVE" = "$WANT" ] || die "this package is for $WANT Macs, but this Mac is $HAVE"
OS_VERSION="$(sw_vers -productVersion)"
OS_MAJOR="${OS_VERSION%%.*}"
OS_MINOR="$(printf '%s' "$OS_VERSION" | cut -d. -f2)"
if [ "$OS_MAJOR" -lt 13 ] || { [ "$OS_MAJOR" -eq 13 ] && [ "${OS_MINOR:-0}" -lt 5 ]; }; then
  die "Asterism needs macOS 13.5 or later (this Mac has $OS_VERSION)"
fi
case "$HERE/" in "$APP_HOME/"*) die "run the install.sh of the extracted release, not the installed copy" ;; esac
VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/app/package.json" | head -n 1)"

# Never through a proxy: with http_proxy set and no no_proxy, curl would send 127.0.0.1 to it.
# grep reads the whole answer (with -q it could stop curl early, a failure under pipefail).
health() { curl --noproxy '*' -fsS -m 2 "http://127.0.0.1:$1/healthz" 2>/dev/null | grep '"app":"asterism"'; }
healthy() { health "$1" >/dev/null; }
port_pid() { health "$1" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p'; }
# Is this an Asterism service process of this user (running main.js serve)? With a second
# argument, also one run from that main.js.
asterism_pid() { # asterism_pid <pid> [<main.js>]
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -ww -p "$1" -o command= 2>/dev/null || true)" in
    *"${2:-dist/daemon/main.js} serve"*) return 0 ;;
  esac
  return 1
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

# ------------------------------------------------------------------ the new copy, checked before anything stops
# Nothing outside the new copy changes until the running service is stopped, and the previous
# copy is removed only once the new one answers.
NEW="$APP_HOME.new.$$"
OLD="$APP_HOME.old.$$"
STAGE=prepare # prepare, stopped, swapped (the new copy is in place), finished
on_exit() {
  local status=$?
  # A second Ctrl-C, a terminal that has gone or output that goes nowhere must not cut this
  # short: signals ignored here (not caught) are ignored by the commands run below too.
  trap '' HUP INT TERM PIPE
  set +e
  rm -rf "$NEW"
  if [ "$STAGE" = stopped ] && [ -n "$RECORDED_PID$HEALTH_PID" ] && ! healthy "$CURRENT_PORT"; then
    printf '\033[33m    %s\033[0m\n' "Asterism is stopped and was not updated. Start it again with: \"$APP_HOME/asterism\" start" >&2
  fi
  if [ "$STAGE" = swapped ] && [ -d "$OLD" ]; then
    printf '\033[33m    %s\033[0m\n' "The previous version is kept in $OLD. To go back to it:" \
      "  launchctl bootout $DOMAIN/$LABEL; rm -rf \"$APP_HOME\" && mv \"$OLD\" \"$APP_HOME\" && \"$APP_HOME/asterism\" start" >&2
  fi
  exit "$status"
}
trap on_exit EXIT
# Ctrl-C or a closed terminal end the installer through on_exit too, with a failure status;
# the next signal is ignored from then on, so it cannot end on_exit before it begins.
trap 'trap "" HUP INT TERM PIPE; exit 129' HUP
trap 'trap "" HUP INT TERM PIPE; exit 130' INT
trap 'trap "" HUP INT TERM PIPE; exit 143' TERM
step "Preparing Asterism $VERSION"
NODE_TGZS=("$HERE"/runtime/node-v*-darwin-*.tar.gz)
NODE_TGZ="${NODE_TGZS[0]}"
[ -f "$NODE_TGZ" ] || die "the bundled Node.js runtime is missing from $HERE/runtime; nothing was changed"
(cd "$HERE/runtime" && shasum -a 256 -c SHA256SUMS >/dev/null) || die "the bundled Node.js runtime is damaged (checksum mismatch); nothing was changed"
mkdir -p "$(dirname "$APP_HOME")"
rm -rf "$NEW"
mkdir -p "$NEW/runtime"
cp -R "$HERE/app" "$NEW/app"
tar -xzf "$NODE_TGZ" -C "$NEW/runtime" --strip-components 1
# Only the node binary is needed, not npm and the headers.
rm -rf "$NEW/runtime/include" "$NEW/runtime/lib" "$NEW/runtime/share" "$NEW/runtime/bin/npm" "$NEW/runtime/bin/npx" "$NEW/runtime/bin/corepack"
cp "$HERE/uninstall.sh" "$NEW/uninstall.sh"
cat >"$NEW/asterism" <<EOF
#!/bin/sh
exec "$APP_HOME/runtime/bin/node" "$APP_HOME/app/dist/daemon/main.js" "\$@"
EOF
# Permissions do not survive every way of copying the release; node-pty needs its helper.
chmod 755 "$NEW/asterism" "$NEW/uninstall.sh" "$NEW/runtime/bin/node"
chmod 755 "$NEW"/app/node_modules/node-pty/prebuilds/darwin-*/spawn-helper
# A release downloaded with a browser is quarantined; the copy installed here is trusted.
xattr -dr com.apple.quarantine "$NEW" 2>/dev/null || true
JS="$NEW/runtime/bin/node"
"$JS" "$NEW/app/dist/daemon/main.js" version >/dev/null || die "this package does not run on this Mac (see the error above); nothing was changed"

# ------------------------------------------------------------------ the running copy
if json_broken "$DATA_DIR/config.json"; then
  die "$DATA_DIR/config.json is not valid JSON (a hand edit?). Fix it, or move it away to start over with a new identity and tokens (other machines then add this Mac again); nothing was changed"
fi
CURRENT_PORT="$(json_value "$DATA_DIR/config.json" port 7420)"
case "$CURRENT_PORT" in '' | *[!0-9]*) CURRENT_PORT=7420 ;; esac
NEW_PORT="${PORT:-$CURRENT_PORT}"
# The service's own record (daemon.json: its pid, also when config.json's port was edited
# since) as well as the port. Being loaded in launchd is not running: "asterism stop" leaves
# the LaunchAgent loaded.
RECORDED_PID="$(json_value "$DATA_DIR/daemon.json" pid "")"
asterism_pid "$RECORDED_PID" || RECORDED_PID=""
HEALTH_PID="$(port_pid "$CURRENT_PORT" || true)"
if [ "$HEALTH_PID" != "$RECORDED_PID" ] && ! asterism_pid "$HEALTH_PID" "$APP_HOME/app/dist/daemon/main.js"; then HEALTH_PID=""; fi
LOADED=0
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then LOADED=1; fi
OTHER_PID="$(port_pid "$NEW_PORT" || true)"
if [ -n "$OTHER_PID" ] && [ "$OTHER_PID" != "$RECORDED_PID" ] && [ "$OTHER_PID" != "$HEALTH_PID" ]; then
  die "another Asterism (pid $OTHER_PID), not the one installed in $APP_HOME, is using port $NEW_PORT. Stop it, or choose another port with --port; nothing was changed."
fi
if [ -n "$RECORDED_PID$HEALTH_PID" ]; then
  # Run from a session of the service it updates, this installer would end with it, halfway.
  pid=$$
  for _ in $(seq 1 64); do
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
    case "$pid" in '' | 0 | 1) break ;; esac
    if [ "$pid" = "$RECORDED_PID" ] || [ "$pid" = "$HEALTH_PID" ]; then
      die "this runs inside a session of Asterism, which the update stops, and this installer with it. Run it from Terminal or an SSH login instead; nothing was changed."
    fi
  done
  if [ "$FORCE" -ne 1 ]; then
    if [ -t 0 ]; then
      read -r -p "Asterism is running. Updating restarts it and ends the sessions running on this Mac. Continue? [y/N] " answer
      case "$answer" in y | Y | yes | s | S | si) ;; *) die "cancelled; nothing was changed" ;; esac
    else
      die "Asterism is running. Run again with --force to update it (the sessions running on this Mac end); nothing was changed."
    fi
  fi
fi

# ------------------------------------------------------------------ stop it
if [ -n "$RECORDED_PID$HEALTH_PID" ] || [ "$LOADED" -eq 1 ]; then step "Stopping the running service"; fi
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
STAGE=stopped
if asterism_pid "$RECORDED_PID" || asterism_pid "$HEALTH_PID"; then
  # A copy started without launchd (asterism serve).
  if [ -x "$APP_HOME/asterism" ]; then "$APP_HOME/asterism" stop >/dev/null 2>&1 || true; fi
  for _ in $(seq 1 120); do
    asterism_pid "$RECORDED_PID" || asterism_pid "$HEALTH_PID" || break
    sleep 0.25
  done
  if asterism_pid "$RECORDED_PID" || asterism_pid "$HEALTH_PID"; then
    die "Asterism did not stop within 30 seconds; the update was not installed. Run this installer again in a moment."
  fi
fi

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
if [ "$AUTOSTART" -eq 1 ]; then
  step "Starting Asterism now and at every login (LaunchAgent $LABEL)"
  xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  mkdir -p "$(dirname "$PLIST")"
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$NODE")</string>
    <string>$(xml "$MAIN")</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$DATA_DIR")</string>
  <key>RunAtLoad</key><true/>
  <!-- Restart after a crash; "asterism stop" ends it with success and it stays stopped. -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <!-- Normal priority for the service and the agents it starts. -->
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$(xml "$DATA_DIR/logs/service.log")</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" >/dev/null || die "could not write $PLIST"
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST" || die "launchctl could not load $PLIST"
else
  step "Starting Asterism now (not at login: --no-autostart)"
  if [ -f "$PLIST" ]; then
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
  fi
  "$APP_HOME/asterism" start >/dev/null
fi
for _ in $(seq 1 60); do healthy "$PORT" && break; sleep 0.5; done
healthy "$PORT" || die "Asterism $VERSION did not start; see $DATA_DIR/logs/daemon.log and $DATA_DIR/logs/service.log"
RUNNING="$(health "$PORT" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p' || true)"
[ "$RUNNING" = "$VERSION" ] || die "port $PORT answers as Asterism $RUNNING, not $VERSION"
# It runs: only now is the previous copy no longer needed.
STAGE=finished
rm -rf "$OLD"

# ------------------------------------------------------------------ summary
echo
printf '\033[32mAsterism %s is installed and running.\033[0m\n' "$VERSION"
echo "  Open it on this Mac:  asterism open"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "  ($BIN_DIR is not on your PATH yet: run $BIN_DIR/asterism, or add it to ~/.zprofile.)" ;;
esac
if [ "$(/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null | grep -c enabled)" -gt 0 ]; then
  echo "  The macOS firewall is on: if it asks whether \"node\" may accept incoming connections, click Allow."
fi
if [ -n "$HUB" ]; then
  echo
  step "Asking $HUB to manage this Mac"
  if "$APP_HOME/asterism" join "$HUB"; then
    printf '\033[32m  Done: open Asterism on %s and this Mac is in its list.\033[0m\n' "$HUB"
  else
    echo "  Not joined yet. Fix the reason above, then run:  asterism join $HUB"
  fi
elif [ "$REMOTE" = true ]; then
  TS_NAME=""
  for cli in /usr/local/bin/tailscale /opt/homebrew/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
    [ -x "$cli" ] || continue
    TS_NAME="$(TAILSCALE_BE_CLI=1 "$cli" status --json 2>/dev/null | "$NODE" -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { process.stdout.write(((JSON.parse(s).Self || {}).DNSName || "").split(".")[0]); } catch {}
      });' || true)"
    [ -n "$TS_NAME" ] && break
  done
  echo
  if [ -n "$TS_NAME" ]; then
    printf "\033[33mTo use this Mac from another PC: open Asterism there, Machines > Add machine, and add '%s'.\033[0m\n" "$TS_NAME"
  else
    printf '\033[33mTailscale is not running on this Mac: start it and sign in, then add this Mac from Machines > Add machine on the PC you work from.\033[0m\n'
  fi
fi
