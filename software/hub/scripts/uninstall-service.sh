#!/bin/zsh
# Stop the hub service and remove it from login items. Data in data/ is left alone.
LABEL="local.presence-hub"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "Stopped." || echo "Not running."
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist" && echo "Removed $LABEL."
