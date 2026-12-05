#!/bin/bash
# Removes Asterism from this Linux machine: the service, the app and the command.
#
#   bash ~/.local/lib/asterism/uninstall.sh [--remove-data]
#
#   --remove-data   also delete settings, tokens, the machine list and logs
#                   (~/.local/share/asterism)
#
# Lingering stays as it is (other services of yours may need it); turn it off with
#   loginctl disable-linger "$USER"
set -euo pipefail

UNIT="asterism.service"
APP_HOME="$HOME/.local/lib/asterism"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/asterism"
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"

REMOVE_DATA=0
case "${1:-}" in
  --remove-data) REMOVE_DATA=1 ;;
  "") ;;
  -h | --help)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "uninstall.sh: unknown option: $1" >&2
    exit 1
    ;;
esac

RUNTIME_DIR="/run/user/$(id -u)"
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "$RUNTIME_DIR" ]; then export XDG_RUNTIME_DIR="$RUNTIME_DIR"; fi
user_systemd() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }

echo "==> Stopping Asterism (the sessions running on this machine end)"
if user_systemd; then systemctl --user disable --now "$UNIT" >/dev/null 2>&1 || true; fi
# A copy started without systemd.
if [ -x "$APP_HOME/asterism" ]; then "$APP_HOME/asterism" stop >/dev/null 2>&1 || true; fi
if [ -f "$UNIT_FILE" ]; then
  rm -f "$UNIT_FILE"
  if user_systemd; then systemctl --user daemon-reload || true; fi
fi

echo "==> Removing $APP_HOME"
LINK="$HOME/.local/bin/asterism"
if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$APP_HOME/asterism" ]; then rm -f "$LINK"; fi
rm -rf "$APP_HOME"

if [ "$REMOVE_DATA" -eq 1 ]; then
  echo "==> Removing settings, tokens and logs ($DATA_DIR)"
  rm -rf "$DATA_DIR"
else
  echo "    Settings, tokens and logs stay in $DATA_DIR (--remove-data deletes them)."
fi
echo "Asterism is uninstalled."
