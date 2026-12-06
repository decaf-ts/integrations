import { createHash } from "node:crypto";
import { McpError } from "./errors";

/**
 * @description Prefix reserved for MCP tool public names
 * @const MCP_TOOL_PREFIX
 * @category MCP
 */
export const MCP_TOOL_PREFIX = "mcp__";

/**
 * @description Valid `serverName` shape and length budget
 * @const MCP_SERVER_NAME_PATTERN
 * @category MCP
 */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Model-facing function-name contract: only `[A-Za-z0-9_-]` is allowed. */
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;

/** DeepSeek/tool function-name budget. */
const MAX_PUBLIC_NAME_LENGTH = 64;

/** Hex chars of the identity hash appended on lossy normalization. */
const HASH_LENGTH = 12;

/**
 * @description Validate a configured MCP server name
 * @summary The name doubles as the tool namespace, so it must stay within the
 * transport-safe pattern and length.
 * @param {string} name - candidate server name.
 * @returns {string} the trimmed name.
 * @throws {McpError} `MCP_CONFIGURATION_ERROR` when the name is invalid.
 * @function assertServerName
 * @category MCP
 */
export function assertServerName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!MCP_SERVER_NAME_PATTERN.test(trimmed)) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      `MCP server name "${String(name)}" must match ${String(
        MCP_SERVER_NAME_PATTERN
      )}`
    );
  }
  return trimmed;
}

/**
 * @description Derive the collision-free, model-facing public name for one MCP
 * tool
 * @summary The clean case is `mcp__<serverName>__<rawName>`. When character
 * replacement or truncation changes that identity, a 12-hex-char SHA-256 of
 * `(serverName, rawName)` is appended so distinct MCP identities never collapse
 * into one public name.
 * @param {string} serverName - stable local namespace.
 * @param {string} rawName - the server's own tool name.
 * @returns {string} the public tool name.
 * @function publicToolName
 * @category MCP
 */
export function publicToolName(
  serverName: string,
  rawName: string
): string {
  const joined = `${MCP_TOOL_PREFIX}${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, "_");
  if (
    normalized === joined &&
    normalized.length <= MAX_PUBLIC_NAME_LENGTH
  ) {
    return normalized;
  }
  const hash = createHash("sha256")
    .update(`${serverName}\0${rawName}`)
    .digest("hex")
    .slice(0, HASH_LENGTH);
  return `${normalized.slice(
    0,
    MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1
  )}_${hash}`;
}
