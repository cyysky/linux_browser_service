# cdp-manage

Companion module to the [chrome-headless-cdp-ubuntu-vps](../) skill: a
token-authenticated control plane in front of the GUI Chrome that
`chrome-gui.service` runs on the browser host.

## The browser underneath

`chrome-gui.service` runs a **real GUI Chrome** on a virtual X server (Xvfb `:95`),
not `chrome-headless-shell`. It replaced the old headless service on 2026-12-04.

The reason for the switch: a headless endpoint can be driven but not *observed*.
Sites that defend themselves with captchas, interstitials, or behaviour checks fail
differently under headless, and when they fail there is nothing a human can look at.
A headed Chrome on Xvfb behaves exactly like a desktop browser — real window, real
compositor path, `chrome://webui` targets, `navigator.webdriver === false` — so it is
both the place to work out automation for a new site and the fallback when Lightpanda
hits a wall.

**It does not depend on a login session.** Xvfb is its own X server, so the stack
starts at boot from `multi-user.target`. Chrome on the GNOME desktop (`:0`) needs the
Wayland session, which only exists after `server` logs in; this does not. Because
`Linger=yes` is set for the user and the unit lives in `system.slice`, it also keeps
running across logout.

| | old | new |
|---|---|---|
| binary | `chrome-headless-shell` | full `chrome` |
| display | none (headless) | Xvfb `:95`, 1400x900 |
| runs as | root | `server` |
| needs login | no | no |
| visible | no | yes, via VNC on `127.0.0.1:5901` |
| `navigator.webdriver` | `true` | `false` |
| host | system | system |

`x11vnc` serves the display on loopback port **5901** (no password, loopback-only) so
a human can watch or intervene. RDP on 3389 shows the *desktop* session (`:0`), which
is a different display — use an SSH tunnel to 5901 for the automation browser.

To stop the browser, use `systemctl stop chrome-gui`. **Never `kill -9` it**: a
SIGKILL'd profile comes back wedged and fails with an instant SIGTRAP. See
`chrome-gui-xvfb.sh` for details.

The CDP endpoint (`127.0.0.1:9222`) has no authentication and is bound to
loopback, so it cannot be driven from another machine. `cdp-manage` fronts it with a
token-authenticated JSON API, a live dashboard, an SSE event feed, a
browser-level websocket for Playwright, and a tab cap so the shared browser cannot
be exhausted by a runaway script.

## Files

| File | Role |
|---|---|
| `server.mjs` | the service (Node >= 22 built-ins only, no npm install) |
| `public/index.html` | dashboard served at `/` |
| `public/vnc.html` | desktop VNC view, with a soft-keyboard button for phones |
| `public/mobile.html` | phone VNC view: touch gestures, pan, pinch zoom, soft keyboard |
| `cdp-manage.service` | systemd unit template, runs as `server` |
| `chrome-gui.service` | systemd unit for the browser itself (Xvfb + Chrome + VNC) |
| `chrome-gui-xvfb.sh` | launcher that unit runs; owns the whole browser stack |
| `deploy.sh` | installer for the control plane, runs as root |
| `install-browser.sh` | installer for `chrome-gui.service`, runs as root |

## Deploy

```bash
sudo bash deploy.sh
```

Installs in place: the unit is rewritten to the directory the script lives in,
`/etc/cdp-manage/env` is written (mode 600), `cdp-manage.service` is enabled and
restarted, and the token is printed so the caller can cache it.

Set `CDP_MANAGE_DEST` to install somewhere else (for example
`sudo CDP_MANAGE_DEST=/opt/cdp-manage bash deploy.sh`), and `CDP_MANAGE_USER` to
run as an account other than `server`. Do not install under `/tmp`: the unit sets
`PrivateTmp=true`, so the service sees an empty private `/tmp` and fails to start.

Then open `http://<browser-host>:9300/` for the dashboard. It asks for the token
once and keeps it in `localStorage`.

