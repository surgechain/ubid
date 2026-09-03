#!/usr/bin/env bash
# Run the Shopify test double under a recorded pid. Never pattern-kill: the pid
# this wrote is the only process this script will ever stop.
set -u
PIDFILE=/tmp/shopify-sim.pid
LOG=/tmp/shopify-sim.log
SIM=/home/administrator/mercur/ops/shopify-sim-server.mjs
ENVF=/home/administrator/mercur/apps/api/.env

case "${1:-status}" in
  start)
    if [ -f "$PIDFILE" ] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; then
      echo "already running pid $(cat $PIDFILE)"; exit 0
    fi
    set -a; . "$ENVF"; set +a
    setsid node "$SIM" >"$LOG" 2>&1 < /dev/null &
    echo $! > "$PIDFILE"
    sleep 1
    echo "started pid $(cat $PIDFILE)"
    ;;
  stop)
    if [ -f "$PIDFILE" ]; then
      PID=$(cat "$PIDFILE")
      # Confirm the recorded pid really is our simulator before signalling it.
      if kill -0 "$PID" 2>/dev/null && tr "\0" " " < /proc/$PID/cmdline | grep -q shopify-sim-server; then
        kill "$PID"; echo "stopped $PID"
      else
        echo "recorded pid $PID is not the simulator; refusing to signal it"
      fi
      rm -f "$PIDFILE"
    else echo "no pidfile"; fi
    ;;
  status)
    if [ -f "$PIDFILE" ] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; then
      echo "running pid $(cat $PIDFILE)"
    else echo "not running"; fi
    ;;
esac
