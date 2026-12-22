#!/usr/bin/env node
// cdp-manage - token-authenticated control plane for the GUI Chrome that
// chrome-gui.service exposes on 127.0.0.1:9222 (Xvfb-backed, no login needed).
//
// The CDP endpoint has no authentication and is bound to loopback, so it cannot
// be driven from another machine (and must not be published). This service fronts
// it with a JSON API, an SSE event feed and a dashboard, enforces a tab cap so
// the shared browser cannot be exhausted, and can be reached over the LAN or
// WireGuard with a bearer token.
//
// Playwright and other websocket CDP clients can connect to the shared browser
// through the same token gate: chromium.connectOverCDP(
//   "ws://<host>:<port>/pw?token=<token>").
//
// Open WebUI's native `external` web loader can be pointed at POST /api/loader,
// which extracts page text with the same shared browser. That keeps Open WebUI
// stock: its built-in `playwright` engine would instead dial /pw with Playwright's
// own browser-server protocol, which a raw CDP relay cannot speak.
//
// Zero dependencies: Node >= 22 built-ins only (http, fetch, WebSocket).
//
// Configuration (environment):
//   MGMT_BIND            listen address            (default 0.0.0.0)
//   MGMT_PORT            listen port               (default 9300)
//   MGMT_TOKEN           bearer token, required    (generated if unset)
//   CDP_HTTP             CDP base URL             (default http://127.0.0.1:9222, GUI Chrome)
//   MGMT_MAX_TABS        open page cap            (default 10)
//   MGMT_TIMEOUT_MS      per-operation timeout   (default 30000)
//   MGMT_MAX_TEXT_CHARS  text extraction cap     (default 200000)
//   MGMT_LOADER_SETTLE_MS DOM-settle wait for /api/loader (default 8000)
//   MGMT_LOADER_CONCURRENCY /api/loader parallel tabs  (default 4)
//   MGMT_LOADER_MAX_URLS  /api/loader URLs per call   (default 50)

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, open, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { agentGuide, TOOLS, openApi, llmsTxt } from "./agent-api.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const CONFIG = {
  bind: process.env.MGMT_BIND || "0.0.0.0",
  port: num("MGMT_PORT", 9300),
  token: process.env.MGMT_TOKEN || "",
  cdpHttp: (process.env.CDP_HTTP || "http://127.0.0.1:9222").replace(/\/+$/, ""),
  maxTabs: num("MGMT_MAX_TABS", 10),
  timeoutMs: num("MGMT_TIMEOUT_MS", 30000),
  maxTextChars: num("MGMT_MAX_TEXT_CHARS", 200000),
  loaderSettleMs: num("MGMT_LOADER_SETTLE_MS", 8000),
  loaderConcurrency: num("MGMT_LOADER_CONCURRENCY", 4),
  loaderMaxUrls: num("MGMT_LOADER_MAX_URLS", 50),
  // The X display the browser renders on. The desktop screenshot grabs this
  // instead of the page surface, so browser UI - including a JS alert, which
  // Page.captureScreenshot cannot see - ends up in the image.
  display: process.env.MGMT_DISPLAY || ":95",
  displaySize: process.env.MGMT_DISPLAY_SIZE || "1400x900",
  // Xvfb's -fbdir writes its framebuffer here as an XWD file. Reading it
  // directly is what lets the image ship without ffmpeg (measured +441 MB) or
  // xwd: one read plus a zlib PNG encode, no subprocess. If unset, the desktop
  // endpoint reports that it is unavailable rather than failing obscurely.
  fbFile: process.env.MGMT_FBFILE || "/tmp/xvfb/Xvfb_screen0",
  // Page.captureScreenshot hangs while a JS dialog is open, so the page-level
  // capture needs its own, much shorter deadline. The desktop grab reads a
  // file and is unaffected by it.
  dialogAwareTimeoutMs: num("MGMT_DIALOG_TIMEOUT_MS", 4000),
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_VIEWPORT = 4000;
const MAX_FULL_HEIGHT = 20000;

// Only what noVNC actually loads. Keeping the list explicit means a stray file
// in /usr/share/novnc cannot be served by accident.
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

// Browser-level CDP relay for Playwright (chromium.connectOverCDP) and other
// websocket clients: ws://<host>:<port>/pw?token=<token> -> the browser
// endpoint on the CDP port. Raw byte relay, so websocket framing, masking and
// fragmentation pass through untouched.
const CDP_URL = new URL(CONFIG.cdpHttp);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_PATHS = new Set(["/pw", "/cdp"]);
const relays = new Set();

// Where noVNC's static assets live, and where x11vnc listens. Both are
// overridable so the unit can move without a code change.
const NOVNC_DIR = process.env.MGMT_NOVNC_DIR || "/usr/share/novnc";
const VNC_TARGET = (() => {
  const raw = process.env.MGMT_VNC_TARGET || "127.0.0.1:5901";
  const [host, port] = raw.split(":");
  return { host: host || "127.0.0.1", port: Number(port) || 5901 };
})();

class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// ---------------------------------------------------------------------------
// CDP client: one browser-level websocket, flat sessions per page target.
// ---------------------------------------------------------------------------

class CdpBrowser {
  #ws = null;
  #nextId = 1;
  #pending = new Map();
  #connecting = null;
  #listeners = new Set();
  #sessions = new Map();
  #sessionTargets = new Map();

  constructor(httpBase, timeoutMs) {
    this.httpBase = httpBase;
    this.timeoutMs = timeoutMs;
  }

