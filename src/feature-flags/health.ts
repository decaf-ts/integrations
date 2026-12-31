/**
 * @module integrations/feature-flags/health
 * @summary Readiness and health snapshots for feature-flag providers, services, and route gates.
 */
import { FeatureFlagRuntime } from "./engine/FeatureFlagRuntime";
import type { FeatureFlagClient, ProviderStatus } from "./openfeature/types";
import type { FeatureFlagServiceStatus } from "./services/FeatureFlag.service";
import { sanitizeFeatureFlagError } from "./utils";

/** Snapshot of the active feature-flag provider's health. */
export interface FeatureFlagProviderHealthSnapshot {
  /** Provider status (for example `READY`, `STALE`, or `ERROR`). */
  status: ProviderStatus | string;
  /** Evaluation domain of the provider, when known. */
  domain?: string;
  /** Provider name from its metadata. */
  provider?: string;
  /** Sanitized error message when status collection fails. */
  error?: string;
}

/** Snapshot of the HTTP framework route-gate installation status. */
export interface FeatureFlagReadinessRouteGate {
  /** Whether the route gate is ready. */
  ready?: boolean;
  /** Whether the route-gate evaluator is installed. */
  installed?: boolean;
  /** Framework name (for example `express` or `nest`). */
  framework?: string;
  /** Source that provided the evaluator. */
  source?: string;
  /** Evaluator kind or implementation label. */
  evaluator?: string;
  /** Additional framework-specific status fields. */
  [key: string]: unknown;
}

/** Snapshot of a `FeatureFlagService` instance's health. */
export interface FeatureFlagServiceHealthSnapshot {
  /** Service provider status. */
  status: FeatureFlagServiceStatus | string;
  /** Whether the service is ready to serve evaluations. */
  ready: boolean;
  /** Configured snapshot TTL in milliseconds. */
  ttlMs?: number;
  /** Whether background polling is enabled. */
  polling?: boolean;
  /** Epoch timestamp (ms) of the last successful refresh. */
  lastRefreshedAt?: number;
}

/** Aggregate readiness state returned by the readiness endpoint. */
export type FeatureFlagReadinessStatus = "ready" | "not_ready";

/** Complete readiness report combining provider, route-gate, and service health. */
export interface FeatureFlagReadiness {
  /** Whether every configured component is ready. */
  ready: boolean;
  /** Aggregate readiness status. */
  status: FeatureFlagReadinessStatus;
  /** Provider health snapshot. */
  provider: FeatureFlagProviderHealthSnapshot;
  /** Route-gate health snapshot, when a route gate is configured. */
  routeGate?: FeatureFlagReadinessRouteGate;
  /** Service health snapshot, when a service is configured. */
  service?: FeatureFlagServiceHealthSnapshot;
  /** Epoch timestamp (ms) when the report was produced. */
  checkedAt: number;
}

/** Structural service view consumed by readiness checks. */
export interface FeatureFlagServiceHealthSource {
  /** Service provider status. */
  readonly providerStatus: FeatureFlagServiceStatus | string;
  /** Configured snapshot TTL in milliseconds. */
  readonly ttl?: number;
  /** Whether background polling is enabled. */
  readonly polling?: boolean;
  /** Epoch timestamp (ms) of the last successful refresh. */
  readonly lastRefreshedAt?: number;
}

/** Options controlling which components a readiness report inspects. */
export interface FeatureFlagReadinessOptions {
  /** Explicit client to inspect; defaults to the active runtime client. */
  client?: FeatureFlagClient;
  /** Route-gate status snapshot or a getter that produces one. */
  routeGate?:
    | FeatureFlagReadinessRouteGate
    | (() => FeatureFlagReadinessRouteGate);
  /** Framework label attached to route-gate status when absent. */
  framework?: string;
  /** Service health source to include in the report. */
  service?: FeatureFlagServiceHealthSource;
}

/**
 * Collects the health status of the active or supplied feature-flag client.
 * Never throws: failures are returned as an `ERROR` snapshot with a sanitized
 * error message.
 *
 * @param client - Optional client to inspect; defaults to the runtime client.
 * @returns The provider health snapshot.
 */
export function getFeatureFlagProviderHealth(
  client?: FeatureFlagClient
): FeatureFlagProviderHealthSnapshot {
  try {
    const active = client ?? FeatureFlagRuntime.client();
    const metadata = (active.metadata ?? {}) as {
      domain?: string;
      name?: string;
    };
    return {
      status: active.providerStatus ?? "UNKNOWN",
      domain: metadata.domain,
      provider: metadata.name,
    };
  } catch (error) {
    return {
      status: "ERROR",
      error: sanitizeFeatureFlagError(error),
    };
  }
}

