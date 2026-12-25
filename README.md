# linux_browser_service

A Chrome DevTools Protocol (CDP) browser service: a real GUI Chrome on a virtual X
display, a token-authenticated control plane in front of it, and no dependency on a
logged-in user. The whole stack runs as one Docker container.

```
docker (network_mode: host, restart: unless-stopped)
  └── cdp-manage
        ├── Xvfb :95                     own X server, 1400x900
        ├── Chrome                       real Chrome, CDP on 127.0.0.1:9222
        ├── x11vnc 127.0.0.1:5901        so a human can watch
        └── node server.mjs              control plane on 0.0.0.0:9300
```

## Deploy

The stack lives in `services/cdp-manage/` and is started with Compose.

```bash
cd services/cdp-manage
printf 'MGMT_TOKEN=%s\n' "$(openssl rand -hex 16)" > .env   # chmod 600, never committed
docker compose up -d --build
```

`.env` holds the live token. Without it Compose refuses to start
(`MGMT_TOKEN: ${MGMT_TOKEN:?set MGMT_TOKEN in .env}`).

Chrome is installed from Google's repo at whatever version is current. `entrypoint.sh`
upgrades it on every start anyway (`CHROME_AUTO_UPDATE`), so a build-time pin bought
no stability and only made rebuilds fail once Google retired the pinned version.
Set `CHROME_VERSION` to pin an exact version; the build then fails loudly if that
version is gone, rather than silently installing something else.

```yaml
build:
  args:
    CHROME_VERSION: ${CHROME_VERSION:-}   # empty = latest from Google's repo
```

## Hardware WebGL

Xvfb's GLX is llvmpipe-only, so the default flags can never reach the GPU and
WebGL is unavailable. ANGLE's `gl-egl` backend bypasses GLX and talks EGL/DRM
directly, so it reaches the real GPU **headed on Xvfb** — the VNC live view and
`/api/desktop/screenshot` both keep working.

```bash
CDP_GUI_HW_GPU=1 docker compose up -d      # opt in
```

| `CDP_GUI_HW_GPU` | renderer | `webgl2` |
|---|---|---|
| `0` (default) | llvmpipe (software) | `false` |
| `1` | `ANGLE (Intel, Mesa Intel(R) HD Graphics 530 (SKL GT2))` | `true` |

Measured in-container, headed on Xvfb. Requirements: `/dev/dri` (in
`docker-compose.yml`) and the `libegl1` / `libegl-mesa0` / `libgles2` /
`libgl1-mesa-dri` / `mesa-vulkan-drivers` layer (in the `Dockerfile`) — both are
inert while the flag is off, so flipping it needs no rebuild. The flag also
switches `entrypoint.sh` from `setpriv --clear-groups` to handing Chrome the
render/video GIDs read off `/dev/dri`; without that, Chrome cannot open a render
node and falls back to software GL **silently**. If either is missing, Chrome
quietly keeps software GL and nothing else breaks.

## Verify

```bash
curl -s http://127.0.0.1:9222/json/version          # browser + WS URL
curl -s -H "Authorization: Bearer $TOKEN" \
     http://127.0.0.1:9300/api/health               # control plane
ss -tlnp | grep -E ':9222|:9300|:5901'
docker ps --filter name=cdp-manage                  # healthcheck
```

## Network shape

`network_mode: host` is deliberate. A published Docker port is DNAT'd in
PREROUTING and forwarded, so it never traverses INPUT and the host's tcp/9300
allowlist would silently stop applying. With host networking the container binds
9300 itself and the firewall keeps working unchanged. It also keeps Open WebUI's
external web loader working, which points at `http://172.19.0.1:9300/api/loader`
— the docker bridge address of the host.

Consequence: **CDP (9222) and x11vnc (5901) must stay bound to `127.0.0.1` inside
the container.** On host networking, `0.0.0.0` there would be the real LAN with no
authentication at all. Only 9300 faces outward, and it is token-authenticated.

