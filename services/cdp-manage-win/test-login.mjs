// Log in to Vibe through the Windows CDP service and audit a page at 390px.
import { readFileSync } from "node:fs";
const TOKEN = readFileSync(new URL("./.state/token.txt", import.meta.url), "utf8").trim();
const BASE = "http://127.0.0.1:9300";
const H = { authorization: "Bearer " + TOKEN, "content-type": "application/json" };
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300) }; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const opened = await j(await fetch(BASE + "/api/tabs", { method: "POST", headers: H, body: JSON.stringify({ url: "http://127.0.0.1/vibe/login" }) }));
const id = opened.tab?.id ?? opened.id;
await sleep(2000);
const login = await j(await fetch(`${BASE}/api/tabs/${id}/eval`, {
  method: "POST", headers: H,
  body: JSON.stringify({
    awaitPromise: true,
    expression: `(async () => {
      const r = await fetch('/vibe/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', password: 'ChangeMe!123' }) });
      const body = await r.json();
      const d = body.data ?? body;
      if (!d.accessToken) return 'login failed';
      localStorage.setItem('token', d.accessToken);
      localStorage.setItem('user', JSON.stringify(d.user));
      location.href = '/vibe/dashboard';
      return 'ok ' + d.user.email;
    })()`,
  }),
}));
console.log("login:", JSON.stringify(login).slice(0, 160));
await sleep(3000);
const info = await j(await fetch(`${BASE}/api/tabs/${id}/eval`, {
  method: "POST", headers: H,
  body: JSON.stringify({ expression: `JSON.stringify({ path: location.pathname, h1: document.querySelector('h1')?.textContent, w: innerWidth, overflow: [...document.querySelectorAll('*')].filter(e => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).overflowX === 'visible').length })` }),
}));
console.log("dashboard:", JSON.stringify(info).slice(0, 300));
console.log("tab:", id);
