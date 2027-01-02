#!/usr/bin/env node
"use strict";

/**
 * Parent-process fixture for process-tree proofs. Spawns a real MCP stdio
 * transport or LSP connection from the built CJS output and never closes it.
 * It reports `ready` over IPC once the fake server and its grandchild have
 * written their pid files, then waits for `{ action: "exit" }` or an external
 * signal.
 */

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
const mode = process.env.PARENT_MODE;
const serverScript = process.env.PARENT_SERVER_SCRIPT;
const pidFile = process.env.PARENT_SERVER_PID_FILE;
const grandchildPidFile = process.env.PARENT_GRANDCHILD_PID_FILE;
const cwd = process.env.PARENT_CWD || process.cwd();

function waitForFiles() {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (fs.existsSync(pidFile) && fs.existsSync(grandchildPidFile)) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });
}

async function main() {
  if (mode === "mcp") {
    const { StdioTransport } = require(path.join(
      root,
      "lib/cjs/mcp/transport.cjs"
    ));
    const transport = new StdioTransport({
      command: process.execPath,
      args: [serverScript],
      cwd,
      closeTimeoutMs: Number(process.env.PARENT_CLOSE_TIMEOUT_MS || 300),
    });
    await transport.start();
  } else if (mode === "lsp") {
    const { LspConnection } = require(path.join(
      root,
      "lib/cjs/lsp/connection.cjs"
    ));
    new LspConnection(
      {
        command: process.execPath,
        args: [serverScript],
        cwd,
        killGraceMs: Number(process.env.PARENT_KILL_GRACE_MS || 200),
      },
      async () => null
    );
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
  await waitForFiles();
  setInterval(() => {}, 60000);
  if (typeof process.send === "function") process.send({ type: "ready" });
}

process.on("message", (message) => {
  if (message && message.action === "exit") process.exit(0);
});

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
