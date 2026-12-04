# linux_browser_service

A Chrome DevTools Protocol (CDP) browser service for an x86_64 Linux host: a
real GUI Chrome on a virtual X display, a token-authenticated control plane in
front of it, and nothing that depends on a logged-in user.

```
systemd (multi-user.target)
  └── chrome-gui.service
        ├── Xvfb :95                     own X server, 1400x900
        ├── Chrome --ozone-platform=x11  real Chrome, CDP on 127.0.0.1:9222
        └── x11vnc 127.0.0.1:5901        optional, so a human can watch

  └── cdp-manage.service
        └── token-authenticated API on :9300, dashboard, SSE, tab cap
```

## Why a GUI Chrome and not a headless shell

A headless endpoint can be scripted but not **watched**. When a site answers with
a captcha, an interstitial, or a behaviour check, headless Chrome fails in ways
that leave nothing for a human to look at — and the failure often looks identical
to a legitimate empty page.

A headed Chrome on Xvfb behaves like a desktop browser:

| | `chrome-headless-shell` | GUI Chrome on Xvfb |
|---|---|---|
| window | none | real, 1399x899 |
| `navigator.webdriver` | `true` | `false` |
| UA | `HeadlessChrome/<ver>` | `Chrome/<ver>` |
| `chrome://webui` targets | no | yes |
| a human can watch | no | yes, over VNC |
| needs a login session | no | **no** |

The UA and `webdriver` rows are the ones that matter in practice. Turnstile and
Cloudflare-style fingerprinting treat `HeadlessChrome` as a bot and answer with a
challenge; plain `Chrome` plus `webdriver=false` looks like a normal desktop.

The working pattern for a hostile site: **prove the flow in GUI Chrome where you
can see everything, then port the successful sequence to a lighter engine** (e.g.
Lightpanda) and keep GUI mode as the safety net.

## Why Xvfb and not the desktop display

You *can* attach Chrome to the GNOME session on `:0` and get a window. It works
until the machine reboots and nobody logs in — then the browser is simply gone,
because the Wayland session is what brings `:0` into existence.

Xvfb is its own X server. It starts from `multi-user.target` with no session
dependency, so the CDP endpoint is answering before anyone logs in. This is the
single most important design constraint here, and it is why the service is a
**system** unit in `system.slice`, not a `--user` unit.

Corollary: never hardcode `XAUTHORITY`. The desktop cookie is
`/run/user/1000/.mutter-Xwaylandauth.XXXXXX` and the suffix is random per login, so
a pinned path works today and silently rots on the next reboot. GUI mode sidesteps
this entirely by owning its own X server with no cookie auth.

## Install

### Which Chrome

The launcher prefers **stock Google Chrome** (`/usr/bin/google-chrome`), which is
what you want: Chrome for Testing ships with a permanent
`"only for automated testing"` banner and a distinct brand order in
`navigator.userAgentData`, and plenty of production sites treat that as a bot
signal. CFT is kept only as a fallback for hosts that have no real Chrome.

```bash
sudo apt-get install -y google-chrome-stable   # or the .deb from dl.google.com
```

Resolution order: `$CDP_GUI_BIN` → `/usr/bin/google-chrome` →
`/opt/google/chrome/chrome` → `/opt/chrome-for-testing/chrome-linux64/chrome`
(warns loudly when it falls this far).

Stock Chrome keeps its sandbox, so `--no-sandbox` is **not** passed. That has a
consequence for the systemd unit: the sandbox *is* a user namespace, so
`RestrictNamespaces=true` kills Chrome with an unexplained `SIGTRAP` before CDP
binds. The unit sets it to `false` and restricts address families instead.

```bash
sudo apt-get install -y --no-install-recommends xvfb x11vnc
sudo bash scripts/install-browser.sh      # browser: Xvfb + Chrome + VNC
sudo bash services/cdp-manage/deploy.sh   # control plane, prints the token
```

`install-browser.sh` is idempotent — re-run it after editing the launcher. It also
retires a pre-existing `chrome-headless.service` by moving it to
`/etc/systemd/system/retired-<date>/` rather than deleting it.

## Verify

```bash
curl -s http://127.0.0.1:9222/json/version          # browser + WS URL
curl -s http://127.0.0.1:9222/json | head -c 400    # targets
curl -s -H "Authorization: Bearer $TOKEN" \
     http://127.0.0.1:9300/api/health               # control plane
ss -tlnp | grep -E ':9222|:9300|:5901'
```

Watching the browser: RDP-style access to the desktop shows `:0`, which is a
**different display** from `:95`. To see the automation browser, tunnel to VNC:

```bash
ssh -L 5901:127.0.0.1:5901 <host>
# then point a VNC client at localhost:5901
```

## Two operational rules that are easy to get wrong

**Never `kill -9` Chrome.** A SIGKILLed profile comes back wedged: instant SIGTRAP,
core dump, and the only log line is `tag not found`. There is no repair — the fix
is a fresh `--user-data-dir`. Stop it with `systemctl stop chrome-gui`, which sends
SIGTERM and lets the profile flush.

**Never `pkill -f <pattern>` inside a script.** The pattern matches the invoking
shell's own command line, so the caller kills itself. This cost two dead sessions
during development. Track PIDs, or use `systemctl`.

## Layout

| Path | What it is |
|---|---|
| `scripts/chrome-gui-xvfb.sh` | Owns Xvfb + Chrome + x11vnc as one stack |
| `scripts/chrome-gui.service` | System unit for the stack (`multi-user.target`) |
| `scripts/install-browser.sh` | Idempotent installer, retires the old headless unit |
| `scripts/chrome-headless.sh` | Legacy standalone headless-shell launcher |
| `scripts/chrome-headless.service` | Legacy unit (kept for reference) |
| `scripts/cap-tabs.mjs` | Closes oldest tabs over CDP (default cap 10) |
| `services/cdp-manage/` | Token-authenticated control plane + dashboard |

Licence: none declared.
