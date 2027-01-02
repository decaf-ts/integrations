#!/usr/bin/env node
"use strict";

/**
 * Minimal LSP stdio fixture that speaks the real base protocol: every message on
 * stdin/stdout is framed with a `Content-Length` header. It is a plain script so
 * the provider can spawn it with `node <this file>`.
 *
 * Behaviour is driven by env vars so one file backs several scenarios:
 *   - LSP_FIXTURE_HANG=1: never answer textDocument/* requests (timeout test).
 *   - LSP_FIXTURE_PID_FILE: write this process' pid here on startup.
 *   - LSP_FIXTURE_EXIT_FILE: append "EXIT" when the protocol `exit` arrives and
 *     "SIGTERM" when the process receives SIGTERM (teardown proof).
 *   - LSP_FIXTURE_REFERENCES_FILE: append the raw params of every
 *     textDocument/references request as one JSON line (includeDeclaration proof).
 *   - LSP_FIXTURE_HOVER: override the markdown hover payload.
 *   - LSP_FIXTURE_GRANDCHILD_PID_FILE: spawn a long-lived grandchild that
 *     ignores SIGTERM and write its pid here (process-tree proof).
 *
 * The workspace is the spawned process' cwd (the provider sets cwd to the
 * canonical workspace root), so definition/reference URIs point at
 * `<workspace>/subject.ts`.
 */

const { appendFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

const hang = process.env.LSP_FIXTURE_HANG === "1";
const pidFile = process.env.LSP_FIXTURE_PID_FILE;
const exitFile = process.env.LSP_FIXTURE_EXIT_FILE;
const referencesFile = process.env.LSP_FIXTURE_REFERENCES_FILE;
const grandchildPidFile = process.env.LSP_FIXTURE_GRANDCHILD_PID_FILE;
const hoverText =
  process.env.LSP_FIXTURE_HOVER || "```ts\nconst subject = 42\n```";

function record(file, value) {
  if (file) appendFileSync(file, value);
}

if (pidFile) writeFileSync(pidFile, String(process.pid));
if (grandchildPidFile) {
  const grandchild = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"],
    { stdio: "ignore" }
  );
  writeFileSync(grandchildPidFile, String(grandchild.pid));
}

function subjectUri() {
  return pathToFileURL(resolve("subject.ts")).href;
}

function location(line, character, endCharacter) {
  return {
    uri: subjectUri(),
    range: {
      start: { line, character },
      end: { line, character: endCharacter },
    },
  };
}

function frame(message) {
  const body = Buffer.from(
    JSON.stringify({ jsonrpc: "2.0", ...message }),
    "utf8"
  );
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

function send(message) {
  process.stdout.write(frame(message));
}

function markExit(reason) {
  record(exitFile, `${reason}\n`);
}

process.on("SIGTERM", () => {
  markExit("SIGTERM");
  process.exit(0);
});

function handle(message) {
  const { id, method, params } = message || {};
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          capabilities: {
            positionEncoding: "utf-16",
            textDocumentSync: 1,
            definitionProvider: true,
            referencesProvider: true,
            hoverProvider: true,
          },
        },
      });
      return;
    case "initialized":
    case "textDocument/didOpen":
    case "textDocument/didClose":
      return;
    case "textDocument/definition":
      if (hang) return;
      send({ id, result: [location(2, 4, 11)] });
      return;
    case "textDocument/references":
      if (hang) return;
      if (referencesFile) {
        appendFileSync(referencesFile, `${JSON.stringify(params)}\n`);
      }
      send({ id, result: [location(2, 4, 11), location(5, 8, 15)] });
      return;
    case "textDocument/hover":
      if (hang) return;
      send({
        id,
        result: {
          contents: { kind: "markdown", value: hoverText },
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 7 },
          },
        },
      });
      return;
    case "shutdown":
      send({ id, result: null });
      return;
    case "exit":
      markExit("EXIT");
      process.exit(0);
      return;
    default:
      if (id !== undefined && id !== null) send({ id, result: null });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const separator = buffer.indexOf("\r\n\r\n");
    if (separator < 0) break;
    const header = buffer.toString("ascii", 0, separator);
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = buffer.subarray(separator + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = separator + 4;
    if (buffer.length < bodyStart + length) break;
    const body = buffer.toString("utf8", bodyStart, bodyStart + length);
    buffer = buffer.subarray(bodyStart + length);
    try {
      handle(JSON.parse(body));
    } catch (error) {
      process.stderr.write(`fixture parse error: ${String(error)}\n`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
