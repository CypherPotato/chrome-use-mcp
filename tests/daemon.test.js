const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const WebSocket = require("ws");
const { startDaemon } = require("../src/daemon");
const { DaemonClient } = require("../src/daemonClient");
const { tools } = require("../src/mcpServer");

let daemon;
let client;
let dataDir;
let first;
let second;

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-mcp-daemon-test-"));
  daemon = await startDaemon({ dataDir, port: 0 });
  client = new DaemonClient({ registryPath: daemon.registryPath });
  first = await createMockExtension("instance-a", "Work", [
    { tabId: 11, title: "A", url: "https://a.example/path?secret=1", state: "idle" },
    { tabId: 13, title: "Extension page", url: "chrome-extension://other-extension/page.html", state: "idle" }
  ]);
  second = await createMockExtension("instance-b", "Personal", [
    { tabId: 21, title: "B", url: "https://b.example/", state: "idle" }
  ]);
});

after(async () => {
  first?.close();
  second?.close();
  await daemon?.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

test("exposes the Browser MCP-compatible public tool schemas", () => {
  assert.deepEqual(tools.map(tool => tool.name), [
    "browser_toggle_session",
    "browser_import_session",
    "browser_run_actions",
    "browser_get_context"
  ]);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ["action", "session_id", "start_url"]);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ["session"]);
  assert.deepEqual(Object.keys(tools[2].inputSchema.properties), ["session_id", "code", "timeout_ms"]);
  assert.deepEqual(Object.keys(tools[3].inputSchema.properties), []);
  assert.deepEqual(tools[0].inputSchema.properties.action.enum, ["start", "stop"]);
  assert.deepEqual(tools[1].inputSchema.required, ["session"]);
  assert.deepEqual(tools[2].inputSchema.required, ["code"]);
});

test("registers tabs from multiple Chrome instances as global sessions", async () => {
  const context = await waitFor(async () => {
    const value = await client.rpc("getContext", {});
    return value.instances?.length === 2 && value.sessions?.length === 2 ? value : null;
  });

  assert.deepEqual(context.instances.map(item => item.instance_id).sort(), ["instance-a", "instance-b"]);
  assert.deepEqual(context.sessions.map(item => item.session_id).sort((a, b) => a - b), [1, 2]);
  assert.equal(context.sessions.find(item => item.title === "A").url, "https://a.example/path");
  assert.equal(context.sessions.some(item => item.url.startsWith("chrome-extension://")), false);
});

test("requires a default instance when multiple Chrome instances are connected", async () => {
  await assert.rejects(
    client.rpc("toggleSession", { action: "start", start_url: "https://new.example" }),
    /default Chrome instance|multiple Chrome instances/i
  );

  first.sendEvent("defaultInstance", { instanceId: "instance-a" });
  await waitFor(async () => (await client.rpc("getContext", {})).default_instance_id === "instance-a");
  const started = await client.rpc("toggleSession", { action: "start", start_url: "https://new.example" });
  assert.equal(started.action, "started");
  assert.equal(typeof started.process_id, "number");
  assert.equal(typeof started.session_id, "number");
  assert.equal(started.instance_id, "instance-a");
  assert.equal(first.requests.at(-1).method, "createTab");
});

test("routes actions and stop to the extension that owns the tab", async () => {
  const context = await client.rpc("getContext", {});
  const session = context.sessions.find(item => item.title === "B");
  const result = await client.rpc("runActions", {
    session_id: session.session_id,
    code: "return browser.snapshot();",
    timeout_ms: 8000
  });
  assert.equal(JSON.parse(result.text).instanceId, "instance-b");
  assert.equal(second.requests.at(-1).method, "runActions");

  const stopped = await client.rpc("toggleSession", { action: "stop", session_id: session.session_id });
  assert.equal(stopped.action, "stopped");
  assert.equal(typeof stopped.process_id, "number");
  assert.equal(stopped.session_id, session.session_id);
  assert.equal(second.requests.at(-1).method, "closeTab");
});

test("removes a session when its tab navigates to a restricted URL", async () => {
  first.sendEvent("tabUpdated", {
    tabId: 11,
    title: "Extension page",
    url: "chrome-extension://other-extension/page.html",
    state: "idle"
  });

  const context = await waitFor(async () => {
    const value = await client.rpc("getContext", {});
    return value.sessions.some(item => item.tab_id === 11) ? null : value;
  });
  assert.equal(context.sessions.some(item => item.url.startsWith("chrome-extension://")), false);
});

