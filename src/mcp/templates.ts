import {
  containsCredentialReference,
  credentialReferenceToken,
  extractCredentialReferences,
} from "../secrets/credentials/CredentialReference";
import { McpError } from "./errors";
import type {
  CredentialTemplateResolver,
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
} from "./types";

/**
 * @description Result of resolving credential templates in a server config
 * @interface ResolvedMcpConfig
 * @category MCP
 */
export interface ResolvedMcpConfig {
  config: McpServerConfig;
  /** Exact resolved secret values, used only to redact diagnostics. */
  secrets: string[];
}

/**
 * @description Build a redactor that replaces every resolved secret with a
 * fixed marker
 * @param {readonly string[]} secrets - resolved secret values.
 * @returns {function(string): string} a redaction function.
 * @function createSecretRedactor
 * @category MCP
 */
export function createSecretRedactor(
  secrets: readonly string[]
): (text: string) => string {
  const usable = secrets.filter(
    (secret) => typeof secret === "string" && secret.length > 0
  );
  if (usable.length === 0) return (text: string) => text;
  return (text: string): string => {
    let redacted = String(text);
    for (const secret of usable) {
      redacted = redacted.split(secret).join("[redacted]");
    }
    return redacted;
  };
}

async function resolveField(
  value: string | undefined,
  resolver: CredentialTemplateResolver | undefined,
  secrets: Set<string>
): Promise<string | undefined> {
  if (typeof value !== "string") return value;
  if (!containsCredentialReference(value)) return value;
  if (!resolver) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      "MCP server configuration contains a credential reference but no credential resolver is configured"
    );
  }
  let references: string[];
  try {
    references = extractCredentialReferences(value);
  } catch (error: unknown) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      "MCP server configuration contains an invalid credential reference",
      { cause: error }
    );
  }
  for (const reference of references) {
    try {
      const resolved =
        typeof resolver.resolveReference === "function"
          ? await resolver.resolveReference(reference)
          : await resolver.resolve(credentialReferenceToken(reference));
      const secret =
        typeof resolved === "string" ? resolved : resolved?.value;
      if (typeof secret === "string" && secret.length > 0) {
        secrets.add(secret);
      }
    } catch (error: unknown) {
      throw new McpError(
        "MCP_CONFIGURATION_ERROR",
        `Failed to resolve credential reference "${reference}" for an MCP server`,
        { cause: error }
      );
    }
  }
  try {
    return await resolver.resolve(value);
  } catch (error: unknown) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      "Failed to resolve a credential reference for an MCP server",
      { cause: error }
    );
  }
}

async function resolveStdio(
  config: McpStdioServerConfig,
  resolver: CredentialTemplateResolver | undefined,
  secrets: Set<string>
): Promise<McpStdioServerConfig> {
  const command = await resolveField(config.command, resolver, secrets);
  if (typeof command !== "string" || command.length === 0) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      `MCP stdio server "${config.serverName}" requires a command`
    );
  }
  const args = await Promise.all(
    (config.args ?? []).map((arg) =>
      resolveField(arg, resolver, secrets)
    )
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.env ?? {})) {
    const resolved = await resolveField(value, resolver, secrets);
    if (typeof resolved === "string") env[key] = resolved;
  }
  const cwd = await resolveField(config.cwd, resolver, secrets);
  return {
    transport: "stdio",
    serverName: config.serverName,
    command,
    args: args.filter(
      (arg): arg is string => typeof arg === "string"
    ),
    env,
    ...(typeof cwd === "string" && cwd.length > 0 ? { cwd } : {}),
    ...(config.toolCallTimeoutMs !== undefined
      ? { toolCallTimeoutMs: config.toolCallTimeoutMs }
      : {}),
    ...(config.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: config.startupTimeoutMs }
      : {}),
    ...(config.closeTimeoutMs !== undefined
      ? { closeTimeoutMs: config.closeTimeoutMs }
      : {}),
  };
}

async function resolveHttp(
  config: McpHttpServerConfig,
  resolver: CredentialTemplateResolver | undefined,
  secrets: Set<string>
): Promise<McpHttpServerConfig> {
  const url = await resolveField(config.url, resolver, secrets);
  if (typeof url !== "string" || url.length === 0) {
    throw new McpError(
      "MCP_CONFIGURATION_ERROR",
      `MCP HTTP server "${config.serverName}" requires a url`
    );
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    const resolved = await resolveField(value, resolver, secrets);
    if (typeof resolved === "string") headers[key] = resolved;
  }
  return {
    transport: "streamable-http",
    serverName: config.serverName,
    url,
    headers,
    ...(config.toolCallTimeoutMs !== undefined
      ? { toolCallTimeoutMs: config.toolCallTimeoutMs }
      : {}),
    ...(config.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: config.startupTimeoutMs }
      : {}),
    ...(config.closeTimeoutMs !== undefined
      ? { closeTimeoutMs: config.closeTimeoutMs }
      : {}),
  };
}

/**
 * @description Resolve every `${credential:REF}` template in a server config
 * and capture the secret values for redaction
 * @summary Fails closed when a reference is present without a resolver or when
 * resolution reports a missing, disabled or expired credential.
 * @param {McpServerConfig} config - the configured server.
 * @param {CredentialTemplateResolver} [resolver] - optional template resolver.
 * @returns {Promise<ResolvedMcpConfig>} the resolved config and secret values.
 * @throws {McpError} `MCP_CONFIGURATION_ERROR` on an invalid reference, a
 * missing resolver, or a failed resolution.
 * @function resolveCredentialTemplates
 * @category MCP
 */
export async function resolveCredentialTemplates(
  config: McpServerConfig,
  resolver?: CredentialTemplateResolver
): Promise<ResolvedMcpConfig> {
  const secrets = new Set<string>();
  const resolved =
    config.transport === "stdio"
      ? await resolveStdio(config, resolver, secrets)
      : await resolveHttp(config, resolver, secrets);
  return { config: resolved, secrets: [...secrets] };
}