function readRouteGateStatus(
  options: FeatureFlagReadinessOptions
): FeatureFlagReadinessRouteGate | undefined {
  if (!options.routeGate) return undefined;
  try {
    const status =
      typeof options.routeGate === "function"
        ? options.routeGate()
        : options.routeGate;
    if (!status || typeof status !== "object") return undefined;
    const snapshot: FeatureFlagReadinessRouteGate = { ...status };
    if (!snapshot.framework && options.framework) {
      snapshot.framework = options.framework;
    }
    return snapshot;
  } catch (error) {
    return {
      framework: options.framework,
      installed: false,
      ready: false,
      error: sanitizeFeatureFlagError(error),
    };
  }
}

function readServiceHealth(
  options: FeatureFlagReadinessOptions
): FeatureFlagServiceHealthSnapshot | undefined {
  const service = options.service;
  if (!service) return undefined;
  const status = service.providerStatus ?? "UNKNOWN";
  return {
    status,
    ready: status === "READY",
    ttlMs: service.ttl,
    polling: service.polling,
    lastRefreshedAt: service.lastRefreshedAt,
  };
}

/**
 * Builds an aggregate readiness report. Readiness requires a `READY` provider,
 * a route gate that is neither unready nor uninstalled, and a ready service
 * when one is configured.
 *
 * @param options - Components and status readers to inspect.
 * @returns The computed readiness report.
 */
export function getFeatureFlagReadiness(
  options: FeatureFlagReadinessOptions = {}
): FeatureFlagReadiness {
  const provider = getFeatureFlagProviderHealth(options.client);
  const routeGate = readRouteGateStatus(options);
  const service = readServiceHealth(options);
  const providerReady = provider.status === "READY";
  const routeGateReady =
    !routeGate ||
    (routeGate.ready !== false && routeGate.installed !== false);
  const serviceReady = !service || service.ready;
  const ready = providerReady && routeGateReady && serviceReady;
  return {
    ready,
    status: ready ? "ready" : "not_ready",
    provider,
    ...(routeGate ? { routeGate } : {}),
    ...(service ? { service } : {}),
    checkedAt: Date.now(),
  };
}

function looksLikeResponse(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.status === "function" ||
    typeof candidate.setHeader === "function" ||
    typeof candidate.end === "function" ||
    typeof candidate.json === "function" ||
    typeof candidate.send === "function"
  );
}

function writeResponse(
  target: {
    status?: (code: number) => unknown;
    statusCode?: number;
    setHeader?: (name: string, value: string) => void;
    json?: (body: unknown) => unknown;
    send?: (body: unknown) => unknown;
    end?: (body?: string) => unknown;
  },
  status: number,
  body: FeatureFlagReadiness
): unknown {
  if (typeof target.status === "function") {
    const scoped = target.status(status) as typeof target | undefined;
    if (scoped && typeof scoped.json === "function") return scoped.json(body);
    if (scoped && typeof scoped.send === "function") return scoped.send(body);
  }
  if (typeof target.statusCode === "number") target.statusCode = status;
  if (typeof target.setHeader === "function") {
    target.setHeader("content-type", "application/json");
  }
  if (typeof target.end === "function") {
    target.end(JSON.stringify(body));
    return undefined;
  }
  if (typeof target.json === "function") return target.json(body);
  if (typeof target.send === "function") return target.send(body);
  return body;
}

/**
 * Request handler function that returns or writes a readiness report.
 * Accepts either `(req, res)` or a single response-like object.
 */
export type FeatureFlagReadinessHandler = (
  reqOrRes?: unknown,
  res?: unknown
) => FeatureFlagReadiness | unknown;

/**
 * Creates a framework-agnostic readiness handler. When given a response-like
 * object it writes HTTP 200 when ready or 503 otherwise; without one it
 * returns the readiness report directly.
 *
 * @param options - Components and status readers to inspect.
 * @returns The readiness handler.
 */
export function createFeatureFlagReadinessHandler(
  options: FeatureFlagReadinessOptions = {}
): FeatureFlagReadinessHandler {
  return (reqOrRes?: unknown, res?: unknown) => {
    const readiness = getFeatureFlagReadiness(options);
    const target =
      res ?? (looksLikeResponse(reqOrRes) ? reqOrRes : undefined);
    if (!target) return readiness;
    return writeResponse(
      target as Parameters<typeof writeResponse>[0],
      readiness.ready ? 200 : 503,
      readiness
    );
  };
}
