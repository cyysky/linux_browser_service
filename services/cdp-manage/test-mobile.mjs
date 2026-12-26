#!/usr/bin/env node
// Drive mobile.html in a real Chrome with touch emulation and assert that each
// gesture produces the intended RFB mouse traffic.
//
// The assertions are made against a fake "x11vnc": a TCP server that speaks
// just enough RFB to complete the handshake, then records every pointer and
// key event the page sends. That way the test verifies what actually reaches
// the VNC server, not just that the page's own code ran.
//
// Usage: node test-mobile.mjs <mobileUrl> <token> <vncPort>

import { createServer as netCreateServer } from "node:net";
import { connect as netConnect } from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MOBILE_URL = process.argv[2];
const TOKEN = process.argv[3];
const VNC_PORT = Number(process.argv[4]);
const CDP_PORT = 9345;

// ---------------------------------------------------------------------------
// Minimal RFB server: handshake + record pointer/key messages.
// ---------------------------------------------------------------------------
const events = [];
const pointers = [];   // { buttons, x, y }
const keys = [];       // { keysym, down }

// Raw TCP, not http.createServer: RFB is a binary protocol and an HTTP parser
// would reject the very first byte.
const rfb = netCreateServer((sock) => {
  let phase = "version";
  let buf = Buffer.alloc(0);

  const send = (b) => sock.write(b);

  // RFB 3.8 handshake
  send(Buffer.from("RFB 003.008\n", "ascii"));

  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (phase === "version") {
        if (buf.length < 12) return;
        buf = buf.subarray(12);
        // security types: offer None (1)
        send(Buffer.from([1, 1]));
        phase = "security";
      } else if (phase === "security") {
        if (buf.length < 1) return;
        buf = buf.subarray(1);
        send(Buffer.from([0, 0, 0, 0]));   // SecurityResult = OK
        phase = "init";
      } else if (phase === "init") {
        if (buf.length < 1) return;
        buf = buf.subarray(1);
        // ServerInit: 1400x900, 32bpp truecolour, name
        const name = Buffer.from("test", "ascii");
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(1400, 0);
        init.writeUInt16BE(900, 2);
        init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1;
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        // shifts: R=16, G=8, B=0 (offsets 14/15/16); 17-19 are padding.
        init[14] = 16; init[15] = 8; init[16] = 0;
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        send(init);
        phase = "messages";
      } else {
        if (buf.length < 1) return;
        const type = buf[0];
        if (type === 0) {            // SetPixelFormat
          if (buf.length < 20) return;
          buf = buf.subarray(20);
        } else if (type === 2) {     // SetEncodings
          if (buf.length < 4) return;
          const n = buf.readUInt16BE(2);
          if (buf.length < 4 + n * 4) return;
          buf = buf.subarray(4 + n * 4);
        } else if (type === 3) {     // FramebufferUpdateRequest
          if (buf.length < 10) return;
          buf = buf.subarray(10);
        } else if (type === 4) {     // KeyEvent
          if (buf.length < 8) return;
          const down = buf[1];
          const keysym = buf.readUInt32BE(4);
          keys.push({ keysym, down });
          events.push({ t: "key", keysym, down });
          buf = buf.subarray(8);
        } else if (type === 5) {     // PointerEvent
          if (buf.length < 6) return;
          const buttons = buf[1];
          const x = buf.readUInt16BE(2);
          const y = buf.readUInt16BE(4);
          pointers.push({ buttons, x, y });
          events.push({ t: "pointer", buttons, x, y });
          buf = buf.subarray(6);
        } else if (type === 6) {     // ClientCutText
          if (buf.length < 8) return;
          const n = buf.readUInt32BE(4);
          if (buf.length < 8 + n) return;
          buf = buf.subarray(8 + n);
        } else {
          // Unknown: stop parsing to avoid a desync loop.
          return;
        }
      }
    }
  });
  sock.on("error", () => {});
});

rfb.listen(VNC_PORT, "127.0.0.1");

