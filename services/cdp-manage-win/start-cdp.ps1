# Start the Windows CDP browser service: Google Chrome (stable; Edge only as fallback)
# + the token-authenticated control plane. Idempotent: checks ports before starting.
# Called from start-all.ps1 / a logon Scheduled Task and safe to run by hand.
$ErrorActionPreference = 'SilentlyContinue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Test-Port($port) {
  try { $c = New-Object System.Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); return $true } catch { return $false }
}

if (-not (Test-Port 9300)) {
  # start-browser.mjs starts the browser (CDP 9222) and the control plane (9300),
  # each detached, then exits. The task owns the lifetime, not an agent session.
  & node.exe (Join-Path $here 'start-browser.mjs') *>> (Join-Path $here '.state\start.log')
}
