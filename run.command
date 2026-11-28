#!/bin/bash
# Double-click to open SunRun in the browser. Close the Terminal window to stop it.
# Port 8790, because Homing.app owns 8765.
cd "$(dirname "$0")/app" || exit 1
PORT=8790
( sleep 1; open "http://127.0.0.1:$PORT/" ) &
exec python3 -m http.server "$PORT" --bind 127.0.0.1