The control plane does not start the browser; it starts *after* it. The unit is
ordered `After=chrome-gui.service` and talks to `CDP_HTTP` (default
`http://127.0.0.1:9222`). If the browser is down, `/api/health` reports the
connection failure rather than hiding it.

## API

All `/api/*` routes need `Authorization: Bearer <token>` (or `?token=` for SSE and
one-off browser links).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Chrome version, endpoint, tab count and cap |
| `GET` | `/api/tabs` | page targets with title, url and LRU timestamps |
| `POST` | `/api/tabs` | open a tab: `{url, background, evict}` |
| `POST` | `/api/tabs/close-all` | close all but the newest, or `{except: [id]}` |
| `POST` | `/api/tabs/prune` | close LRU tabs down to `{keep}` |
| `GET` | `/api/tabs/:id` | one tab |
| `DELETE` | `/api/tabs/:id` | close a tab |
| `POST` | `/api/tabs/:id/navigate` | `{url, wait, timeoutMs}` |
| `POST` | `/api/tabs/:id/reload` | `{ignoreCache, wait}` |
| `POST` | `/api/tabs/:id/activate` | bring to front |
| `POST` | `/api/tabs/:id/eval` | `{expression, awaitPromise}` |
| `GET` | `/api/tabs/:id/text` | title, url, innerText, links, resources (`limit`, `waitMs`) |
| `GET` | `/api/tabs/:id/screenshot` | PNG of the page (`full`, `width`, `height`); 409 while a dialog is open |
| `GET` | `/api/tabs/:id/dialog` | the pending `alert`/`confirm`/`prompt` on this tab, or `null` |
| `POST` | `/api/tabs/:id/dialog` | answer it: `{accept, promptText}` |
| `GET` | `/api/dialogs` | every tab currently blocked by a dialog |
| `GET` | `/api/desktop/screenshot` | PNG/JPEG of the whole X display (`format`, `quality`) |
| `POST` | `/api/loader` | `{urls: [...]}` -> `[{page_content, metadata}]` for Open WebUI |
| `GET` | `/api/events` | SSE: target created/changed/destroyed |
| `GET` | `/healthz` | unauthenticated liveness probe |

Opening a tab past `MGMT_MAX_TABS` evicts the least-recently-used tab and reports
it in `evicted`; pass `"evict": false` to refuse instead.

```bash
TOKEN=$(sudo sed -n 's/^MGMT_TOKEN=//p' /etc/cdp-manage/env)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9300/api/health
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com"}' http://127.0.0.1:9300/api/tabs
```

Two behaviours worth knowing:

- `/text` waits up to 15 s for `document.readyState === "complete"` before
  reading, so a tab that was just opened does not report an empty body; pass
  `waitMs=0` to read whatever is there right now.
- `/screenshot` foregrounds the tab first. Headless Chrome throttles background
  tabs, and a capture from a background tab can otherwise stall for tens of seconds.

`/api/loader` is the native extension point for Open WebUI. Set its web loader to
the `external` engine and point it here:

```
web.loader.engine                 = external
web.loader.external_web_loader_url  = http://<browser-host>:9300/api/loader
web.loader.external_web_loader_api_key = <token>
```

Open WebUI then runs unpatched. Each URL is opened in its own background tab,
navigated with a bounded wait for the DOM to render text (`MGMT_LOADER_SETTLE_MS`),
read as `innerText`, and closed again; a URL that fails is logged and skipped so it
cannot sink the rest of the batch. URLs are fetched with a small worker pool
(`MGMT_LOADER_CONCURRENCY`). Its built-in `playwright` engine is the alternative,
but that dials `/pw` with Playwright's own browser-server protocol, which this raw
CDP relay cannot speak — hence the loader route.

The dashboard polls the tab list every 5 s when `auto` is checked. Capture and text
output survive those refreshes for as long as the selected tab stays selected;
switching tabs resets the detail panel.

## Playwright

The token gate also fronts the browser-level CDP websocket, so Playwright can drive
the shared browser from another machine:

