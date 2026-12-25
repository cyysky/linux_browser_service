---
name: linux_browser_service
description: "Run a GUI Chrome browser service and drive it over the Chrome DevTools Protocol (CDP): open URLs, take screenshots, scrape content, run JavaScript, fill forms, click, inspect console and network. A real GUI Chrome on a virtual X display (Xvfb) so it behaves like a desktop browser (navigator.webdriver false, plain Chrome UA, real window, human-viewable over VNC including a touch-first mobile page) and starts at boot with no logged-in user. Deployed as one Docker container with a token-authenticated control plane on :9300, dashboard, SSE, and a 10-tab cap. A Windows native port (services/cdp-manage-win, windows-local branch) runs the same control plane against a real desktop Google Chrome with no Docker, WSL, Xvfb or VNC. Do not use for: cloud browser services, raw HTTP without a browser, parsing local HTML/JSON, or non-web tasks."
---

# Linux browser service (CDP)

Drive a real GUI Chrome on an x86_64 Linux host over the Chrome DevTools Protocol.
Use it for browsing, scraping, screenshots, JS evaluation, form filling,
network/console inspection, and browser automation against web apps.

## What it is

One Docker container, `network_mode: host`, `restart: unless-stopped`:

```
Xvfb :95  →  Chrome (CDP 127.0.0.1:9222)  →  x11vnc 127.0.0.1:5901  →  node :9300
```

Chrome is **stock Google Chrome**, installed from Google's repo at whatever version is
current. Not Chrome for Testing: CFT ships a permanent `"only for automated
testing"` banner and a distinct brand order in `navigator.userAgentData`, and plenty
of production sites treat that as a bot signal.

- real window and real compositor path, so layout, fonts, media match a desktop
- `navigator.webdriver === false`, UA is plain `Chrome/<ver>`, not `HeadlessChrome`
- `chrome://webui` targets exist, so you can see what the page really looks like
- **starts at boot with no logged-in user** — Xvfb is its own X server, not part of
  the GNOME/Wayland session
- `x11vnc` on `127.0.0.1:5901` lets a human watch or take over for a captcha

## Deploy

```bash
cd services/cdp-manage
printf 'MGMT_TOKEN=%s\n' "$(openssl rand -hex 16)" > .env   # chmod 600, never committed
docker compose up -d --build
```

Chrome comes from Google's repo at whatever version is current; `entrypoint.sh`
upgrades it on every start (`CHROME_AUTO_UPDATE`), so a build-time pin bought no
stability and only made rebuilds fail once Google retired the pinned version. Set
`CHROME_VERSION` to pin an exact version — the build then fails loudly if that
version is gone instead of silently installing something else.

## Hardware WebGL

Xvfb's GLX is llvmpipe-only, so the default flags can never reach the GPU and
`webgl` is `false`. ANGLE's `gl-egl` backend bypasses GLX and talks EGL/DRM
directly, so it reaches the real GPU **headed on Xvfb** — VNC live view and
`/api/desktop/screenshot` both keep working, no headless switch needed.

```bash
CDP_GUI_HW_GPU=1 docker compose up -d      # opt in; default 0 = software
```

| `CDP_GUI_HW_GPU` | renderer | `webgl2` |
|---|---|---|
| `0` (default) | llvmpipe (software) | `false` |
| `1` | `ANGLE (Intel, Mesa Intel(R) HD Graphics 530 (SKL GT2))` | `true` |

Needs `/dev/dri` (compose) plus the `libegl1` / `libegl-mesa0` / `libgles2` /
`libgl1-mesa-dri` / `mesa-vulkan-drivers` layer (Dockerfile); both are inert at
`0`, so flipping the flag needs no rebuild. The flag also switches
`entrypoint.sh` from `setpriv --clear-groups` to handing Chrome the render/video
GIDs read off `/dev/dri` — without that, Chrome cannot open a render node and
falls back to software GL **silently**. Verify with `SystemInfo.getInfo` on the
browser-level CDP target: a page-level `getContext('webgl2')` alone will not show
you the GPU-process renderer.

## Verify

```bash
curl -sS http://127.0.0.1:9222/json/version   # browser info + browser WS URL
curl -sS http://127.0.0.1:9222/json           # page/worker/service_worker targets
ss -tlnp | grep -E ':9222|:9300|:5901'        # 9222 + 5901 loopback only, 9300 outward
```

