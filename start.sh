#!/usr/bin/env bash
# Start (or confirm) the Trivia Game server, detached, with a recorded PID.
# Safe to run repeatedly: exits early if the port already answers.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${TRIVIA_PORT:-8970}"
LOG="${TRIVIA_LOG:-$(dirname "$0")/data/server.log}"
mkdir -p "$(dirname "$LOG")" data

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3<&-; }

if port_open "$PORT"; then
  echo "[start] already listening on :$PORT"
  exit 0
fi

if [ -f data/server.pid ]; then
  old=$(cat data/server.pid 2>/dev/null || true)
  if [ -n "${old}" ] && [ -d "/proc/$old" ]; then
    cwd=$(readlink -f "/proc/$old/cwd" 2>/dev/null || true)
    [ "$cwd" = "$(pwd)" ] && kill "$old" 2>/dev/null || true
  fi
fi

TRIVIA_PORT="$PORT" setsid nohup node server.mjs >>"$LOG" 2>&1 </dev/null &
echo $! > data/server.pid

for _ in $(seq 1 40); do
  sleep 0.25
  if port_open "$PORT"; then
    echo "[start] trivia up on :$PORT (pid $(cat data/server.pid))"
    exit 0
  fi
done

echo "[start] ERROR: server did not come up on :$PORT — see $LOG" >&2
exit 1
