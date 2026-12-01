#!/bin/bash
# Removes Asterism from this Mac: the service, the LaunchAgent, the app and the command.
#
#   bash ~/.local/share/asterism/uninstall.sh [--remove-data]
#
#   --remove-data   also delete settings, tokens, the machine list and logs
#                   (~/Library/Application Support/Asterism)
set -euo pipefail

LABEL="io.github.dev-foundations.asterism"
APP_HOME="$HOME/.local/share/asterism"
DATA_DIR="$HOME/Library/Application Support/Asterism"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

REMOVE_DATA=0
case "${1:-}" in
  --remove-data) REMOVE_DATA=1 ;;
  "") ;;
  -h | --help)
    sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "uninstall.sh: unknown option: $1" >&2
    exit 1
    ;;
esac

echo "==> Stopping Asterism (the sessions running on this Mac end)"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# A copy started without launchd.
if [ -x "$APP_HOME/asterism" ]; then "$APP_HOME/asterism" stop >/dev/null 2>&1 || true; fi
rm -f "$PLIST"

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
