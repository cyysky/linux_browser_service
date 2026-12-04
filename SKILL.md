---
name: linux_browser_service
description: "Run a Chrome-for-Testing browser service on an x86_64 Linux host and drive it over the Chrome DevTools Protocol (CDP): open URLs, take screenshots, scrape content, run JavaScript, fill forms, click, inspect console and network. Defaults to a full GUI Chrome on a virtual X display (Xvfb) so it behaves like a desktop browser (navigator.webdriver false, plain Chrome UA, real window, human-viewable over VNC) and runs at boot with no logged-in user; chrome-headless-shell is the lighter legacy option. Includes a token-authenticated control plane on :9300 with a dashboard and a 10-tab cap. Do not use for: cloud browser services, raw HTTP without a browser, parsing local HTML/JSON, or non-web tasks."
---

# Linux browser service (CDP)

Drive a Chrome-for-Testing build on an x86_64 Linux host over the Chrome DevTools
Protocol. Use it for browsing, scraping, screenshots, JS evaluation, form filling,
network/console inspection, and browser automation against web apps.

## Pick a mode first

**GUI mode (default).** `scripts/chrome-gui-xvfb.sh` + `chrome-gui.service`. Chrome
renders into an Xvfb display instead of running windowless:

- real window and real compositor path, so layout, fonts, media match a desktop
- `navigator.webdriver === false`, UA is plain `Chrome/<ver>`, not `HeadlessChrome`
- `chrome://webui` targets exist, so you can see what the page really looks like
- **starts at boot with no logged-in user** — Xvfb is its own X server, not part of
  the GNOME/Wayland session
- `x11vnc` on `127.0.0.1:5901` lets a human watch or take over for a captcha

**Headless mode (legacy).** `scripts/chrome-headless.sh`. Lighter, but it advertises
`HeadlessChrome/<ver>`, has no window, and cannot be observed. Keep it for cheap
scraping of sites that do not fight back.

Rule of thumb: **GUI when a site defends itself or when you need to see what
happened; headless when you just need bytes fast.**

## Install

```bash
# Chromium
CFT_DIR=/opt/chrome-for-testing
curl -fsSL -o /tmp/cft.json \
  https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json
# pick the stable linux64 "chrome" URL for your platform, then:
python3 - <<'PY'
import json,urllib.request
d=json.load(open('/tmp/cft.json'))['channels']['Stable']['downloads']['chrome']
print([x['url'] for x in d if x['platform']=='linux64'][0])
PY
# download and unzip into $CFT_DIR, then:
"$CFT_DIR"/chrome-linux64/chrome --version

# GUI mode (default)
apt-get install -y --no-install-recommends xvfb x11vnc
sudo bash scripts/install-browser.sh

# control plane (optional)
sudo bash services/cdp-manage/deploy.sh     # prints the bearer token
```

## Why GUI mode exists — and why Xvfb

A headless endpoint can be scripted but not watched. Captchas, interstitials and
behaviour checks fail differently under headless, and the failure often looks
exactly like a legitimate empty page. A headed Chrome on Xvfb behaves like a
desktop browser, so it is both the place to develop automation for a new site and
the fallback when a lighter engine (Lightpanda, curl) hits a wall.

You *can* attach Chrome to the desktop on `:0` and get a window — until the box
reboots and nobody logs in, at which point the browser does not exist. Xvfb starts
from `multi-user.target` with no session dependency, so CDP answers before anyone
logs in. That is why the unit is a **system** unit in `system.slice`, not `--user`.

**Never hardcode `XAUTHORITY`.** The desktop cookie is
`/run/user/1000/.mutter-Xwaylandauth.XXXXXX` with a random suffix per login, so a
pinned path works today and rots on the next reboot. GUI mode avoids it entirely.

## Verify

```bash
curl -sS http://127.0.0.1:9222/json/version   # browser info + browser WS URL
curl -sS http://127.0.0.1:9222/json           # page/worker/service_worker targets
ss -tlnp | grep ':9222'                       # LISTEN, loopback only
```

CDP has **no authentication** and allows full control of the browser. Keep it on
loopback. Never expose 9222 publicly. If you must reach it from another host, put
the control plane (`:9300`, token-authenticated) in front of it instead of opening
the port.