CDP has **no authentication** and allows full control of the browser. Keep it on
loopback. Never expose 9222 publicly — put the control plane (`:9300`,
token-authenticated) in front of it instead.

## Agent API — read this first

The control plane describes itself. `GET /api/agent` returns a machine-readable
guide: workflow, every endpoint, and the traps with how to get out of them.
`GET /api/tools` returns function-calling schemas; `/openapi.json` is OpenAPI 3.1.
**Read `/api/agent` rather than hardcoding from this file.**

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9300/api/agent | jq
```

Auth: `Authorization: Bearer <MGMT_TOKEN>`, or `?token=<MGMT_TOKEN>` for websockets
and `<img>` tags. A 401 returns the same guide with `authed: false`.

One call does the common case — open, navigate, wait for the DOM, return text:

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}' http://127.0.0.1:9300/api/browse
```

It closes the tab it opened unless you pass `keepTab: true`.

### The traps that actually cost time

- **A call hangs or times out** — almost always a JS dialog blocking that tab.
  `GET /api/dialogs`, then `POST /api/tabs/{id}/dialog`. Every other call on that
  tab hangs until it is answered.
- **Screenshot of a tab times out but the page looks fine** — a dialog is open.
  `Page.captureScreenshot` blocks while one is up; use `/api/desktop/screenshot`,
  which captures the whole X display including browser UI.
- **Page text empty on a tab you just opened** — still loading. Pass `waitMs` to
  `/api/tabs/{id}/text`, or use `/api/browse`, which waits for you.
- **`eval` returns null** — the expression returned nothing. Wrap it:
  `(() => { ...; return x; })()`. Add `awaitPromise: true` for promises.
- **A tab id 404s** — the user closed it in VNC, or the tab cap evicted it. Ids are
  not stable across a browser restart; re-read `GET /api/tabs`.
- **State changes under you** — the VNC session is shared and a human can move the
  mouse or close tabs. Re-read before acting.

### Playwright over the relay

```js
const { chromium } = require('playwright');
const browser = await chromium.connectOverCDP(
  `ws://<host>:9300/pw?token=${process.env.MGMT_TOKEN}`);   // also at /cdp
```

`ws://<host>:9300/vnc?token=<MGMT_TOKEN>` relays raw RFB to x11vnc.

## Why GUI mode exists — and why Xvfb

A headless endpoint can be scripted but not watched. Captchas, interstitials and
behaviour checks fail differently under headless, and the failure often looks
exactly like a legitimate empty page. A headed Chrome on Xvfb behaves like a
desktop browser, so it is both the place to develop automation for a new site and
the fallback when a lighter engine (Lightpanda, curl) hits a wall.

You *can* attach Chrome to the desktop on `:0` and get a window — until the box
reboots and nobody logs in, at which point the browser does not exist. Xvfb is its
own X server, so CDP answers before anyone logs in.

**Never hardcode `XAUTHORITY`.** The desktop cookie is
`/run/user/1000/.mutter-Xwaylandauth.XXXXXX` with a random suffix per login, so a
pinned path works today and rots on the next reboot. GUI mode avoids it entirely.

## Windows (native, no Docker)

`services/cdp-manage-win/` is a Windows 10/11 port of the same control plane and
agent API. It drives a normal **Google Chrome (stable)** window on the
interactive desktop — no Docker, no WSL, no Xvfb, no x11vnc, no noVNC.

```powershell
winget install --id Google.Chrome --exact
winget install --id OpenJS.NodeJS.LTS --exact
cd services\cdp-manage-win
node start-browser.mjs          # Chrome CDP 127.0.0.1:9222 + control plane 127.0.0.1:9300
node start-browser.mjs --status
node start-browser.mjs --stop
```

Zero npm dependencies, no `npm install`. The launcher picks the stable Chrome
(machine-wide or per-user) and only falls back to Edge if Chrome is absent;
`BROWSER_PATH` overrides. Profile is per browser binary under `.profile\chrome`
and `.profile\edge`; token goes to `.state\token.txt`. `start-cdp.ps1` is the
logon Scheduled Task wrapper (Chrome needs a logged-in desktop session).

Windows differences that change how you work:

- `/api/desktop/screenshot` returns **503** (there is no X framebuffer). For
  visuals use `GET /api/tabs/{id}/screenshot?width=&height=`. For a blocking
  dialog the routine is unchanged: `GET /api/dialogs` →
  `POST /api/tabs/{id}/dialog`.
