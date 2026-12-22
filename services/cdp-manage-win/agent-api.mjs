// agent-api.mjs - the LLM/agent-facing surface of cdp-manage.
//
// Why this exists: a REST API that an agent has to reverse-engineer from
// route names wastes a turn on every first call, and a bare `{"error": "..."}`
// gives it nothing to recover with. This module adds four things:
//
//   GET /api/agent      a guide: what this is, how to authenticate, the
//                       workflow that works, and the failure modes to expect
//   GET /api/tools      function-calling schemas, ready to hand to a model
//   GET /openapi.json   the same surface as OpenAPI 3.1
//   GET /llms.txt       the llms.txt convention, for agents that read that
//
// plus POST /api/browse, which collapses "open a tab, navigate, wait, extract"
// into one call, because that is what an agent actually wants to do.
//
// Everything here is descriptive or additive. No existing endpoint changes
// shape, so current callers (Open WebUI's web loader, the dashboard, the
// Playwright relay) keep working exactly as before.

// ---------------------------------------------------------------------------
// The guide. Written for a model reading it cold, so it leads with what to do
// and names the traps rather than describing the architecture.
// ---------------------------------------------------------------------------

export function agentGuide({ baseUrl, authed, tabCount, maxTabs }) {
  return {
    name: "cdp-manage",
    oneLine:
      "A real, logged-in-looking Chrome you can drive: open pages, read their text, "
      + "run JavaScript, take screenshots, and click through a human's VNC session.",

    whyThisExists:
      "This is a persistent GUI Chrome, not a headless scraper. Pages that check for a "
      + "real window, a real compositor, or a human-looking Client Hints brand order "
      + "behave normally here. Sessions, cookies and logins survive across calls, so a "
      + "site you logged into once stays logged in.",

    authentication: {
      required: authed,
      header: "Authorization: Bearer <MGMT_TOKEN>",
      alternative: "?token=<MGMT_TOKEN> query parameter (needed for websockets and <img> tags)",
      onFailure:
        "A 401 returns this same guide with `authed: false` and the exact header to send. "
        + "Do not retry with a guessed token.",
    },

    // The single most important thing for an agent: the order to do things in.
    workflow: [
      {
        step: 1,
        do: "POST /api/browse with {url}",
        why: "One call opens a tab, navigates, waits for the DOM to settle and returns the "
          + "page text. Use this unless you need to interact with the page afterwards.",
        gotcha: "It closes the tab it opened unless you pass keepTab: true.",
      },
      {
        step: 2,
        do: "If you need to click, type or scroll, keep the tab and use /api/tabs/{id}/eval",
        why: "eval runs JavaScript in the page, so element.click(), form filling and "
          + "scrolling are all one call. There is no separate click endpoint.",
        gotcha: "eval returns the value you return. `return` nothing and you get null.",
      },
      {
        step: 3,
        do: "Check GET /api/dialogs before concluding a tab is stuck",
        why: "A JS alert/confirm/prompt blocks the renderer. Every other call on that tab "
          + "will hang until the dialog is answered - this is the most common cause of "
          + "a timeout that looks like a bug.",
        gotcha: "Page.captureScreenshot cannot see a dialog. Use /api/desktop/screenshot, "
          + "which captures the whole X display including browser UI.",
      },
      {
        step: 4,
        do: "POST /api/tabs/{id}/dialog with {accept: true|false, promptText}",
        why: "Answers the blocking dialog so the tab works again.",
      },
      {
        step: 5,
        do: "DELETE /api/tabs/{id} when finished",
        why: `There is a hard cap of ${maxTabs} open tabs. Opening one past the cap silently `
          + "evicts the least recently used tab, which may be one you still need.",
      },
    ],

    traps: [
      {
        trap: "A call hangs or times out",
        cause: "Almost always a JS dialog blocking that tab.",
        fix: "GET /api/dialogs, then POST /api/tabs/{id}/dialog to answer it.",
      },
      {
        trap: "Page text is empty on a tab you just opened",
        cause: "The tab is still loading.",
        fix: "Pass waitMs to /api/tabs/{id}/text (default 15000), or use /api/browse which "
          + "waits for you. background tabs do not load as fast as foreground ones.",
      },
      {
        trap: "A tab id returns 404",
        cause: "The user closed it in the VNC session, or the tab cap evicted it.",
        fix: "GET /api/tabs for the current list. Ids are not stable across a browser restart.",
      },
      {
        trap: "Screenshot of a tab times out but the page looks fine",
        cause: "A dialog is open; Page.captureScreenshot blocks while one is up.",
        fix: "Use GET /api/desktop/screenshot instead, or answer the dialog first.",
      },
      {
        trap: "eval returns null",
        cause: "The expression did not return a value, or returned undefined.",
        fix: "Wrap it: `(() => { ...; return x; })()`. Add awaitPromise: true for promises.",
      },
      {
        trap: "You are driving a browser a human may also be using",
        cause: "The VNC session is shared. A person can move the mouse or close tabs.",
        fix: "Expect state to change under you. Re-read before acting, do not assume.",
      },
    ],

    endpoints: {
      "POST /api/browse": "Open + navigate + wait + extract text in one call. Start here.",
      "GET /api/tabs": "List open tabs with id, url, title.",
      "POST /api/tabs": "Open a tab: {url, background?, evict?}",
      "GET /api/tabs/{id}": "One tab's metadata.",
      "DELETE /api/tabs/{id}": "Close a tab.",
      "POST /api/tabs/{id}/navigate": "{url, wait?, timeoutMs?}",
      "POST /api/tabs/{id}/reload": "{ignoreCache?, wait?}",
      "POST /api/tabs/{id}/eval": "{expression, awaitPromise?} - run JS in the page.",
      "POST /api/tabs/{id}/cdp": "{method, params?, timeoutMs?} - any CDP method on this tab.",
      "POST /api/tabs/{id}/click": "{selector} or {x,y} - real mouse press/release.",
      "POST /api/tabs/{id}/type": "{text, delayMs?} - real key events, one per character.",
      "POST /api/tabs/{id}/key": "{key} - Enter, Tab, Escape, Backspace, arrows, Space.",
      "POST /api/tabs/{id}/upload": "{selector, files:[container paths]} - attach to a file input.",
      "POST /api/tabs/{id}/fetch": "{url, method?, headers?, body?} - fetch in-page, returns base64.",
      "POST /api/files": "{name, contentBase64} - stage host bytes on the profile volume.",
      "GET /api/tabs/{id}/text": "?limit=&waitMs= - visible text, title, url, links.",
      "GET /api/tabs/{id}/screenshot": "?full=&width=&height=&format= - PNG of the page.",
      "GET /api/tabs/{id}/dialog": "Is a dialog blocking this tab?",
      "POST /api/tabs/{id}/dialog": "{accept, promptText?} - answer the dialog.",
      "POST /api/tabs/{id}/activate": "Bring the tab to the front.",
      "GET /api/dialogs": "Every tab currently blocked by a dialog.",
      "GET /api/desktop/screenshot": "PNG of the whole X display, dialogs included.",
      "GET /api/health": "Browser version, tab count, uptime.",
      "GET /api/events": "SSE stream of tab and dialog changes.",
      "POST /api/tabs/close-all": "{except?: [ids]} - close tabs, never the last one.",
      "POST /api/tabs/prune": "{keep: n} - trim to n tabs.",
      "POST /api/loader": "{urls: [...], settleMs?} - batch text extraction (Open WebUI).",
      "GET /api/stream": "Websocket paths for the CDP relay and the VNC relay.",
      "GET /api/agent": "This guide.",
      "GET /api/tools": "Function-calling schemas for these endpoints.",
      "GET /openapi.json": "OpenAPI 3.1 description.",
    },

    websockets: {
      cdpRelay: {
        path: "/pw",
        alsoAt: "/cdp",
        url: `ws://<host>:9300/pw?token=<MGMT_TOKEN>`,
        what:
          "Raw relay to the browser-level Chrome DevTools Protocol endpoint. Use it for "
          + "anything the JSON API does not cover: Playwright's connectOverCDP, "
          + "puppeteer.connect, or a hand-written CDP client.",
        playwrightExample:
          "const { chromium } = require('playwright');\n"
          + "const browser = await chromium.connectOverCDP("
          + "`ws://<host>:9300/pw?token=${process.env.MGMT_TOKEN}`);\n"
          + "const page = browser.contexts()[0].pages()[0] ?? "
          + "await browser.contexts()[0].newPage();\n"
          + "await page.goto('https://example.com');\n"
          + "console.log(await page.title());\n"
          + "// Do NOT call browser.close(): that would kill the shared browser.",
        warnings: [
          "This is the SAME browser the JSON API and the VNC session drive. Two clients "
            + "acting at once will fight over tabs and focus.",
          "Never call browser.close() - it closes the shared browser for everyone. "
            + "Disconnect the client instead.",
          "Playwright's own browser-server protocol is not spoken here; this is raw CDP, "
            + "which is why connectOverCDP works and launchServer does not.",
        ],
      },
      vncRelay: {
        path: "/vnc",
        url: `ws://<host>:9300/vnc?token=<MGMT_TOKEN>`,
        what: "Raw RFB relay to x11vnc, for the noVNC pages at /vnc.html and /mobile.html.",
      },
    },

    humanSurfaces: {
      "/": "Dashboard: tabs, screenshots, events, token.",
      "/vnc.html": "Desktop VNC with keyboard and mouse.",
      "/mobile.html": "Touch-first VNC for phones: soft keyboard, swipe to move the "
        + "pointer, double-tap drag, long-press right click.",
      "/stream.html": "Live frame stream of one tab.",
    },

    state: {
      baseUrl,
      tabsOpen: tabCount,
      maxTabs,
      notes: "Tab ids are opaque strings. Never construct one; always read them from "
        + "GET /api/tabs or from a create/browse response.",
    },
  };
}

