#!/usr/bin/env bash
# Container entrypoint: Xvfb -> Chrome -> x11vnc -> cdp-manage (PID 1 duties).
#
# Ported from chrome-gui-xvfb.sh. The hard-won rules it keeps:
#   - Never SIGKILL Chrome. A SIGKILL'd profile (LevelDB + Singleton*) comes
#     back wedged: instant SIGTRAP core dump with only "tag not found". SIGTERM
#     lets Chrome flush. Escalate to KILL only after a 15 s grace period.
#   - Never `pkill -f <pattern>`: the pattern matches the invoking shell's own
#     command line and kills the caller. Track PIDs explicitly.
#   - Never bind CDP or x11vnc to anything but loopback. With network_mode:
#     host, 0.0.0.0 here would be the whole LAN. Only cdp-manage (9300) is
#     meant to be reachable, and the host iptables allowlist guards that.
set -uo pipefail

DISPLAY_NUM="${CDP_GUI_DISPLAY:-:95}"
SCREEN="${CDP_GUI_SCREEN:-1400x900x24}"
CDP_PORT="${CDP_GUI_PORT:-9222}"
VNC_PORT="${CDP_GUI_VNC_PORT:-5901}"
PROFILE="${CDP_GUI_PROFILE:-/profile}"
FBDIR="${CDP_GUI_FBDIR:-/tmp/xvfb}"
MGMT_PORT="${MGMT_PORT:-9300}"
# Without -nolisten tcp Xvfb would open a TCP listener on all interfaces.
XVFB_FLAGS="${CDP_GUI_XVFB_FLAGS:--nolisten tcp -noreset}"

log() { printf '%s entrypoint: %s\n' "$(date -Is)" "$*" >&2; }

XVFB_PID=""; CHROME_PID=""; VNC_PID=""; MGMT_PID=""

shutdown() {
  log "shutting down (TERM, never KILL)"
  # cdp-manage first so its SSE clients and relays close before the browser
  # they point at disappears.
  for pid in "$MGMT_PID" "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
    [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null
  done
  for _ in $(seq 1 15); do
    alive=0
    for pid in "$MGMT_PID" "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
      [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && alive=1
    done
    [ "$alive" -eq 0 ] && return
    sleep 1
  done
  log "graceful shutdown timed out; escalating"
  for pid in "$MGMT_PID" "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
    [ -n "$pid" ] && kill -KILL "$pid" 2>/dev/null
  done
}
trap shutdown EXIT INT TERM

# A stale X lock from an unclean exit blocks Xvfb and looks like a hang.
if [ -e "/tmp/.X${DISPLAY_NUM#:}-lock" ] && ! pgrep -f "Xvfb ${DISPLAY_NUM}" >/dev/null; then
  log "removing stale X lock for ${DISPLAY_NUM}"
  rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"
fi

mkdir -p "$FBDIR"

# -fbdir makes Xvfb mmap its framebuffer to a file. server.mjs reads that file
# for /api/desktop/screenshot, which is why the image needs no ffmpeg and no
# xwd: one read plus a zlib PNG encode, no subprocess at all.
log "starting Xvfb ${DISPLAY_NUM} ${SCREEN} (fbdir=${FBDIR})"
# shellcheck disable=SC2086
Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN" $XVFB_FLAGS -fbdir "$FBDIR" >/dev/null 2>&1 &
XVFB_PID=$!

# Wait for the socket rather than sleeping a guessed amount.
for _ in $(seq 1 50); do
  [ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ] && break
  sleep 0.2
done
if [ ! -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then
  log "FATAL: Xvfb ${DISPLAY_NUM} never created its socket"
  exit 1
fi
log "Xvfb ready on ${DISPLAY_NUM}"

mkdir -p "$PROFILE"

# Stock Chrome runs its own namespace sandbox. Disabling it is both a security
# loss and a fingerprint tell (some detectors probe for it), so it stays on
# unless explicitly forced.
SANDBOX_FLAGS=()
if [ "${CDP_GUI_NO_SANDBOX:-0}" = "1" ]; then
  SANDBOX_FLAGS+=(--no-sandbox)
  log "sandbox disabled by CDP_GUI_NO_SANDBOX=1"
fi

CHROME_FLAGS=(
  "--remote-debugging-port=${CDP_PORT}"
  "--remote-debugging-address=127.0.0.1"
  "--remote-allow-origins=*"
  "--user-data-dir=${PROFILE}"
  --no-first-run
  --no-default-browser-check
  # /dev/shm is tiny in containers and Chrome crashes on it under load. The
  # host also has only ~7 GiB available with swap already in use, so give
  # Chrome /tmp rather than a 1 GB shm mount.
  --disable-dev-shm-usage
  --ozone-platform=x11
  --disable-features=Translate,MediaRouter
  --disable-background-timer-throttling
  --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding
  --window-size="${CDP_GUI_WINDOW:-1400,900}"
  --window-position=0,0
  "${SANDBOX_FLAGS[@]}"
  about:blank
)

log "starting Chrome on ${DISPLAY_NUM}, CDP 127.0.0.1:${CDP_PORT}"
DISPLAY="$DISPLAY_NUM" google-chrome "${CHROME_FLAGS[@]}" >/dev/null 2>&1 &
CHROME_PID=$!

# Chrome's main process stays alive even when the DevTools listener has not
# bound yet, so the socket is the real readiness test.
cdp_ready=0
for _ in $(seq 1 100); do
  if curl -sf --max-time 2 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    cdp_ready=1; break
  fi
  if ! kill -0 "$CHROME_PID" 2>/dev/null; then
    log "FATAL: Chrome exited before CDP came up (profile may be wedged)"
    log "hint: clear the profile volume and restart"
    exit 1
  fi
  sleep 0.3
done
if [ "$cdp_ready" -ne 1 ]; then
  log "FATAL: CDP never answered on ${CDP_PORT}"
  exit 1
fi
log "CDP ready on 127.0.0.1:${CDP_PORT}"

# -localhost keeps x11vnc on loopback inside the container; the only way in is
# cdp-manage's /vnc websocket relay, which is token-gated.
log "starting x11vnc on 127.0.0.1:${VNC_PORT}"
x11vnc -display "$DISPLAY_NUM" -rfbport "$VNC_PORT" -localhost -nopw \
  -forever -shared -noxdamage -repeat >/dev/null 2>&1 &
VNC_PID=$!

log "starting cdp-manage on ${MGMT_PORT}"
node /app/server.mjs &
MGMT_PID=$!

log "up: xvfb=${XVFB_PID} chrome=${CHROME_PID} vnc=${VNC_PID} mgmt=${MGMT_PID}"

# If any of the four dies, take the whole stack down so the restart policy
# brings it back cleanly rather than leaving an orphan X server or a control
# plane with no browser behind it.
while kill -0 "$CHROME_PID" 2>/dev/null \
   && kill -0 "$XVFB_PID" 2>/dev/null \
   && kill -0 "$MGMT_PID" 2>/dev/null; do
  sleep 5
done
log "a component exited; stopping stack for a clean restart"
exit 1
