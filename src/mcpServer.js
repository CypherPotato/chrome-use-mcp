"use strict";

const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const tools = [
  {
    name: "browser_toggle_session",
    description: [
      "Starts or stops a real Chrome browser session.",
      "Use action=start with start_url to open a page. Use about:blank for an empty page.",
      "Returns session_id and title. Use that session_id in browser_run_actions when more than one session exists.",
      "Use action=stop with session_id to close a session. Omitting action toggles only when the local target is unambiguous."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "stop"],
          description: "Use start to create a browser window or stop to close one."
        },
        session_id: {
          type: "number",
          description: "Session ID returned by browser_toggle_session. Required for stop when multiple sessions are active."
        },
        start_url: {
          type: "string",
          description: "Initial URL for action=start, for example https://example.com or about:blank."
        }
      }
    }
  },
  {
    name: "browser_import_session",
    description: "Opens a new Chrome tab and imports a browser-extension session payload into it, including the URL, cookies, localStorage, and sessionStorage.",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "object",
          description: "Session payload exported by the Session Copy browser extension."
        }
      },
      required: ["session"]
    }
  },
  {
    name: "browser_run_actions",
    description: [
      "Runs async JavaScript in the live page. The code is an async function body and receives a browser helper object. The tool waits 500ms after actions and returns a postActionSnapshot of the resulting page state, except when directly returning browser.snapshot().",
      "",
      "Recommended flow:",
      "- Inspect first with: return browser.snapshot();",
      "- Use return when you need a specific result; the MCP response also includes postActionSnapshot after actions that are not direct snapshot calls.",
      "- Use viewport CSS pixels from snapshot/getBoundingClientRect for coordinates.",
      "- Prefer locating elements in code, then click their center.",
      "- If an action may wait, set timeout_ms.",
      "",
      "Available browser helpers:",
      "- browser.navigate(url): schedules navigation after the script returns; call page actions in a follow-up tool call.",
      "- browser.leftClick(x, y, duration?)",
      "- browser.rightClick(x, y, duration?)",
      "- browser.hover(x, y)",
      "- browser.drag(fromX, fromY, toX, toY, duration?, isLeftClick=true)",
      "- browser.scroll(x, y, delta)",
      "- browser.type(text): requires focus first; click an input or contenteditable before typing.",
      "- browser.sleep(ms)",
      "- browser.snapshot(): visible text, console warning/error indicators, element hints, and viewport coordinates.",
      "- browser.screenshot(): returns an MCP image.",
      "- browser.consoleLogs(): recent console logs, errors, and warnings.",
      "- browser.networkLogs({ filterMethod?, filterPath? }): compact recent request list with IDs, method, path, status, type, duration, size, cache/failure hints, and optional filtering.",
      "- browser.inspectNetworkRequest(id): detailed request/response headers, timing, redirect, post body, and truncated response body for an ID from networkLogs().",
      "- browser.setEmulation(mode): sets responsive emulation to none, tablet, or mobile.",
      "- browser.setViewport(width, height): resizes the emulated viewport in CSS pixels, enabling mobile emulation first when needed.",
      "- browser.setColorScheme(scheme): emulates prefers-color-scheme with default, dark, or light.",
      "- browser.setDialog(value): accepts alert/confirm with true, or prompt with text.",
      "- browser.dismissDialog(): dismisses a pending alert/confirm/prompt.",
      "",
      "Dialogs: if a page opens alert/confirm/prompt, the tool returns pendingDialog and session state becomes user_input. Resolve it with browser.setDialog(...) or browser.dismissDialog().",
      "Returned values should be JSON-serializable values or strings."
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "number",
          description: "Session ID returned by browser_toggle_session. Optional only when exactly one browser session is active."
        },
        code: {
          type: "string",
          description: [
            "Async JavaScript function body executed in the page with a browser helper variable. The MCP response includes result plus a postActionSnapshot captured after 500ms, except for direct browser.snapshot() calls.",
            "Examples:",
            "return browser.snapshot();",
            "const el = document.querySelector('button'); const r = el.getBoundingClientRect(); return await browser.leftClick(r.left + r.width / 2, r.top + r.height / 2);",
            "const input = document.querySelector('input[name=email]'); const r = input.getBoundingClientRect(); await browser.leftClick(r.left + 10, r.top + r.height / 2); await browser.type('user@example.com'); return input.value;",
            "return browser.navigate('https://example.com');",
            "return await browser.drag(10, 10, 200, 200, 500, false);",
            "return await browser.screenshot();",
            "return browser.consoleLogs();",
            "return await browser.networkLogs({ filterMethod: 'POST', filterPath: '/api/' });",
            "return await browser.inspectNetworkRequest('net-1');",
            "return await browser.setViewport(390, 844);",
            "return await browser.setColorScheme('dark');",
            "return await browser.setDialog(true);"
          ].join("\n")
        },
        timeout_ms: {
          type: "number",
          description: "Maximum time to wait for this action script. Defaults to 8000 ms. Use larger values for slow navigation or intentional waits."
        }
      },
      required: ["code"]
    }
  },
  {
    name: "browser_get_context",
    description: [
      "Lists active Chrome MCP sessions with session_id, title, sanitized URL, and state.",
      "States: idle means ready for actions; waiting means loading or running an action; user_input means a JavaScript dialog is pending and must be resolved with browser_run_actions using browser.setDialog(...) or browser.dismissDialog().",
      "Use this before acting when you are unsure which session exists."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function contentResult(result) {
  const content = [{ type: "text", text: result.text }];

  for (const image of result.images || []) {
    const data = typeof image.data === "string" ? image.data.trim() : "";
    const mimeType = typeof image.mimeType === "string" ? image.mimeType : "";
    if (!data) {
      throw new Error("Screenshot capture failed: empty image data was produced.");
    }
    if (!mimeType.startsWith("image/")) {
      throw new Error(`Screenshot capture failed: invalid image MIME type "${mimeType || "empty"}".`);
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0 || (mimeType === "image/png" && (
      bytes.length < pngSignature.length || bytes.subarray(0, pngSignature.length).compare(pngSignature) !== 0
    ))) {
      throw new Error(`Screenshot capture failed: invalid ${mimeType} data (${bytes.length} bytes).`);
    }
    content.push({ type: "image", data, mimeType });
  }

  return { content };
}

async function callTool(client, name, args) {
  if (name === "browser_get_context") {
    return textResult(JSON.stringify(await client.getContext(), null, 2));
  }

  if (name === "browser_toggle_session") {
    return textResult(JSON.stringify(await client.toggleSession(args), null, 2));
  }

  if (name === "browser_import_session") {
    return textResult(JSON.stringify(await client.importSession({ session: args.session }), null, 2));
  }

  if (name === "browser_run_actions") {
    if (typeof args.code !== "string") {
      throw new Error("Argument code is required.");
    }
    return contentResult(await client.runActions(args));
  }

  throw new Error(`Unknown tool: ${name}`);
}

function createMcpServer(client) {
  const server = new Server(
    { name: "chrome-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      return await callTool(client, request.params.name, request.params.arguments || {});
    } catch (error) {
      return {
        content: [{ type: "text", text: error.message || String(error) }],
        isError: true
      };
    }
  });

  return server;
}

async function startMcpServer(client) {
  const server = createMcpServer(client);
  await server.connect(new StdioServerTransport());
}

module.exports = { startMcpServer, createMcpServer, tools };
