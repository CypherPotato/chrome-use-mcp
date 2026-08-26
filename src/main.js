#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DaemonClient, ensureDaemon, isDaemonRunning } = require("./daemonClient");

const DATA_DIR = path.join(os.homedir(), ".chrome-mcp");
const REGISTRY_PATH = path.join(DATA_DIR, "daemon.json");

function stderr(msg) { process.stderr.write(msg + "\n"); }

const HELP = `chrome-mcp-electron — Chrome MCP daemon and stdio server

Usage:
  chrome-mcp-electron --mcp            Start MCP stdio server (ensures daemon is running)
  chrome-mcp-electron --daemon         Run daemon in foreground
  chrome-mcp-electron --stop-daemon    Stop the running daemon
  chrome-mcp-electron --status         Show daemon status
  chrome-mcp-electron --help           Show this help

Options:
  --mcp            Ensure daemon is running in background, then start MCP
                   stdio server. Stdout is reserved for MCP JSON-RPC;
                   all logs go to stderr.
  --daemon         Run the daemon in the foreground (HTTP+WebSocket).
  --stop-daemon    Send SIGTERM to the running daemon process.
  --status         Check if daemon is running and print registry info.
  --help, -h       Show this help message.
`;

function readRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf-8"));
  } catch {
    return null;
  }
}

function stopDaemon() {
  const reg = readRegistry();
  if (!reg || !reg.pid) {
    stderr("No daemon registry found.");
    process.exit(1);
  }
  try {
    process.kill(reg.pid, "SIGTERM");
    stderr(`Sent SIGTERM to daemon PID ${reg.pid}`);
  } catch (e) {
    if (e.code === "ESRCH") {
      stderr(`Daemon PID ${reg.pid} is not running. Cleaning up registry.`);
      try { fs.unlinkSync(REGISTRY_PATH); } catch {}
    } else {
      stderr(`Failed to stop daemon: ${e.message}`);
      process.exit(1);
    }
  }
}

function showStatus() {
  const reg = readRegistry();
  if (!reg) {
    stderr("No daemon registry found. Daemon is not running.");
    process.exit(1);
  }
  let alive = false;
  try { process.kill(reg.pid, 0); alive = true; } catch {}
  stderr(`Daemon ${alive ? "running" : "dead"}: PID=${reg.pid} ${reg.host}:${reg.port}`);
  if (!alive) {
    stderr("Registry is stale. Run --stop-daemon or delete " + REGISTRY_PATH);
    process.exit(1);
  }
}

async function runDaemon() {
  const { startDaemon } = require("./daemon");
  const result = await startDaemon({ port: daemonPort(), dataDir: DATA_DIR, registryPath: REGISTRY_PATH });
  stderr(`Daemon listening on ${result.host}:${result.port}`);
  const shutdown = async () => {
    stderr("Shutting down daemon...");
    await result.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function daemonPort() {
  const { daemonPort: port } = require("./protocol");
  return port;
}

async function runMcp() {
  const client = await ensureDaemon({ registryPath: REGISTRY_PATH });
  const { startMcpServer } = require("./mcpServer");
  await startMcpServer(client);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (args.includes("--stop-daemon")) {
    stopDaemon();
    return;
  }

  if (args.includes("--status")) {
    showStatus();
    return;
  }

  if (args.includes("--daemon")) {
    await runDaemon();
    return;
  }

  if (args.includes("--mcp")) {
    await runMcp();
    return;
  }

  stderr(`Unknown arguments: ${args.join(" ")}`);
  process.stdout.write(HELP);
  process.exit(1);
}

main().catch(err => {
  stderr(`Fatal: ${err.message}`);
  process.exit(1);
});
