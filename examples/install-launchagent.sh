#!/bin/sh
set -eu
LABEL=com.plaud-notes-to-notion
NODE=$(command -v node)
BIN=${1:-$(npm root -g)/plaud-notes-to-notion/bin/plaud-notes-to-notion.js}
DIR=$(cd "$(dirname "$0")" && pwd)
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
test -f "$BIN" || { echo "Not found: $BIN" >&2; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents"
sed -e "s#REPLACE_NODE#$NODE#" -e "s#REPLACE_BIN#$BIN#" -e "s#REPLACE_HOME#$HOME#g" "$DIR/$LABEL.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
WAIT=75
while launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; do
  WAIT=$((WAIT - 1))
  test "$WAIT" -gt 0 || { echo "The old $LABEL did not exit; nothing was loaded." >&2; exit 1; }
  sleep 1
done
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Loaded $LABEL → $NODE $BIN run"
