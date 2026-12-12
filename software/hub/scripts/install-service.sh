#!/bin/zsh
# Run the hub at login and keep it running (macOS LaunchAgent). Undo with uninstall-service.sh.
set -e
HUB="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(dirname "$HUB")"
NODE="$(command -v node)"
LABEL="local.presence-hub"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

[[ -z "$NODE" ]] && { echo "node not found on PATH"; exit 1; }

# Background services can't read Desktop/Documents/Downloads without Full Disk Access.
case "$ROOT" in
  "$HOME/Desktop"*|"$HOME/Documents"*|"$HOME/Downloads"*)
    echo "This project is in a folder macOS protects from background services:"
    echo "  $ROOT"
    echo "Either move it (e.g. to ~/presence) and run this script from there, or give"
    echo "  $NODE"
    echo "Full Disk Access in System Settings › Privacy & Security, then re-run with --force."
    [[ "$1" == "--force" ]] || exit 1 ;;
esac

mkdir -p "$ROOT/data" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$HUB/src/index.js</string></array>
  <key>WorkingDirectory</key><string>$HUB</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$ROOT/data/hub.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/hub.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. The hub now starts at login: http://127.0.0.1:8765  (log: $ROOT/data/hub.log)"
