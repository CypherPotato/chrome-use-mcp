"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { daemonHost, daemonPort, protocolVersion, requestTimeoutMs } = require("./protocol");

const HEARTBEAT_INTERVAL_MS = 15000;
const EXTENSION_REQUEST_TIMEOUT_MS = 10000;
const supportedTabUrl = /^(?:https?:|file:|about:blank$)/i;

function defaultDataDir() {
  return path.join(os.homedir(), ".chrome-mcp");
}

function defaultRegistryPath(dataDir) {
  return path.join(dataDir, "daemon.json");
}

function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

function log(...args) {
  process.stderr.write(`[daemon] ${args.join(" ")}\n`);
}

class Daemon {
  constructor(options = {}) {
    this.port = options.port ?? daemonPort;
    this.dataDir = options.dataDir ?? defaultDataDir();
    this.registryPath = options.registryPath ?? defaultRegistryPath(this.dataDir);
    this.token = randomToken();

    this.httpServer = null;
    this.wss = null;
    this.host = daemonHost;

    this.instances = new Map();
    this.sessions = new Map();
    this.sessionIdsByInstance = new Map();
    this.nextSessionId = 1;
    this.defaultInstanceId = null;
    this.defaultInstanceExplicit = false;
  }

  async start() {
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.httpServer = http.createServer((req, res) => this._handleHttp(req, res));

    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer.on("upgrade", (req, socket, head) => {
      if (req.url === "/extension") {
        this.wss.handleUpgrade(req, socket, head, ws => this._handleExtension(ws, req));
      } else {
        socket.destroy();
      }
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });

    const addr = this.httpServer.address();
    this.port = addr.port;

    this._writeRegistry();
    this._startHeartbeat();
    log(`Listening on ${this.host}:${this.port}`);
  }

  _writeRegistry() {
    const data = { host: this.host, port: this.port, token: this.token, pid: process.pid, protocol: protocolVersion };
    fs.writeFileSync(this.registryPath, JSON.stringify(data, null, 2), "utf-8");
    try { fs.chmodSync(this.registryPath, 0o600); } catch {}
  }

