# cdp-manage-win — Windows native browser service

A Windows-native port of `cyysky/linux_browser_service` (`services/cdp-manage`).
Same token-authenticated control plane and agent API, but no Docker, no WSL and
no VNC: a real GUI Google Chrome (stable) runs on the Windows desktop with CDP
bound to `127.0.0.1:9222`, and `server.mjs` exposes the control plane on
`127.0.0.1:9300`.

```
        (no Xvfb, no x11vnc, no noVNC, no Docker)
  Windows desktop
    └─ chrome.exe  --remote-debugging-port=9222  --user-data-dir=.profile\chrome
          └─ CDP 127.0.0.1:9222
  node server.mjs  ->  http://127.0.0.1:9300  (Bearer MGMT_TOKEN)
```## Requirements (Windows 10/11, no Docker)

| Piece | How to install |
|---|---|
| Google Chrome (stable) | `winget install --id Google.Chrome --exact` |
| Node.js LTS | `winget install --id OpenJS.NodeJS.LTS --exact` |

The service prefers the stable Google Chrome from the per-user install
(`%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`) or the machine-wide
one (`C:\Program Files\Google\Chrome\Application\chrome.exe`), and only falls
back to Microsoft Edge if Chrome is missing. Override with `BROWSER_PATH`.

## What is kept from the original

- `server.mjs` + `agent-api.mjs` unchanged in behaviour: `/api/health`,
  `/api/browse`, `/api/tabs*`, `/api/tabs/{id}/eval|text|screenshot|dialog`,
  `/api/dialogs`, `/api/loader`, `/api/stream`, `/api/agent`, `/api/tools`,
  `/openapi.json`, SSE `/api/events`, the CDP websocket relay `/pw`.
- Token auth (`Authorization: Bearer <token>` or `?token=`), timing-safe compare.
- Dialog tracking (attach + enable Page on every tab, report blocking dialogs).
- 10-tab cap, tab eviction, 30s CDP timeout, watchPages sweep every 2s.
- Same `public/` dashboard pages (`/`, `/vnc.html`, `/stream.html`, `/mobile.html`
  are still served, but the VNC relay is not).

## What differs on Windows

- No Xvfb: the browser is a regular Edge/Chrome window on the interactive
  desktop. `--remote-debugging-address=127.0.0.1` keeps CDP loopback-only
  (`--remote-allow-origins=*` is needed for non-localhost WebSocket origins).
- No x11vnc / noVNC: `/api/desktop/screenshot` returns **503** with a hint to use
  `/api/tabs/{id}/screenshot` (the Xvfb framebuffer reader does not exist).
  `/vnc` upgrades are rejected by the CDP relay.
- `MGMT_FBFILE` is empty, `MGMT_DISPLAY` unused, `MGMT_NOVNC_DIR` only matters
  for the static `/novnc/` path (not used).
- The profile lives under `.profile\` next to `start-browser.mjs`, one per
  browser binary (`.profile\chrome`, `.profile\edge`) so switching the fallback
  never reuses another Chromium's local state. Stale
  `SingletonLock`/`SingletonCookie`/`SingletonSocket` files are removed on start.

## Start / stop / status

```powershell
node start-browser.mjs              # idempotent: starts browser + control plane
node start-browser.mjs --status
node start-browser.mjs --stop
node start-browser.mjs --foreground # service in the foreground (logs)
```

`start-cdp.ps1` wraps `start-browser.mjs` for the "Gigaleon Internal Business"
Scheduled Task, so the service survives agent exec sessions and reboots/logons.
The token is generated on first run into `.state/token.txt` (0600); override
with `MGMT_TOKEN`. `start-all.ps1` calls `start-cdp.ps1` when `:9300` is down.

## Using it

```powershell
$token = (Get-Content .state/token.txt -Raw).Trim()
$H = @{ Authorization = "Bearer $token" }

# health
Invoke-RestMethod http://127.0.0.1:9300/api/health -Headers $H

# one-call browse
Invoke-RestMethod http://127.0.0.1:9300/api/browse -Method POST -Headers $H `
  -ContentType 'application/json' -Body '{"url":"http://127.0.0.1/vibe/login"}'

# list tabs, eval in one, screenshot it
(Invoke-RestMethod http://127.0.0.1:9300/api/tabs -Headers $H).tabs
Invoke-RestMethod http://127.0.0.1:9300/api/tabs/<id>/eval -Method POST -Headers $H `
  -ContentType 'application/json' -Body '{"expression":"document.title"}'
Invoke-WebRequest "http://127.0.0.1:9300/api/tabs/<id>/screenshot?width=390&height=844" -Headers $H -OutFile shot.png
```

The full self-description is at `GET /api/agent` (no token needed to read the
guide; it tells you which header to send).

## Smoke tests

```powershell
node test-api.mjs     # health, tabs, eval, dialog detect/dismiss, screenshot, text
node test-login.mjs   # logs into Vibe through the service, checks the dashboard
```

Both passed on 2026-12-22 (Google Chrome 159.0.8154.113 stable / Windows 11):
`api/health` ok, dialog reported and cancelled, PNG screenshot 200, Vibe
dashboard rendered with 0 overflow.
