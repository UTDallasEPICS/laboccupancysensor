#!/bin/zsh
# Run the hub at login and keep it running (macOS LaunchAgent). Undo with uninstall-service.sh.
# Settings: any PRESENCE_* variables set when you run this are saved into the service, e.g.
#   PRESENCE_HOST=0.0.0.0 PRESENCE_INGEST_KEY=<presence_key> hub/scripts/install-service.sh
# Run it again with new values to change them.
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

# PRESENCE_* settings from this shell, XML-escaped, for the plist's EnvironmentVariables.
xml() { local v="${1//&/&amp;}"; v="${v//</&lt;}"; print -r -- "${v//>/&gt;}"; }
ENVXML=""
for kv in ${(f)"$(env | grep '^PRESENCE_' || true)"}; do
  [[ -z "$kv" ]] && continue
  ENVXML+="    <key>$(xml "${kv%%=*}")</key><string>$(xml "${kv#*=}")</string>"$'\n'
done

mkdir -p "$ROOT/data" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$HUB/src/index.js</string></array>
  <key>WorkingDirectory</key><string>$HUB</string>
  <key>EnvironmentVariables</key>
  <dict>
$ENVXML  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$ROOT/data/hub.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/hub.log</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST"   # it can hold the ingest key
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. The hub now starts at login: http://127.0.0.1:8765  (log: $ROOT/data/hub.log)"
if [[ -n "$ENVXML" ]]; then echo "Saved settings: $(env | grep '^PRESENCE_' | cut -d= -f1 | tr '\n' ' ')"; fi