```js
import { chromium } from "playwright-core";

const browser = await chromium.connectOverCDP(`ws://<browser-host>:9300/pw?token=${token}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? await context.newPage();
```

`/cdp` is an alias for `/pw`, and the dashboard's "Playwright URL" button copies
the endpoint with the current token. `browser.close()` only drops the websocket; it
does not stop the shared browser or close pages you did not create.

The tab cap and LRU tracking apply to tabs opened through `/api/tabs`; pages a
Playwright client creates directly bypass them, so reclaim with `/api/tabs/prune`
(or the dashboard) when a script runs away.

## Per-tab stream (screencast)

Every row in **Loaded tabs** has a **Stream** button next to **Capture**. It
opens `/stream.html?target=<tab id>`, which mirrors that one tab's rendering as
JPEG frames; clicking or typing in the image is forwarded to the page, so it
works as a remote control. The stream is a separate page rather than a panel
below the tab list, so one tab can be watched full-window while the dashboard
stays usable for the others.

How it works: the page opens the same `/pw` relay the Playwright clients use,
attaches to the chosen target, and calls `Page.startScreencast`. Each
`Page.screencastFrame` is drawn into an `<img>` and acknowledged. Nothing extra
is needed server-side, and no new dependency is involved.

Two behaviours that look like bugs but are not:

- **A static page emits exactly one frame.** Chrome's screencast is
  change-driven, not a fixed-fps video. An idle page sends a single frame and
  then nothing until something repaints. Animating content streams continuously
  (measured: 81 frames in 8s on a ticking counter).
- **A background tab emits no frames at all.** Not fewer - zero. Measured 0
  frames in 6s for a hidden tab versus 18 frames/6s for the same page once
  activated, on content animating every 120ms. Chrome only composites visible
  tabs and the screencast encoder is fed by the compositor, so watching a tab
  necessarily brings it to the front. The page calls `Target.activateTarget`
  before `Page.startScreencast`; without it the view stays black while the
  status still reads "live", which is a misleading state worth knowing about.
- **Input to a background tab is delayed by a fixed 5s per event.** Chrome
  throttles synthetic input to tabs that are not visible. The page calls
  `Target.activateTarget` before dispatching, which drops the round trip from
  ~15s to ~130ms - and matches what clicking a live view should do anyway.

Coordinates are mapped through `Page.getLayoutMetrics` (the CSS viewport), not
through the frame metadata: `metadata.deviceWidth/Height` describe the window,
not the page, and using them puts every click slightly off.

### URL bar

The URL bar takes what people actually type. A bare host gets `https://`; a bare
IP literal, `localhost` or an IPv6 literal gets `http://`, because those almost
never have a certificate and `https://` on them would simply fail to connect. An
explicit scheme is never rewritten, so `chrome://version` and `about:blank` are
left alone. The same normalisation applies to the per-tab "Navigate to" field.

## Desktop view (x11vnc)

`/vnc.html` shows the real X framebuffer over RFB - Chrome's own UI, native
dialogs, anything the screencast cannot see. The dashboard header links to it.
It needs noVNC's client library:

```bash
sudo apt-get install -y novnc        # provides /usr/share/novnc
```

The page imports `/novnc/core/rfb.js` through the control plane, which serves
those files from `MGMT_NOVNC_DIR` (default `/usr/share/novnc`) with a path
traversal check. The RFB connection itself goes over `/vnc`, a websocket-to-TCP
bridge to x11vnc at `MGMT_VNC_TARGET` (default `127.0.0.1:5901`).

That bridge is deliberately separate from the CDP relay: the CDP relay performs
a websocket handshake upstream, while x11vnc speaks raw RFB over plain TCP, so
`/vnc` strips websocket framing, forwards payload bytes, and re-wraps replies in
binary frames. It echoes the `binary` subprotocol - browsers abort the
connection if a requested subprotocol is not accepted, which looks like an
instant disconnect with no error.

### Phones: soft keyboard and pinch zoom

`/mobile.html` is the phone view; `/vnc.html` also carries a keyboard button so
a phone that opens it is not stuck without input. Use `/mobile.html` on a phone.