  async #httpJson(path) {
    let res;
    try {
      res = await fetch(this.httpBase + path);
    } catch (err) {
      throw new HttpError(502, `CDP endpoint unreachable: ${err.message}`);
    }
    if (!res.ok) throw new HttpError(502, `CDP ${path} -> HTTP ${res.status}`);
    return res.json();
  }

  version() {
    return this.#httpJson("/json/version");
  }

  onEvent(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must not take the service down.
      }
    }
  }

  async #open() {
    const { webSocketDebuggerUrl } = await this.version();
    if (!webSocketDebuggerUrl) {
      throw new HttpError(502, "CDP exposes no webSocketDebuggerUrl");
    }
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new HttpError(504, "CDP websocket connect timed out")), 10000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new HttpError(502, "CDP websocket failed to connect"));
      }, { once: true });
    });
    ws.addEventListener("message", (event) => this.#onMessage(event.data));
    ws.addEventListener("close", () => this.#onClose(ws));
    ws.addEventListener("error", () => {});
    this.#ws = ws;
    await this.send("Target.setDiscoverTargets", { discover: true });
  }

  async connect() {
    if (this.#ws && this.#ws.readyState === 1) return;
    if (this.#connecting) return this.#connecting;
    this.#connecting = this.#open().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  #onClose(ws) {
    if (this.#ws !== ws) return;
    this.#ws = null;
    this.#sessions.clear();
    this.#sessionTargets.clear();
    for (const [, pending] of this.#pending) {
      pending.reject(new HttpError(503, "CDP websocket closed"));
    }
    this.#pending.clear();
    this.#emit({ type: "disconnected" });
  }

  #onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        pending.reject(new HttpError(502, msg.error.message, msg.error));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method === "Target.attachedToTarget") {
      const { targetInfo, sessionId } = msg.params;
      this.#sessions.set(targetInfo.targetId, sessionId);
      this.#sessionTargets.set(sessionId, targetInfo.targetId);
    } else if (msg.method === "Target.detachedFromTarget") {
      const targetId = this.#sessionTargets.get(msg.params.sessionId);
      if (targetId) {
        this.#sessions.delete(targetId);
        this.#sessionTargets.delete(msg.params.sessionId);
      }
    }
    // sessionId is carried through so subscribers can map a page-level event
    // back to its target; msg.params alone does not always contain it.
    this.#emit({ type: "cdp", method: msg.method, params: msg.params, sessionId: msg.sessionId });
  }

  targetForSession(sessionId) {
    return this.#sessionTargets.get(sessionId) ?? null;
  }

  send(method, params = {}, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = this.#ws;
      if (!ws || ws.readyState !== 1) {
        reject(new HttpError(503, "CDP websocket is not connected"));
        return;
      }
      const id = this.#nextId++;
      const limit = timeoutMs ?? this.timeoutMs;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new HttpError(504, `${method} timed out after ${limit} ms`));
      }, limit);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      ws.send(JSON.stringify(message));
    });
  }

  async call(method, params = {}, sessionId) {
    await this.connect();
    return this.send(method, params, sessionId);
  }

  async targets() {
    const { targetInfos } = await this.call("Target.getTargets");
    return targetInfos ?? [];
  }

  async attach(targetId) {
    await this.connect();
    const existing = this.#sessions.get(targetId);
    if (existing) return existing;
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    this.#sessions.set(targetId, sessionId);
    this.#sessionTargets.set(sessionId, targetId);
    return sessionId;
  }

  async detach(targetId) {
    const sessionId = this.#sessions.get(targetId);
    if (!sessionId) return;
    this.#sessions.delete(targetId);
    this.#sessionTargets.delete(sessionId);
    await this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

const cdp = new CdpBrowser(CONFIG.cdpHttp, CONFIG.timeoutMs);

// ---------------------------------------------------------------------------
// Tab bookkeeping: creation order plus LRU, used by the cap and /prune.
// ---------------------------------------------------------------------------

const seen = new Map();

function touch(targetId) {
  const entry = seen.get(targetId) ?? { firstSeen: Date.now() };
  entry.lastUsed = Date.now();
  seen.set(targetId, entry);
  return entry;
}

function statsFor(targetId) {
  const entry = seen.get(targetId);
  return {
    firstSeen: entry?.firstSeen ? new Date(entry.firstSeen).toISOString() : null,
    lastUsed: entry?.lastUsed ? new Date(entry.lastUsed).toISOString() : null,
  };
}

async function pageTargets() {
  const targets = await cdp.targets();
  const pages = targets.filter((t) => t.type === "page");
  const live = new Set(pages.map((t) => t.targetId));
  for (const id of [...seen.keys()]) {
    if (!live.has(id)) seen.delete(id);
  }
  for (const page of pages) {
    if (!seen.has(page.targetId)) touch(page.targetId);
  }
  return pages;
}

function describe(target) {
  return {
    id: target.targetId,
    type: target.type,
    title: target.title || "",
    url: target.url || "",
    attached: Boolean(target.attached),
    openerId: target.openerId ?? null,
    ...statsFor(target.targetId),
  };
}

async function requirePage(targetId) {
  const pages = await pageTargets();
  const page = pages.find((t) => t.targetId === targetId);
  if (!page) {
    // The usual causes are a human closing the tab in the VNC session, or the
    // tab cap evicting it - both leave an agent guessing, so name them.
    throw new HttpError(404, `no page target ${targetId}`, {
      hint:
        "That tab is not open. A person watching over VNC may have closed it, or the "
        + `${CONFIG.maxTabs}-tab cap evicted it as least recently used. Ids are not `
        + "stable across a browser restart either.",
      nextSteps: [
        "GET /api/tabs for the tabs that are actually open",
        "POST /api/tabs to open a fresh one, or POST /api/browse to read a URL directly",
      ],
      docs: "/api/agent",
    });
  }
  touch(targetId);
  return page;
}

async function evictToFit(max, protect = new Set()) {
  const pages = await pageTargets();
  const victims = pages
    .filter((t) => !protect.has(t.targetId))
    .sort((a, b) => (seen.get(a.targetId)?.lastUsed ?? 0) - (seen.get(b.targetId)?.lastUsed ?? 0));
  const evicted = [];
  while (pages.length - evicted.length > max && victims.length > 0) {
    const victim = victims.shift();
    await cdp.call("Target.closeTarget", { targetId: victim.targetId });
    evicted.push({ id: victim.targetId, url: victim.url, title: victim.title });
  }
  return evicted;
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------

async function waitForReady(sessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      }, sessionId);
      if (result?.value === "complete") return true;
    } catch {
      // Context is being swapped mid-navigation; retry until the deadline.
    }
    await sleep(200);
  }
  return false;
}

async function navigate(targetId, url, { wait = true, timeoutMs = CONFIG.timeoutMs } = {}) {
  const sessionId = await cdp.attach(targetId);
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  const result = await cdp.send("Page.navigate", { url }, sessionId);
  if (result.errorText) throw new HttpError(502, `navigation failed: ${result.errorText}`);
  const loaded = wait ? await waitForReady(sessionId, timeoutMs) : false;
  return { frameId: result.frameId, loaderId: result.loaderId, loaded };
}

async function evaluate(targetId, expression, { awaitPromise = false, timeoutMs = CONFIG.timeoutMs } = {}) {
  const sessionId = await cdp.attach(targetId);
  await cdp.send("Runtime.enable", {}, sessionId);
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
  }, sessionId);
  if (exceptionDetails) {
    const text = exceptionDetails.exception?.description || exceptionDetails.text || "evaluation failed";
    throw new HttpError(422, text);
  }
  return result?.value;
}

// ---------------------------------------------------------------------------
// Raw CDP passthrough.
//
// Every gap hit while driving the AIA eClaims portal traced back to one thing:
// the API exposed only fixed-shape actions, so anything the portal needed that
// was not already wrapped had to be reimplemented client-side. This sends one
// arbitrary CDP method on a tab's session, which makes the surface complete -
// Input.dispatchMouseEvent, DOM.setFileInputFiles, Browser.setDownloadBehavior,
// Network.*, Storage.*, all of it.
// ---------------------------------------------------------------------------

const CDP_METHOD_RE = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

async function cdpSend(targetId, method, params = {}, timeoutMs) {
  const sessionId = await cdp.attach(targetId);
  return cdp.send(method, params, sessionId, timeoutMs);
}

// ---------------------------------------------------------------------------
// Real input events.
//
// Angular's app-select-dropdown ignores element.click() entirely: it only
// reacts to a genuine press/release pair at real coordinates. A click helper
// that skips the mouseMoved step leaves bs-datepicker stuck on hover, which is
// why the date control needed three separate events to register one pick.
// ---------------------------------------------------------------------------

async function elementBox(targetId, selector) {
  const box = await evaluate(targetId, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    return {
      x: r.left, y: r.top, width: r.width, height: r.height,
      inView: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
      disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
      tag: el.tagName.toLowerCase(),
    };
  })()`);
  if (!box) throw new HttpError(404, `no element matches ${selector}`);
  return box;
}

// A background tab receives no real input: Chrome dispatches Input.* events
// against the foreground target, so a click on a hidden tab returns coordinates
// and changes nothing. Measured: visibilityState "hidden" -> handler never ran,
// same call after Target.activateTarget -> handler ran. Focusing first is the
// fix; it costs focus but the alternative is a click that silently does nothing.
async function ensureForeground(targetId) {
  const state = await evaluate(targetId, "document.visibilityState");
  if (state === "visible") return { focused: false, visibilityState: state };
  await cdp.call("Target.activateTarget", { targetId });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const now = await evaluate(targetId, "document.visibilityState");
    if (now === "visible") return { focused: true, visibilityState: now };
    await sleep(50);
  }
  throw new HttpError(409, "tab stayed hidden after activating it", {
    visibilityState: state,
    hint:
      "Another tab or window holds focus, so real input events cannot reach this one. "
      + "Close or activate the tab holding focus, or use /eval to click in JS instead.",
  });
}

async function mouseClick(targetId, { x, y, button = "left", clickCount = 1, steps = 1 } = {}) {
  const sessionId = await cdp.attach(targetId);
  const point = { x, y, button, clickCount };
  // mouseMoved first, then press, then release. Dropping the move leaves
  // bs-datepicker on hover only and the pick silently does nothing.
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, sessionId);
  for (let i = 0; i < steps; i++) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point }, sessionId);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point }, sessionId);
  }
  return { x, y, button, clickCount, steps };
}

async function typeText(targetId, text, { delayMs = 0 } = {}) {
  await ensureForeground(targetId);
  const sessionId = await cdp.attach(targetId);
  for (const ch of text) {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch }, sessionId);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", text: ch, unmodifiedText: ch }, sessionId);
    if (delayMs > 0) await sleep(delayMs);
  }
  return { typed: text.length };
}

const KEYS = {
  Enter: { windowsVirtualKeyCode: 13, key: "Enter", code: "Enter", text: "\r" },
  Tab: { windowsVirtualKeyCode: 9, key: "Tab", code: "Tab" },
  Escape: { windowsVirtualKeyCode: 27, key: "Escape", code: "Escape" },
  Backspace: { windowsVirtualKeyCode: 8, key: "Backspace", code: "Backspace" },
  ArrowDown: { windowsVirtualKeyCode: 40, key: "ArrowDown", code: "ArrowDown" },
  ArrowUp: { windowsVirtualKeyCode: 38, key: "ArrowUp", code: "ArrowUp" },
  Space: { windowsVirtualKeyCode: 32, key: " ", code: "Space", text: " " },
};

async function pressKey(targetId, key) {
  const spec = KEYS[key];
  if (!spec) {
    throw new HttpError(400, `unsupported key ${key}`, {
      supported: Object.keys(KEYS),
    });
  }
  await ensureForeground(targetId);
  const sessionId = await cdp.attach(targetId);
  // Tab is what moves Angular's form past ng-untouched, which is what keeps
  // the NEXT button disabled; without it the button never enables.
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...spec }, sessionId);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...spec }, sessionId);
  return { key };
}

// ---------------------------------------------------------------------------
// File upload.
//
// DOM.setFileInputFiles needs a path the *browser process* can open, and the
// browser runs in the container while the caller is usually on the host. Only
// /profile is a real mount; /tmp is a tmpfs, so a file staged there vanishes.
// That mismatch is what made a host path upload report size 0 with no error.
// ---------------------------------------------------------------------------

// Configurable so the same code runs on the host for tests; in the container
// it defaults to the one real mount the browser process can read.
const UPLOAD_ROOT = process.env.MGMT_UPLOAD_DIR || "/profile/uploads";

async function ensureUploadDir() {
  await mkdir(UPLOAD_ROOT, { recursive: true });
  return UPLOAD_ROOT;
}

async function setFileInput(targetId, { selector, files }) {
  const sessionId = await cdp.attach(targetId);
  await cdp.send("DOM.enable", {}, sessionId);
  const { root } = await cdp.send("DOM.getDocument", { depth: 1 }, sessionId);
  const { nodeId } = await cdp.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector,
  }, sessionId);
  if (!nodeId) throw new HttpError(404, `no element matches ${selector}`);
  await cdp.send("DOM.setFileInputFiles", { nodeId, files }, sessionId);
  // The portal reports a zero size for a file it did not really receive, so
  // read the size back rather than trusting the call's lack of an error.
  const sizes = await evaluate(targetId, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    return el && el.files ? Array.from(el.files).map((f) => ({ name: f.name, size: f.size })) : [];
  })()`);
  const total = (sizes ?? []).reduce((sum, f) => sum + f.size, 0);
  if (total === 0) {
    throw new HttpError(502, "file input accepted the paths but every file reads back as 0 bytes", {
      files,
      hint:
        "The browser runs in the container, so the path must be readable inside it. "
        + `${UPLOAD_ROOT} is on the cdp-profile volume; /tmp is a tmpfs and cannot see host files. `
        + "POST the bytes to /api/files first and use the returned path.",
      nextSteps: ["POST /api/files with {\"name\": \"...\", \"contentBase64\": \"...\"}"],
    });
  }
  return { selector, files: sizes, totalBytes: total };
}

