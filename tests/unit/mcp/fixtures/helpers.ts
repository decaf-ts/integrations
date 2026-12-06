import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CredentialTemplateResolver,
  McpStdioServerConfig,
} from "../../../../src/mcp/types";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path to the real stdio MCP fixture script. */
export const STDIO_FIXTURE = path.join(HERE, "mcp-server.cjs");

/**
 * Build a stdio server config pointing at the real fixture with short budgets so
 * a broken fixture fails the test instead of hanging the suite.
 */
export function stdioConfig(
  serverName: string,
  extra: Partial<McpStdioServerConfig> = {}
): McpStdioServerConfig {
  return {
    transport: "stdio",
    serverName,
    command: process.execPath,
    args: [STDIO_FIXTURE],
    startupTimeoutMs: 15_000,
    toolCallTimeoutMs: 15_000,
    closeTimeoutMs: 5_000,
    ...extra,
  };
}

/**
 * Deterministic credential resolver used to prove that `${credential:REF}`
 * templates are resolved before the server sees them. Records the exact
 * reference names it was asked for so tests can assert the seam was exercised.
 */
export class StaticCredentialResolver implements CredentialTemplateResolver {
  readonly requested: string[] = [];

  constructor(private readonly values: Record<string, string>) {}

  async resolve(value: string): Promise<string> {
    return value.replace(
      /\$\{credential:([^}]*)\}/g,
      (_match: string, reference: string) => {
        const key = reference.trim();
        this.requested.push(key);
        if (!(key in this.values)) {
          throw new Error(`missing credential: ${key}`);
        }
        return this.values[key];
      }
    );
  }

  async resolveReference(reference: string): Promise<{ value: string }> {
    this.requested.push(reference);
    if (!(reference in this.values)) {
      throw new Error(`missing credential: ${reference}`);
    }
    return { value: this.values[reference] };
  }
}
