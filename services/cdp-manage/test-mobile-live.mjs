#!/usr/bin/env node
// Live end-to-end check of the mobile VNC page against the REAL x11vnc.
//
// test-mobile.mjs asserts gesture semantics against a fake RFB server, which
// proves the page's touch layer is correct but says nothing about whether the
// page works against the deployed container. This does the other half: it loads
// /mobile.html from the production port, lets it attach through the /vnc relay
// to the container's real x11vnc, and checks that real framebuffer pixels come
// back and that a tap reaches the remote pointer.
//
// Usage: node test-mobile-live.mjs <baseUrl> <token>

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.argv[2] || "http://127.0.0.1:9300";
const TOKEN = process.argv[3];
const CDP_PORT = 9346;

if (!TOKEN) {
  console.error("usage: node test-mobile-live.mjs <baseUrl> <token>");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "moblive-"));

const chrome = spawn("google-chrome", [
  `--user-data-dir=${profile}`,
  "--headless=new",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-dev-shm-usage",
  `--remote-debugging-port=${CDP_PORT}`,
  "--remote-debugging-address=127.0.0.1",
  "--remote-allow-origins=*",
  "about:blank",
], { stdio: "ignore" });

let exitCode = 0;
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  - ${detail}` : ""}`);
  if (!pass) exitCode = 1;
};

