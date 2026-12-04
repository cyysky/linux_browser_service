#!/usr/bin/env bash
# install-browser.sh - install/replace the CDP browser on this host.
#
# Installs chrome-gui.service: a real GUI Chrome on Xvfb :95 with CDP on
# 127.0.0.1:9222, plus x11vnc on 127.0.0.1:5901 for human access.
#
# Run as root. Idempotent: safe to re-run after editing the launcher.
#
# This replaces the retired chrome-headless.service (chrome-headless-shell, root,
# headless). That unit is moved aside rather than deleted so it can be restored.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_DEST=/etc/systemd/system/chrome-gui.service
RETIRED_DIR=/etc/systemd/system/retired-$(date +%F)
CHROME_BIN=/opt/chrome-for-testing/chrome-linux64/chrome

die() { printf 'install-browser: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"
[ -x "$CHROME_BIN" ] || die "missing Chrome binary: $CHROME_BIN"

command -v Xvfb >/dev/null || die "missing Xvfb (apt-get install xvfb)"
if ! command -v x11vnc >/dev/null; then
  printf 'install-browser: x11vnc not installed; remote viewing will be unavailable\n' >&2
  printf 'install-browser: install it with: apt-get install -y --no-install-recommends x11vnc\n' >&2
fi

# The old headless unit must not come back and fight for :9222. Move it aside
# instead of deleting it, and reload so systemd forgets the loaded definition.
if [ -f /etc/systemd/system/chrome-headless.service ]; then
  printf 'install-browser: retiring chrome-headless.service\n'
  systemctl disable --now chrome-headless.service 2>/dev/null || true
  mkdir -p "$RETIRED_DIR"
  mv /etc/systemd/system/chrome-headless.service "$RETIRED_DIR"/
fi
# Drop any stale enablement symlink the moved file left behind.
rm -f /etc/systemd/system/multi-user.target.wants/chrome-headless.service

printf 'install-browser: installing %s\n' "$UNIT_DEST"
install -m 0644 "$SRC_DIR/chrome-gui.service" "$UNIT_DEST"
chmod 0755 "$SRC_DIR/chrome-gui-xvfb.sh"

systemctl daemon-reload
systemctl enable chrome-gui.service
systemctl restart chrome-gui.service

# Readiness is the CDP socket answering, not the unit being "active": the unit is
# active as soon as the launcher starts, which is well before Chrome binds.
for _ in $(seq 1 40); do
  if curl -sf --max-time 2 http://127.0.0.1:9222/json/version >/dev/null 2>&1; then
    printf 'install-browser: CDP is up on 127.0.0.1:9222\n'
    curl -s http://127.0.0.1:9222/json/version | grep -m1 '"Browser"'
    exit 0
  fi
  sleep 1
done

printf 'install-browser: CDP did not come up; recent log:\n' >&2
journalctl -u chrome-gui.service -n 20 --no-pager >&2
exit 1