**Keyboard.** Tap the floating ⌨ button (bottom right). The page focuses a
hidden `#ime` input, which is what makes Android and iOS raise their own soft
keyboard - a canvas cannot do that, so noVNC's own `_focusCanvas` never opens
one. Text typed on the phone is sent to the remote as RFB key events, Chinese
included: each character goes out as a Unicode keysym (`0x01000000 | codepoint`),
which x11vnc accepts because `-add_keysyms` is on by default. Enter, Tab,
Escape, Backspace and the arrow keys are forwarded from `keydown` directly.
Tap ⌨ again to dismiss.

The hidden input must keep a real size, `opacity: 1`, a transparent background
and `font-size: 16px`: Android refuses to focus a 1x1 or `opacity: 0` input,
and iOS zooms the page for anything under 16px. Typed text is read by diffing
the input's value against a sentinel, because Android keyboards report
inconsistent `keyCode`s for the same character.

`navigator.virtualKeyboard.show()` is called as well, but it is a
secure-context-only API. Over plain HTTP on a LAN address - which is how this
service is normally reached - it does not exist, so the focus alone has to do
the work.

**Pinch zoom.** Two fingers spread or pinch to zoom between 0.5x and 4x, then
pan with the Pan mode (or two fingers). `2x` zooms to 2x and Home resets.

Zoom is applied through noVNC's own scaling, not against it. `scaleViewport` is
turned on and `applyZoom()` sizes `#screen` to `framebuffer x zoom`, so
noVNC's `autoscale()` derives the same factor from that box and its
ResizeObserver keeps it. Setting `display.scale` directly does not work:
resizing `#screen` makes noVNC reset the scale to 1.0 in its own
`requestAnimationFrame`, which always runs after ours, so the picture stays
frozen at 1:1 no matter how far the fingers spread.

Note that `clipViewport` and `scaleViewport` are properties on this noVNC
build, not constructor options - it reads only `credentials`, `shared`,
`repeaterID`, `wsProtocols` and `showDotCursor` from the options object, so
they have to be assigned after `new RFB(...)` or they are silently ignored.

The touch layer calls `preventDefault()` on `touchstart`, `touchmove` and
`touchend` so the browser does not scroll or zoom the page itself. Every one of
those handlers must let events on a `button` or `.panel` through untouched:
cancelling `touchend` suppresses the browser's compatibility `click`, so a
button inside the stage would otherwise never fire. That is invisible to a test
that calls `element.click()` directly - it needs real touch input to show up.

## JS dialogs and the desktop screenshot

A page can raise `alert()`, `confirm()` or `prompt()`. Chrome draws those as
browser UI on top of the page, and they **block that tab's renderer**. Two
consequences, both measured on this setup:

- **`Page.captureScreenshot` cannot see a dialog, and hangs while one is open.**
  No reply in 6s, against 69ms with no dialog. Other tabs are unaffected, so it
  is a per-tab block. `/api/tabs/:id/screenshot` therefore returns **409** with
  the dialog in the body, within a few seconds, instead of a bare 504 after 30.
- **`GET /api/desktop/screenshot` grabs the X display** with `ffmpeg -f x11grab`
  and sees everything: browser UI, tab strip, and the dialog itself. It is a
  separate process, so the blocked renderer does not affect it (~150-200ms).

### Answering a dialog

```bash
# what is blocking what
curl -H "authorization: Bearer $TOKEN" localhost:9300/api/dialogs

# accept a prompt and type into it
curl -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"accept":true,"promptText":"typed text"}' \
  localhost:9300/api/tabs/$ID/dialog

# decline a confirm
curl -X POST ... -d '{"accept":false}' localhost:9300/api/tabs/$ID/dialog
```

`Page.handleJavaScriptDialog` answers in ~1ms even while the tab is blocked,
which makes it the only way to clear a dialog from the API. The page then sees
the real return value: `false` for a declined `confirm()`, the typed string for
an accepted `prompt()`.

### Why the service watches every tab