// ---------------------------------------------------------------------------
// Function-calling schemas. Shaped for OpenAI/Anthropic-style tool use: each
// entry is a JSON Schema with `name`, `description`, `parameters`. The
// descriptions say WHEN to use the tool, which is what a model actually needs.
// ---------------------------------------------------------------------------

export const TOOLS = [
  {
    name: "browse_url",
    description:
      "Open a URL in the shared Chrome, wait for it to load, and return its visible "
      + "text, title, final URL and links. Use this for reading a page. It is one call "
      + "instead of four (create tab, navigate, wait, read text). The tab is closed "
      + "afterwards unless keepTab is true.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL, including scheme." },
        waitMs: {
          type: "integer",
          description: "How long to wait for the DOM to settle before reading. Default 15000.",
        },
        maxChars: {
          type: "integer",
          description: "Truncate the returned text to this many characters. Default 200000.",
        },
        keepTab: {
          type: "boolean",
          description: "Keep the tab open so you can interact with it later. Default false.",
        },
      },
      required: ["url"],
    },
    endpoint: { method: "POST", path: "/api/browse" },
  },
  {
    name: "list_tabs",
    description: "List the open tabs with their ids, URLs and titles. Call this to "
      + "recover ids, since a tab may have been closed by a human or evicted by the tab cap.",
    parameters: { type: "object", properties: {} },
    endpoint: { method: "GET", path: "/api/tabs" },
  },
  {
    name: "open_tab",
    description: "Open a new tab and return its id. Use this when you need a tab that "
      + "stays open; otherwise prefer browse_url.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open. Defaults to about:blank." },
        background: { type: "boolean", description: "Open without stealing focus. Default true." },
      },
    },
    endpoint: { method: "POST", path: "/api/tabs" },
  },
  {
    name: "close_tab",
    description: "Close a tab you no longer need. Always close tabs you opened: there "
      + "is a hard cap and opening past it evicts the least recently used tab.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string", description: "Tab id from list_tabs or open_tab." } },
      required: ["tabId"],
    },
    endpoint: { method: "DELETE", path: "/api/tabs/{tabId}" },
  },
  {
    name: "navigate",
    description: "Navigate an existing tab to a URL and wait for load.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
        wait: { type: "boolean", description: "Wait for the load event. Default true." },
      },
      required: ["tabId", "url"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/navigate" },
  },
  {
    name: "evaluate_javascript",
    description:
      "Run JavaScript in a tab and return its value. This is how you click, type, scroll "
      + "and submit forms - there is no separate click endpoint. Wrap multi-statement code "
      + "in an IIFE and return the value you want back.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        expression: {
          type: "string",
          description: "JavaScript to evaluate, e.g. "
            + "`(() => { document.querySelector('#go').click(); return 'clicked'; })()`",
        },
        awaitPromise: {
          type: "boolean",
          description: "Await the returned promise before responding. Default false.",
        },
      },
      required: ["tabId", "expression"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/eval" },
  },
  {
    name: "read_page_text",
    description:
      "Read a tab's visible text, title, URL and links. Pass waitMs if the tab may still "
      + "be loading, otherwise the body can come back empty.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        waitMs: { type: "integer", description: "Wait for load before reading. Default 15000." },
        limit: { type: "integer", description: "Max characters of text. Default 200000." },
      },
      required: ["tabId"],
    },
    endpoint: { method: "GET", path: "/api/tabs/{tabId}/text" },
  },
  {
    name: "screenshot_tab",
    description:
      "PNG screenshot of one tab's page. Cannot see a JS dialog; if it times out, a dialog "
      + "is probably open - check list_dialogs, or use desktop_screenshot.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        full: { type: "boolean", description: "Capture the whole scrollable page, not just the viewport." },
      },
      required: ["tabId"],
    },
    endpoint: { method: "GET", path: "/api/tabs/{tabId}/screenshot" },
  },
  {
    name: "desktop_screenshot",
    description:
      "PNG of the entire X display: browser UI, window chrome and any open JS dialog. "
      + "Works even when a dialog has the page blocked, so use it to see what is stuck.",
    parameters: { type: "object", properties: {} },
    endpoint: { method: "GET", path: "/api/desktop/screenshot" },
  },
  {
    name: "list_dialogs",
    description:
      "List every tab currently blocked by a JS alert/confirm/prompt. Call this first "
      + "whenever a call on a tab hangs or times out - a blocked dialog is the usual cause.",
    parameters: { type: "object", properties: {} },
    endpoint: { method: "GET", path: "/api/dialogs" },
  },
  {
    name: "answer_dialog",
    description:
      "Answer a blocking JS dialog so the tab works again. Accepting a prompt without "
      + "promptText submits an empty string.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        accept: { type: "boolean", description: "true = OK/Accept, false = Cancel." },
        promptText: { type: "string", description: "Text for a prompt() dialog." },
      },
      required: ["tabId", "accept"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/dialog" },
  },
  {
    name: "extract_many_pages",
    description:
      "Extract text from several URLs at once, in parallel background tabs. Returns only "
      + "the pages that succeeded, so one dead URL does not sink the batch.",
    parameters: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, description: "Up to 50 URLs." },
        settleMs: { type: "integer", description: "DOM settle wait per page. Default 8000." },
      },
      required: ["urls"],
    },
    endpoint: { method: "POST", path: "/api/loader" },
  },
  {
    name: "send_cdp",
    description:
      "Send any Chrome DevTools Protocol method on a tab's session. Use this when no "
      + "other tool fits: Input.dispatchMouseEvent, DOM.setFileInputFiles, "
      + "Browser.setDownloadBehavior, Network.*, Storage.*, Page.*. This makes the API "
      + "complete, so a site quirk never needs a client-side workaround.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        method: { type: "string", description: "Domain.method, e.g. Input.dispatchMouseEvent." },
        params: { type: "object", description: "CDP params. Defaults to {}." },
        timeoutMs: { type: "integer", description: "Default 30000, max 300000." },
      },
      required: ["tabId", "method"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/cdp" },
  },
  {
    name: "click_element",
    description:
      "Click with a real mouse press/release at real coordinates. Use this when "
      + "element.click() does nothing - Angular dropdowns and bs-datepicker only respond "
      + "to a genuine press/release pair. Pass selector to click an element's centre "
      + "(it is scrolled into view first), or x/y for coordinates you already measured.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        selector: { type: "string", description: "CSS selector. Preferred over x/y." },
        x: { type: "number", description: "Viewport x. Use with y instead of selector." },
        y: { type: "number", description: "Viewport y." },
        button: { type: "string", enum: ["left", "middle", "right"], description: "Default left." },
        clickCount: { type: "integer", description: "1 = click, 2 = double click. Default 1." },
        steps: { type: "integer", description: "Repeat the press/release N times. Default 1." },
      },
      required: ["tabId"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/click" },
  },
  {
    name: "type_text",
    description:
      "Type text as real key events, one per character. Use this for inputs that ignore "
      + "a direct value assignment, and for date fields.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        text: { type: "string" },
        delayMs: { type: "integer", description: "Pause between characters for slow forms. Default 0." },
      },
      required: ["tabId", "text"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/type" },
  },
  {
    name: "press_key",
    description:
      "Press one named key. Tab matters: an Angular form keeps its NEXT button disabled "
      + "until the input loses focus, and Tab is what blurs it.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        key: { type: "string", enum: ["Enter", "Tab", "Escape", "Backspace", "ArrowDown", "ArrowUp", "Space"] },
      },
      required: ["tabId", "key"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/key" },
  },
  {
    name: "stage_file",
    description:
      "Put host bytes somewhere the container's Chrome can open them, and return the "
      + "path. Call this before upload_file: only /profile is a real mount, /tmp is a "
      + "tmpfs, so a host path passed straight to the file input uploads 0 bytes with no error.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Filename. Non [A-Za-z0-9._-] characters become underscores." },
        contentBase64: { type: "string" },
      },
      required: ["name", "contentBase64"],
    },
    endpoint: { method: "POST", path: "/api/files" },
  },
  {
    name: "upload_file",
    description:
      "Attach files to an <input type=file>. Files must be container paths from "
      + "stage_file. The call reads the sizes back and fails loudly if every file reports "
      + "0 bytes, because that silent case is the usual upload bug.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        selector: { type: "string", description: "CSS selector for the file input." },
        files: { type: "array", items: { type: "string" }, description: "Container paths from stage_file." },
      },
      required: ["tabId", "selector", "files"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/upload" },
  },
  {
    name: "fetch_in_page",
    description:
      "Fetch a URL from inside the page and get the bytes back as base64. Use this to "
      + "retrieve a file when the download button does not work: the request inherits the "
      + "page's cookies and session and nothing needs to land on disk. Same-origin only.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        url: { type: "string" },
        method: { type: "string", description: "Default GET." },
        headers: { type: "object", description: "Request headers." },
        body: { type: "string", description: "Request body for POST/PUT." },
        credentials: { type: "string", description: "Default include." },
        timeoutMs: { type: "integer", description: "Default 60000, max 300000." },
      },
      required: ["tabId", "url"],
    },
    endpoint: { method: "POST", path: "/api/tabs/{tabId}/fetch" },
  },
];

