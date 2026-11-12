#!/bin/zsh
# Serve viewer.html on localhost (so Chrome remembers the USB permission) and open it.
cd "$(dirname "$0")"
PORT=8765
if ! lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1 &
  sleep 0.5
fi
open -a "Google Chrome" "http://localhost:$PORT/viewer.html${1:+?$1}"
