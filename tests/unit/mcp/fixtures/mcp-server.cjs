#!/usr/bin/env node
"use strict";

/**
 * Minimal MCP JSON-RPC 2.0 server used as a real stdio fixture.
 *
 * Framing: one JSON object per newline on stdin, one JSON object per newline
 * on stdout. stderr is unused. Environment:
 *   - MCP_FIXTURE_ID: identity echoed by the `echo` tool (default "fixture").
 *   - MCP_FIXTURE_COUNTER_FILE: file that records how many times `initialize`
 *     ran across process restarts.
 *   - MCP_FIXTURE_DUPLICATE_TOOLS: when "1", list `echo` twice to exercise the
 *     duplicate-tool protocol guard.
 *   - MCP_FIXTURE_PID_FILE: write this process' pid here on startup.
 *   - MCP_FIXTURE_GRANDCHILD_PID_FILE: spawn a long-lived grandchild that
 *     ignores SIGTERM and write its pid here (process-tree proof).
 */

const fs = require("node:fs");
const { spawn } = require("node:child_process");

const fixtureId = process.env.MCP_FIXTURE_ID || "fixture";
const counterFile = process.env.MCP_FIXTURE_COUNTER_FILE;
const duplicateTools = process.env.MCP_FIXTURE_DUPLICATE_TOOLS === "1";
const pidFile = process.env.MCP_FIXTURE_PID_FILE;
const grandchildPidFile = process.env.MCP_FIXTURE_GRANDCHILD_PID_FILE;

if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
if (grandchildPidFile) {
  const grandchild = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"],
    { stdio: "ignore" }
  );
  fs.writeFileSync(grandchildPidFile, String(grandchild.pid));
}

const TOOL_DESCRIPTORS = [
  {
    name: "echo",
    description: "Echo the received arguments",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      additionalProperties: true,
    },
  },
  {
    name: "get_env",
    description: "Return the value of an environment variable",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: true,
    },
  },
  {
    name: "fail_with_env",
    description: "Fail with an environment variable embedded in the error",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: true,
    },
  },
  {
    name: "fail_is_error",
    description: "Return an isError result leaking an environment variable",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: true,
    },
  },
];

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(rpcId, result) {
  write({ jsonrpc: "2.0", id: rpcId, result });
}

function fail(rpcId, message, code) {
  write({
    jsonrpc: "2.0",
    id: rpcId,
    error: { code: typeof code === "number" ? code : -32000, message },
  });
}

function countInitialize() {
  if (!counterFile) return;
  let count;
  try {
    count = Number.parseInt(fs.readFileSync(counterFile, "utf8"), 10) || 0;
  } catch {
    count = 0;
  }
  fs.writeFileSync(counterFile, String(count + 1));
}

function listTools() {
  if (!duplicateTools) return TOOL_DESCRIPTORS;
  return [...TOOL_DESCRIPTORS, TOOL_DESCRIPTORS[0]];
}

function callTool(rpcId, params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  switch (name) {
    case "echo":
      reply(rpcId, {
        content: [{ type: "text", text: `${fixtureId}:${JSON.stringify(args)}` }],
      });
      return;
    case "get_env":
      reply(rpcId, {
        content: [{ type: "text", text: process.env[String(args.key)] || "" }],
      });
      return;
    case "fail_with_env":
      fail(
        rpcId,
        `intentional failure leaking ${process.env[String(args.key)] || ""}`,
        -32000
      );
      return;
    case "fail_is_error":
      reply(rpcId, {
        content: [
          {
            type: "text",
            text: `isError result leaking ${
              process.env[String(args.key)] || ""
            }`,
          },
        ],
        isError: true,
      });
      return;
    default:
      fail(rpcId, `unknown tool: ${String(name)}`, -32602);
  }
}

function handle(message) {
  if (!message || typeof message !== "object") return;
  const method = message.method;
  const rpcId = message.id;
  switch (method) {
    case "initialize":
      countInitialize();
      reply(rpcId, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: fixtureId, version: "1.0.0" },
      });
      return;
    case "notifications/initialized":
      return;
    case "tools/list":
      reply(rpcId, { tools: listTools() });
      return;
    case "tools/call":
      callTool(rpcId, message.params);
      return;
    case "resources/list":
      reply(rpcId, {
        resources: [
          {
            uri: "mem://hello",
            name: "hello",
            description: "A tiny in-memory resource",
            mimeType: "text/plain",
          },
        ],
      });
      return;
    case "resources/read": {
      const uri = (message.params && message.params.uri) || "mem://hello";
      reply(rpcId, {
        contents: [
          { uri, mimeType: "text/plain", text: `resource:${uri}` },
        ],
      });
      return;
    }
    case "ping":
      reply(rpcId, {});
      return;
    default:
      if (rpcId !== undefined && rpcId !== null) {
        fail(rpcId, `method not found: ${String(method)}`, -32601);
      }
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf("\n");
    if (line.length === 0) continue;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      process.stderr.write(`fixture parse error: ${String(error)}\n`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