// ---------------------------------------------------------------------------
// OpenAPI 3.1. Kept deliberately small: the guide and tool schemas carry the
// "how to use this" advice, so this stays a faithful machine-readable map.
// ---------------------------------------------------------------------------

export function openApi({ baseUrl, maxTabs }) {
  const json = (schema) => ({ "content": { "application/json": { schema } } });
  const tabId = {
    name: "id",
    in: "path",
    required: true,
    schema: { type: "string" },
    description: "Opaque tab id from GET /api/tabs. Never construct one.",
  };
  const ok = (description, schema) => ({ description, ...json(schema) });
  const err = {
    description: "Error with a hint and next steps. Read `hint` before retrying.",
    ...json({
      type: "object",
      properties: {
        error: { type: "string" },
        hint: { type: "string", description: "Why this happened and what to do." },
        nextSteps: { type: "array", items: { type: "string" } },
        docs: { type: "string" },
        detail: { type: "object" },
      },
      required: ["error"],
    }),
  };
  const sec = [{ bearerAuth: [] }];

  return {
    openapi: "3.1.0",
    info: {
      title: "cdp-manage",
      version: "2.0.0",
      summary: "Drive a real, persistent GUI Chrome over JSON.",
      description:
        "A persistent GUI Chrome behind a token-gated JSON API. Start with GET /api/agent "
        + "(a guide written for agents) and POST /api/browse (one-call page reading). "
        + "A raw Chrome DevTools Protocol relay is available at ws://<host>:9300/pw?token=...",
    },
    servers: [{ url: baseUrl }],
    security: sec,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "MGMT_TOKEN" },
      },
      schemas: {
        Tab: {
          type: "object",
          properties: {
            id: { type: "string" },
            type: { type: "string" },
            title: { type: "string" },
            url: { type: "string" },
            attached: { type: "boolean" },
            firstSeen: { type: ["string", "null"] },
            lastUsed: { type: ["string", "null"] },
          },
        },
        Error: err.content["application/json"].schema,
      },
    },
    paths: {
      "/api/agent": {
        get: {
          summary: "Agent guide: workflow, traps, endpoints. Read this first.",
          security: sec,
          responses: { 200: ok("The guide.", { type: "object" }), 401: err },
        },
      },
      "/api/tools": {
        get: {
          summary: "Function-calling schemas for these endpoints.",
          security: sec,
          responses: { 200: ok("Tool list.", { type: "object" }) },
        },
      },
      "/api/browse": {
        post: {
          summary: "Open + navigate + wait + extract text in one call.",
          description: "The fastest way to read a page. Closes the tab unless keepTab is true.",
          security: sec,
          requestBody: json({
            type: "object",
            properties: {
              url: { type: "string" },
              waitMs: { type: "integer", default: 15000 },
              maxChars: { type: "integer", default: 200000 },
              keepTab: { type: "boolean", default: false },
            },
            required: ["url"],
          }),
          responses: {
            200: ok("Page text and metadata.", {
              type: "object",
              properties: {
                url: { type: "string", description: "Final URL after redirects." },
                title: { type: "string" },
                text: { type: "string" },
                textLength: { type: "integer" },
                truncated: { type: "boolean" },
                links: { type: "array" },
                tabId: { type: ["string", "null"], description: "Set only when keepTab is true." },
                loaded: { type: "boolean" },
              },
            }),
            401: err,
            502: err,
          },
        },
      },
      "/api/tabs": {
        get: {
          summary: "List open tabs.",
          security: sec,
          responses: {
            200: ok("Tabs.", {
              type: "object",
              properties: {
                tabs: { type: "array", items: { $ref: "#/components/schemas/Tab" } },
                max: { type: "integer", description: `Hard cap, currently ${maxTabs}.` },
              },
            }),
          },
        },
        post: {
          summary: "Open a tab.",
          security: sec,
          requestBody: json({
            type: "object",
            properties: {
              url: { type: "string", default: "about:blank" },
              background: { type: "boolean", default: true },
              evict: { type: "boolean", default: true, description: "Allow evicting old tabs to fit the cap." },
            },
          }),
          responses: { 201: ok("Created tab.", { type: "object" }), 401: err },
        },
      },
      "/api/tabs/{id}": {
        get: { summary: "One tab.", security: sec, parameters: [tabId], responses: { 200: ok("Tab.", { type: "object" }), 404: err } },
        delete: { summary: "Close a tab.", security: sec, parameters: [tabId], responses: { 200: ok("Closed.", { type: "object" }), 404: err } },
      },
      "/api/tabs/{id}/navigate": {
        post: {
          summary: "Navigate a tab.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              url: { type: "string" },
              wait: { type: "boolean", default: true },
              timeoutMs: { type: "integer" },
            },
            required: ["url"],
          }),
          responses: { 200: ok("Navigated.", { type: "object" }), 404: err, 502: err },
        },
      },
      "/api/tabs/{id}/reload": {
        post: {
          summary: "Reload a tab.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: { ignoreCache: { type: "boolean" }, wait: { type: "boolean", default: true } },
          }),
          responses: { 200: ok("Reloaded.", { type: "object" }), 404: err },
        },
      },
      "/api/tabs/{id}/eval": {
        post: {
          summary: "Run JavaScript in a tab. This is how you click and type.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              expression: { type: "string" },
              awaitPromise: { type: "boolean", default: false },
            },
            required: ["expression"],
          }),
          responses: {
            200: ok("Result.", { type: "object", properties: { result: {} } }),
            400: err,
            404: err,
          },
        },
      },
      "/api/tabs/{id}/cdp": {
        post: {
          summary: "Send any Chrome DevTools Protocol method on this tab's session.",
          description:
            "The escape hatch that makes the API complete. Use it when no wrapped "
            + "endpoint fits: Input.dispatchMouseEvent, DOM.setFileInputFiles, "
            + "Browser.setDownloadBehavior, Network.*, Storage.*, Page.*.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              method: { type: "string", description: "Domain.method, e.g. Input.dispatchMouseEvent." },
              params: { type: "object", description: "CDP params object. Defaults to {}." },
              timeoutMs: { type: "integer", default: 30000, maximum: 300000 },
            },
            required: ["method"],
          }),
          responses: {
            200: ok("CDP result.", { type: "object", properties: { method: { type: "string" }, result: {} } }),
            400: err,
            404: err,
            502: err,
          },
        },
      },
      "/api/tabs/{id}/click": {
        post: {
          summary: "Real mouse click. Use this when element.click() is ignored.",
          description:
            "Dispatches mouseMoved, then mousePressed, then mouseReleased at real "
            + "coordinates. Angular dropdowns and bs-datepicker ignore synthetic "
            + "element.click() and only respond to a genuine press/release pair.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              selector: { type: "string", description: "Click the centre of this element. Scrolls it into view first." },
              x: { type: "number", description: "Explicit viewport x. Use with y instead of selector." },
              y: { type: "number", description: "Explicit viewport y." },
              button: { type: "string", enum: ["left", "middle", "right"], default: "left" },
              clickCount: { type: "integer", default: 1, maximum: 3 },
              steps: { type: "integer", default: 1, description: "Repeat the press/release this many times." },
            },
          }),
          responses: {
            200: ok("Clicked.", { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, box: { type: "object" } } }),
            400: err,
            404: err,
            409: err,
          },
        },
      },
      "/api/tabs/{id}/type": {
        post: {
          summary: "Type text as real key events.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              text: { type: "string" },
              delayMs: { type: "integer", default: 0, description: "Pause between characters, for slow forms." },
            },
            required: ["text"],
          }),
          responses: { 200: ok("Typed.", { type: "object", properties: { typed: { type: "integer" } } }), 400: err, 404: err },
        },
      },
      "/api/tabs/{id}/key": {
        post: {
          summary: "Press one named key.",
          description:
            "Tab matters: an Angular form keeps its NEXT button disabled until the "
            + "input loses focus, and Tab is what blurs it.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              key: { type: "string", enum: ["Enter", "Tab", "Escape", "Backspace", "ArrowDown", "ArrowUp", "Space"] },
            },
            required: ["key"],
          }),
          responses: { 200: ok("Pressed.", { type: "object" }), 400: err, 404: err },
        },
      },
      "/api/tabs/{id}/upload": {
        post: {
          summary: "Attach files to an <input type=file>.",
          description:
            "Paths must be readable INSIDE the container: only /profile is a real mount, "
            + "/tmp is a tmpfs. Stage host bytes with POST /api/files first and use the "
            + "returned path. The call reads the file sizes back and fails loudly if every "
            + "file reports 0 bytes, because that silent case is the usual upload bug.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              selector: { type: "string", description: "CSS selector for the file input." },
              files: { type: "array", items: { type: "string" }, description: "Container paths." },
            },
            required: ["selector", "files"],
          }),
          responses: {
            200: ok("Attached.", { type: "object", properties: { files: { type: "array" }, totalBytes: { type: "integer" } } }),
            400: err,
            404: err,
            502: err,
          },
        },
      },
      "/api/tabs/{id}/fetch": {
        post: {
          summary: "Fetch a URL from inside the page and return the bytes as base64.",
          description:
            "The way to retrieve a file when a download button does not work: the request "
            + "inherits the page's cookies and session, and nothing needs to land on disk. "
            + "Same-origin only, since the page's CORS rules apply.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: {
              url: { type: "string" },
              method: { type: "string", default: "GET" },
              headers: { type: "object" },
              body: { type: "string" },
              credentials: { type: "string", default: "include" },
              timeoutMs: { type: "integer", default: 60000, maximum: 300000 },
            },
            required: ["url"],
          }),
          responses: {
            200: ok("Response.", { type: "object", properties: { ok: { type: "boolean" }, status: { type: "integer" }, bytes: { type: "integer" }, base64: { type: "string" } } }),
            400: err,
            404: err,
            502: err,
          },
        },
      },
      "/api/files": {
        post: {
          summary: "Stage host bytes where the container's Chrome can open them.",
          security: sec,
          requestBody: json({
            type: "object",
            properties: {
              name: { type: "string", description: "Filename; non [A-Za-z0-9._-] characters become underscores." },
              contentBase64: { type: "string" },
            },
            required: ["name", "contentBase64"],
          }),
          responses: {
            201: ok("Staged.", { type: "object", properties: { path: { type: "string" }, bytes: { type: "integer" }, sha256: { type: "string" } } }),
            400: err,
          },
        },
      },
      "/api/tabs/{id}/text": {
        get: {
          summary: "Read visible text, title, URL and links.",
          security: sec,
          parameters: [
            tabId,
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "waitMs", in: "query", schema: { type: "integer", default: 15000 } },
          ],
          responses: { 200: ok("Page text.", { type: "object" }), 404: err },
        },
      },
      "/api/tabs/{id}/screenshot": {
        get: {
          summary: "PNG of the page. Blocked while a JS dialog is open.",
          security: sec,
          parameters: [
            tabId,
            { name: "full", in: "query", schema: { type: "boolean" } },
            { name: "width", in: "query", schema: { type: "integer", default: 1280 } },
            { name: "height", in: "query", schema: { type: "integer", default: 800 } },
          ],
          responses: {
            200: { description: "PNG bytes.", content: { "image/png": { schema: { type: "string", format: "binary" } } } },
            404: err,
          },
        },
      },
      "/api/tabs/{id}/dialog": {
        get: { summary: "Is a dialog blocking this tab?", security: sec, parameters: [tabId], responses: { 200: ok("Dialog or null.", { type: "object" }), 404: err } },
        post: {
          summary: "Answer the blocking dialog.",
          security: sec,
          parameters: [tabId],
          requestBody: json({
            type: "object",
            properties: { accept: { type: "boolean", default: true }, promptText: { type: "string" } },
          }),
          responses: { 200: ok("Answered.", { type: "object" }), 404: err, 409: err },
        },
      },
      "/api/tabs/{id}/activate": {
        post: { summary: "Bring the tab to the front.", security: sec, parameters: [tabId], responses: { 200: ok("Activated.", { type: "object" }), 404: err } },
      },
      "/api/dialogs": {
        get: {
          summary: "Every tab blocked by a dialog. Check this when a call hangs.",
          security: sec,
          responses: { 200: ok("Dialogs.", { type: "object" }) },
        },
      },
      "/api/desktop/screenshot": {
        get: {
          summary: "PNG of the whole X display, dialogs and browser UI included.",
          security: sec,
          responses: {
            200: { description: "PNG bytes.", content: { "image/png": { schema: { type: "string", format: "binary" } } } },
            503: err,
          },
        },
      },
      "/api/health": {
        get: { summary: "Browser version, tab count, uptime.", security: sec, responses: { 200: ok("Health.", { type: "object" }), 502: err } },
      },
      "/api/events": {
        get: {
          summary: "SSE stream of tab and dialog changes.",
          security: sec,
          responses: { 200: { description: "text/event-stream", content: { "text/event-stream": { schema: { type: "string" } } } } },
        },
      },
      "/api/tabs/close-all": {
        post: {
          summary: "Close tabs. Never closes the last remaining one.",
          security: sec,
          requestBody: json({ type: "object", properties: { except: { type: "array", items: { type: "string" } } } }),
          responses: { 200: ok("Closed.", { type: "object" }) },
        },
      },
      "/api/tabs/prune": {
        post: {
          summary: "Trim to n tabs.",
          security: sec,
          requestBody: json({ type: "object", properties: { keep: { type: "integer" } } }),
          responses: { 200: ok("Evicted.", { type: "object" }) },
        },
      },
      "/api/loader": {
        post: {
          summary: "Batch text extraction (Open WebUI external web loader).",
          security: sec,
          requestBody: json({
            type: "object",
            properties: {
              urls: { type: "array", items: { type: "string" }, maxItems: 50 },
              settleMs: { type: "integer", default: 8000 },
            },
            required: ["urls"],
          }),
          responses: { 200: ok("Documents that succeeded.", { type: "array" }), 400: err },
        },
      },
      "/api/stream": {
        get: {
          summary: "Websocket relay paths for CDP and VNC.",
          security: sec,
          responses: { 200: ok("Relay paths.", { type: "object" }) },
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// llms.txt. The convention is a short markdown index a model can read to learn
// what a site offers. `/llms.txt` is the index; the guide is the detail.
// ---------------------------------------------------------------------------

export function llmsTxt({ baseUrl, maxTabs }) {
  return `# cdp-manage

> A real, persistent GUI Chrome you can drive over a JSON API: open pages, read
> their text, run JavaScript, take screenshots, and watch or take over through
> VNC. Sessions and logins persist across calls.

Authentication: \`Authorization: Bearer <MGMT_TOKEN>\`, or \`?token=\` for
websockets and image tags. Every error carries a \`hint\` and \`nextSteps\`.

## Start here

- [Agent guide](${baseUrl}/api/agent): the workflow that works, the traps, and
  every endpoint. Read this before your first call.
- [Tool schemas](${baseUrl}/api/tools): function-calling schemas for these
  endpoints, ready to pass to a model.
- [OpenAPI](${baseUrl}/openapi.json): the same surface as OpenAPI 3.1.

## Do this first

\`POST ${baseUrl}/api/browse\` with \`{"url": "https://example.com"}\` opens a
tab, navigates, waits for the DOM to settle and returns the page text in one
call. It closes the tab afterwards unless you pass \`keepTab: true\`.

## The trap that costs the most time

A JavaScript \`alert\`/\`confirm\`/\`prompt\` blocks the page's renderer. Every
other call on that tab then hangs. When a call times out, call
\`GET ${baseUrl}/api/dialogs\`, then
\`POST ${baseUrl}/api/tabs/{id}/dialog\` with \`{"accept": true}\`.

\`Page.captureScreenshot\` cannot see a dialog and blocks while one is open.
Use \`GET ${baseUrl}/api/desktop/screenshot\` to see the whole display instead.

## Raw Chrome DevTools Protocol

\`ws://<host>:9300/pw?token=<MGMT_TOKEN>\` relays raw CDP to the shared browser,
so \`chromium.connectOverCDP()\` and \`puppeteer.connect()\` both work. Never
call \`browser.close()\` - it would kill the browser other clients are using.

## Notes

- At most ${maxTabs} tabs are open at once. Opening past the cap evicts the
  least recently used tab, which may be one you still need.
- A human may be watching or driving the same browser over VNC, so state can
  change between your calls. Re-read before acting.
`;
}
