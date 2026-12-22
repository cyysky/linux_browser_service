# cdp-manage-win — Windows native browser service

A Windows-native port of `services/cdp-manage`. Same token-authenticated control
plane and agent API, but no Docker, no WSL and no VNC: a real GUI Google Chrome
(stable) runs on the Windows desktop with CDP bound to `127.0.0.1:9222`, and
`node server.mjs` exposes the control plane on `127.0.0.1:9300`.

```
        (no Xvfb, no x11vnc, no noVNC, no Docker)
  Windows desktop
    └─ chrome.exe  --remote-debugging-port=9222  --user-data-dir=.profile\chrome
          └─ CDP 127.0.0.1:9222
  node server.mjs  ->  http://127.0.0.1:9300  (Bearer MGMT_TOKEN)
```

## Requirements (Windows 10/11)

| Piece | How to install |
|---|---|
| Google Chrome (stable) | `winget install --id Google.Chrome --exact` |
| Node.js LTS | `winget install --id OpenJS.NodeJS.LTS --exact` |

No `npm install` is needed: the service is plain Node ESM with zero
dependencies (`server.mjs`, `agent-api.mjs`, `start-browser.mjs`).

The service prefers the stable Google Chrome from the machine-wide install
(`C:\Program Files\Google\Chrome\Application\chrome.exe`) or the per-user
install (`%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`), and falls back
to Microsoft Edge only if Chrome is missing. Override with `BROWSER_PATH`.

## Quick start

```powershell
cd services\cdp-manage-win
node start-browser.mjs        # starts Chrome (CDP :9222) + control plane (:9300)
node start-browser.mjs --status
```

On first run a random token is written to `.state\token.txt` (override with
`MGMT_TOKEN`). Then:

```powershell
$token = (Get-Content .state\token.txt -Raw).Trim()
$H = @{ Authorization = "Bearer $token" }

# health (shows the browser version actually attached)
Invoke-RestMethod http://127.0.0.1:9300/api/health -Headers $H

# open a URL and read it back in one call
Invoke-RestMethod http://127.0.0.1:9300/api/browse -Method POST -Headers $H `
  -ContentType 'application/json' -Body '{"url":"http://127.0.0.1/vibe/login"}'