// ---------------------------------------------------------------------------
// In-page fetch, returned to the caller.
//
// SAVE A COPY on the AIA receipt page is not a download button: it walks the
// whole eClaims pager back to the login screen and voids the session, and
// Browser.setDownloadBehavior writes nothing because /tmp is a tmpfs. Fetching
// inside the page and returning base64 is the path that actually works.
// ---------------------------------------------------------------------------

const MAX_FETCH_BYTES = 32 * 1024 * 1024;

async function pageFetch(targetId, {
  url, method = "GET", headers = {}, body, credentials = "include", timeoutMs = 60000,
}) {
  if (!url) throw new HttpError(400, "url is required");
  const result = await evaluate(targetId, `(async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ${Number(timeoutMs) || 60000});
    try {
      const init = {
        method: ${JSON.stringify(method)},
        headers: ${JSON.stringify(headers)},
        credentials: ${JSON.stringify(credentials)},
        signal: ctl.signal,
      };
      ${body === undefined ? "" : `init.body = ${JSON.stringify(body)};`}
      const res = await fetch(${JSON.stringify(url)}, init);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > ${MAX_FETCH_BYTES}) {
        return { ok: false, status: res.status, error: "response exceeds ${MAX_FETCH_BYTES} bytes" };
      }
      let binary = "";
      const CHUNK = 0x8000;
      for (let i = 0; i < buf.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
      }
      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        url: res.url,
        contentType: res.headers.get("content-type") || "",
        bytes: buf.length,
        base64: btoa(binary),
      };
    } catch (err) {
      return { ok: false, status: 0, error: String(err && err.message || err) };
    } finally {
      clearTimeout(timer);
    }
  })()`, { awaitPromise: true, timeoutMs: (Number(timeoutMs) || 60000) + 5000 });
  return result;
}

async function readPage(targetId, limit, waitMs = 15000) {
  const sessionId = await cdp.attach(targetId);
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  // A tab that was just opened in the background can still be loading; reading it
  // straight away would report an empty body, so give it a bounded chance first.
  if (waitMs > 0) await waitForReady(sessionId, waitMs);
  const expression = `(() => {
    const body = document.body ? document.body.innerText : "";
    return {
      title: document.title,
      url: location.href,
      readyState: document.readyState,
      text: body,
      textLength: body.length,
      links: [...document.querySelectorAll("a[href]")].slice(0, 200).map((a) => ({ text: (a.innerText || "").trim().slice(0, 120), href: a.href })),
      resources: performance.getEntriesByType("resource").slice(0, 200).map((r) => ({ name: r.name, type: r.initiatorType, duration: Math.round(r.duration) })),
    };
  })()`;
  const value = await evaluate(targetId, expression);
  if (typeof value?.text === "string" && value.text.length > limit) {
    value.text = value.text.slice(0, limit);
    value.truncated = true;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Native web loader: Open WebUI's `external` WEB_LOADER_ENGINE POSTs
// {"urls": [...]} and expects [{"page_content", "metadata"}] back. Serving that
// from the shared browser lets Open WebUI run stock, with the DOM-settle wait
// living here (next to the browser) instead of in a patched loader.
// ---------------------------------------------------------------------------

const loading = new Set();

async function waitForText(sessionId, settleMs) {
  const deadline = Date.now() + settleMs;
  while (Date.now() < deadline) {
    try {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: "document.body ? document.body.innerText.trim().length : 0",
        returnByValue: true,
      }, sessionId);
      if (typeof result?.value === "number" && result.value > 50) return true;
    } catch {
      // Execution context is swapped mid-navigation; retry until the deadline.
    }
    await sleep(200);
  }
  return false;
}