Firewall: `/usr/local/sbin/cdp-9300-allowlist.sh`, replayed by the
`cdp-9300-allowlist.service` systemd unit.

## Why a GUI Chrome and not a headless shell

A headless endpoint can be scripted but not **watched**. When a site answers with a
captcha, an interstitial, or a behaviour check, headless Chrome fails in ways that
leave nothing for a human to look at — and the failure often looks identical to a
legitimate empty page.

| | `chrome-headless-shell` | GUI Chrome on Xvfb |
|---|---|---|
| window | none | real, 1400x900 |
| `navigator.webdriver` | `true` | `false` |
| UA | `HeadlessChrome/<ver>` | `Chrome/<ver>` |
| `chrome://webui` targets | no | yes |
| a human can watch | no | yes, over VNC |
| needs a login session | no | **no** |

The UA and `webdriver` rows are the ones that matter in practice. Turnstile and
Cloudflare-style fingerprinting treat `HeadlessChrome` as a bot and answer with a
challenge; plain `Chrome` plus `webdriver=false` looks like a normal desktop.

The working pattern for a hostile site: **prove the flow in GUI Chrome where you
can see everything, then port the successful sequence to a lighter engine** and
keep GUI mode as the safety net.

## Why Xvfb and not the desktop display

You *can* attach Chrome to the GNOME session on `:0` and get a window. It works
until the machine reboots and nobody logs in — then the browser is simply gone,
because the Wayland session is what brings `:0` into existence.

Xvfb is its own X server, so the CDP endpoint is answering before anyone logs in.
Corollary: never hardcode `XAUTHORITY`. The desktop cookie is
`/run/user/1000/.mutter-Xwaylandauth.XXXXXX` and the suffix is random per login, so
a pinned path works today and silently rots on the next reboot. GUI mode sidesteps
this entirely by owning its own X server with no cookie auth.

## Agent API

The control plane describes itself. `GET /api/agent` returns a machine-readable
guide — workflow, every endpoint, the traps and how to get out of them. `GET
/api/tools` returns function-calling schemas for the same endpoints, and
`/openapi.json` is an OpenAPI 3.1 description. Read `/api/agent` first rather than
hardcoding from this README.

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9300/api/agent | jq
```

**Auth**: `Authorization: Bearer <MGMT_TOKEN>`, or `?token=<MGMT_TOKEN>` for
websockets and `<img>` tags. A 401 returns the same guide with `authed: false` and
the exact header to send.

**The one-call path**:

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}' http://127.0.0.1:9300/api/browse
```

Opens a tab, navigates, waits for the DOM to settle, returns the page text. It
closes the tab it opened unless you pass `keepTab: true`.

### Endpoints

| Endpoint | What it does |
|---|---|
| `POST /api/browse` | Open + navigate + wait + extract text in one call. Start here. |
| `GET /api/tabs` | List open tabs with id, url, title. |
| `POST /api/tabs` | Open a tab: `{url, background?, evict?}` |
| `GET /api/tabs/{id}` | One tab's metadata. |
| `DELETE /api/tabs/{id}` | Close a tab. |
| `POST /api/tabs/{id}/navigate` | `{url, wait?, timeoutMs?}` |
| `POST /api/tabs/{id}/reload` | `{ignoreCache?, wait?}` |
| `POST /api/tabs/{id}/eval` | `{expression, awaitPromise?}` — run JS in the page. |
| `GET /api/tabs/{id}/text` | `?limit=&waitMs=` — visible text, title, url, links. |
| `GET /api/tabs/{id}/screenshot` | `?full=&width=&height=&format=` — PNG of the page. |
| `GET /api/tabs/{id}/dialog` | Is a dialog blocking this tab? |
| `POST /api/tabs/{id}/dialog` | `{accept, promptText?}` — answer the dialog. |
| `POST /api/tabs/{id}/activate` | Bring the tab to the front. |
| `GET /api/dialogs` | Every tab currently blocked by a dialog. |
| `GET /api/desktop/screenshot` | PNG of the whole X display, dialogs included. |
| `GET /api/health` | Browser version, tab count, uptime. |
| `GET /api/events` | SSE stream of tab and dialog changes. |
| `POST /api/tabs/close-all` | `{except?: [ids]}` — never closes the last tab. |
| `POST /api/tabs/prune` | `{keep: n}` — trim to n tabs. |
| `POST /api/loader` | `{urls: [...], settleMs?}` — batch extraction (Open WebUI). |
| `GET /api/stream` | Websocket paths for the CDP and VNC relays. |
| `GET /api/agent` | The self-describing guide. |
| `GET /api/tools` | Function-calling schemas. |
| `GET /openapi.json` | OpenAPI 3.1 description. |

