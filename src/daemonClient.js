"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { daemonHost, daemonPort, protocolVersion, requestTimeoutMs } = require("./protocol");

const DEFAULT_DATA_DIR = path.join(os.homedir(), ".chrome-mcp");
const DEFAULT_REGISTRY_PATH = path.join(DEFAULT_DATA_DIR, "daemon.json");
const RPC_TRANSPORT_MARGIN_MS = 5000;

function log(...args) {
  process.stderr.write(`[daemon-client] ${args.join(" ")}\n`);
}

class DaemonClient {
  constructor(options = {}) {
    this.registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;
    this.registry = null;
  }

  loadRegistry() {
    const raw = fs.readFileSync(this.registryPath, "utf-8");
    this.registry = JSON.parse(raw);
    return this.registry;
  }

  async rpc(method, params = {}) {
    if (!this.registry) this.loadRegistry();
    const { host, port, token } = this.registry;
    const body = JSON.stringify({ id: 1, method, params });
    const requestedTimeout = method === "runActions" ? Number(params.timeout_ms) : 0;
    const transportTimeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.max(requestTimeoutMs, requestedTimeout + RPC_TRANSPORT_MARGIN_MS)
      : requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: host,
        port,
        path: "/rpc",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "Content-Length": Buffer.byteLength(body)
        },
        timeout: transportTimeout
      }, res => {
        let data = "";
        res.on("data", c => { data += c; });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) reject(new Error(parsed.error));
            else resolve(parsed.result);
          } catch (e) {
            reject(new Error(`Invalid response: ${data.slice(0, 200)}`));
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(new Error("RPC request timed out")); });
      req.write(body);
      req.end();
    });
  }

  async ping() {
    return this.rpc("ping");
  }

  async getContext() {
    return this.rpc("getContext");
  }

  async toggleSession(params) {
    return this.rpc("toggleSession", params);
  }

  async importSession(params) {
    return this.rpc("importSession", params);
  }

  async runActions(params) {
    return this.rpc("runActions", params);
  }
}

function isDaemonRunning(registryPath) {
  registryPath = registryPath || DEFAULT_REGISTRY_PATH;
  try {
    const data = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
    if (!data.pid || !data.port) return false;
    process.kill(data.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ensureDaemon(options = {}) {
  const registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;

  if (isDaemonRunning(registryPath)) {
    const client = new DaemonClient({ registryPath });
    const registry = client.loadRegistry();
    if (registry.protocol !== protocolVersion) {
      throw new Error(`The running Chrome MCP daemon uses protocol ${registry.protocol ?? "unknown"}; stop it and restart with protocol ${protocolVersion}.`);
    }
    try {
      const health = await client.ping();
      if (health?.ok && health.protocol === protocolVersion) {
        log("Daemon already running, reusing");
        return client;
      }
    } catch (error) {
      throw new Error(`The Chrome MCP daemon registry points to PID ${registry.pid}, but its authenticated health check failed: ${error.message}`);
    }
    throw new Error(`The Chrome MCP daemon at PID ${registry.pid} returned an incompatible health response.`);
  }

  log("Starting daemon in background...");
  const mainScript = path.join(__dirname, "main.js");
  const child = spawn(process.execPath, [mainScript, "--daemon"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env }
  });
  child.unref();

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (isDaemonRunning(registryPath)) {
      log("Daemon started");
      const client = new DaemonClient({ registryPath });
      client.loadRegistry();
      return client;
    }
    await new Promise(r => setTimeout(r, 200));
  }

  throw new Error("Daemon failed to start within 10 seconds");
}

module.exports = { DaemonClient, ensureDaemon, isDaemonRunning };
