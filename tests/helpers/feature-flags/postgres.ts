import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const DEFAULT_FEATURE_FLAGS_PG_URL =
  "postgresql://decaf:decaf-integration@localhost:55435/decaf_integration";

const testDirname = dirname(fileURLToPath(import.meta.url));
export const FEATURE_FLAGS_MIGRATION_PATH = resolve(
  testDirname,
  "../../fixtures/feature-flags/001_feature_flags_schema.sql"
);

export interface FeatureFlagsPostgresResources {
  databaseName: string;
  url: string;
  adminClient: pg.Client;
  client: pg.Client;
}

function gatewayUrls(url: string): string[] {
  const urls: string[] = [];
  try {
    const route = readFileSync("/proc/net/route", "utf8");
    for (const line of route.split("\n").slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3 || parts[1] !== "00000000") continue;
      const octets = parts[2].match(/../g)?.reverse();
      if (octets && octets.length === 4) {
        const candidate = new URL(url);
        candidate.hostname = octets
          .map((octet) => parseInt(octet, 16))
          .join(".");
        urls.push(candidate.toString());
      }
    }
  } catch {
    // not on Linux or no route table
  }
  return urls;
}

function reachable(url: string, timeoutMs = 750): Promise<boolean> {
  let host: string;
  let port: number;
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    port = Number(parsed.port || 5432);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

let resolvedBaseUrl: Promise<string> | undefined;

function pgCandidateUrls(): string[] {
  const defaultUrl = process.env.DECAF_PG_URL || DEFAULT_FEATURE_FLAGS_PG_URL;
  if (process.env.DECAF_PG_URL) return [defaultUrl];
  const candidates = [defaultUrl, "postgresql://decaf:decaf-integration@decaf-postgres-integration:5432/decaf_integration"];
  candidates.push(...gatewayUrls(defaultUrl));
  return [...new Set(candidates)];
}

async function baseUrl(): Promise<string> {
  if (!resolvedBaseUrl) {
    resolvedBaseUrl = (async () => {
      for (const candidate of pgCandidateUrls()) {
        if (await reachable(candidate)) return candidate;
      }
      return pgCandidateUrls()[0];
    })();
  }
  return resolvedBaseUrl;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

async function urlForDatabase(database: string): Promise<string> {
  const url = new URL(await baseUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

export function redactFeatureFlagsDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/\s@]+@/g, "//[REDACTED]@");
  }
}

export function readSqlFixture(path: string): string {
  return readFileSync(path, "utf8");
}

export async function applySql(
  client: pg.Client,
  sql: string
): Promise<void> {
  await client.query(sql);
}

export async function applyFeatureFlagsMigration(
  client: pg.Client
): Promise<void> {
  await applySql(client, readSqlFixture(FEATURE_FLAGS_MIGRATION_PATH));
}

export async function createFeatureFlagsThrowawayDatabase(
  prefix = "ff"
): Promise<FeatureFlagsPostgresResources> {
  const suffix = `${process.pid}_${Date.now().toString(36)}_${randomUUID()
    .replace(/-/g, "")
    .slice(0, 8)}`;
  const databaseName = `decaf_${prefix}_${suffix}`.slice(0, 60);
  const resolvedBaseUrl = await baseUrl();
  const adminClient = new pg.Client({
    connectionString: resolvedBaseUrl,
    connectionTimeoutMillis: 5_000,
  });
  try {
    await adminClient.connect();
  } catch (error) {
    throw new Error(
      `Postgres is unreachable at ${redactFeatureFlagsDatabaseUrl(
        resolvedBaseUrl
      )}; start docker/postgres-compose.yml (run: npm run prepare-it-tests). ${
        (error as Error).message
      }`,
      { cause: error }
    );
  }

  await adminClient.query(
    `DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`
  );
  await adminClient.query(
    `CREATE DATABASE ${quoteIdentifier(databaseName)}`
  );

  const url = await urlForDatabase(databaseName);
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  return { databaseName, url, adminClient, client };
}

export async function closeFeatureFlagsThrowawayDatabase(
  resources: FeatureFlagsPostgresResources | undefined
): Promise<void> {
  if (!resources) return;
  try {
    await resources.client.end();
  } catch {
    // already closed
  }
  try {
    await resources.adminClient.query(
      `DROP DATABASE IF EXISTS ${quoteIdentifier(
        resources.databaseName
      )} WITH (FORCE)`
    );
  } catch {
    // leave the uniquely-named throwaway database for operator cleanup
  }
  try {
    await resources.adminClient.end();
  } catch {
    // already closed
  }
}