// ---------------------------------------------------------------------------
// CDP driver
// ---------------------------------------------------------------------------
async function cdpCall(ws, method, params = {}, sessionId) {
  const id = Math.floor(Math.random() * 1e9);
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener("message", onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const profile = mkdtempSync(join(tmpdir(), "mobtest-"));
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
try {
  // Wait for CDP.
  let version = null;
  for (let i = 0; i < 60; i++) {
    try {
      version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
      break;
    } catch { await sleep(250); }
  }
  if (!version) throw new Error("chrome CDP never came up");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  const { targetId } = await cdpCall(ws, "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdpCall(ws, "Target.attachToTarget", { targetId, flatten: true });
  const call = (m, p) => cdpCall(ws, m, p, sessionId);

  await call("Page.enable");
  await call("Runtime.enable");

  // Phone-sized viewport with touch, so the page takes its mobile path.
  await call("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  });
  await call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await call("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });

  const url = `${MOBILE_URL}?token=${encodeURIComponent(TOKEN)}`;
  await call("Page.navigate", { url });
  await sleep(2500);

  const evalJs = async (expression) => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
    return r.result.value;
  };

  // Collect console errors.
  const errors = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === "Runtime.exceptionThrown") {
      errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    }
  });

  // Connect the page to the fake VNC.
  await evalJs(`document.getElementById("connect").click()`);
  for (let i = 0; i < 60; i++) {
    const s = await evalJs(`document.getElementById("status").textContent`);
    if (s === "connected") break;
    await sleep(250);
  }
  const status = await evalJs(`document.getElementById("status").textContent`);
  check("page connects over the /vnc relay", status === "connected", `status=${status}`);

  const canvasBox = await evalJs(`(() => {
    const c = document.querySelector("#screen canvas");
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  check("canvas is present", Boolean(canvasBox), JSON.stringify(canvasBox));

  // Send a touch gesture through the real input pipeline.
  const touch = async (type, points) => {
    await call("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map((p, i) => ({ x: p.x, y: p.y, id: p.id ?? i, radiusX: 8, radiusY: 8, force: 1 })),
    });
  };
  const clear = () => { pointers.length = 0; keys.length = 0; events.length = 0; };

  // Tap inside the VISIBLE viewport, not the canvas centre: with clipViewport
  // the canvas is 1400x900 on a 390x844 phone, so its centre is off-screen and
  // the touch would never reach the page.
  const cx = 195;
  const cy = 400;

  // --- 1. single tap = left click -----------------------------------------
  clear();
  await touch("touchStart", [{ x: cx, y: cy }]);
  await sleep(60);
  await touch("touchEnd", []);
  await sleep(300);
  const tapPress = pointers.filter((p) => p.buttons & 1);
  const tapRelease = pointers.filter((p) => p.buttons === 0);
  check("tap sends a left-button press", tapPress.length > 0, `presses=${tapPress.length}`);
  check("tap sends a release", tapRelease.length > 0, `releases=${tapRelease.length}`);

  // --- 2. long press = right click ----------------------------------------
  clear();
  await touch("touchStart", [{ x: cx, y: cy }]);
  await sleep(900);
  await touch("touchEnd", []);
  await sleep(300);
  const rightPress = pointers.filter((p) => p.buttons & 4);
  check("long-press sends a right-button press", rightPress.length > 0,
    `right presses=${rightPress.length} all=${JSON.stringify(pointers.map((p) => p.buttons))}`);

  // --- 3. drag = press, move, release -------------------------------------
  clear();
  await touch("touchStart", [{ x: cx, y: cy }]);
  await sleep(40);
  for (let i = 1; i <= 6; i++) {
    await touch("touchMove", [{ x: cx + i * 12, y: cy + i * 8 }]);
    await sleep(25);
  }
  await touch("touchEnd", []);
  await sleep(250);
  const dragMoves = pointers.filter((p) => (p.buttons & 1) && p.x > cx);
  const dragEnd = pointers[pointers.length - 1];
  check("drag holds the left button while moving", dragMoves.length > 0, `moves=${dragMoves.length}`);
  check("drag releases at the end", dragEnd && dragEnd.buttons === 0, `last=${JSON.stringify(dragEnd)}`);

  // Two-finger gestures must also stay on-screen.
  const twoX = 195, twoY = 400;
  clear();
  await touch("touchStart", [{ x: twoX - 40, y: twoY, id: 0 }]);
  await touch("touchStart", [{ x: twoX - 40, y: twoY, id: 0 }, { x: twoX + 40, y: twoY, id: 1 }]);
  await sleep(40);
  for (let i = 1; i <= 6; i++) {
    await touch("touchMove", [
      { x: twoX - 40 + i * 10, y: twoY + i * 6, id: 0 },
      { x: twoX + 40 + i * 10, y: twoY + i * 6, id: 1 },
    ]);
    await sleep(25);
  }
  await touch("touchEnd", []);
  await sleep(250);
  const twoFingerButtons = new Set(pointers.map((p) => p.buttons));
  check("two-finger drag sends no button", [...twoFingerButtons].every((b) => b === 0),
    `masks=${JSON.stringify([...twoFingerButtons])}`);
  // Two-finger is a VIEW gesture since e95c403: it zooms and pans the page's
  // own viewport and must NOT touch the remote pointer at all. The old
  // assertion here ("moves the pointer") was written when a two-finger drag
  // forwarded pointer moves; it now fails by design, not by regression.
  check("two-finger drag does NOT move the remote pointer (it is a view gesture)",
    pointers.length === 0, `events=${pointers.length}`);

  // --- 5. double tap then drag --------------------------------------------
  clear();
  await touch("touchStart", [{ x: cx, y: cy }]);
  await sleep(40);
  await touch("touchEnd", []);
  await sleep(90);
  await touch("touchStart", [{ x: cx, y: cy }]);
  await sleep(40);
  // Now move without lifting: this is the double-tap-then-drag.
  for (let i = 1; i <= 6; i++) {
    await touch("touchMove", [{ x: cx + i * 12, y: cy + i * 8 }]);
    await sleep(25);
  }
  await touch("touchEnd", []);
  await sleep(300);
  const dtdClicks = pointers.filter((p) => (p.buttons & 1)).length;
  check("double-tap-then-drag presses twice then drags",
    dtdClicks >= 2 && pointers.some((p) => (p.buttons & 1) && p.x > cx),
    `presses=${dtdClicks} moved=${pointers.some((p) => (p.buttons & 1) && p.x > cx)}`);

  // --- 6. two-finger tap = right click ------------------------------------
  clear();
  await touch("touchStart", [{ x: twoX - 30, y: twoY, id: 0 }, { x: twoX + 30, y: twoY, id: 1 }]);
  await sleep(60);
  await touch("touchEnd", []);
  await sleep(300);
  check("two-finger tap sends a right click", pointers.some((p) => p.buttons & 4),
    `masks=${JSON.stringify(pointers.map((p) => p.buttons))}`);

  // --- 7. soft keyboard opens and types -----------------------------------
  clear();
  await evalJs(`document.getElementById("kbd").click()`);
  await sleep(300);
  const imeFocused = await evalJs(`document.activeElement?.id`);
  check("keyboard button focuses the hidden input", imeFocused === "ime", `active=${imeFocused}`);

  // Simulate typing through the input event path, as a soft keyboard does.
  await evalJs(`(() => {
    const el = document.getElementById("ime");
    el.value = el.value + "hi";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(300);
  const typed = keys.filter((k) => k.down).map((k) => k.keysym);
  check("typed characters reach the server as keysyms",
    typed.includes(104) && typed.includes(105), `keysyms=${JSON.stringify(typed)}`);

  // Backspace through the diff path.
  clear();
  await evalJs(`(() => {
    const el = document.getElementById("ime");
    el.value = el.value.slice(0, -1);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(250);
  const bs = keys.filter((k) => k.down).map((k) => k.keysym);
  check("backspace reaches the server", bs.includes(65288), `keysyms=${JSON.stringify(bs)}`);

  // --- 8. extra keys with sticky modifier ---------------------------------
  clear();
  await evalJs(`(() => {
    const btns = [...document.querySelectorAll("#keyGrid button")];
    btns.find((b) => b.textContent === "Ctrl").click();
  })()`);
  await sleep(120);
  await evalJs(`(() => {
    const btns = [...document.querySelectorAll("#keyGrid button")];
    btns.find((b) => b.textContent === "Esc").click();
  })()`);
  await sleep(250);
  const ctrlDown = keys.some((k) => k.keysym === 65507 && k.down);
  const escDown = keys.some((k) => k.keysym === 65307 && k.down);
  check("sticky Ctrl holds, then Esc is sent", ctrlDown && escDown,
    `ctrl=${ctrlDown} esc=${escDown}`);

  // --- 9. no page errors ---------------------------------------------------
  check("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

  ws.close();
} catch (err) {
  console.error("TEST HARNESS ERROR:", err.message);
  exitCode = 2;
} finally {
  chrome.kill("SIGTERM");
  await sleep(500);
  rfb.close();
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log("FAILED:");
  for (const f of failed) console.log("  - " + f.name + (f.detail ? "  (" + f.detail + ")" : ""));
}
process.exit(failed.length || exitCode ? 1 : 0);