async function loaderDocument(url, { settleMs }) {
  const created = await cdp.call("Target.createTarget", { url: "about:blank", background: true });
  const targetId = created.targetId;
  touch(targetId);
  loading.add(targetId);
  try {
    // Never evict a sibling request's in-flight tab, only older idle ones.
    await evictToFit(CONFIG.maxTabs, new Set(loading));
    const sessionId = await cdp.attach(targetId);
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    const result = await cdp.send("Page.navigate", { url }, sessionId);
    if (result.errorText) throw new HttpError(502, `navigation failed: ${result.errorText}`);
    // 'load' never fires on ad-heavy pages, so wait on the parsed DOM instead.
    await waitForText(sessionId, settleMs);
    const value = await evaluate(targetId, `(() => {
      const body = document.body ? document.body.innerText : "";
      const meta = document.querySelector('meta[name="description"]');
      return {
        title: document.title,
        lang: document.documentElement ? (document.documentElement.getAttribute("lang") || "") : "",
        description: meta ? (meta.getAttribute("content") || "") : "",
        text: body,
      };
    })()`);
    const metadata = { source: url };
    if (value?.title) metadata.title = value.title;
    if (value?.description) metadata.description = value.description;
    if (value?.lang) metadata.language = value.lang;
    const text = typeof value?.text === "string" ? value.text.slice(0, CONFIG.maxTextChars) : "";
    return { page_content: text, metadata };
  } finally {
    loading.delete(targetId);
    await cdp.detach(targetId).catch(() => {});
    await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function screenshot(targetId, { full = false, width = 1280, height = 800, timeoutMs } = {}) {
  // A pending dialog blocks the renderer, so this would otherwise sit until the
  // global timeout and then report a bare 504 with no explanation. Fail fast
  // with the reason instead, and point at the capture that does work.
  if (openDialogs.has(targetId)) {
    const dialog = openDialogs.get(targetId);
    throw new HttpError(409, `a ${dialog.type} dialog is open on this tab, so the page cannot be captured`, {
      dialog,
      hint: "use /api/desktop/screenshot, or POST /api/tabs/{id}/dialog to dismiss it",
    });
  }
  const sessionId = await cdp.attach(targetId);
  // Every step below runs against a renderer that a dialog can block, so they
  // all get the short deadline. Without it the first one alone burns the full
  // 30s before anything is reported.
  const limit = timeoutMs ?? CONFIG.dialogAwareTimeoutMs;
  try {
    await cdp.send("Page.enable", {}, sessionId, limit);
    // Headless Chrome throttles background tabs, so Page.captureScreenshot on a
    // tab opened in the background can stall. Foregrounding it brings the
    // capture down to ~100ms.
    await cdp.call("Target.activateTarget", { targetId });
    await cdp.send("Page.bringToFront", {}, sessionId, limit);
  } catch (err) {
    if (err.status === 504) {
      const dialog = openDialogs.get(targetId);
      throw new HttpError(409, dialog
        ? `a ${dialog.type} dialog is open on this tab, so the page cannot be captured`
        : "this tab's renderer is not responding, which is what a pending dialog looks like", {
        dialog: dialog ?? null,
        hint: "GET /api/desktop/screenshot still works and shows the dialog; POST /api/tabs/{id}/dialog dismisses it",
      });
    }
    throw err;
  }
  const viewport = {
    width: clamp(Math.round(width), 64, MAX_VIEWPORT),
    height: clamp(Math.round(height), 64, MAX_VIEWPORT),
    deviceScaleFactor: 1,
    mobile: false,
  };
  await cdp.send("Emulation.setDeviceMetricsOverride", viewport, sessionId);
  try {
    const params = { format: "png", fromSurface: true };
    if (full) {
      const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
      const size = metrics.cssContentSize ?? metrics.contentSize;
      if (size?.width && size?.height) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: clamp(Math.ceil(size.width), 64, MAX_VIEWPORT),
          height: clamp(Math.ceil(size.height), 64, MAX_FULL_HEIGHT),
          deviceScaleFactor: 1,
          mobile: false,
        }, sessionId);
      }
      params.captureBeyondViewport = true;
    }
    const { data } = await cdp.send("Page.captureScreenshot", params, sessionId, limit);
    return Buffer.from(data, "base64");
  } catch (err) {
    // A dialog that opened between the check above and the capture leaves this
    // hanging until the deadline; say what happened rather than "timed out".
    if (err.status === 504) {
      const dialog = openDialogs.get(targetId);
      throw new HttpError(409, dialog
        ? `a ${dialog.type} dialog opened during capture, so the page cannot be captured`
        : "this tab's renderer is not responding, which is what a pending dialog looks like", {
        dialog: dialog ?? null,
        hint: "GET /api/desktop/screenshot still works and shows the dialog; POST /api/tabs/{id}/dialog dismisses it",
      });
    }
    throw err;
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Desktop capture: grab the X display itself, not the page surface.
//
// Page.captureScreenshot renders the page viewport only. A JS alert, confirm or
// prompt is browser UI drawn by the window manager on top of the page, so it is
// invisible to CDP - and worse, while one is open the page's renderer is blocked
// and captureScreenshot never answers (measured: no reply in 6s, while the same
// call takes 69ms with no dialog). Grabbing the display sees the dialog and is
// unaffected by the block, which is what makes an alert diagnosable at all.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PNG encoding of the XWD framebuffer.
//
// Xvfb with -fbdir mmaps its framebuffer to a file in XWD format: a 160-byte
// header, a colormap, then raw pixels. Reading that file and encoding PNG with
// Node's own zlib replaces ffmpeg, which measured +441 MB in the image for
// this one endpoint, and xwd, which would be another subprocess per call.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

// Byte index of a channel within a pixel: the offset of the mask's lowest set
// bit divided by 8. NOT Math.log2(mask) / 8 - for 0xff0000 that is 2.999, and
// indexing a Buffer with a non-integer yields undefined, which silently
// encodes every pixel as black.
function channelByte(mask, name) {
  if (!mask) throw new HttpError(500, `framebuffer has no ${name} mask`);
  let lowest = 0;
  while (!((mask >>> lowest) & 1)) lowest++;
  if (lowest % 8 !== 0) {
    throw new HttpError(500, `${name} mask 0x${mask.toString(16)} is not byte aligned`);
  }
  return lowest / 8;
}

function xwdToPng(buf) {
  // XWD header: 25 big-endian uint32 fields.
  const headerSize = buf.readUInt32BE(0);
  const fileVersion = buf.readUInt32BE(4);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitsPerPixel = buf.readUInt32BE(44);
  const bytesPerLine = buf.readUInt32BE(48);
  const redMask = buf.readUInt32BE(56);
  const greenMask = buf.readUInt32BE(60);
  const blueMask = buf.readUInt32BE(64);
  const ncolors = buf.readUInt32BE(76);

  if (fileVersion !== 7) throw new HttpError(500, `unsupported XWD version ${fileVersion}`);
  if (bitsPerPixel !== 32) throw new HttpError(500, `unsupported framebuffer depth ${bitsPerPixel} bpp`);
  if (!width || !height) throw new HttpError(500, "framebuffer reports zero size");

  const dataStart = headerSize + ncolors * 12;
  const expected = dataStart + bytesPerLine * height;
  if (buf.length < expected) {
    throw new HttpError(500, `framebuffer truncated: ${buf.length} bytes, need ${expected}`);
  }

  const r = channelByte(redMask, "red");
  const g = channelByte(greenMask, "green");
  const b = channelByte(blueMask, "blue");

  // Truecolour RGB, one filter byte (0 = none) per scanline. A 1400x900 frame
  // is 3.8 MB before deflate, so this stays a few ms.
  const raw = Buffer.allocUnsafe((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    const row = dataStart + y * bytesPerLine;
    raw[o++] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + x * 4;
      raw[o++] = buf[p + r];
      raw[o++] = buf[p + g];
      raw[o++] = buf[p + b];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // colour type: truecolour

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function desktopScreenshot() {
  if (process.platform === "win32") {
    // Windows port: there is no Xvfb/X display, so a desktop capture does not
    // exist. Per-tab screenshots (GET /api/tabs/{id}/screenshot) still work.
    throw new HttpError(503, "desktop capture is not available in the Windows port", {
      hint: "Use GET /api/tabs/{id}/screenshot for a single page.",
    });
  }
  let handle;
  try {
    handle = await open(CONFIG.fbFile, "r");
  } catch (err) {
    throw new HttpError(
      503,
      "desktop capture unavailable: cannot read the Xvfb framebuffer",
      {
        fbFile: CONFIG.fbFile,
        cause: err.code || err.message,
        hint: "Start Xvfb with -fbdir <dir> and set MGMT_FBFILE to <dir>/Xvfb_screen0, "
          + "or use GET /api/tabs/{id}/screenshot for a single page instead.",
      },
    );
  }
  try {
    const { size } = await handle.stat();
    const buf = Buffer.allocUnsafe(size);
    let read = 0;
    // A single read() can come back short on a live mmap'd file; loop until done.
    while (read < size) {
      const { bytesRead } = await handle.read(buf, read, size - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read < size) {
      throw new HttpError(502, `framebuffer read short: ${read} of ${size} bytes`);
    }
    return xwdToPng(buf);
  } finally {
    await handle.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// JS dialog tracking.
//
// Page.javascriptDialogOpening only reaches us if some session has Page enabled,
// so tracking is driven by the events themselves: a dialog is recorded when it
// opens and cleared when it closes or its target goes away. The state is what
// lets the API say "an alert is blocking this tab" instead of just timing out,
// and it is what the dialog endpoints act on.
// ---------------------------------------------------------------------------

// Page.javascriptDialogOpening is delivered only to a session that already has
// Page enabled, and Chrome does NOT replay it: a session that enables Page after
// the dialog is up gets no event at all, its Page.enable hangs, and
// handleJavaScriptDialog on it answers "No dialog is showing" (all measured).
// So Page has to be on before the dialog appears - there is no way to recover
// afterwards. That is what this watcher is for.
const watched = new Set();

// Attach and enable Page on one tab. Read-only as far as the page is concerned:
// it observes events and changes nothing about how the tab renders or behaves.
async function watchTarget(targetId) {
  if (watched.has(targetId)) return;
  try {
    const sessionId = await cdp.attach(targetId);
    await cdp.send("Page.enable", {}, sessionId, 5000);
    watched.add(targetId);
  } catch {
    // Mid-navigation, already gone, or blocked by a dialog. The sweep retries;
    // nothing here is worth failing over.
  }
}

const openDialogs = new Map(); // targetId -> dialog descriptor

cdp.onEvent((event) => {
  if (event.type !== "cdp") return;
  const { method, params, sessionId } = event;
  if (method === "Page.javascriptDialogOpening") {
    const targetId = cdp.targetForSession(sessionId);
    if (!targetId) return;
    openDialogs.set(targetId, {
      type: params.type,
      message: params.message ?? "",
      url: params.url ?? "",
      // prompt() carries the pre-filled value; alert/confirm do not.
      defaultPrompt: params.defaultPrompt ?? null,
      openedAt: new Date().toISOString(),
    });
  } else if (method === "Page.javascriptDialogClosed") {
    const targetId = cdp.targetForSession(sessionId);
    if (targetId) openDialogs.delete(targetId);
  } else if (method === "Target.targetDestroyed") {
    openDialogs.delete(params.targetId);
    watched.delete(params.targetId);
  } else if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
    // Event-driven so a new tab is covered immediately. A periodic sweep alone
    // leaves a window in which a page that alerts on load would be missed.
    const info = params.targetInfo;
    if (info?.type === "page") watchTarget(info.targetId);
  }
});

// Backstop for tabs that existed before this process started, or whose
// targetCreated arrived before the websocket was listening.
async function watchPages() {
  let pages;
  try {
    pages = await pageTargets();
  } catch {
    return; // browser not up yet; the next tick retries
  }
  const live = new Set(pages.map((p) => p.targetId));
  for (const id of [...watched]) {
    if (!live.has(id)) watched.delete(id);
  }
  for (const page of pages) await watchTarget(page.targetId);
}

// Handle a pending dialog. Chrome answers this even though the page's renderer
// is blocked (measured: 1ms while alert() held the tab), which is why this is
// the only way to clear an alert from the API.
//
// It must go out on the session that received the opening event: a different
// session is told "No dialog is showing" even though the dialog is visibly on
// screen. cdp.attach() reuses the cached session, which is that same one, so
// this holds as long as the watcher got there first - and the 409 below covers
// the case where it did not.
async function handleDialog(targetId, { accept = true, promptText } = {}) {
  const dialog = openDialogs.get(targetId);
  const sessionId = await cdp.attach(targetId);
  const params = { accept: Boolean(accept) };
  if (promptText !== undefined && promptText !== null) params.promptText = String(promptText);
  await cdp.send("Page.handleJavaScriptDialog", params, sessionId);
  // The close event normally clears the record, but do not wait on it: a caller
  // that only wants the dialog gone should not depend on event delivery.
  openDialogs.delete(targetId);
  return { handled: true, type: dialog?.type ?? null, message: dialog?.message ?? null, accept: Boolean(accept) };
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

const tokenDigest = (value) => createHash("sha256").update(String(value)).digest();
const expectedDigest = tokenDigest(CONFIG.token);

function authorized(req, url) {
  const header = req.headers.authorization || "";
  const provided = header.replace(/^Bearer\s+/i, "") || url.searchParams.get("token") || "";
  if (!provided) return false;
  return timingSafeEqual(tokenDigest(provided), expectedDigest);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch (err) {
        reject(new HttpError(400, `invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

const sseClients = new Set();

cdp.onEvent((event) => {
  if (sseClients.size === 0) return;
  const name = event.type === "cdp" ? event.method.replace(/^Target\./, "") : event.type;
  const payload = JSON.stringify(event);
  for (const res of sseClients) {
    res.write(`event: ${name}\ndata: ${payload}\n\n`);
  }
});

setInterval(() => {
  for (const res of sseClients) res.write(": ping\n\n");
}, 25000).unref();

function streamEvents(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  res.write("retry: 3000\n\n");
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
}

async function health() {
  const info = await cdp.version();
  const pages = await pageTargets();
  return {
    ok: true,
    uptimeSeconds: Math.round(process.uptime()),
    chrome: {
      browser: info.Browser,
      userAgent: info.UserAgent,
      protocolVersion: info["Protocol-Version"],
      endpoint: CONFIG.cdpHttp,
    },
    tabs: { count: pages.length, max: CONFIG.maxTabs },
  };
}

async function route(req, res, url) {
  const method = req.method.toUpperCase();
  const segments = url.pathname.split("/").filter(Boolean);

  if (url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  // Browsers request /favicon.ico on their own for every page load. Without
  // this it 404s, which puts a console error on every dashboard and mobile
  // session and makes an agent's error check look like a real failure.
  // 204 is the cheapest honest answer: there is no icon to serve.
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204, { "cache-control": "public, max-age=86400" });
    return res.end();
  }

  // ---- pages + desktop view: static HTML, then noVNC's own ES modules -----
  // The three pages are served by one branch: each is a static file in public/,
  // so a new page does not need another copy of the same boilerplate.
  const PAGE = {
    "/": "index.html",
    "/vnc.html": "vnc.html",
    "/stream.html": "stream.html",
    // Touch-first VNC client for phones: soft keyboard, swipe-to-move,
    // double-tap drag and long-press right click.
    "/mobile.html": "mobile.html",
  }[url.pathname];
  if (PAGE && method === "GET") {
    const html = await readFile(join(HERE, "public", PAGE), "utf8").catch(() => null);
    if (!html) return sendJson(res, 500, { error: PAGE + " asset missing" });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
      "cache-control": "no-store",
    });
    return res.end(html);
  }

  if (url.pathname.startsWith("/novnc/") && method === "GET") {
    // Static passthrough for noVNC's own ES modules. Path traversal is
    // rejected after normalisation, not by string matching on the raw URL.
    const rel = decodeURIComponent(url.pathname.slice("/novnc/".length));
    const full = normalize(join(NOVNC_DIR, rel));
    if (!full.startsWith(normalize(NOVNC_DIR) + sep)) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const body = await readFile(full).catch(() => null);
    if (!body) return sendJson(res, 404, { error: "not found" });
    res.writeHead(200, {
      "content-type": MIME[extname(full)] || "application/octet-stream",
      "content-length": body.length,
      "cache-control": "public, max-age=3600",
    });
    return res.end(body);
  }

  // ---- agent-facing surface -----------------------------------------------
  // These exist so a model can use this API on its first attempt instead of
  // reverse-engineering it. The guide is deliberately reachable WITHOUT a
  // token: an agent that arrives with no credentials learns exactly which
  // header to send, rather than getting a bare 401 it cannot act on. It leaks
  // only the API's own shape, never browser state.
  if (url.pathname === "/api/agent" && method === "GET") {
    const authed = authorized(req, url);
    // Tab count is live browser state, so it is only revealed to a caller that
    // already holds the token. An anonymous caller still gets the full guide.
    let tabCount = null;
    if (authed) {
      try {
        tabCount = (await pageTargets()).length;
      } catch {
        // Browser down: still serve the guide, the rest is just absent.
      }
    }
    return sendJson(res, 200, agentGuide({
      baseUrl: `http://${req.headers.host || `localhost:${CONFIG.port}`}`,
      authed,
      tabCount,
      maxTabs: CONFIG.maxTabs,
    }));
  }

  if (url.pathname === "/api/tools" && method === "GET") {
    return sendJson(res, 200, {
      tools: TOOLS,
      count: TOOLS.length,
      usage:
        "Each entry is a function-calling schema. `endpoint` tells you the HTTP call it "
        + "maps to, so you can call the API directly when you have no tool-calling layer. "
        + "Pass these straight to the model as tools.",
    });
  }

  if (url.pathname === "/openapi.json" && method === "GET") {
    return sendJson(res, 200, openApi({
      baseUrl: `http://${req.headers.host || `localhost:${CONFIG.port}`}`,
      maxTabs: CONFIG.maxTabs,
    }));
  }

  if (url.pathname === "/llms.txt" && method === "GET") {
    const body = llmsTxt({
      baseUrl: `http://${req.headers.host || `localhost:${CONFIG.port}`}`,
      maxTabs: CONFIG.maxTabs,
    });
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    return res.end(body);
  }

  if (!url.pathname.startsWith("/api/")) {
    return sendJson(res, 404, { error: "not found" });
  }
  if (!authorized(req, url)) {
    // A bare 401 leaves an agent with nothing to do but guess. Point it at the
    // guide, which is readable without a token and names the exact header.
    return sendJson(res, 401, {
      error: "missing or invalid token",
      hint:
        "Every /api/* endpoint except the discovery ones needs MGMT_TOKEN. Send it as "
        + "`Authorization: Bearer <MGMT_TOKEN>`, or as `?token=<MGMT_TOKEN>` when you "
        + "cannot set headers (websockets, <img> tags).",
      nextSteps: [
        "GET /api/agent (no token needed) for the full guide",
        "Retry with the header: Authorization: Bearer <MGMT_TOKEN>",
      ],
      docs: "/api/agent",
    });
  }

  if (url.pathname === "/api/events" && method === "GET") {
    return streamEvents(req, res);
  }

  if (url.pathname === "/api/health" && method === "GET") {
    return sendJson(res, 200, await health());
  }

  // One call for the thing agents actually want: read this URL. Opens a tab,
  // navigates, waits for the DOM, returns the text, and cleans up - the same
  // work as four separate calls, minus the tab-id bookkeeping.
  if (url.pathname === "/api/browse" && method === "POST") {
    const body = await readJson(req);
    const target = typeof body.url === "string" ? body.url.trim() : "";
    if (!target) {
      throw new HttpError(400, "url is required", {
        hint: "Send a JSON body with an absolute URL, including the scheme.",
        nextSteps: ['POST /api/browse with {"url": "https://example.com"}'],
        docs: "/api/agent",
      });
    }
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new HttpError(400, `not a valid URL: ${target}`, {
        hint: "The URL must be absolute. A bare hostname like example.com will be rejected.",
        nextSteps: [`Retry with a scheme: {"url": "https://${target.replace(/^\/+/, "")}"}`],
        docs: "/api/agent",
      });
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw new HttpError(400, `unsupported scheme ${parsed.protocol}`, {
        hint: "Only http and https pages can be read. Use /api/tabs/{id}/eval for other schemes.",
        nextSteps: ["Use a http(s) URL"],
        docs: "/api/agent",
      });
    }

    const waitMs = Number.isFinite(body.waitMs) ? Math.max(0, Math.min(body.waitMs, 120000)) : 15000;
    const maxChars = Number.isFinite(body.maxChars)
      ? Math.max(1, Math.min(body.maxChars, CONFIG.maxTextChars))
      : CONFIG.maxTextChars;
    const keepTab = body.keepTab === true;

    const created = await cdp.call("Target.createTarget", { url: "about:blank", background: true });
    const targetId = created.targetId;
    touch(targetId);
    loading.add(targetId);
    // Whether this call should close the tab on the way out. Kept as one flag
    // rather than inferred in `finally`: the keepTab branch returns early, and
    // a finally block that guesses wrong silently destroys the tab the caller
    // was just told it could keep.
    let closeOnExit = !keepTab;
    try {
      await evictToFit(CONFIG.maxTabs, new Set([...loading, targetId]));
      const nav = await navigate(targetId, target, { wait: true, timeoutMs: waitMs || CONFIG.timeoutMs });
      const page = await readPage(targetId, maxChars, 0);
      const payload = {
        url: page?.url ?? target,
        title: page?.title ?? "",
        text: page?.text ?? "",
        textLength: page?.textLength ?? 0,
        truncated: Boolean(page?.truncated),
        links: page?.links ?? [],
        loaded: nav.loaded,
        tabId: null,
      };
      if (keepTab) {
        // Re-check: eviction or a human may have closed it while we read.
        const alive = (await pageTargets()).some((t) => t.targetId === targetId);
        if (alive) {
          payload.tabId = targetId;
        } else {
          // Nothing left to hand back, so there is nothing to keep either.
          closeOnExit = true;
        }
      }
      return sendJson(res, 200, payload);
    } finally {
      loading.delete(targetId);
      // Detach our session either way: an attached session left on a tab the
      // caller keeps would make it look busy to everything else.
      await cdp.detach(targetId).catch(() => {});
      if (closeOnExit) await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  // The whole X display, browser UI included. This is the capture that works
  // when a tab is blocked by a JS dialog, and the one that shows a dialog at all.
  // PNG only: it is encoded in-process from Xvfb's framebuffer file.
  if (url.pathname === "/api/desktop/screenshot" && method === "GET") {
    const image = await desktopScreenshot();
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": image.length,
      "cache-control": "no-store",
    });
    return res.end(image);
  }

  // Every tab currently blocked by a dialog. One call answers "is anything
  // stuck?" without probing each tab in turn.
  if (url.pathname === "/api/dialogs" && method === "GET") {
    return sendJson(res, 200, {
      dialogs: [...openDialogs].map(([targetId, dialog]) => ({ targetId, ...dialog })),
      count: openDialogs.size,
    });
  }

  // Tells the desktop view where to attach. The page cannot guess the browser
  // websocket URL (it carries a random UUID), and the token gate means it
  // cannot ask CDP directly either.
  if (url.pathname === "/api/stream" && method === "GET") {
    let info;
    try {
      info = await cdp.version();
    } catch (err) {
      return sendJson(res, 502, { error: `browser unreachable: ${err.message}` });
    }
    const wsUrl = new URL(info.webSocketDebuggerUrl);
    return sendJson(res, 200, {
      browser: info.Browser,
      // Same-origin path, so no CORS and no extra origin to allow.
      wsPath: "/pw",
      vncPath: "/vnc",
      vncTarget: `${VNC_TARGET.host}:${VNC_TARGET.port}`,
      novncBase: "/novnc/",
    });
  }

  if (url.pathname === "/api/loader" && method === "POST") {
    const body = await readJson(req);
    const urls = Array.isArray(body.urls)
      ? body.urls.filter((u) => typeof u === "string" && u).slice(0, CONFIG.loaderMaxUrls)
      : [];
    if (urls.length === 0) return sendJson(res, 400, { error: "urls is required" });
    const settleMs = clamp(Number(body.settleMs) || CONFIG.loaderSettleMs, 0, 60000);
    // The caller drops the whole batch on any error, so a dead URL must not sink
    // its siblings: log it and return only the documents that were extracted.
    const documents = (await mapLimit(urls, CONFIG.loaderConcurrency, async (targetUrl) => {
      try {
        return await loaderDocument(targetUrl, { settleMs });
      } catch (err) {
        console.error(`[cdp-manage] loader ${targetUrl}: ${err.message}`);
        return null;
      }
    })).filter(Boolean);
    return sendJson(res, 200, documents);
  }

  if (url.pathname === "/api/tabs") {
    if (method === "GET") {
      const pages = await pageTargets();
      return sendJson(res, 200, { tabs: pages.map(describe), max: CONFIG.maxTabs });
    }
    if (method === "POST") {
      const body = await readJson(req);
      const targetUrl = typeof body.url === "string" && body.url ? body.url : "about:blank";
      const created = await cdp.call("Target.createTarget", {
        url: targetUrl,
        background: body.background !== false,
      });
      touch(created.targetId);
      const evicted = body.evict === false ? [] : await evictToFit(CONFIG.maxTabs, new Set([created.targetId]));
      const pages = await pageTargets();
      const tab = pages.find((t) => t.targetId === created.targetId);
      return sendJson(res, 201, {
        tab: tab ? describe(tab) : { id: created.targetId, url: targetUrl },
        evicted,
        max: CONFIG.maxTabs,
      });
    }
    return sendJson(res, 405, { error: `method ${method} not allowed` });
  }

  // Stage host bytes where the container's Chrome can actually open them.
  // Only /profile is a real mount; a host path handed straight to
  // DOM.setFileInputFiles silently uploads a 0-byte file.
  if (url.pathname === "/api/files" && method === "POST") {
    const body = await readJson(req);
    const name = typeof body.name === "string" ? body.name : "";
    const b64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
    if (!name || !b64) {
      return sendJson(res, 400, { error: "name and contentBase64 are required" });
    }
    const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
    if (!safe || safe.startsWith(".")) {
      return sendJson(res, 400, { error: "name has no usable characters", got: name });
    }
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0) {
      return sendJson(res, 400, { error: "contentBase64 decoded to 0 bytes" });
    }
    await ensureUploadDir();
    const path = join(UPLOAD_ROOT, `${Date.now()}-${safe}`);
    await writeFile(path, buf);
    return sendJson(res, 201, {
      path,
      name: safe,
      bytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      usage: `POST /api/tabs/{tabId}/upload with {"selector":"input[type=file]","files":["${path}"]}`,
    });
  }

  if (url.pathname === "/api/tabs/close-all" && method === "POST") {
    const body = await readJson(req);
    const except = new Set(Array.isArray(body.except) ? body.except : []);
    const pages = await pageTargets();
    const closable = pages.filter((t) => !except.has(t.targetId));
    if (closable.length === pages.length && pages.length > 0) {
      const keep = pages.reduce((a, b) =>
        (seen.get(a.targetId)?.lastUsed ?? 0) <= (seen.get(b.targetId)?.lastUsed ?? 0) ? a : b);
      except.add(keep.targetId);
      closable.splice(closable.indexOf(keep), 1);
    }
    const closed = [];
    for (const page of closable) {
      await cdp.call("Target.closeTarget", { targetId: page.targetId });
      closed.push({ id: page.targetId, url: page.url, title: page.title });
    }
    return sendJson(res, 200, { closed, kept: [...except] });
  }

  if (url.pathname === "/api/tabs/prune" && method === "POST") {
    const body = await readJson(req);
    const keep = clamp(Math.round(Number(body.keep ?? CONFIG.maxTabs)), 1, 200);
    const evicted = await evictToFit(keep);
    return sendJson(res, 200, { keep, evicted });
  }

  if (segments[1] === "tabs" && segments[2]) {
    const targetId = segments[2];
    const action = segments[3] ?? null;

    if (!action && method === "GET") {
      const page = await requirePage(targetId);
      return sendJson(res, 200, { tab: describe(page) });
    }
    if (!action && method === "DELETE") {
      await requirePage(targetId);
      await cdp.detach(targetId);
      await cdp.call("Target.closeTarget", { targetId });
      return sendJson(res, 200, { closed: targetId });
    }
    if (action === "activate" && method === "POST") {
      await requirePage(targetId);
      await cdp.call("Target.activateTarget", { targetId });
      return sendJson(res, 200, { active: targetId });
    }
    if (action === "navigate" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      if (typeof body.url !== "string" || !body.url) {
        return sendJson(res, 400, { error: "url is required" });
      }
      const timeoutMs = clamp(Number(body.timeoutMs) || CONFIG.timeoutMs, 1000, 120000);
      const result = await navigate(targetId, body.url, { wait: body.wait !== false, timeoutMs });
      return sendJson(res, 200, { tab: describe(await requirePage(targetId)), ...result });
    }
    if (action === "reload" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      const sessionId = await cdp.attach(targetId);
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Page.reload", { ignoreCache: Boolean(body.ignoreCache) }, sessionId);
      const timeoutMs = clamp(Number(body.timeoutMs) || CONFIG.timeoutMs, 1000, 120000);
      const loaded = body.wait === false ? false : await waitForReady(sessionId, timeoutMs);
      return sendJson(res, 200, { tab: describe(await requirePage(targetId)), loaded });
    }
    if (action === "eval" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      if (typeof body.expression !== "string" || !body.expression) {
        return sendJson(res, 400, { error: "expression is required" });
      }
      const value = await evaluate(targetId, body.expression, { awaitPromise: Boolean(body.awaitPromise) });
      return sendJson(res, 200, { result: value ?? null });
    }
    // Any CDP method on this tab's session. This is the escape hatch that makes
    // the API complete, so a portal quirk never needs a client-side workaround.
    if (action === "cdp" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      const cdpMethod = typeof body.method === "string" ? body.method : "";
      if (!CDP_METHOD_RE.test(cdpMethod)) {
        return sendJson(res, 400, { error: "method must look like Domain.method", got: cdpMethod });
      }
      const params = body.params && typeof body.params === "object" ? body.params : {};
      const timeoutMs = clamp(Number(body.timeoutMs) || CONFIG.timeoutMs, 1000, 300000);
      const result = await cdpSend(targetId, cdpMethod, params, timeoutMs);
      return sendJson(res, 200, { method: cdpMethod, result });
    }
    // Real mouse click. Pass {selector} to click an element's centre, or
    // {x, y} for a coordinate the caller already measured.
    if (action === "click" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      // Focus before measuring: a hidden tab does not scroll or repaint, so the
      // box would be stale and the click would land on nothing.
      const focus = await ensureForeground(targetId);
      let x = Number(body.x);
      let y = Number(body.y);
      let box = null;
      if (typeof body.selector === "string" && body.selector) {
        box = await elementBox(targetId, body.selector);
        if (box.disabled) {
          return sendJson(res, 409, { error: "element is disabled", box });
        }
        x = box.x + box.width / 2;
        y = box.y + box.height / 2;
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return sendJson(res, 400, { error: "selector or numeric x/y is required" });
      }
      if (x <= 0 || y <= 0 || y >= 1080 || x >= 1920) {
        // A coordinate outside the viewport means the page scrolled after the
        // caller measured it; clicking would land on nothing.
        return sendJson(res, 409, { error: "coordinates fall outside the viewport", x, y, box });
      }
      const clicked = await mouseClick(targetId, {
        x, y,
        button: ["left", "middle", "right"].includes(body.button) ? body.button : "left",
        clickCount: clamp(Number(body.clickCount) || 1, 1, 3),
        steps: clamp(Number(body.steps) || 1, 1, 10),
      });
      return sendJson(res, 200, { ...clicked, box, ...focus });
    }
    if (action === "type" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      if (typeof body.text !== "string" || !body.text) {
        return sendJson(res, 400, { error: "text is required" });
      }
      const result = await typeText(targetId, body.text, {
        delayMs: clamp(Number(body.delayMs) || 0, 0, 500),
      });
      return sendJson(res, 200, result);
    }
    if (action === "key" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      return sendJson(res, 200, await pressKey(targetId, String(body.key || "")));
    }
    // Attach files to an <input type=file>. Paths must be readable inside the
    // container - use /api/files to stage host bytes onto the profile volume.
    if (action === "upload" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      if (typeof body.selector !== "string" || !body.selector) {
        return sendJson(res, 400, { error: "selector is required" });
      }
      const files = Array.isArray(body.files) ? body.files.filter((f) => typeof f === "string") : [];
      if (files.length === 0) {
        return sendJson(res, 400, { error: "files must be a non-empty array of container paths" });
      }
      return sendJson(res, 200, await setFileInput(targetId, { selector: body.selector, files }));
    }
    // Fetch inside the page and return the bytes. Works where a download does
    // not, because the request inherits the page's session and cookies.
    if (action === "fetch" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      const result = await pageFetch(targetId, {
        url: body.url,
        method: typeof body.method === "string" ? body.method : "GET",
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        body: body.body,
        credentials: typeof body.credentials === "string" ? body.credentials : "include",
        timeoutMs: clamp(Number(body.timeoutMs) || 60000, 1000, 300000),
      });
      return sendJson(res, result.ok ? 200 : 502, result);
    }
    if (action === "text" && method === "GET") {
      await requirePage(targetId);
      const limit = clamp(Number(url.searchParams.get("limit")) || CONFIG.maxTextChars, 1, 5000000);
      const waitMs = clamp(Number(url.searchParams.get("waitMs") ?? 15000), 0, 60000);
      return sendJson(res, 200, await readPage(targetId, limit, waitMs));
    }
    if (action === "screenshot" && method === "GET") {
      await requirePage(targetId);
      const full = ["1", "true", "yes"].includes(String(url.searchParams.get("full") || "").toLowerCase());
      const format = url.searchParams.get("format") === "jpeg" ? "jpeg" : "png";
      const png = await screenshot(targetId, {
        full,
        width: Number(url.searchParams.get("width")) || 1280,
        height: Number(url.searchParams.get("height")) || 800,
        timeoutMs: CONFIG.dialogAwareTimeoutMs,
      });
      res.writeHead(200, {
        "content-type": format === "jpeg" ? "image/jpeg" : "image/png",
        "content-length": png.length,
        "cache-control": "no-store",
      });
      return res.end(png);
    }
    // Pending dialog on this tab, if any. Cheap, and the thing to check before
    // anything else when a tab has stopped responding.
    if (action === "dialog" && method === "GET") {
      await requirePage(targetId);
      return sendJson(res, 200, { targetId, dialog: openDialogs.get(targetId) ?? null });
    }
    if (action === "dialog" && method === "POST") {
      await requirePage(targetId);
      const body = await readJson(req);
      if (!openDialogs.has(targetId)) {
        return sendJson(res, 409, { error: "no dialog is open on this tab", dialog: null });
      }
      return sendJson(res, 200, await handleDialog(targetId, {
        accept: body.accept !== false,
        promptText: body.promptText,
      }));
    }
    return sendJson(res, 405, { error: `method ${method} not allowed for ${url.pathname}` });
  }

  return sendJson(res, 404, { error: "not found" });
}

// ---------------------------------------------------------------------------
// Playwright relay: ws://<host>:<port>/pw?token=<token> (or /cdp) pipes raw
// websocket bytes to the browser-level CDP endpoint, so Playwright clients and
// other websocket CDP clients can drive the shared browser through the token gate.
// ---------------------------------------------------------------------------

function rejectUpgrade(socket, status, reason) {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  socket.destroy();
}

// ---------------------------------------------------------------------------
// VNC relay: websocket -> raw TCP to x11vnc.
//
// This is deliberately NOT the CDP relay above. That one does a websocket
// handshake upstream and pipes whole frames. x11vnc speaks raw RFB over plain
// TCP - no HTTP, no websocket - so this relay strips the websocket framing,
// forwards payload bytes to the TCP socket, and re-wraps replies into binary
// websocket frames. noVNC does the RFB decoding in the browser.
//
// Frame opcodes are honoured (binary 0x2, text 0x1, close 0x8, ping 0x9,
// pong 0xA). RFB is a binary protocol, so a text frame is treated as bytes
// too rather than rejected.
async function proxyVnc(req, socket, head) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/vnc") return rejectUpgrade(socket, 404, "Not Found");
  if (!authorized(req, url)) return rejectUpgrade(socket, 401, "Unauthorized");

  const key = req.headers["sec-websocket-key"];
  if (!key) return rejectUpgrade(socket, 400, "Bad Request");

  const upstream = netConnect(VNC_TARGET.port, VNC_TARGET.host);
  upstream.setNoDelay(true);
  socket.setNoDelay(true);

  const abort = () => {
    relays.delete(socket);
    upstream.destroy();
    socket.destroy();
  };
  socket.on("error", abort);
  upstream.on("error", abort);
  socket.on("close", () => {
    relays.delete(socket);
    upstream.destroy();
  });
  upstream.on("close", () => {
    relays.delete(socket);
    socket.destroy();
  });

  upstream.once("connect", () => {
    const lines = [
      "HTTP/1.1 101 Switching Protocols",
      "upgrade: websocket",
      "connection: Upgrade",
      `sec-websocket-accept: ${createHash("sha1").update(key + WS_GUID).digest("base64")}`,
    ];
    // noVNC opens with ``new WebSocket(url, 'binary')`` and the browser aborts
    // the connection if the server does not accept a requested subprotocol.
    // Echo the first one offered, same as the CDP relay does.
    const protocols = req.headers["sec-websocket-protocol"];
    if (protocols) {
      lines.push(`sec-websocket-protocol: ${String(protocols).split(",")[0].trim()}`);
    }
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    relays.add(socket);
    console.log(`[cdp-manage] vnc open -> ${VNC_TARGET.host}:${VNC_TARGET.port}`);
  });

  const encodeFrame = (opcode, payload) => {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  };

  // x11vnc -> browser
  upstream.on("data", (chunk) => {
    if (!socket.destroyed && socket.writable) socket.write(encodeFrame(0x2, chunk));
  });

  // browser -> x11vnc: strip websocket framing
  let buf = Buffer.alloc(0);
  const consume = () => {
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const un = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) un[i] = payload[i] ^ mask[i & 3];
        payload = un;
      }
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 0x8) {           // close
        socket.end(encodeFrame(0x8, Buffer.alloc(0)));
        upstream.end();
        return;
      }
      if (opcode === 0x9) {           // ping -> pong
        socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;   // pong, ignore
      if (opcode === 0x0 && !fin) continue; // stray continuation
      if (payload.length) upstream.write(payload);
    }
  };

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    consume();
  });

  if (head && head.length) upstream.write(head);
}