### Traps

- **A call hangs or times out** — almost always a JS dialog blocking that tab. `GET
  /api/dialogs`, then `POST /api/tabs/{id}/dialog`.
- **Page text is empty on a tab you just opened** — still loading. Pass `waitMs` to
  `/api/tabs/{id}/text`, or use `/api/browse`, which waits for you.
- **A tab id returns 404** — the user closed it in VNC, or the tab cap evicted it.
  Ids are not stable across a browser restart; always re-read `GET /api/tabs`.
- **Screenshot of a tab times out but the page looks fine** — a dialog is open.
  `Page.captureScreenshot` blocks while one is up; use `/api/desktop/screenshot`.
- **`eval` returns null** — the expression returned nothing. Wrap it:
  `(() => { ...; return x; })()`. Add `awaitPromise: true` for promises.
- **State changes under you** — the VNC session is shared and a human can move the
  mouse or close tabs. Re-read before acting.

### Websockets

```bash
# Raw relay to the browser-level CDP endpoint
ws://<host>:9300/pw?token=<MGMT_TOKEN>      # also at /cdp
```

```js
const { chromium } = require('playwright');
const browser = await chromium.connectOverCDP(
  `ws://<host>:9300/pw?token=${process.env.MGMT_TOKEN}`);
```

`ws://<host>:9300/vnc?token=<MGMT_TOKEN>` relays raw RFB to x11vnc.

## Human surfaces

| Path | What it is |
|---|---|
| `/` | Dashboard: tabs, screenshots, events, token. |
| `/vnc.html` | Desktop VNC with keyboard and mouse. |
| `/mobile.html` | Touch-first VNC for phones: soft keyboard, swipe to move the pointer, double-tap drag, long-press right click. |
| `/stream.html` | Live frame stream of one tab. |

On a phone, **pinch to zoom first** — there is nothing to pan until the view is
magnified.

The desktop display is `:0`; the automation browser is `:95`. They are different
displays. To watch the automation browser, tunnel to VNC:

```bash
ssh -L 5901:127.0.0.1:5901 <host>
```

## Two operational rules that are easy to get wrong

**Never `kill -9` Chrome.** A SIGKILLed profile comes back wedged: instant SIGTRAP,
core dump, and the only log line is `tag not found`. There is no repair — the fix
is a fresh profile. Stop it with `docker compose stop`, which sends SIGTERM and
lets the profile flush.

**Never `pkill -f <pattern>` inside a script.** The pattern matches the invoking
shell's own command line, so the caller kills itself. Track PIDs, or use Docker.

## Container settings that are not optional

- **`security_opt: seccomp=unconfined`** — required for Chrome's sandbox, not a
  convenience. Docker's default seccomp profile blocks the namespace syscalls the
  setuid sandbox needs, and Chrome dies with "failed to move to new namespaces" /
  zygote exit 82. The tempting shortcut is `--no-sandbox`, but the host keeps the
  sandbox on deliberately because some bot detectors probe for it being off — so
  unconfine seccomp and keep the sandbox, rather than lose stealth.