# list tabs, eval in one, screenshot it at phone size
(Invoke-RestMethod http://127.0.0.1:9300/api/tabs -Headers $H).tabs
Invoke-RestMethod http://127.0.0.1:9300/api/tabs/<id>/eval -Method POST -Headers $H `
  -ContentType 'application/json' -Body '{"expression":"document.title"}'
Invoke-WebRequest "http://127.0.0.1:9300/api/tabs/<id>/screenshot?width=390&height=844" `
  -Headers $H -OutFile shot.png
```

`GET /api/agent` returns the full self-description (guide, tool list, header to
send) and is readable without a token. `GET /openapi.json`, `GET /api/tools`
and `GET /llms.txt` are also available.

## Start / stop / status

```powershell
node start-browser.mjs              # idempotent: browser + control plane
node start-browser.mjs --status     # prints JSON: endpoints, health, pids
node start-browser.mjs --stop       # stops both (taskkill /T /F)
node start-browser.mjs --foreground # control plane in this console (logs)
```

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `CDP_PORT` | `9222` | browser debugging port (loopback only) |
| `MGMT_PORT` | `9300` | control plane port |
| `MGMT_BIND` | `127.0.0.1` | control plane bind address (non-loopback requires `MGMT_TOKEN`) |
| `MGMT_TOKEN` | generated | bearer token; otherwise read from `.state\token.txt` |
| `BROWSER_PATH` | auto | explicit browser executable |
| `MGMT_DISPLAY` / `MGMT_FBFILE` / `MGMT_NOVNC_DIR` | empty | kept for API compatibility; desktop capture is off on Windows |

## Run at logon (Scheduled Task)

`start-cdp.ps1` is the wrapper for a logon Scheduled Task so the service
survives exec sessions and reboots. It starts `start-browser.mjs` only when
`:9300` is not already listening, so it is safe to run repeatedly.

```powershell
$here = "C:\path\to\cdp-manage-win"
$u    = "$env:COMPUTERNAME\$env:USERNAME"
$act  = New-ScheduledTaskAction -Execute 'powershell.exe' `
          -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$here\start-cdp.ps1`""
$trg  = New-ScheduledTaskTrigger -AtLogOn -User $u
$set  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
Register-ScheduledTask -TaskName 'cdp-manage-win' -Action $act -Trigger $trg -Settings $set -User $u -Force
Start-ScheduledTask -TaskName 'cdp-manage-win'
```

The task needs an interactive logon session because Chrome runs on the desktop.
Start logs go to `.state\start.log`.

## What is kept from the original

- `server.mjs` + `agent-api.mjs` behaviour: `/api/health`, `/api/browse`,
  `/api/tabs*`, `/api/tabs/{id}/eval|text|screenshot|dialog`, `/api/dialogs`,
  `/api/loader`, `/api/stream`, `/api/agent`, `/api/tools`, `/api/files`,
  `/api/tabs/close-all`, `/api/tabs/prune`, `/openapi.json`, `/llms.txt`,
  SSE `/api/events`, the CDP websocket relay `/pw`.
- Token auth (`Authorization: Bearer <token>` or `?token=`), timing-safe compare.
- Dialog tracking (report blocking dialogs, accept/dismiss via API).
- 10-tab cap, tab eviction, 30s CDP timeout, a tab sweep every 2s.
- Static pages in `public/`: `/`, `/vnc.html`, `/stream.html`, `/mobile.html`.

## What differs on Windows

- **No Xvfb**: the browser is a normal Chrome window on the interactive desktop.
  `--remote-debugging-address=127.0.0.1` keeps CDP loopback-only;
  `--remote-allow-origins=*` lets the control plane's WebSocket relay through.
- **No x11vnc / noVNC**: there is no X display to forward. `/api/desktop/screenshot`
  returns **503** with a hint to use `/api/tabs/{id}/screenshot`; a `/vnc`
  WebSocket upgrade is accepted by the relay but immediately closes because no
  VNC server listens at `127.0.0.1:5901`. Treat `vnc.html` / `mobile.html` as
  inert markup on Windows — use `/api/tabs/{id}/screenshot` (with
  `?width=&height=`) for visuals.
- `MGMT_FBFILE` is empty, `MGMT_DISPLAY` is unused, `MGMT_NOVNC_DIR` only
  matters for the `/novnc/` static path (noVNC is not vendored here; the noVNC
  assets are not shipped with this port).
- **Profiles**: one per browser binary under `.profile\chrome` and
  `.profile\edge`, so switching the fallback never reuses another Chromium's
  local state. Stale `SingletonLock` / `SingletonCookie` / `SingletonSocket`
  files are removed on start. The profile holds cookies and logins: keep it out
  of git (`.gitignore` already excludes `.profile/` and `.state/`).
- `start-browser.mjs` is the port's own launcher; the Linux entrypoint
  (`entrypoint.sh`) and Docker files are not used here.

## Smoke tests

```powershell
node test-api.mjs     # health, tabs, eval, dialog detect/dismiss, screenshot, text
node test-login.mjs   # logs into Vibe Accounting through the service, checks dashboard
```

Both passed on 2026-12-22 (Google Chrome 159.0.8154.113 stable, Windows 11):
`/api/health` ok, dialog reported and cancelled, `390x844` PNG screenshot 200,
Vibe dashboard rendered with 0 horizontal overflow. `test-login.mjs` is
site-specific to the local Vibe stack at `http://127.0.0.1/vibe/`; adapt the URL
and credentials for other apps.

## Not carried over

- `novnc/` vendored front-end: not shipped (no VNC endpoint on Windows).
- `Dockerfile`, `docker-compose.yml`, `entrypoint.sh`, `deploy.sh`,
  `cdp-manage.service`: Linux/Docker only.
- `test-mobile*.mjs`: VNC-specific.

## Licence

None declared (same as the parent repository).
