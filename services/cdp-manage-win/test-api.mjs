// Smoke test the Windows CDP service API: health, tabs, eval, dialog, screenshot.
import { readFileSync } from "node:fs";
const TOKEN = readFileSync(new URL("./.state/token.txt", import.meta.url), "utf8").trim();
const BASE = "http://127.0.0.1:9300";
const H = { authorization: "Bearer " + TOKEN, "content-type": "application/json" };
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300) }; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("health:", JSON.stringify(await j(await fetch(BASE + "/api/health", { headers: H }))));

const opened = await j(await fetch(BASE + "/api/tabs", { method: "POST", headers: H, body: JSON.stringify({ url: "http://127.0.0.1/vibe/login" }) }));
console.log("open:", JSON.stringify(opened).slice(0, 200));
const tabs = await j(await fetch(BASE + "/api/tabs", { headers: H }));
const tab = tabs.tabs.find((t) => t.url.includes("/vibe/login")) || tabs.tabs[tabs.tabs.length - 1];
console.log("tab id:", tab.id);
await sleep(1500);
const ev = await j(await fetch(`${BASE}/api/tabs/${tab.id}/eval`, { method: "POST", headers: H, body: JSON.stringify({ expression: "location.href + ' | ' + document.title + ' | h1=' + (document.querySelector('h1')?.textContent || 'none')" }) }));
console.log("eval:", JSON.stringify(ev).slice(0, 200));

// inject a dialog and confirm the dialog endpoint reports + dismisses it
await fetch(`${BASE}/api/tabs/${tab.id}/eval`, { method: "POST", headers: H, body: JSON.stringify({ expression: "setTimeout(() => confirm('test dialog'), 100); 'ok'" }) });
await sleep(800);
console.log("dialogs:", JSON.stringify(await j(await fetch(BASE + "/api/dialogs", { headers: H }))).slice(0, 300));
const ans = await j(await fetch(`${BASE}/api/tabs/${tab.id}/dialog`, { method: "POST", headers: H, body: JSON.stringify({ accept: false }) }));
console.log("dialog answer:", JSON.stringify(ans).slice(0, 200));

const shot = await fetch(`${BASE}/api/tabs/${tab.id}/screenshot?width=390&height=844`, { headers: H });
console.log("screenshot:", shot.status, shot.headers.get("content-type"), (await shot.arrayBuffer()).byteLength);
const text = await j(await fetch(`${BASE}/api/tabs/${tab.id}/text?limit=200`, { headers: H }));
console.log("text:", JSON.stringify(text).slice(0, 200));
await fetch(`${BASE}/api/tabs/${tab.id}`, { method: "DELETE", headers: H });