## Watch or take over the browser

RDP/desktop access shows `:0`, a different display. For the automation browser:

```bash
ssh -L 5901:127.0.0.1:5901 <host>
# VNC client -> localhost:5901
```

Useful when a site throws a captcha: solve it by hand in the VNC window and the
automation keeps its session, cookies and all.

## Drive a page

```bash
TARGET=$(curl -sS http://127.0.0.1:9222/json | node -e '
  let s=""; process.stdin.on("data",c=>s+=c).on("end",()=>{
    const p=JSON.parse(s).filter(t=>t.type==="page");
    console.log(p[p.length-1]?.webSocketDebuggerUrl ?? "");
  });')

node -e '
  const ws = new WebSocket(process.argv[1]);
  let id = 1;
  const send = (m,p={}) => ws.send(JSON.stringify({id:id++,method:m,params:p}));
  ws.addEventListener("open", () => send("Page.enable"));
  ws.addEventListener("message", e => {
    const msg = JSON.parse(e.data);
    if (msg.id === 1) send("Page.navigate", {url:"https://example.com"});
    if (msg.id === 2) {
      send("Runtime.evaluate", {expression:"document.title", returnByValue:true});
    }
    if (msg.id === 3) {
      console.log(msg.result.result.value);
      send("Page.captureScreenshot", {format:"png"});
    }
    if (msg.id === 4) {
      require("fs").writeFileSync("/tmp/shot.png",
        Buffer.from(msg.result.data,"base64"));
      ws.close();
    }
  });
' "$TARGET"
```

## Environment knobs

Headless launcher: `BROWSER_BIN`, `CDP_PORT` (default 9222), `CDP_ORIGIN` (default
`*`), `PROFILE_DIR`, `CHROME_UA`.

GUI launcher: `CDP_GUI_DISPLAY` (`:95`), `CDP_GUI_SCREEN` (`1400x900x24`),
`CDP_GUI_PORT` (`9222`), `CDP_GUI_PROFILE`, `CDP_GUI_VNC` (`0` disables),
`CDP_GUI_VNC_PORT` (`5901`). Set them with `Environment=` on the unit.

**Do not override via `BROWSER`.** VS Code and some desktops export `BROWSER` as an
external-URL helper that rejects every Chromium flag and logs
`Ignoring option 'X': not supported for code.`

## Two rules that are easy to get wrong

**Never `kill -9` Chrome.** A SIGKILLed profile comes back wedged: instant SIGTRAP,
core dump, and the only log line is `tag not found`. There is no repair — you need a
fresh `--user-data-dir`. Stop with `systemctl stop chrome-gui` (SIGTERM, profile
flushes cleanly).

**Never `pkill -f <pattern>` inside a script.** The pattern matches the invoking
shell's own command line and the caller kills itself. Track PIDs or use `systemctl`.

## Control plane

When several scripts or people share one browser, the raw CDP endpoint on `9222`
has no auth and no tab cap. `services/cdp-manage/` fronts it with a
token-authenticated JSON API, a dashboard, an SSE feed, a browser-level websocket
for Playwright, and an LRU tab cap:

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9300/api/health
```

```js
const browser = await chromium.connectOverCDP(`ws://<host>:9300/pw?token=${token}`);
```

See `services/cdp-manage/README.md`. Skip it for single-user same-host automation
and drive `9222` directly.

## Files

| Path | What it is |
|---|---|
| `scripts/chrome-gui-xvfb.sh` | **Default** launcher: Xvfb + GUI Chrome + optional x11vnc as one stack |
| `scripts/chrome-gui.service` | System unit (`multi-user.target`, runs as the target user) |
| `scripts/install-browser.sh` | Idempotent installer; retires old `chrome-headless.service` |
| `scripts/chrome-headless.sh` | Legacy headless-shell launcher |
| `scripts/chrome-headless.service` | Legacy unit, kept for reference |
| `scripts/cap-tabs.mjs` | Closes oldest page tabs over CDP (default 10) |
| `services/cdp-manage/` | Token-authenticated control plane + dashboard |