- **`tmpfs: /tmp:size=512m`** — Xvfb writes its framebuffer here for
  `/api/desktop/screenshot`, and Chrome uses it instead of `/dev/shm`
  (`--disable-dev-shm-usage`).
- **`devices: /dev/dri`** — the GPU render/card nodes, for hardware WebGL. Inert
  unless `CDP_GUI_HW_GPU=1`; nothing opens `/dev/dri` otherwise. See
  [Hardware WebGL](#hardware-webgl).
- **`cdp-profile` named volume** — the Chrome profile. An unclean stop is the usual
  cause of a wedged profile, and a volume is easy to reset.
- **`mem_reservation: 512m` / `mem_limit: 2g`** — the browser plus an X server is
  the memory-hungry part.
- **`stop_grace_period: 30s`** — long enough for Chrome's first start on a cold
  profile.

## Layout

| Path | What it is |
|---|---|
| `services/cdp-manage/docker-compose.yml` | The stack: build, host network, volumes, limits |
| `services/cdp-manage/Dockerfile` | node:22-bookworm-slim + Google Chrome + EGL/Vulkan userspace |
| `services/cdp-manage/entrypoint.sh` | Xvfb → Chrome → x11vnc → cdp-manage |
| `services/cdp-manage/server.mjs` | Control plane, dashboard, SSE, tab cap |
| `services/cdp-manage/agent-api.mjs` | `/api/agent` guide and `/api/tools` schemas |
| `services/cdp-manage/public/` | `index.html`, `vnc.html`, `mobile.html`, `stream.html` |
| `services/cdp-manage/novnc/` | Vendored noVNC core and vendor assets |
| `services/cdp-manage/test-mobile*.mjs` | Mobile VNC tests (unit and live) |
| `services/cdp-manage/README.md` | Control-plane reference |
| `services/cdp-manage-win/` | Windows-native port (no Docker/WSL/Xvfb/VNC); see its README |
| `scripts/cap-tabs.mjs` | Closes oldest tabs over CDP (default cap 10) |

## Windows (native, no Docker)

The `windows-local` branch adds `services/cdp-manage-win/`: the same control
plane and agent API, but it drives a regular Google Chrome window on the Windows
desktop (CDP on `127.0.0.1:9222`, control plane on `127.0.0.1:9300`, own
profile, Bearer token) with no Docker, WSL, Xvfb or VNC.

Requirements (Windows 10/11):

```powershell
winget install --id Google.Chrome --exact
winget install --id OpenJS.NodeJS.LTS --exact
```

Start it (zero npm dependencies, no `npm install`):

```powershell
cd services\cdp-manage-win
node start-browser.mjs            # Chrome (CDP :9222) + control plane (:9300)
node start-browser.mjs --status
node start-browser.mjs --stop
```

The first run writes a random token to `.state\token.txt`; every control-plane
call needs `Authorization: Bearer <token>` (`GET /healthz` is the only open
path, plus the read-only `GET /api/agent` guide). `.profile\` (per browser
binary: `chrome`, `edge`) and `.state\` are gitignored.

Differences from the Linux stack worth remembering:

- Chrome is the real GUI browser on the interactive desktop; there is no Xvfb.
  The CDP port stays loopback-only.
- No x11vnc/noVNC: `GET /api/desktop/screenshot` returns **503**; use
  `GET /api/tabs/{id}/screenshot?width=&height=` instead. The `/vnc` relay is
  present but has no server to forward to.
- `start-cdp.ps1` wraps the launcher for a logon Scheduled Task, so the service
  survives exec sessions and reboots. Chrome must run in a logged-in user
  session.

See `services/cdp-manage-win/README.md` for the full API list, environment
variables, Scheduled Task registration and smoke tests (`node test-api.mjs`,
`node test-login.mjs`).

Licence: none declared.