  _startHeartbeat() {
    this._heartbeatTimer = setInterval(() => {
      for (const [instanceId, inst] of this.instances) {
        if (inst.ws.readyState === 1) {
          try { inst.ws.ping(); } catch {}
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  async close() {
    clearInterval(this._heartbeatTimer);
    for (const [, inst] of this.instances) {
      this._rejectPendingRequests(inst, "Daemon shutting down");
      try { inst.ws.close(); } catch {}
    }
    if (this.wss) this.wss.close();
    if (this.httpServer) {
      await new Promise(resolve => this.httpServer.close(resolve));
    }
    try { fs.unlinkSync(this.registryPath); } catch {}
  }

  _handleHttp(req, res) {
    if (req.method === "GET" && req.url === "/health") {
      this._json(res, 200, { ok: true, pid: process.pid, instances: this.instances.size, sessions: this.sessions.size });
      return;
    }

    if (req.method === "POST" && req.url === "/rpc") {
      const auth = req.headers.authorization || "";
      if (auth !== `Bearer ${this.token}`) {
        this._json(res, 401, { error: "Unauthorized" });
        return;
      }
      this._readBody(req, (err, body) => {
        if (err) { this._json(res, 400, { error: "Invalid JSON" }); return; }
        this._handleRpc(body, res);
      });
      return;
    }

    this._json(res, 404, { error: "Not found" });
  }

  _readBody(req, cb) {
    let data = "";
    req.on("data", c => { data += c; });
    req.on("end", () => {
      try { cb(null, JSON.parse(data)); } catch (e) { cb(e); }
    });
    req.on("error", cb);
  }

  _json(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  }

  async _handleRpc(body, res) {
    const { id, method, params } = body || {};
    try {
      let result;
      switch (method) {
        case "ping": result = { ok: true, protocol: protocolVersion }; break;
        case "getContext": result = await this._rpcGetContext(params); break;
        case "toggleSession": result = await this._rpcToggleSession(params); break;
        case "importSession": result = await this._rpcImportSession(params); break;
        case "runActions": result = await this._rpcRunActions(params); break;
        default: throw new Error(`Unknown method: ${method}`);
      }
      this._json(res, 200, { id, result });
    } catch (e) {
      this._json(res, 200, { id, error: e.message });
    }
  }

  _handleExtension(ws, req) {
    const origin = req.headers.origin || "";
    if (!origin.startsWith("chrome-extension://")) {
      log(`Rejected WS from origin: ${origin}`);
      ws.close(4001, "Invalid origin");
      return;
    }

    let instanceId = null;

    ws.on("message", raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === "hello" && msg.protocol === protocolVersion) {
        instanceId = msg.instanceId;
        this._registerInstance(ws, msg);
        return;
      }

      if (!instanceId) { ws.close(4002, "No hello"); return; }

      if (msg.type === "response") {
        this._handleExtensionResponse(instanceId, msg);
        return;
      }

      if (msg.type === "event") {
        this._handleExtensionEvent(instanceId, msg);
      }
    });

    ws.on("close", () => {
      if (instanceId) this._unregisterInstance(instanceId, ws);
    });

    ws.on("error", () => {});
  }

  _registerInstance(ws, hello) {
    const { instanceId, instanceName, tabs } = hello;
    const metadata = hello.metadata || hello.browser || {};
    const previous = this.instances.get(instanceId);
    const reconnecting = Boolean(previous);
    log(`Instance connected: ${instanceId} (${instanceName || "unnamed"})`);

    if (previous && previous.ws !== ws) {
      this._rejectPendingRequests(previous, "Extension disconnected");
      try { previous.ws.close(); } catch {}
    }

    const inst = previous?.ws === ws ? previous : {
      ws,
      instanceId,
      tabs: new Map(),
      pendingRequests: new Map(),
      requestCounter: 0
    };
    inst.instanceName = instanceName || instanceId;
    inst.metadata = metadata || {};
    inst.tabs.clear();
    this.instances.set(instanceId, inst);

    const supportedTabs = Array.isArray(tabs) ? tabs.filter(tab => supportedTabUrl.test(tab.url || "")) : [];
    const incomingIds = new Set(supportedTabs.map(tab => tab.tabId));
    for (const tab of supportedTabs) this._registerTab(instanceId, tab);
    for (const tabId of this.sessionIdsByInstance.get(instanceId)?.keys() || []) {
      if (!incomingIds.has(tabId)) this._removeTab(instanceId, tabId);
    }

    if (!reconnecting) {
      if (this.instances.size === 1) {
        this.defaultInstanceId = instanceId;
        this.defaultInstanceExplicit = false;
      } else if (!this.defaultInstanceExplicit) {
        this.defaultInstanceId = null;
      }
    }

    this._sendToInstance(instanceId, { type: "ack", protocol: protocolVersion });
  }

  _registerTab(instanceId, tab) {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const tabId = tab.tabId;
    if (!supportedTabUrl.test(tab.url || "")) {
      this._removeTab(instanceId, tabId);
      return;
    }
    inst.tabs.set(tabId, tab);

    let sessionIds = this.sessionIdsByInstance.get(instanceId);
    if (!sessionIds) {
      sessionIds = new Map();
      this.sessionIdsByInstance.set(instanceId, sessionIds);
    }
    let sid = sessionIds.get(tabId);
    if (sid == null) {
      sid = this.nextSessionId++;
      sessionIds.set(tabId, sid);
    }
    this.sessions.set(sid, { instanceId, tabId });
    return sid;
  }

  _unregisterInstance(instanceId, ws) {
    const inst = this.instances.get(instanceId);
    if (inst?.ws !== ws) return;
    log(`Instance disconnected: ${instanceId}`);
    this.instances.delete(instanceId);
    for (const [sid, entry] of [...this.sessions]) {
      if (entry.instanceId === instanceId) this.sessions.delete(sid);
    }
    if (this.defaultInstanceId === instanceId) {
      this.defaultInstanceId = this.instances.size === 1 ? this.instances.keys().next().value : null;
      this.defaultInstanceExplicit = false;
    }
    this._rejectPendingRequests(inst, "Extension disconnected");
  }

  _rejectPendingRequests(inst, message) {
    for (const [, pending] of inst.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    inst.pendingRequests.clear();
  }

  _handleExtensionResponse(instanceId, msg) {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const pending = inst.pendingRequests.get(msg.id);
    if (!pending) return;
    inst.pendingRequests.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error.message || "Extension error"));
    } else {
      pending.resolve(msg.result);
    }
  }

  _handleExtensionEvent(instanceId, msg) {
    if (msg.event === "selectDefault" || msg.event === "defaultInstance") {
      this.defaultInstanceId = instanceId;
      this.defaultInstanceExplicit = true;
      log(`Default instance set to: ${instanceId}`);
    }
    if (msg.event === "tabsChanged" && Array.isArray(msg.params?.tabs)) {
      const supportedTabs = msg.params.tabs.filter(tab => supportedTabUrl.test(tab.url || ""));
      const incomingIds = new Set(supportedTabs.map(tab => tab.tabId));
      for (const tab of supportedTabs) this._registerTab(instanceId, tab);
      const inst = this.instances.get(instanceId);
      for (const tabId of [...(inst?.tabs.keys() || [])]) {
        if (!incomingIds.has(tabId)) this._removeTab(instanceId, tabId);
      }
    }
    if (msg.event === "tabCreated" && msg.params) this._registerTab(instanceId, msg.params);
    if (msg.event === "tabRemoved" && msg.params) this._removeTab(instanceId, msg.params.tabId);
    if ((msg.event === "tabUpdated" || msg.event === "sessionState") && msg.params) {
      if (msg.params.url && !supportedTabUrl.test(msg.params.url)) {
        this._removeTab(instanceId, msg.params.tabId);
        return;
      }
      const inst = this.instances.get(instanceId);
      const tab = inst?.tabs.get(msg.params.tabId);
      if (tab) Object.assign(tab, msg.params);
    }
  }

  _removeTab(instanceId, tabId) {
    this.instances.get(instanceId)?.tabs.delete(tabId);
    const sessionIds = this.sessionIdsByInstance.get(instanceId);
    const sid = sessionIds?.get(tabId);
    if (sid != null) this.sessions.delete(sid);
    sessionIds?.delete(tabId);
    if (sessionIds?.size === 0) this.sessionIdsByInstance.delete(instanceId);
  }

  _sendToInstance(instanceId, msg) {
    const inst = this.instances.get(instanceId);
    if (!inst || inst.ws.readyState !== 1) return false;
    inst.ws.send(JSON.stringify(msg));
    return true;
  }

  _requestFromInstance(instanceId, method, params, timeout = EXTENSION_REQUEST_TIMEOUT_MS) {
    const inst = this.instances.get(instanceId);
    if (!inst) return Promise.reject(new Error("Instance not connected"));
    const rid = ++inst.requestCounter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        inst.pendingRequests.delete(rid);
        reject(new Error(`Extension request timed out: ${method}`));
      }, timeout);
      inst.pendingRequests.set(rid, { resolve, reject, timer });
      this._sendToInstance(instanceId, { type: "request", id: rid, method, params });
    });
  }

  _resolveInstanceId(sessionId) {
    if (sessionId != null) {
      const entry = this.sessions.get(sessionId);
      if (!entry) throw new Error(`Session ${sessionId} not found`);
      return entry.instanceId;
    }
    if (this.instances.size === 0) throw new Error("No Chrome extension connected");
    if (this.defaultInstanceId && this.instances.has(this.defaultInstanceId)) {
      return this.defaultInstanceId;
    }
    if (this.instances.size === 1) {
      return this.instances.keys().next().value;
    }
    throw new Error("Multiple Chrome instances are connected. Select a default Chrome instance in the extension popup.");
  }

  _findSessionForTab(instanceId, tabId) {
    for (const [sid, entry] of this.sessions) {
      if (entry.instanceId === instanceId && entry.tabId === tabId) return sid;
    }
    return null;
  }

  _resolveSession(sessionId) {
    if (sessionId != null) {
      const entry = this.sessions.get(Number(sessionId));
      if (!entry) throw new Error(`Session ${sessionId} not found`);
      return entry;
    }
    if (this.sessions.size === 0) throw new Error("No active browser session. Call browser_toggle_session first.");
    if (this.sessions.size === 1) return this.sessions.values().next().value;
    throw new Error("Multiple browser sessions are active. Provide session_id.");
  }

  async _rpcGetContext() {
    const sessions = [];
    for (const [sid, entry] of this.sessions) {
      const inst = this.instances.get(entry.instanceId);
      if (!inst) continue;
      const tab = inst.tabs.get(entry.tabId);
      sessions.push({
        session_id: sid,
        instance_id: entry.instanceId,
        instance_name: inst.instanceName,
        tab_id: entry.tabId,
        title: tab?.title || null,
        url: stripQuery(tab?.url),
        state: tab?.state || "idle"
      });
    }
    return {
      default_instance_id: this.defaultInstanceId,
      instances: [...this.instances.values()].map(i => ({
        instance_id: i.instanceId,
        instance_name: i.instanceName,
        metadata: i.metadata
      })),
      sessions
    };
  }

  async _rpcToggleSession(params) {
    const { action, session_id, start_url } = params || {};

    if (action === "start" || !action) {
      const instanceId = this._resolveInstanceId();
      const result = await this._requestFromInstance(instanceId, "createTab", { url: start_url || "about:blank" });
      const sid = this._registerTab(instanceId, result);
      return { action: "started", process_id: process.pid, session_id: sid, instance_id: instanceId, ...result };
    }

    if (action === "stop") {
      if (session_id == null) throw new Error("session_id required for stop");
      const entry = this.sessions.get(session_id);
      if (!entry) throw new Error(`Session ${session_id} not found`);
      await this._requestFromInstance(entry.instanceId, "closeTab", { tabId: entry.tabId });
      this.sessions.delete(session_id);
      const inst = this.instances.get(entry.instanceId);
      if (inst) inst.tabs.delete(entry.tabId);
      return { action: "stopped", process_id: process.pid, session_id };
    }

    throw new Error(`Unknown action: ${action}`);
  }

  async _rpcImportSession(params) {
    const { session_id, session: sessionPayload } = params || {};
    if (!sessionPayload) throw new Error("session payload required");
    const instanceId = this._resolveInstanceId(session_id);
    const result = await this._requestFromInstance(instanceId, "importSession", { session: sessionPayload });
    const sid = this._registerTab(instanceId, result);
    return { action: "imported", process_id: process.pid, session_id: sid, instance_id: instanceId, ...result };
  }

  async _rpcRunActions(params) {
    const { session_id, code, timeout_ms } = params || {};
    if (typeof code !== "string") throw new Error("code is required");
    const entry = this._resolveSession(session_id);
    return this._requestFromInstance(entry.instanceId, "runActions", {
      tabId: entry.tabId,
      code,
      timeoutMs: timeout_ms
    }, timeout_ms || requestTimeoutMs);
  }
}

function stripQuery(value) {
  if (!value) return value || "about:blank";
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return String(value).split(/[?#]/, 1)[0];
  }
}

async function startDaemon(options = {}) {
  const daemon = new Daemon(options);
  await daemon.start();
  return {
    host: daemon.host,
    port: daemon.port,
    token: daemon.token,
    url: `http://${daemon.host}:${daemon.port}`,
    healthUrl: `http://${daemon.host}:${daemon.port}/health`,
    wsUrl: `ws://${daemon.host}:${daemon.port}/extension`,
    registryPath: daemon.registryPath,
    close: () => daemon.close()
  };
}

module.exports = { startDaemon, Daemon };