function upstreamHandshake(upstreamUrl, key) {
  return [
    `GET ${upstreamUrl.pathname}${upstreamUrl.search} HTTP/1.1`,
    `Host: ${upstreamUrl.host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n");
}

async function proxyCdp(req, socket, head) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!WS_PATHS.has(url.pathname)) return rejectUpgrade(socket, 404, "Not Found");
  if (!authorized(req, url)) return rejectUpgrade(socket, 401, "Unauthorized");

  const key = req.headers["sec-websocket-key"];
  if (!key) return rejectUpgrade(socket, 400, "Bad Request");

  let info;
  try {
    info = await cdp.version();
  } catch (err) {
    console.error(`[cdp-manage] relay: ${err.message}`);
    return rejectUpgrade(socket, 502, "Bad Gateway");
  }
  if (!info.webSocketDebuggerUrl) return rejectUpgrade(socket, 502, "Bad Gateway");

  const upstreamUrl = new URL(info.webSocketDebuggerUrl);
  const upstream = netConnect(upstreamUrl.port ? Number(upstreamUrl.port) : 80, upstreamUrl.hostname);
  upstream.setNoDelay(true);
  socket.setNoDelay(true);

  const abort = () => {
    relays.delete(socket);
    upstream.destroy();
    socket.destroy();
  };
  socket.on("error", abort);
  upstream.on("error", abort);
  socket.on("close", () => {
    relays.delete(socket);
    upstream.destroy();
  });
  upstream.on("close", () => {
    relays.delete(socket);
    socket.destroy();
  });

  upstream.once("connect", () => {
    upstream.write(upstreamHandshake(upstreamUrl, randomBytes(16).toString("base64")));
  });

  let buffered = Buffer.alloc(0);
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end === -1) {
      if (buffered.length > 16384) abort();
      return;
    }
    upstream.off("data", onData);
    const header = buffered.subarray(0, end).toString("latin1");
    if (!/^HTTP\/1\.[01] 101/.test(header)) {
      console.error(`[cdp-manage] relay rejected upstream: ${header.split("\r\n")[0]}`);
      return rejectUpgrade(socket, 502, "Bad Gateway");
    }
    const protocols = req.headers["sec-websocket-protocol"];
    const lines = [
      "HTTP/1.1 101 Switching Protocols",
      "upgrade: websocket",
      "connection: Upgrade",
      `sec-websocket-accept: ${createHash("sha1").update(key + WS_GUID).digest("base64")}`,
    ];
    if (protocols) lines.push(`sec-websocket-protocol: ${String(protocols).split(",")[0].trim()}`);
    socket.write(lines.join("\r\n") + "\r\n\r\n");

    const extra = buffered.subarray(end + 4);
    if (extra.length) upstream.write(extra);
    if (head && head.length) upstream.write(head);
    relays.add(socket);
    console.log(`[cdp-manage] relay open ${url.pathname} -> ${upstreamUrl.host}${upstreamUrl.pathname}`);
    socket.pipe(upstream);
    upstream.pipe(socket);
  };
  upstream.on("data", onData);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  route(req, res, url).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    const body = { error: err.message ?? String(err) };
    // hint / nextSteps / docs are lifted to the top level so an agent reading
    // the error does not have to know to look inside `detail`.
    if (err instanceof HttpError && err.detail) {
      const { hint, nextSteps, docs, ...rest } = err.detail;
      if (hint) body.hint = hint;
      if (nextSteps) body.nextSteps = nextSteps;
      if (docs) body.docs = docs;
      if (Object.keys(rest).length) body.detail = rest;
    }
    if (status >= 500) {
      console.error(`[cdp-manage] ${req.method} ${url.pathname}:`, err);
      // A 500 is usually the browser being unreachable or a blocked dialog,
      // both of which an agent can act on once told.
      if (!body.hint) {
        body.hint =
          "Internal error. The browser may be down, or a JS dialog may be blocking the "
          + "tab this call targeted.";
        body.nextSteps = [
          "GET /api/health to check the browser is reachable",
          "GET /api/dialogs to see whether a dialog is blocking a tab",
        ];
        body.docs = "/api/agent";
      }
    }
    if (!res.headersSent) sendJson(res, status, body);
    else res.end();
  });
});

server.requestTimeout = 120000;
server.headersTimeout = 65000;

server.on("upgrade", (req, socket, head) => {
  const path = (() => {
    try { return new URL(req.url ?? "/", "http://localhost").pathname; }
    catch { return ""; }
  })();
  const handler = path === "/vnc" ? proxyVnc : proxyCdp;
  handler(req, socket, head).catch((err) => {
    console.error(`[cdp-manage] relay failed:`, err);
    socket.destroy();
  });
});

function shutdown(signal) {
  console.log(`[cdp-manage] ${signal} received, shutting down`);
  for (const res of sseClients) res.end();
  sseClients.clear();
  for (const socket of relays) socket.destroy();
  relays.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

if (!CONFIG.token) {
  CONFIG.token = randomBytes(24).toString("base64url");
  console.warn(`[cdp-manage] MGMT_TOKEN unset, using ephemeral token: ${CONFIG.token}`);
}
if (!LOOPBACK.has(CONFIG.bind) && !process.env.MGMT_TOKEN) {
  console.warn(`[cdp-manage] listening on ${CONFIG.bind} with an ephemeral token; set MGMT_TOKEN to make it stable`);
}

server.listen(CONFIG.port, CONFIG.bind, () => {
  console.log(`[cdp-manage] listening on http://${CONFIG.bind}:${CONFIG.port} -> ${CONFIG.cdpHttp} (max ${CONFIG.maxTabs} tabs)`);
});

// Keep Page enabled on every tab so a dialog on any of them is reported. The
// sweep is cheap and idempotent; a 2s cadence is fast enough to catch a dialog
// well before a human or a script would have waited on a hung request.
watchPages();
setInterval(watchPages, 2000).unref();