test("rejects unauthenticated RPC requests", async () => {
  const response = await fetch(`${daemon.url}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, method: "ping", params: {} })
  });
  assert.equal(response.status, 401);
});

test("reconciles sessions when an extension reconnects", async () => {
  first.close();
  await waitFor(async () => (await client.rpc("getContext", {})).instances.length === 1);
  first = await createMockExtension("instance-a", "Work", [
    { tabId: 11, title: "A reconnected", url: "https://a.example/next", state: "idle" }
  ]);
  const context = await waitFor(async () => {
    const value = await client.rpc("getContext", {});
    return value.instances.length === 2 ? value : null;
  });
  const sessions = context.sessions.filter(item => item.instance_id === "instance-a");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, "A reconnected");
});

test("preserves session IDs across re-hello and reconnect", async () => {
  const tabs = [{ tabId: 31, title: "Stable", url: "https://stable.example/", state: "idle" }];
  let extension = await createMockExtension("instance-stable", "Stable", tabs);
  const initial = await waitFor(async () => (await client.getContext()).sessions.find(item => item.instance_id === "instance-stable"));

  extension.sendHello("Stable renamed", [{ ...tabs[0], title: "Renamed" }]);
  const renamed = await waitFor(async () => {
    const session = (await client.getContext()).sessions.find(item => item.instance_id === "instance-stable");
    return session?.title === "Renamed" ? session : null;
  });
  assert.equal(renamed.session_id, initial.session_id);

  extension.close();
  await waitFor(async () => !(await client.getContext()).instances.some(item => item.instance_id === "instance-stable"));
  extension = await createMockExtension("instance-stable", "Stable reconnected", [{ ...tabs[0], title: "Reconnected" }]);
  const reconnected = await waitFor(async () => (await client.getContext()).sessions.find(item => item.instance_id === "instance-stable"));
  assert.equal(reconnected.session_id, initial.session_id);
  extension.close();
});

test("rejects in-flight extension requests immediately on disconnect", async () => {
  const extension = await createMockExtension("instance-disconnect", "Disconnect", [
    { tabId: 41, title: "Disconnect", url: "https://disconnect.example/", state: "idle" }
  ], { ignoreMethods: ["runActions"] });
  const session = await waitFor(async () => (await client.getContext()).sessions.find(item => item.instance_id === "instance-disconnect"));
  const startedAt = Date.now();
  const pending = client.runActions({ session_id: session.session_id, code: "return 1;", timeout_ms: 15000 });
  await waitFor(() => extension.requests.some(request => request.method === "runActions"));
  extension.close();

  await assert.rejects(pending, /Extension disconnected/);
  assert.ok(Date.now() - startedAt < 2000, "disconnect rejection should not wait for the action timeout");
});

test("extends the HTTP transport timeout for long browser actions", async () => {
  const originalRequest = http.request;
  const capturedTimeouts = [];
  http.request = (options, onResponse) => {
    capturedTimeouts.push(options.timeout);
    const request = new EventEmitter();
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter();
      onResponse(response);
      queueMicrotask(() => {
        response.emit("data", Buffer.from('{"id":1,"result":{"ok":true}}'));
        response.emit("end");
      });
    };
    return request;
  };

  try {
    const transportClient = new DaemonClient();
    transportClient.registry = { host: "127.0.0.1", port: 1, token: "test" };
    await transportClient.runActions({ code: "return 1;", timeout_ms: 45000 });
    await transportClient.ping();
  } finally {
    http.request = originalRequest;
  }

  assert.deepEqual(capturedTimeouts, [50000, 30000]);
});

async function createMockExtension(instanceId, instanceName, tabs, options = {}) {
  const requests = [];
  const origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  const wsUrl = daemon.wsUrl || `${daemon.url.replace(/^http/, "ws")}/extension`;
  const socket = new WebSocket(wsUrl, { origin });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  const api = {
    close: () => socket.close(),
    requests,
    sendEvent: (event, params) => socket.send(JSON.stringify({ type: "event", event, params })),
    sendHello: (name, nextTabs) => socket.send(JSON.stringify({
      type: "hello",
      protocol: 1,
      instanceId,
      instanceName: name,
      browser: { name: "Chrome", version: "test" },
      tabs: nextTabs
    }))
  };
  socket.on("message", raw => {
    const message = JSON.parse(raw.toString());
    if (message.type === "ping") {
      socket.send(JSON.stringify({ type: "pong", timestamp: message.timestamp }));
      return;
    }
    if (message.type !== "request") {
      return;
    }

    requests.push(message);
    if (options.ignoreMethods?.includes(message.method)) return;
    let result;
    if (message.method === "createTab") {
      const tabId = instanceId === "instance-a" ? 12 : 22;
      result = { tabId, title: "New", url: message.params.url, state: "idle" };
      tabs.push(result);
      queueMicrotask(() => api.sendEvent("tabsChanged", { tabs }));
    } else if (message.method === "closeTab") {
      tabs = tabs.filter(tab => tab.tabId !== message.params.tabId);
      result = { ok: true, tabId: message.params.tabId };
      queueMicrotask(() => api.sendEvent("tabsChanged", { tabs }));
    } else if (message.method === "runActions") {
      result = { text: JSON.stringify({ instanceId, tabId: message.params.tabId }), images: [] };
    } else if (message.method === "importSession") {
      result = { tabId: 99, title: "Imported", url: message.params.session.url, state: "idle" };
    } else if (message.method === "listTabs") {
      result = tabs;
    } else {
      result = { ok: true };
    }
    socket.send(JSON.stringify({ type: "response", id: message.id, result }));
  });

  socket.send(JSON.stringify({
    type: "hello",
    protocol: 1,
    instanceId,
    instanceName,
    browser: { name: "Chrome", version: "test" },
    tabs
  }));
  return api;
}

async function waitFor(operation, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw lastError || new Error(`Condition was not met within ${timeoutMs}ms.`);
}
