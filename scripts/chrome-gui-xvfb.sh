#!/usr/bin/env bash
# chrome-gui-xvfb.sh - run a real GUI Chrome on a virtual X display.
#
# Why this exists:
#   The old chrome-headless.service ran chrome-headless-shell as root on :9222.
#   That gave a CDP endpoint but no real browser window, no real viewport, no
#   chrome:// targets, and no way for a human to look at what the automation
#   was seeing when a site threw a captcha or an interstitial.
#
#   The replacement must satisfy three requirements that pull against each other:
#     1. Full GUI Chrome (real window, real renderer, real targets)
#     2. Usable after a reboot even before user "server" has logged in
#     3. Default browser for CDP on :9222, retiring the headless shell
#
#   Requirement 2 is the hard one. Chrome on the GNOME desktop (:0) needs the
#   Wayland/Xwayland session, which only exists after login. So we bring our own
#   X server: Xvfb on :95. Chrome then talks to that, gets a genuine window, and
#   starts at boot with no session dependency at all.
#
#   Xvfb is a real X server, not a shim. Chrome runs its normal X11 path
#   (--ozone-platform=x11), so everything that differs between headless and
#   headed behaves like headed: real window sizing, real compositor path,
#   chrome://webui targets, captcha widgets that check for a visible surface.
#
#   x11vnc attaches to :95 so a human can watch/intervene remotely (RDP to 3389
#   shows the *desktop* session, which is a different display; use VNC on 5901).
#
# Hard lessons baked in:
#   - Never SIGKILL Chrome. A SIGKILL'd profile (LevelDB + Singleton*) comes back
#     wedged: instant SIGTRAP/TRAP core-dump with only "tag not found" in the log.
#     If that happens the only fix is a fresh --user-data-dir. Stop with SIGTERM.
#   - Never `pkill -f <pattern>` from a script: the pattern matches the invoking
#     shell's own command line and kills the caller. Track PIDs explicitly.
set -uo pipefail

DISPLAY_NUM="${CDP_GUI_DISPLAY:-:95}"
SCREEN="${CDP_GUI_SCREEN:-1400x900x24}"
CDP_PORT="${CDP_GUI_PORT:-9222}"
PROFILE="${CDP_GUI_PROFILE:-/home/server/.cache/chrome-xvfb-cdp}"
# Binary selection matters for fingerprinting, not just for rendering.
#
# Google Chrome stable is the default. Chrome for Testing ships with a visible
# "only for automated testing" banner, a Chrome-for-Testing version banner in the
# UI, and a distinctly different Client Hints brand order: on 153 the brands
# report as ['Google Chrome', 'Chromium', 'Not_A Brand'], whereas stock Chrome
# reports ['Chromium', 'Not.A/Brand', 'Google Chrome']. "Not_A Brand" with an
# underscore is the automation flavour; real Chrome uses "Not.A/Brand" with
# periods and lists it earlier. Sites that fingerprint Client Hints read that
# difference directly, so CFT gets challenged where stock Chrome does not.
#
# Therefore: prefer stock Chrome, keep CFT as an explicit fallback only.
if [ -n "${CDP_GUI_BIN:-}" ]; then
  CHROME="$CDP_GUI_BIN"
elif [ -x /usr/bin/google-chrome ]; then
  CHROME=/usr/bin/google-chrome
elif [ -x /opt/google/chrome/chrome ]; then
  CHROME=/opt/google/chrome/chrome
else
  CHROME=/opt/chrome-for-testing/chrome-linux64/chrome
  log "WARNING: falling back to Chrome for Testing; sites may fingerprint it"
fi
VNC_PORT="${CDP_GUI_VNC_PORT:-5901}"
VNC_ENABLE="${CDP_GUI_VNC:-1}"

XVFB_PID=""
CHROME_PID=""
VNC_PID=""

log() { printf '%s chrome-gui-xvfb: %s\n' "$(date -Is)" "$*" >&2; }