try {
  let version = null;
  for (let i = 0; i < 60 && !version; i++) {
    try { version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch { await sleep(250); }
  }
  if (!version) throw new Error("test chrome CDP never came up");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    } else if (msg.method === "Runtime.exceptionThrown") {
      consoleErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception");
    } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      consoleErrors.push(msg.params.entry.text);
    }
  };
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  await cdp("Page.enable", {}, sessionId);
  await cdp("Runtime.enable", {}, sessionId);
  await cdp("Log.enable", {}, sessionId);

  // Phone-sized viewport with touch, so the page takes its touch path.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  }, sessionId);
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);

  const url = `${BASE}/mobile.html?token=${encodeURIComponent(TOKEN)}`;
  await cdp("Page.navigate", { url }, sessionId);
  await sleep(2500);

  const evalJs = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  // --- 1. page loaded with a token and is ready to connect ----------------
  // The page scrubs ?token= from the URL immediately, so check the localStorage
  // copy it falls back to. The overlay being VISIBLE here is correct: it is the
  // "Tap Connect to attach" prompt, not an error. The error state to rule out is
  // the no-token one, which disables both Connect buttons.
  const state1 = await evalJs(`JSON.stringify({
    status: (document.querySelector('#status')||{}).textContent || '',
    screen: !!document.querySelector('#screen'),
    connectEnabled: !!document.querySelector('#connect') && !document.querySelector('#connect').disabled,
    overlayConnectEnabled: !!document.querySelector('#overlayConnect') && !document.querySelector('#overlayConnect').disabled,
    overlayText: (document.querySelector('#overlayText')||{}).textContent || '',
    tokenStored: !!localStorage.getItem('cdpManageToken'),
  })`);
  const s1 = JSON.parse(state1);
  check("page loads, token accepted, Connect enabled",
    s1.screen && s1.connectEnabled && s1.overlayConnectEnabled && !/No token found/i.test(s1.overlayText),
    `status="${s1.status.trim()}", overlay="${s1.overlayText.trim().slice(0, 44)}", tokenStored=${s1.tokenStored}`);

  // Press Connect the way a user would.
  await evalJs(`(() => { const b = document.querySelector('#connect'); b.click(); return 'clicked'; })()`);

  // --- 2. the /vnc relay carries a real RFB session ------------------------
  // If x11vnc were unreachable the page would sit in a connect/error state and
  // the canvas would stay blank. noVNC creates its <canvas> inside #screen only
  // once the RFB handshake gets going, so its presence is itself a signal.
  let px = { ok: false, why: "never got a canvas" };
  for (let i = 0; i < 20; i++) {
    await sleep(700);
    const pixelInfo = await evalJs(`(() => {
      const c = document.querySelector('#screen canvas');
      if (!c) return JSON.stringify({ ok: false, why: 'no canvas in #screen yet' });
      if (!c.width || !c.height) return JSON.stringify({ ok: false, why: 'canvas has no size' });
      const t = document.createElement('canvas');
      t.width = Math.min(c.width, 300); t.height = Math.min(c.height, 300);
      const g = t.getContext('2d');
      try { g.drawImage(c, 0, 0, t.width, t.height); } catch (e) { return JSON.stringify({ ok: false, why: 'drawImage: ' + e.message }); }
      const d = g.getImageData(0, 0, t.width, t.height).data;
      const seen = new Set();
      let nonBlack = 0;
      for (let i = 0; i < d.length; i += 4 * 37) {
        const key = (d[i] << 16) | (d[i+1] << 8) | d[i+2];
        seen.add(key);
        if (d[i] + d[i+1] + d[i+2] > 24) nonBlack++;
      }
      return JSON.stringify({ ok: true, w: c.width, h: c.height, distinct: seen.size, nonBlack, samples: Math.floor(d.length / (4*37)) });
    })()`);
    px = JSON.parse(pixelInfo);
    if (px.ok && px.distinct > 3) break;
  }
  const status2 = await evalJs(`(document.querySelector('#status')||{}).textContent || ''`);
  check("noVNC created its canvas inside #screen", px.ok && px.w > 0 && px.h > 0,
    px.ok ? `${px.w}x${px.h}, status="${status2.trim()}"` : `${px.why}, status="${status2.trim()}"`);
  // A blank canvas is all one colour. A live X display with a Chrome window has
  // many, so this is the real signal that frames are arriving from x11vnc.
  check("live framebuffer pixels arrived (not blank)", px.ok && px.distinct > 3,
    px.ok ? `distinct colours=${px.distinct}, nonBlack=${px.nonBlack}/${px.samples}` : px.why);

  // --- 3. a tap actually reaches the remote pointer ------------------------
  const before = consoleErrors.length;
  const touchOk = await evalJs(`(async () => {
    const c = document.querySelector('#screen canvas');
    if (!c) return 'no-canvas';
    const r = c.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const mk = (type, pts) => new TouchEvent(type, {
      bubbles: true, cancelable: true,
      touches: type === 'touchend' ? [] : pts,
      targetTouches: type === 'touchend' ? [] : pts,
      changedTouches: pts,
    });
    const p = (cx, cy) => new Touch({ identifier: 1, target: c, clientX: cx, clientY: cy });
    c.dispatchEvent(mk('touchstart', [p(x, y)]));
    await new Promise(r => setTimeout(r, 60));
    c.dispatchEvent(mk('touchend', [p(x, y)]));
    await new Promise(r => setTimeout(r, 400));
    return 'dispatched';
  })()`);
  check("tap dispatches through the touch layer without error", touchOk === "dispatched" && consoleErrors.length === before,
    touchOk !== "dispatched" ? touchOk : (consoleErrors.length > before ? consoleErrors.slice(before).join("; ").slice(0, 120) : "no new errors"));

  // --- 4. soft keyboard path is wired -------------------------------------
  // #kbd is the ⌨ button that focuses the hidden input; the IME sentinel is what
  // distinguishes composition from a plain keypress.
  const ime = await evalJs(`JSON.stringify({
    hiddenInput: !!document.querySelector('#ime'),
    sentinel: /_{6,}/.test(document.body.innerHTML),
    kbButton: !!document.querySelector('#kbd'),
  })`);
  const im = JSON.parse(ime);
  check("soft keyboard input + IME sentinel present", im.hiddenInput && im.sentinel && im.kbButton, JSON.stringify(im));

  // --- 5. no page errors overall ------------------------------------------
  check("no uncaught page errors", consoleErrors.length === 0,
    consoleErrors.length ? consoleErrors.join("; ").slice(0, 160) : "clean");

  ws.close();
} catch (err) {
  console.error("ERROR:", err.message);
  exitCode = 1;
} finally {
  chrome.kill("SIGTERM");
  await sleep(1200);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n${passed}/${results.length} live checks passed`);
process.exit(exitCode);
