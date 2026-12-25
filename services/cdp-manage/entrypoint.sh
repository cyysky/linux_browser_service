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

# The image runs as root so the Chrome upgrade below can use apt. Every process
# that touches the profile or the framebuffer must still run as `node`, or it
# would leave root-owned files the next start cannot write. If the container is
# already running as node (user: override), this is a plain pass-through.
NODE_UID="$(id -u node 2>/dev/null || echo 1000)"
NODE_GID="$(id -g node 2>/dev/null || echo 1000)"

# Hardware WebGL (CDP_GUI_HW_GPU=1) needs /dev/dri, whose render/card nodes are
# group-owned (render / video), not world-readable. run_as_node below uses
# --clear-groups, which drops every supplementary group, so Chrome would get
# EACCES on those nodes and silently fall back to software GL. When the flag is
# on, hand setpriv exactly those device groups instead. The GIDs are read off the
# nodes rather than hardcoded: they differ per host (990 / 44 on this one).
HW_GPU="${CDP_GUI_HW_GPU:-0}"
NODE_GROUPS=""
if [ "$HW_GPU" = "1" ]; then
  NODE_GROUPS="$(stat -c '%g' /dev/dri/renderD* /dev/dri/card* 2>/dev/null | sort -un | tr '\n' ',' | sed 's/,$//')"
  if [ -n "$NODE_GROUPS" ]; then
    log "HW_GPU=1: device groups ${NODE_GROUPS} (read from /dev/dri)"
  else
    log "HW_GPU=1 but /dev/dri is not present; Chrome will fall back to software GL"
  fi
fi

if [ "$(id -u)" = "0" ] && command -v setpriv >/dev/null 2>&1; then
  if [ -n "$NODE_GROUPS" ]; then
    # --groups and --clear-groups are mutually exclusive in setpriv.
    run_as_node() { setpriv --reuid="$NODE_UID" --regid="$NODE_GID" --groups="$NODE_GROUPS" "$@"; }
  else
    run_as_node() { setpriv --reuid="$NODE_UID" --regid="$NODE_GID" --clear-groups "$@"; }
  fi
else
  run_as_node() { "$@"; }
fi