cleanup() {
  log "shutting down (TERM, never KILL - see header)"
  # SIGTERM Chrome so it flushes its profile; SIGKILL wedges the profile.
  for pid in "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
    [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null
  done
  # Give Chrome up to 15s to exit cleanly before escalating.
  for _ in $(seq 1 15); do
    alive=0
    for pid in "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
      [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && alive=1
    done
    [ "$alive" -eq 0 ] && return
    sleep 1
  done
  log "graceful shutdown timed out; escalating"
  for pid in "$VNC_PID" "$CHROME_PID" "$XVFB_PID"; do
    [ -n "$pid" ] && kill -KILL "$pid" 2>/dev/null
  done
}
trap cleanup EXIT INT TERM

# A stale X lock from an unclean exit blocks Xvfb and looks like a hang.
if [ -e "/tmp/.X${DISPLAY_NUM#:}-lock" ] && ! pgrep -f "Xvfb ${DISPLAY_NUM}" >/dev/null; then
  log "removing stale X lock for ${DISPLAY_NUM}"
  rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"
fi

log "starting Xvfb ${DISPLAY_NUM} ${SCREEN}"
Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN" -nolisten tcp -noreset >/dev/null 2>&1 &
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

# Sandbox: stock Chrome runs its own namespace sandbox and ships an AppArmor
# profile, so --no-sandbox is not needed and actively hurts stealth (some
# detectors probe whether the sandbox is off). Only disable it for Chrome for
# Testing, which has no setuid helper, or when explicitly requested.
SANDBOX_FLAGS=()
case "$CHROME" in
  *chrome-for-testing*)
    SANDBOX_FLAGS+=(--no-sandbox)
    log "Chrome for Testing detected; sandbox disabled for compatibility"
    ;;
esac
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
  --disable-dev-shm-usage
  --ozone-platform=x11
  --disable-features=Translate,MediaRouter
  --disable-background-timer-throttling
  --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding
  --window-size=1400,900
  --window-position=0,0
  "${SANDBOX_FLAGS[@]}"
  about:blank
)

log "starting Chrome on ${DISPLAY_NUM}, CDP 127.0.0.1:${CDP_PORT}"
env DISPLAY="$DISPLAY_NUM" XDG_RUNTIME_DIR=/run/user/1000 \
  "$CHROME" "${CHROME_FLAGS[@]}" >/dev/null 2>&1 &
CHROME_PID=$!

# Wait for CDP to answer. Chrome's main process stays alive even when the
# DevTools listener has not bound yet, so the socket is the real readiness test.
cdp_ready=0
for _ in $(seq 1 100); do
  if curl -sf --max-time 2 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
    cdp_ready=1; break
  fi
  if ! kill -0 "$CHROME_PID" 2>/dev/null; then
    log "FATAL: Chrome exited before CDP came up (profile may be wedged)"
    exit 1
  fi
  sleep 0.3
done
if [ "$cdp_ready" -ne 1 ]; then
  log "FATAL: CDP never answered on ${CDP_PORT}"
  exit 1
fi
log "CDP ready on 127.0.0.1:${CDP_PORT}"

if [ "$VNC_ENABLE" = "1" ] && command -v x11vnc >/dev/null 2>&1; then
  # -nopw with loopback-only listen; reach it through an SSH tunnel, not the
  # open internet. -forever keeps serving after a client disconnects.
  log "starting x11vnc on 127.0.0.1:${VNC_PORT}"
  x11vnc -display "$DISPLAY_NUM" -rfbport "$VNC_PORT" -localhost -nopw \
    -forever -shared -noxdamage -repeat >/dev/null 2>&1 &
  VNC_PID=$!
fi

log "up: Xvfb=${XVFB_PID} chrome=${CHROME_PID} vnc=${VNC_PID:-none}"

# If Chrome dies, this service should die too so systemd restarts the whole
# stack (Xvfb included) rather than leaving an orphan X server on :95.
while kill -0 "$CHROME_PID" 2>/dev/null; do
  sleep 5
done
log "Chrome exited; stopping stack for a clean restart"
exit 1