`Page.javascriptDialogOpening` reaches only a session that **already** has `Page`
enabled, and Chrome does not replay it. A session that enables `Page` after the
dialog is up gets no event, its `Page.enable` hangs, and
`handleJavaScriptDialog` on it answers `No dialog is showing` - even though the
dialog is on screen. So `Page` has to be on *before* the dialog appears; there
is no recovery afterwards.

That is what the watcher is for: it enables `Page` on every page target, driven
by `Target.targetCreated` so a new tab is covered immediately, with a 2s sweep as
a backstop for tabs that predate the process. Attaching and enabling `Page` only
observes - it changes nothing about what a page does or how it renders.

A dialog on a tab that this service never saw (opened before it started, or
missed in a race) is still reported as a 409 on the page screenshot, but without
the dialog detail. Restarting the service after a tab is already blocked does
not help: the new process cannot learn about a dialog that opened before it
attached. Tabs created through `/api/tabs` are always covered.

### In the dashboard

The header's **Desktop screenshot** button shows the whole display in a modal,
which is the one capture that works when a tab is stuck. When any tab is blocked
by a dialog, an alert banner lists it with **Accept** / **Cancel** (and a text
field for a `prompt`, pre-filled with the page's default), so a stuck tab can be
cleared without leaving the dashboard.

## Configuration

`/etc/cdp-manage/env` (read by the unit, mode 600):

| Variable | Default | Notes |
|---|---|---|
| `MGMT_BIND` | `0.0.0.0` | set `127.0.0.1` to require an SSH tunnel |
| `MGMT_PORT` | `9300` | |
| `MGMT_TOKEN` | generated | bearer token |
| `CDP_HTTP` | `http://127.0.0.1:9222` | the Chrome endpoint |
| `MGMT_MAX_TABS` | `10` | open page cap |
| `MGMT_TIMEOUT_MS` | `30000` | per-CDP-command timeout |
| `MGMT_MAX_TEXT_CHARS` | `200000` | `/text` default cap |
| `MGMT_LOADER_SETTLE_MS` | `8000` | DOM-settle wait per `/api/loader` URL |
| `MGMT_LOADER_CONCURRENCY` | `4` | `/api/loader` parallel tabs |
| `MGMT_LOADER_MAX_URLS` | `50` | `/api/loader` URLs per call |
| `MGMT_NOVNC_DIR` | `/usr/share/novnc` | static root for `/novnc/*` |
| `MGMT_VNC_TARGET` | `127.0.0.1:5901` | x11vnc endpoint behind `/vnc` |
| `MGMT_DISPLAY` | `:95` | X display grabbed by `/api/desktop/screenshot` |
| `MGMT_DISPLAY_SIZE` | `1400x900` | its size, as `WxH` |
| `MGMT_DIALOG_TIMEOUT_MS` | `4000` | deadline for page capture, which a dialog blocks |

## Security

- The `/pw` relay hands a client the browser-level endpoint, so a token holder
  can reach every context and page. Treat the token like full control of the browser.
- The token is the only gate: it travels in cleartext over plain HTTP, so keep the
  listener on the LAN or WireGuard, and set `MGMT_BIND=127.0.0.1` plus
  `ssh -N -L 9300:127.0.0.1:9300 user@<browser-host>` when off-network.
- The service never talks to Chrome's debug port from outside: `9222` stays on
  loopback and must not be published.
- Rotate the token with `MGMT_TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | cut -c1-32)`
  in `/etc/cdp-manage/env`, then `systemctl restart cdp-manage`.
- The unit runs as `server` with `ProtectSystem=strict`, `ProtectHome=read-only`
  and `NoNewPrivileges`; it only ever opens a TCP connection to loopback.

## Limits

- The tab cap protects the browser, not the pages: a single tab can still pin CPU
  or memory. `prune` (or the dashboard) is the way to reclaim.
- Screenshots are capped at 4000 px wide and 20000 px tall for full-page captures.
- If Chrome is restarted, the service reconnects on the next request; no state is
  kept beyond the LRU timestamps.
