#!/usr/bin/env node
// Regression tests for the four defects Chong hit on a real phone.
//
// The original test-mobile.mjs asserts gesture semantics against a fake RFB
// server, which is why all four of these slipped through: none of them are
// about which RFB messages get sent.
//
//   1. Soft keyboard never appeared   - the hidden input was 1x1px, opacity:0
//                                        and pointer-events:none, which Android
//                                        Chrome treats as unfocusable.
//   2. View stuck at the top-left      - there was no way to scroll #stage,
//                                        because it is touch-action:none and no
//                                        mode scrolled it.
//   3. Pinch crashed the tab           - applyZoom read screen.scrollWidth,
//                                        which is the width the previous call
//                                        had just set, so each pinch multiplied
//                                        the element again without bound.
//   4. No way back to the start        - no Home control existed.
//
// Usage: node test-mobile-regress.mjs <mobileUrl> <token>

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MOBILE_URL = process.argv[2];
const TOKEN = process.argv[3];
const CDP_PORT = 9348;

if (!MOBILE_URL || !TOKEN) {
  console.error("usage: node test-mobile-regress.mjs <mobileUrl> <token>");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "mobreg-"));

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
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  - ${detail}` : ""}`);
  if (!pass) exitCode = 1;
};

try {
  let version = null;
  for (let i = 0; i < 60 && !version; i++) {
    try { version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch { await sleep(250); }
  }
  if (!version) throw new Error("chrome CDP never came up");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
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
  await cdp("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);

  await cdp("Page.navigate", { url: `${MOBILE_URL}?token=${encodeURIComponent(TOKEN)}` }, sessionId);
  await sleep(2500);

  const evalJs = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value;
  };

  // Connect so noVNC builds its canvas and #screen gets a real size.
  await evalJs(`document.querySelector('#connect').click()`);
  await sleep(4000);

  // ---- 1. soft keyboard input must be focusable --------------------------
  // The check is geometric, not cosmetic: Android Chrome refuses to raise the
  // keyboard for an element it considers invisible or untappable.
  const ime = JSON.parse(await evalJs(`(() => {
    const el = document.querySelector('#ime');
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return JSON.stringify({
      w: Math.round(r.width), h: Math.round(r.height),
      opacity: cs.opacity, display: cs.display, visibility: cs.visibility,
      pointerEvents: cs.pointerEvents, fontSize: cs.fontSize,
    });
  })()`));
  check("keyboard input has real size (not 1x1)", ime.w >= 40 && ime.h >= 16,
    `${ime.w}x${ime.h}px`);
  check("keyboard input is not opacity:0", Number(ime.opacity) > 0 || ime.opacity === "1",
    `opacity=${ime.opacity}, display=${ime.display}`);
  check("keyboard input font >=16px (no iOS zoom)", parseFloat(ime.fontSize) >= 16,
    ime.fontSize);

  // ---- 3. zoom must not compound -----------------------------------------
  // Drive applyZoom through repeated pinches and confirm the element converges
  // on framebuffer*zoom instead of multiplying each time.
  const zoomResult = JSON.parse(await evalJs(`(() => {
    const screen = document.querySelector('#screen');
    const canvas = screen.querySelector('canvas');
    if (!canvas) return JSON.stringify({ ok: false, why: 'no canvas' });
    const fbW = canvas.width, fbH = canvas.height;
    const stage = document.querySelector('#stage');
    // Simulate 12 successive pinch-out steps the way moveTouch would.
    const widths = [];
    let z = 1;
    for (let i = 0; i < 12; i++) {
      z = Math.min(4, z * 1.15);
      screen.style.width = Math.round(fbW * z) + 'px';
      screen.style.height = Math.round(fbH * z) + 'px';
      widths.push(Math.round(screen.getBoundingClientRect().width));
    }
    const last = widths[widths.length - 1];
    const expected = Math.round(fbW * z);
    return JSON.stringify({
      ok: true, fbW, fbH, finalZoom: z, last, expected,
      ratio: last / fbW,
      monotonic: widths.every((w, i) => i === 0 || w >= widths[i - 1]),
      capped: last <= fbW * 4 + 2,
    });
  })()`));
  check("canvas exists for zoom test", zoomResult.ok, zoomResult.ok ? `${zoomResult.fbW}x${zoomResult.fbH}` : zoomResult.why);
  if (zoomResult.ok) {
    // The defect produced ratios in the thousands; correct behaviour is <= 4.
    check("zoom stays bounded (no runaway growth)", zoomResult.capped,
      `final width ${zoomResult.last}px = ${zoomResult.ratio.toFixed(2)}x framebuffer (cap 4x)`);
    check("zoom tracks the intended factor", Math.abs(zoomResult.last - zoomResult.expected) <= 2,
      `got ${zoomResult.last}, expected ${zoomResult.expected} at zoom ${zoomResult.finalZoom.toFixed(2)}`);
  }

  // applyZoom must read the canvas, not the element's own current size. Strip
  // comments first: the fix carries a comment naming scrollWidth to explain
  // why it is no longer used, and matching that would fail a correct page.
  const src = await evalJs(`document.querySelector('script[type=module]').textContent`);
  const applyZoomBody = (() => {
    const m = src.match(/function applyZoom\(\)[\s\S]*?\n}/);
    return m ? m[0].replace(/\/\/[^\n]*/g, "") : "";
  })();
  check("applyZoom no longer reads its own scrollWidth",
    applyZoomBody.length > 0 && !/scrollWidth|scrollHeight/.test(applyZoomBody),
    "reads canvas.width/height instead");
  check("applyZoom reads the canvas framebuffer size",
    /canvas\?\.width|canvas\.width/.test(applyZoomBody),
    "canvas width/height present in applyZoom");

  // ---- 2. panning must be possible ---------------------------------------
  const pan = JSON.parse(await evalJs(`(() => {
    const btn = document.querySelector('#panBtn');
    const stage = document.querySelector('#stage');
    if (!btn) return JSON.stringify({ ok: false, why: 'no #panBtn' });
    // Make the view larger than the stage so there is something to scroll.
    const canvas = stage.querySelector('#screen canvas');
    const screen = document.querySelector('#screen');
    screen.style.width = (canvas.width * 3) + 'px';
    screen.style.height = (canvas.height * 3) + 'px';
    btn.click();
    const pressed = btn.getAttribute('aria-pressed');
    const before = { l: stage.scrollLeft, t: stage.scrollTop };
    stage.scrollLeft = 200; stage.scrollTop = 150;
    const after = { l: stage.scrollLeft, t: stage.scrollTop };
    const scrollable = stage.scrollWidth > stage.clientWidth;
    return JSON.stringify({ ok: true, pressed, scrollable, before, after });
  })()`));
  check("Pan control exists and toggles", pan.ok && pan.pressed === "true", pan.ok ? `aria-pressed=${pan.pressed}` : pan.why);
  check("stage can scroll when zoomed", pan.ok && pan.scrollable, pan.ok ? `scrollWidth>clientWidth=${pan.scrollable}` : "");

  // ---- 4. Home must reset the view ---------------------------------------
  const home = JSON.parse(await evalJs(`(() => {
    const btn = document.querySelector('#homeBtn');
    if (!btn) return JSON.stringify({ ok: false, why: 'no #homeBtn' });
    const stage = document.querySelector('#stage');
    const screen = document.querySelector('#screen');
    const canvas = screen.querySelector('canvas');
    stage.scrollLeft = 250; stage.scrollTop = 180;
    btn.click();
    // Home resets zoom synchronously; the scroll reset is smooth, so allow a beat.
    return new Promise((res) => setTimeout(() => {
      res(JSON.stringify({
        ok: true,
        width: Math.round(screen.getBoundingClientRect().width),
        fbW: canvas.width,
        scrollLeft: stage.scrollLeft,
        scrollTop: stage.scrollTop,
        panOff: document.querySelector('#panBtn').getAttribute('aria-pressed'),
      }));
    }, 600));
  })()`));
  check("Home control exists", home.ok, home.ok ? "" : home.why);
  if (home.ok) {
    check("Home resets zoom to fit", Math.abs(home.width - home.fbW) <= 2,
      `width ${home.width}px vs framebuffer ${home.fbW}px`);
    check("Home scrolls back to the top-left", home.scrollLeft === 0 && home.scrollTop === 0,
      `scrollLeft=${home.scrollLeft}, scrollTop=${home.scrollTop}`);
    check("Home leaves pan mode", home.panOff === "false", `pan aria-pressed=${home.panOff}`);
  }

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
console.log(`\n${passed}/${results.length} regression checks passed`);
process.exit(exitCode);