# Upgrade Chrome to whatever Google's repo currently offers. The image pins a
# floor (CHROME_VERSION in the Dockerfile); this moves it forward on every start.
# Two deliberate limits:
#   - fail-safe: any failure logs and keeps the installed Chrome, because a
#     container that will not start is worse than a browser one version behind;
#   - CHROME_AUTO_UPDATE=0 opts out entirely, for a run that must not have the
#     browser change under it.
# Note a major bump changes the Client Hints brand list, which is a fingerprint.
chrome_update() {
  if [ "${CHROME_AUTO_UPDATE:-1}" != "1" ]; then
    log "CHROME_AUTO_UPDATE=${CHROME_AUTO_UPDATE:-0}: keeping the installed Chrome"
    return
  fi
  if [ "$(id -u)" != "0" ]; then
    log "not root, cannot upgrade Chrome; keeping the installed one"
    return
  fi
  local before candidate after
  before="$(google-chrome --version 2>/dev/null | awk '{print $3}')"
  [ -n "$before" ] || { log "cannot read the installed Chrome version; skipping upgrade"; return; }
  if ! timeout 300 apt-get update -qq 2>&1 | tail -2 >&2; then
    log "apt-get update failed; keeping Chrome ${before}"
    return
  fi
  candidate="$(apt-cache policy google-chrome-stable 2>/dev/null | awk '/Candidate:/{print $2}')"
  if [ -z "$candidate" ] || [ "$candidate" = "(none)" ]; then
    log "no Chrome candidate in the repo; keeping ${before}"
    return
  fi
  if dpkg --compare-versions "$candidate" le "$before"; then
    log "Chrome ${before} is already the latest"
    rm -rf /var/lib/apt/lists/*
    return
  fi
  log "upgrading Chrome ${before} -> ${candidate}"
  if DEBIAN_FRONTEND=noninteractive timeout 600 apt-get install -y --only-upgrade -qq google-chrome-stable >/dev/null 2>&1; then
    after="$(google-chrome --version 2>/dev/null | awk '{print $3}')"
    log "Chrome upgraded: ${before} -> ${after}"
  else
    log "Chrome upgrade FAILED; continuing with ${before}"
  fi
  rm -rf /var/lib/apt/lists/*
}

chrome_update

# A stale X lock from an unclean exit blocks Xvfb and looks like a hang.
if [ -e "/tmp/.X${DISPLAY_NUM#:}-lock" ] && ! pgrep -f "Xvfb ${DISPLAY_NUM}" >/dev/null; then
  log "removing stale X lock for ${DISPLAY_NUM}"
  rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"
fi

run_as_node mkdir -p "$FBDIR"

# Xvfb will not create /tmp/.X11-unix itself unless it runs as root ("euid != 0,
# directory /tmp/.X11-unix will not be created"), and it refuses to start without
# it. The tmpfs mount comes up empty, so create it here while still root, with the
# sticky bit X normally gives it, before Xvfb is dropped to `node`.
mkdir -p /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

# -fbdir makes Xvfb mmap its framebuffer to a file. server.mjs reads that file
# for /api/desktop/screenshot, which is why the image needs no ffmpeg and no
# xwd: one read plus a zlib PNG encode, no subprocess at all.
log "starting Xvfb ${DISPLAY_NUM} ${SCREEN} (fbdir=${FBDIR})"
# shellcheck disable=SC2086
run_as_node Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN" $XVFB_FLAGS -fbdir "$FBDIR" >/dev/null 2>&1 &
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
run_as_node mkdir -p "$PROFILE"

# Chrome's Singleton* links name the host that holds the profile. A recreated
# container has a new hostname, so a lock left by the old one makes Chrome think
# another computer owns the profile and exit at once. One container owns each
# profile volume, so any lock found here is stale.
rm -f "$PROFILE/SingletonLock" "$PROFILE/SingletonCookie" "$PROFILE/SingletonSocket"

# Chrome's own bubbles (Save password / address / card?, Restore pages?) sit over the
# top-right of the live view, outside the page, where the agent's tools cannot reach
# them. Turn the password manager and address/card autofill off and mark the last exit
# clean, so none is offered. The managed policy (chrome-policy.json) enforces the same
# and also turns off Autofill with AI (its "Save passport / ID / vehicle?" offers).
# Written as node: a root-owned Preferences file cannot be updated by Chrome next start.
run_as_node node -e '
const fs = require("fs"), path = require("path");
const file = path.join(process.argv[1], "Default", "Preferences");
let prefs = {};
try { prefs = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
prefs.credentials_enable_service = false;
prefs.credentials_enable_autosignin = false;
prefs.autofill = { ...prefs.autofill, profile_enabled: false, credit_card_enabled: false };
prefs.profile = { ...prefs.profile, password_manager_enabled: false, exit_type: "Normal", exited_cleanly: true };
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(prefs));
' "$PROFILE" || log "could not update Chrome preferences; bubbles may show"

# Stock Chrome runs its own namespace sandbox. Disabling it is both a security
# loss and a fingerprint tell (some detectors probe for it), so it stays on
# unless explicitly forced.
SANDBOX_FLAGS=()
if [ "${CDP_GUI_NO_SANDBOX:-0}" = "1" ]; then
  SANDBOX_FLAGS+=(--no-sandbox)
  log "sandbox disabled by CDP_GUI_NO_SANDBOX=1"
fi

# Hardware WebGL backend, opt-in. Xvfb's GLX is llvmpipe-only, so the default
# flags can never reach the GPU. ANGLE's gl-egl backend does not use GLX: it
# talks EGL/DRM directly, so it reaches the real GPU even headed on Xvfb.
# Measured in-container (2026-12-25), headed on Xvfb, Intel HD Graphics 530:
#   default flags        -> llvmpipe, webgl:false
#   gl-egl               -> "ANGLE (Intel, Mesa Intel(R) HD Graphics 530 (SKL GT2))",
#                           webgl2:true
# Needs the libegl1/libegl-mesa0 layer in the Dockerfile and /dev/dri from
# compose; without either, Chrome quietly keeps software GL and nothing breaks.
GPU_FLAGS=()
if [ "$HW_GPU" = "1" ]; then
  GPU_FLAGS+=(--use-gl=angle --use-angle=gl-egl --ignore-gpu-blocklist)
  log "HW_GPU=1: requesting ANGLE gl-egl hardware backend"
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
  "${GPU_FLAGS[@]}"
  --disable-features=Translate,MediaRouter,PasswordLeakDetection
  --hide-crash-restore-bubble
  --disable-save-password-bubble
  --disable-background-timer-throttling
  --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding
  --window-size="${CDP_GUI_WINDOW:-1400,900}"
  --window-position=0,0
  "${SANDBOX_FLAGS[@]}"
  about:blank
)

log "starting Chrome on ${DISPLAY_NUM}, CDP 127.0.0.1:${CDP_PORT}"
DISPLAY="$DISPLAY_NUM" run_as_node google-chrome "${CHROME_FLAGS[@]}" >/dev/null 2>&1 &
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
run_as_node x11vnc -display "$DISPLAY_NUM" -rfbport "$VNC_PORT" -localhost -nopw \
  -forever -shared -noxdamage -repeat >/dev/null 2>&1 &
VNC_PID=$!

log "starting cdp-manage on ${MGMT_PORT}"
run_as_node node /app/server.mjs &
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