- No `/vnc` RFB relay (nothing listening at `5901`): `vnc.html`, `mobile.html`
  and the `/vnc?token=` websocket are inert. The `/pw` CDP relay still works for
  Playwright `connectOverCDP`.
- No `docker compose stop` for Chrome: `node start-browser.mjs --stop` runs
  `taskkill /T /F` on the tracked PIDs in `.state\pids.json`.
- Read `GET /api/agent` for the API; it is identical to the Linux one except the
desktop-capture note.

## Watch or take over the browser

| Path | What it is |
|---|---|
| `/` | Dashboard: tabs, screenshots, events, token. |
| `/vnc.html` | Desktop VNC with keyboard and mouse. |
| `/mobile.html` | Touch-first VNC for phones: soft keyboard, swipe to move the pointer, double-tap drag, long-press right click. |
| `/stream.html` | Live frame stream of one tab. |

On a phone, **pinch to zoom first** — there is nothing to pan until magnified.

RDP/desktop access shows `:0`, a different display from `:95`. To reach the
automation browser directly:

```bash
ssh -L 5901:127.0.0.1:5901 <host>
```

Useful when a site throws a captcha: solve it by hand in the VNC window and the
automation keeps its session, cookies and all.

## Two rules that are easy to get wrong

**Never `kill -9` Chrome.** A SIGKILLed profile comes back wedged: instant SIGTRAP,
core dump, and the only log line is `tag not found`. There is no repair — you need a
fresh profile. Stop with `docker compose stop` (SIGTERM, profile flushes cleanly).

**Never `pkill -f <pattern>` inside a script.** The pattern matches the invoking
shell's own command line and the caller kills itself. Track PIDs or use Docker.

## Container settings that are not optional

- **`security_opt: seccomp=unconfined`** — required for Chrome's sandbox. Docker's
  default seccomp profile blocks the namespace syscalls the setuid sandbox needs,
  and Chrome dies with "failed to move to new namespaces" / zygote exit 82. The
  shortcut is `--no-sandbox`, but the sandbox stays on deliberately because some
  bot detectors probe for it being off.
- **`network_mode: host`** — a published Docker port is DNAT'd in PREROUTING and
  never traverses INPUT, so the host's tcp/9300 allowlist would silently stop
  applying. Host networking also keeps Open WebUI's loader working at
  `http://172.19.0.1:9300/api/loader`. Consequence: 9222 and 5901 **must** stay on
  `127.0.0.1` inside the container, or they are on the real LAN with no auth.
- **`tmpfs: /tmp:size=512m`** — Xvfb framebuffer for `/api/desktop/screenshot`;
  Chrome uses it instead of `/dev/shm` (`--disable-dev-shm-usage`).
- **`cdp-profile` named volume** — a wedged profile is easy to reset.
- **`mem_reservation: 512m` / `mem_limit: 2g`**, **`stop_grace_period: 30s`**.

## Files

| Path | What it is |
|---|---|
| `services/cdp-manage/docker-compose.yml` | The stack: build, host network, volumes, limits |
| `services/cdp-manage/Dockerfile` | node:22-bookworm-slim + pinned Google Chrome |
| `services/cdp-manage/entrypoint.sh` | Xvfb → Chrome → x11vnc → cdp-manage |
| `services/cdp-manage/server.mjs` | Control plane, dashboard, SSE, tab cap |
| `services/cdp-manage/agent-api.mjs` | `/api/agent` guide and `/api/tools` schemas |
| `services/cdp-manage/public/` | `index.html`, `vnc.html`, `mobile.html`, `stream.html` |
| `services/cdp-manage/novnc/` | Vendored noVNC core and vendor assets |
| `services/cdp-manage/test-mobile*.mjs` | Mobile VNC tests (unit and live) |
| `services/cdp-manage-win/README.md` | Windows port: requirements, start/stop, env vars, Scheduled Task, API differences |
| `services/cdp-manage-win/start-browser.mjs` | Windows launcher: Chrome (stable first), per-binary profile, token, start/stop/status |
| `services/cdp-manage-win/server.mjs` | Same control plane; desktop capture 503 on win32 |
| `services/cdp-manage-win/start-cdp.ps1` | Logon Scheduled Task wrapper |
| `services/cdp-manage-win/test-api.mjs` / `test-login.mjs` | Windows smoke tests |
| `scripts/cap-tabs.mjs` | Closes oldest page tabs over CDP (default 10) |
