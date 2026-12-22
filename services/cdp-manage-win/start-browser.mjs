// Windows port of linux_browser_service's cdp-manage stack.
//
// Linux original:  Xvfb :95 -> Chrome -> x11vnc -> node server.mjs (control plane)
// This port:      Chrome (GUI, own profile; Edge fallback) -> node server.mjs (control plane)
//
// No Docker, no WSL, no Xvfb, no VNC. A real GUI browser still runs on the
// Windows desktop; its CDP port stays bound to 127.0.0.1 and the control plane
// on 127.0.0.1:9300 is token-authenticated.
//
// Usage:
//   node start-browser.mjs                 start browser + service (idempotent)
//   node start-browser.mjs --stop          stop both
//   node start-browser.mjs --status        print status
//   node start-browser.mjs --foreground    run service in this process (for logs)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = join(HERE, ".state");
const PROFILE_ROOT = join(HERE, ".profile");
const TOKEN_FILE = join(STATE_DIR, "token.txt");
const PID_FILE = join(STATE_DIR, "pids.json");
const LOG_FILE = join(STATE_DIR, "service.log");
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const MGMT_PORT = Number(process.env.MGMT_PORT || 9300);
const MGMT_BIND = process.env.MGMT_BIND || "127.0.0.1";
const BROWSER_PORT = CDP_PORT;
const CDP_HTTP = `http://127.0.0.1:${CDP_PORT}`;

const args = new Set(process.argv.slice(2));

function log(msg) { console.log(`[cdp-win] ${msg}`); }

function loadToken() {
  if (process.env.MGMT_TOKEN) return process.env.MGMT_TOKEN;
  if (existsSync(TOKEN_FILE)) {
    const t = readFileSync(TOKEN_FILE, "utf8").trim();
    if (t) return t;
  }
  mkdirSync(STATE_DIR, { recursive: true });
  const t = randomBytes(18).toString("hex");
  writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
  return t;
}

// Stable Google Chrome first (per-user install, then machine-wide), then Edge as
// a fallback. Beta/Dev/Canary channels live in sibling directories and are not
// listed here, so a stable build is always preferred.
const BROWSER_CANDIDATES = [
  join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

function findBrowser() {
  const explicit = process.env.BROWSER_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  for (const c of BROWSER_CANDIDATES) if (c && existsSync(c)) return c;
  return null;
}

async function cdpUp() {
  try {
    const r = await fetch(CDP_HTTP + "/json/version", { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}
async function mgmtUp() {
  try {
    const r = await fetch(`http://127.0.0.1:${MGMT_PORT}/healthz`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPids() {
  try { return JSON.parse(readFileSync(PID_FILE, "utf8")); } catch { return {}; }
}
function writePids(p) { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(PID_FILE, JSON.stringify(p, null, 2)); }

function killPid(pid) {
  if (!pid) return;
  try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
}

async function startBrowser() {
  if (await cdpUp()) { log(`browser CDP already up on :${CDP_PORT}`); return readPids().browser ?? null; }
  const exe = findBrowser();
  if (!exe) throw new Error("No Chrome or Edge found. Set BROWSER_PATH to a Chromium browser executable.");
  // One profile per browser binary: Chrome's and Edge's local state are not
  // interchangeable, and switching fallback must not corrupt either profile.
  const profileDir = join(PROFILE_ROOT, exe.toLowerCase().includes("chrome") ? "chrome" : "edge");
  mkdirSync(profileDir, { recursive: true });
  // Stale singleton locks after a crash would make Chrome think the profile is
  // in use; remove only those two files.
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    const p = join(profileDir, f);
    try { if (existsSync(p)) rmSyncForce(p); } catch {}
  }
  const flags = [
    `--remote-debugging-port=${BROWSER_PORT}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,AutofillServerCommunication",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-popup-blocking",
    "--disable-session-crashed-bubble",
    "--window-size=1400,900",
    "about:blank",
  ];
  const child = spawn(exe, flags, { detached: true, stdio: "ignore" });
  child.unref();
  const pids = readPids();
  pids.browser = child.pid;
  writePids(pids);
  log(`browser started pid=${child.pid} exe=${exe}`);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await cdpUp()) { log(`browser CDP ready on :${CDP_PORT}`); return child.pid; }
  }
  throw new Error("browser CDP did not come up within 30s");
}

function rmSyncForce(p) {
  try { rmSync(p, { force: true }); } catch {}
}

async function startService() {
  const token = loadToken();
  if (await mgmtUp()) { log(`control plane already up on :${MGMT_PORT}`); return readPids().service ?? null; }
  const env = {
    ...process.env,
    MGMT_TOKEN: token,
    MGMT_BIND,
    MGMT_PORT: String(MGMT_PORT),
    CDP_HTTP,
    // No X display on Windows: disable desktop capture rather than pointing at
    // a nonexistent Xvfb framebuffer.
    MGMT_DISPLAY: "",
    MGMT_FBFILE: "",
    MGMT_NOVNC_DIR: join(HERE, "public"),
  };
  const child = spawn(process.execPath, [join(HERE, "server.mjs")], {
    cwd: HERE, env, detached: true, stdio: "ignore",
  });
  child.unref();
  const pids = readPids();
  pids.service = child.pid;
  writePids(pids);
  log(`control plane started pid=${child.pid}`);
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    if (await mgmtUp()) { log(`control plane ready on http://${MGMT_BIND}:${MGMT_PORT}`); return child.pid; }
  }
  throw new Error("control plane did not start within 9s");
}

async function status() {
  const token = loadToken();
  const browser = await cdpUp();
  const mgmt = await mgmtUp();
  let info = null;
  if (mgmt) {
    try {
      const r = await fetch(`http://127.0.0.1:${MGMT_PORT}/api/health`, { headers: { authorization: "Bearer " + token } });
      info = await r.json();
    } catch {}
  }
  console.log(JSON.stringify({
    browserCdp: browser ? CDP_HTTP : null,
    controlPlane: mgmt ? `http://${MGMT_BIND}:${MGMT_PORT}` : null,
    tokenFile: TOKEN_FILE,
    health: info,
    pids: readPids(),
  }, null, 2));
  return browser && mgmt;
}

async function stop() {
  const pids = readPids();
  killPid(pids.service);
  killPid(pids.browser);
  writePids({});
  log("stopped (service + browser)");
}

if (args.has("--status")) {
  const ok = await status();
  process.exit(ok ? 0 : 2);
} else if (args.has("--stop")) {
  await stop();
  process.exit(0);
} else if (args.has("--foreground")) {
  const token = loadToken();
  const env = { ...process.env, MGMT_TOKEN: token, MGMT_BIND, MGMT_PORT: String(MGMT_PORT), CDP_HTTP, MGMT_FBFILE: "" };
  const child = spawn(process.execPath, [join(HERE, "server.mjs")], { cwd: HERE, env, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
} else {
  try {
    await startBrowser();
    await startService();
    await status();
  } catch (err) {
    console.error(`[cdp-win] ${err.message}`);
    process.exit(1);
  }
}
