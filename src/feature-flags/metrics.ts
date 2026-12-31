/**
 * @module integrations/feature-flags/metrics
 * @summary Feature-flag evaluation and route-gate denial metrics, snapshots, and Prometheus rendering.
 */
import type {
  FeatureFlagClient,
  FlagEvaluationDetails,
} from "./openfeature/types";

/** Component that produced a feature-flag evaluation metric. */
export type FeatureFlagMetricSource =
  | "engine"
  | "client"
  | "route-gate"
  | (string & {});

/** Metrics recorded for a single feature-flag evaluation. */
export interface FeatureFlagEvaluationMetric {
  /** Evaluated flag key. */
  readonly flagKey: string;
  /** Resolved variant, when any. */
  readonly variant?: string;
  /** Evaluation reason (for example `STATIC` or `ERROR`). */
  readonly reason?: string;
  /** Evaluation error code, when evaluation failed. */
  readonly errorCode?: string;
  /** Provider label. */
  readonly provider?: string;
  /** Provider evaluation domain. */
  readonly domain?: string;
  /** Component that recorded the evaluation. */
  readonly source?: FeatureFlagMetricSource;
  /** Evaluation latency in milliseconds. */
  readonly latencyMs: number;
  /** Epoch timestamp (ms) of the evaluation. */
  readonly evaluatedAt: number;
}

/** Metrics recorded when a route gate denies a request. */
export interface FeatureFlagRouteGateDenialMetric {
  /** Gate flag keys that were evaluated. */
  readonly keys: string[];
  /** Match mode used by the gate. */
  readonly match: "any" | "all";
  /** Denial reason (for example `disabled` or `error`). */
  readonly reason: string;
  /** Evaluation error code, when a provider error caused the denial. */
  readonly errorCode?: string;
  /** HTTP status associated with the denial. */
  readonly status: number;
  /** Provider label. */
  readonly provider?: string;
  /** HTTP framework label (for example `express` or `nest`). */
  readonly framework?: string;
  /** Denial latency in milliseconds. */
  readonly latencyMs: number;
  /** Epoch timestamp (ms) of the denial. */
  readonly deniedAt: number;
}

/** Discriminated union of recorded metric events. */
export type FeatureFlagMetricEvent =
  | ({ readonly kind: "evaluation" } & FeatureFlagEvaluationMetric)
  | ({ readonly kind: "route-gate-denial" } & FeatureFlagRouteGateDenialMetric);

/** Optional sink receiving live metric callbacks. */
export interface FeatureFlagMetricsSink {
  /** Called for each recorded evaluation. */
  onEvaluation?(metric: FeatureFlagEvaluationMetric): void;
  /** Called for each recorded route-gate denial. */
  onRouteGateDenial?(metric: FeatureFlagRouteGateDenialMetric): void;
}

/** Per-flag evaluation totals. */
export interface FeatureFlagEvaluationSeries {
  /** Total evaluations for the flag. */
  total: number;
  /** Evaluations that recorded an error. */
  errors: number;
}

/** Latency summary across recorded evaluations, in milliseconds. */
export interface FeatureFlagLatencySummary {
  /** Number of latency samples. */
  count: number;
  /** Sum of latency samples. */
  sum: number;
  /** Mean latency. */
  avg: number;
  /** Minimum latency. */
  min: number;
  /** Maximum latency. */
  max: number;
}

/** Point-in-time snapshot of all feature-flag metrics. */
export interface FeatureFlagMetricsSnapshot {
  /** Evaluation aggregates, broken down by label with latency statistics. */
  evaluations: {
    total: number;
    errors: number;
    errorRate: number;
    byFlag: Record<string, FeatureFlagEvaluationSeries>;
    byReason: Record<string, number>;
    byErrorCode: Record<string, number>;
    byProvider: Record<string, number>;
    byVariant: Record<string, number>;
    latencyMs: FeatureFlagLatencySummary;
  };
  /** Route-gate denial aggregates. */
  routeGate: {
    denials: number;
    byReason: Record<string, number>;
    byStatus: Record<string, number>;
    byProvider: Record<string, number>;
    byKey: Record<string, number>;
  };
  /** Bounded list of most recent metric events. */
  recent: FeatureFlagMetricEvent[];
  /** Epoch timestamp (ms) of the latest recorded metric. */
  updatedAt: number;
}

const MAX_LABEL_LENGTH = 160;
const DEFAULT_RECENT_LIMIT = 200;

/** Returns a monotonic timestamp in milliseconds when `performance.now` exists. */
export function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } })
    .performance;
  return perf && typeof perf.now === "function" ? perf.now() : Date.now();
}

/**
 * Computes elapsed milliseconds since a `nowMs()` timestamp, clamped to zero
 * and rounded to microsecond precision.
 *
 * @param startedAt - Start timestamp from {@link nowMs}.
 * @returns Elapsed milliseconds.
 */
export function elapsedMs(startedAt: number): number {
  const elapsed = nowMs() - startedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
  return Math.round(elapsed * 1000) / 1000;
}

function sanitizeLabel(value: unknown, fallback: string): string {
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : "";
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const bounded =
    trimmed.length > MAX_LABEL_LENGTH
      ? trimmed.slice(0, MAX_LABEL_LENGTH)
      : trimmed;
  return bounded
    .split("")
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? " " : character;
    })
    .join("");
}

function optionalLabel(value: unknown): string | undefined {
  if (typeof value === "undefined" || value === null) return undefined;
  const normalized = sanitizeLabel(value, "");
  return normalized || undefined;
}

function sortedRecord(values: Map<string, number>): Record<string, number> {
  return [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .reduce((acc, [key, value]) => {
      acc[key] = value;
      return acc;
    }, {} as Record<string, number>);
}

function sortedSeriesRecord(
  values: Map<string, FeatureFlagEvaluationSeries>
): Record<string, FeatureFlagEvaluationSeries> {
  return [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .reduce((acc, [key, value]) => {
      acc[key] = { ...value };
      return acc;
    }, {} as Record<string, FeatureFlagEvaluationSeries>);
}

function increment(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function escapePrometheusLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

/**
 * In-memory feature-flag metrics collector supporting evaluation and
 * route-gate denial counters, bounded recent-event history, pluggable sinks,
 * JSON snapshots, and Prometheus text rendering.
 */
export class FeatureFlagMetrics {
  private evaluationTotal = 0;
  private evaluationErrors = 0;
  private evaluationsByFlag = new Map<string, FeatureFlagEvaluationSeries>();
  private evaluationsByReason = new Map<string, number>();
  private evaluationsByErrorCode = new Map<string, number>();
  private evaluationsByProvider = new Map<string, number>();
  private evaluationsByVariant = new Map<string, number>();
  private latency = { count: 0, sum: 0, min: 0, max: 0 };
  private routeGateDenials = 0;
  private denialsByReason = new Map<string, number>();
  private denialsByStatus = new Map<string, number>();
  private denialsByProvider = new Map<string, number>();
  private denialsByKey = new Map<string, number>();
  private recent: FeatureFlagMetricEvent[] = [];
  private listeners = new Set<FeatureFlagMetricsSink>();
  private updatedAtValue = 0;

  /**
   * Creates a collector.
   *
   * @param recentLimit - Maximum number of recent events retained.
   */
  constructor(private readonly recentLimit = DEFAULT_RECENT_LIMIT) {}

  /** Epoch timestamp (ms) of the latest recorded metric. */
  get updatedAt(): number {
    return this.updatedAtValue;
  }

  /**
   * Registers a live metrics sink.
   *
   * @param sink - Sink receiving evaluation and denial callbacks.
   * @returns An unsubscribe function.
   */
  registerSink(sink: FeatureFlagMetricsSink): () => void {
    this.listeners.add(sink);
    return () => {
      this.listeners.delete(sink);
    };
  }

  private notify(
    notify: (sink: FeatureFlagMetricsSink) => void
  ): void {
    for (const sink of this.listeners) {
      try {
        notify(sink);
      } catch {
        // Observability sinks must never break evaluation.
      }
    }
  }

  private pushRecent(event: FeatureFlagMetricEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.recentLimit) {
      this.recent.splice(0, this.recent.length - this.recentLimit);
    }
  }

  /**
   * Records one feature-flag evaluation, sanitizing labels and updating all
   * aggregates, sinks, and recent-event history.
   *
   * @param input - Evaluation metric details; timestamp and latency default.
   * @returns The normalized recorded metric.
   */
  recordEvaluation(
    input: Omit<FeatureFlagEvaluationMetric, "evaluatedAt" | "latencyMs"> & {
      evaluatedAt?: number;
      latencyMs?: number;
    }
  ): FeatureFlagEvaluationMetric {
    const flagKey = sanitizeLabel(input.flagKey, "unknown");
    const variant = optionalLabel(input.variant);
    const reason = optionalLabel(input.reason) ?? "UNKNOWN";
    const errorCode = optionalLabel(input.errorCode);
    const provider = optionalLabel(input.provider) ?? "unknown";
    const domain = optionalLabel(input.domain);
    const source = optionalLabel(input.source);
    const latencyMs =
      typeof input.latencyMs === "number" &&
      Number.isFinite(input.latencyMs) &&
      input.latencyMs >= 0
        ? Math.round(input.latencyMs * 1000) / 1000
        : 0;
    const evaluatedAt =
      typeof input.evaluatedAt === "number" && Number.isFinite(input.evaluatedAt)
        ? input.evaluatedAt
        : Date.now();
    const metric: FeatureFlagEvaluationMetric = {
      flagKey,
      variant,
      reason,
      errorCode,
      provider,
      domain,
      source,
      latencyMs,
      evaluatedAt,
    };
    const isError = !!errorCode || reason === "ERROR";
    this.evaluationTotal += 1;
    if (isError) this.evaluationErrors += 1;
    const series = this.evaluationsByFlag.get(flagKey) ?? {
      total: 0,
      errors: 0,
    };
    series.total += 1;
    if (isError) series.errors += 1;
    this.evaluationsByFlag.set(flagKey, series);
    increment(this.evaluationsByReason, reason);
    if (errorCode) increment(this.evaluationsByErrorCode, errorCode);
    increment(this.evaluationsByProvider, provider);
    if (variant) increment(this.evaluationsByVariant, variant);
    this.latency.count += 1;
    this.latency.sum += latencyMs;
    this.latency.min =
      this.latency.count === 1 ? latencyMs : Math.min(this.latency.min, latencyMs);
    this.latency.max = Math.max(this.latency.max, latencyMs);
    this.updatedAtValue = evaluatedAt;
    this.pushRecent({ kind: "evaluation", ...metric });
    this.notify((sink) => sink.onEvaluation?.(metric));
    return metric;
  }

  /**
   * Records one route-gate denial, sanitizing labels and updating denial
   * aggregates, sinks, and recent-event history.
   *
   * @param input - Denial metric details; match, status, timestamp, and latency default.
   * @returns The normalized recorded metric.
   */
  recordRouteGateDenial(
    input: Omit<
      FeatureFlagRouteGateDenialMetric,
      "deniedAt" | "latencyMs" | "match" | "status"
    > & {
      match?: "any" | "all";
      status?: number;
      deniedAt?: number;
      latencyMs?: number;
    }
  ): FeatureFlagRouteGateDenialMetric {
    const keys = (input.keys ?? []).map((key) => sanitizeLabel(key, "unknown"));
    const match = input.match === "all" ? "all" : "any";
    const reason = sanitizeLabel(input.reason, "denied");
    const errorCode = optionalLabel(input.errorCode);
    const provider = optionalLabel(input.provider) ?? "unknown";
    const framework = optionalLabel(input.framework);
    const status =
      typeof input.status === "number" && Number.isFinite(input.status)
        ? input.status
        : 404;
    const latencyMs =
      typeof input.latencyMs === "number" &&
      Number.isFinite(input.latencyMs) &&
      input.latencyMs >= 0
        ? Math.round(input.latencyMs * 1000) / 1000
        : 0;
    const deniedAt =
      typeof input.deniedAt === "number" && Number.isFinite(input.deniedAt)
        ? input.deniedAt
        : Date.now();
    const metric: FeatureFlagRouteGateDenialMetric = {
      keys,
      match,
      reason,
      errorCode,
      status,
      provider,
      framework,
      latencyMs,
      deniedAt,
    };
    this.routeGateDenials += 1;
    increment(this.denialsByReason, reason);
    increment(this.denialsByStatus, String(status));
    increment(this.denialsByProvider, provider);
    for (const key of keys) increment(this.denialsByKey, key);
    this.updatedAtValue = deniedAt;
    this.pushRecent({ kind: "route-gate-denial", ...metric });
    this.notify((sink) => sink.onRouteGateDenial?.(metric));
    return metric;
  }

  /**
   * Produces a plain, deterministically ordered snapshot of all metrics.
   *
   * @returns The metrics snapshot.
   */
  snapshot(): FeatureFlagMetricsSnapshot {
    const latencyCount = this.latency.count;
    return {
      evaluations: {
        total: this.evaluationTotal,
        errors: this.evaluationErrors,
        errorRate:
          this.evaluationTotal > 0
            ? this.evaluationErrors / this.evaluationTotal
            : 0,
        byFlag: sortedSeriesRecord(this.evaluationsByFlag),
        byReason: sortedRecord(this.evaluationsByReason),
        byErrorCode: sortedRecord(this.evaluationsByErrorCode),
        byProvider: sortedRecord(this.evaluationsByProvider),
        byVariant: sortedRecord(this.evaluationsByVariant),
        latencyMs: {
          count: latencyCount,
          sum: this.latency.sum,
          avg: latencyCount > 0 ? this.latency.sum / latencyCount : 0,
          min: this.latency.min,
          max: this.latency.max,
        },
      },
      routeGate: {
        denials: this.routeGateDenials,
        byReason: sortedRecord(this.denialsByReason),
        byStatus: sortedRecord(this.denialsByStatus),
        byProvider: sortedRecord(this.denialsByProvider),
        byKey: sortedRecord(this.denialsByKey),
      },
      recent: this.recent.map((event) => ({
        ...event,
        ...(event.kind === "route-gate-denial"
          ? { keys: [...event.keys] }
          : {}),
      })),
      updatedAt: this.updatedAtValue,
    };
  }

  /**
   * Renders the current metrics in Prometheus text exposition format.
   *
   * @returns Prometheus-formatted metric text ending in a newline.
   */
  renderPrometheus(): string {
    const snapshot = this.snapshot();
    const lines: string[] = [];
    const metric = (
      name: string,
      type: "counter" | "gauge",
      help: string
    ) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
    };
    metric(
      "feature_flag_evaluations_total",
      "counter",
      "Total feature flag evaluations"
    );
    lines.push(`feature_flag_evaluations_total ${snapshot.evaluations.total}`);
    metric(
      "feature_flag_evaluation_errors_total",
      "counter",
      "Total feature flag evaluations with an error code"
    );
    lines.push(
      `feature_flag_evaluation_errors_total ${snapshot.evaluations.errors}`
    );
    metric(
      "feature_flag_evaluations_by_flag_total",
      "counter",
      "Feature flag evaluations by flag key"
    );
    for (const [flagKey, series] of Object.entries(
      snapshot.evaluations.byFlag
    )) {
      lines.push(
        `feature_flag_evaluations_by_flag_total{flag_key="${escapePrometheusLabel(
          flagKey
        )}"} ${series.total}`
      );
    }
    metric(
      "feature_flag_evaluations_by_reason_total",
      "counter",
      "Feature flag evaluations by reason"
    );
    for (const [reason, count] of Object.entries(
      snapshot.evaluations.byReason
    )) {
      lines.push(
        `feature_flag_evaluations_by_reason_total{reason="${escapePrometheusLabel(
          reason
        )}"} ${count}`
      );
    }
    metric(
      "feature_flag_evaluations_by_error_code_total",
      "counter",
      "Feature flag evaluations by error code"
    );
    for (const [errorCode, count] of Object.entries(
      snapshot.evaluations.byErrorCode
    )) {
      lines.push(
        `feature_flag_evaluations_by_error_code_total{error_code="${escapePrometheusLabel(
          errorCode
        )}"} ${count}`
      );
    }
    metric(
      "feature_flag_evaluations_by_provider_total",
      "counter",
      "Feature flag evaluations by provider"
    );
    for (const [provider, count] of Object.entries(
      snapshot.evaluations.byProvider
    )) {
      lines.push(
        `feature_flag_evaluations_by_provider_total{provider="${escapePrometheusLabel(
          provider
        )}"} ${count}`
      );
    }
    metric(
      "feature_flag_evaluation_latency_ms_count",
      "gauge",
      "Feature flag evaluation latency sample count"
    );
    lines.push(
      `feature_flag_evaluation_latency_ms_count ${snapshot.evaluations.latencyMs.count}`
    );
    metric(
      "feature_flag_evaluation_latency_ms_sum",
      "gauge",
      "Feature flag evaluation latency sum in milliseconds"
    );
    lines.push(
      `feature_flag_evaluation_latency_ms_sum ${snapshot.evaluations.latencyMs.sum}`
    );
    metric(
      "feature_flag_evaluation_latency_ms_max",
      "gauge",
      "Maximum feature flag evaluation latency in milliseconds"
    );
    lines.push(
      `feature_flag_evaluation_latency_ms_max ${snapshot.evaluations.latencyMs.max}`
    );
    metric(
      "feature_flag_route_gate_denials_total",
      "counter",
      "Total route gate denials"
    );
    lines.push(
      `feature_flag_route_gate_denials_total ${snapshot.routeGate.denials}`
    );
    metric(
      "feature_flag_route_gate_denials_by_reason_total",
      "counter",
      "Route gate denials by reason"
    );
    for (const [reason, count] of Object.entries(snapshot.routeGate.byReason)) {
      lines.push(
        `feature_flag_route_gate_denials_by_reason_total{reason="${escapePrometheusLabel(
          reason
        )}"} ${count}`
      );
    }
    metric(
      "feature_flag_route_gate_denials_by_status_total",
      "counter",
      "Route gate denials by response status"
    );
    for (const [status, count] of Object.entries(snapshot.routeGate.byStatus)) {
      lines.push(
        `feature_flag_route_gate_denials_by_status_total{status="${escapePrometheusLabel(
          status
        )}"} ${count}`
      );
    }
    metric(
      "feature_flag_route_gate_denials_by_key_total",
      "counter",
      "Route gate denials by flag key"
    );
    for (const [key, count] of Object.entries(snapshot.routeGate.byKey)) {
      lines.push(
        `feature_flag_route_gate_denials_by_key_total{flag_key="${escapePrometheusLabel(
          key
        )}"} ${count}`
      );
    }
    return `${lines.join("\n")}\n`;
  }

  /** Clears all recorded metrics, aggregates, and recent events. */
  reset(): void {
    this.evaluationTotal = 0;
    this.evaluationErrors = 0;
    this.evaluationsByFlag.clear();
    this.evaluationsByReason.clear();
    this.evaluationsByErrorCode.clear();
    this.evaluationsByProvider.clear();
    this.evaluationsByVariant.clear();
    this.latency = { count: 0, sum: 0, min: 0, max: 0 };
    this.routeGateDenials = 0;
    this.denialsByReason.clear();
    this.denialsByStatus.clear();
    this.denialsByProvider.clear();
    this.denialsByKey.clear();
    this.recent = [];
    this.updatedAtValue = 0;
  }
}

/** Process-wide default feature-flag metrics collector. */
export const featureFlagMetrics = new FeatureFlagMetrics();

function providerLabel(client: FeatureFlagClient): string {
  const metadata = client?.metadata as
    | { name?: string; domain?: string }
    | undefined;
  return metadata?.name ?? "unknown";
}

function domainLabel(client: FeatureFlagClient): string | undefined {
  const metadata = client?.metadata as { domain?: string } | undefined;
  return metadata?.domain;
}

function safeRecordEvaluation(
  recorder: FeatureFlagMetrics,
  params: {
    flagKey: string;
    details?: Partial<FlagEvaluationDetails<unknown>>;
    provider?: string;
    domain?: string;
    source?: string;
    latencyMs: number;
  }
): void {
  recorder.recordEvaluation({
    flagKey: params.flagKey,
    variant: params.details?.variant,
    reason: params.details?.reason,
    errorCode: params.details?.errorCode,
    provider: params.provider,
    domain: params.domain,
    source: params.source,
    latencyMs: params.latencyMs,
  });
}

/** Options for {@link instrumentFeatureFlagClient}. */
export interface InstrumentFeatureFlagClientOptions {
  /** Provider label override; defaults to the client's metadata name. */
  provider?: string;
  /** Domain label override; defaults to the client's metadata domain. */
  domain?: string;
  /** Source label attached to metrics. Defaults to `"client"`. */
  source?: string;
  /** Metrics collector to record into; defaults to {@link featureFlagMetrics}. */
  metrics?: FeatureFlagMetrics;
}

const DETAIL_METHODS: Record<string, string> = {
  getBooleanDetails: "getBooleanValue",
  getStringDetails: "getStringValue",
  getNumberDetails: "getNumberValue",
  getObjectDetails: "getObjectValue",
};

/**
 * Wraps a feature-flag client in a proxy that records latency, reason, and
 * error metrics for boolean/string/number/object getters and details methods.
 * Recording failures never affect evaluation; evaluation errors are recorded
 * and rethrown unchanged.
 *
 * @param client - Feature-flag client to instrument.
 * @param options - Provider, domain, source, and collector overrides.
 * @returns A proxied client with the same interface.
 */
export function instrumentFeatureFlagClient<T extends FeatureFlagClient>(
  client: T,
  options: InstrumentFeatureFlagClientOptions = {}
): T {
  const recorder = options.metrics ?? featureFlagMetrics;
  const source = options.source ?? "client";
  const detailsMethods = new Set(Object.keys(DETAIL_METHODS));
  const valueMethods = new Map(
    Object.entries(DETAIL_METHODS).map(([detailsMethod, valueMethod]) => [
      valueMethod,
      detailsMethod,
    ])
  );
  return new Proxy(client, {
    get(target, property, receiver) {
      if (typeof property !== "string") {
        return Reflect.get(target, property, receiver);
      }
      if (detailsMethods.has(property)) {
        return (
          key: string,
          defaultValue: unknown,
          context?: unknown,
          evalOptions?: unknown
        ) => {
          const started = nowMs();
          try {
            const fn = (target as unknown as Record<string, unknown>)[
              property
            ] as
              | ((
                  k: string,
                  d: unknown,
                  c?: unknown,
                  o?: unknown
                ) => FlagEvaluationDetails<unknown>)
              | undefined;
            if (typeof fn !== "function") {
              throw new TypeError(
                `Feature flag client does not implement ${property}`
              );
            }
            const details = fn.call(target, key, defaultValue, context, evalOptions);
            safeRecordEvaluation(recorder, {
              flagKey: details?.flagKey ?? key,
              details,
              provider: options.provider ?? providerLabel(target),
              domain: options.domain ?? domainLabel(target),
              source,
              latencyMs: elapsedMs(started),
            });
            return details;
          } catch (error) {
            safeRecordEvaluation(recorder, {
              flagKey: key,
              details: { reason: "ERROR", errorCode: "GENERAL" },
              provider: options.provider ?? providerLabel(target),
              domain: options.domain ?? domainLabel(target),
              source,
              latencyMs: elapsedMs(started),
            });
            throw error;
          }
        };
      }
      if (valueMethods.has(property)) {
        const detailsMethod = valueMethods.get(property)!;
        return (
          key: string,
          defaultValue: unknown,
          context?: unknown,
          evalOptions?: unknown
        ) => {
          const started = nowMs();
          try {
            const targetRecord = target as unknown as Record<string, unknown>;
            if (typeof targetRecord[detailsMethod] === "function") {
              const details = (
                targetRecord[detailsMethod] as (
                  k: string,
                  d: unknown,
                  c?: unknown,
                  o?: unknown
                ) => FlagEvaluationDetails<unknown>
              ).call(target, key, defaultValue, context, evalOptions);
              safeRecordEvaluation(recorder, {
                flagKey: details?.flagKey ?? key,
                details,
                provider: options.provider ?? providerLabel(target),
                domain: options.domain ?? domainLabel(target),
                source,
                latencyMs: elapsedMs(started),
              });
              return details?.value;
            }
            const value = (
              targetRecord[property] as (
                k: string,
                d: unknown,
                c?: unknown,
                o?: unknown
              ) => unknown
            ).call(target, key, defaultValue, context, evalOptions);
            safeRecordEvaluation(recorder, {
              flagKey: key,
              provider: options.provider ?? providerLabel(target),
              domain: options.domain ?? domainLabel(target),
              source,
              latencyMs: elapsedMs(started),
            });
            return value;
          } catch (error) {
            safeRecordEvaluation(recorder, {
              flagKey: key,
              details: { reason: "ERROR", errorCode: "GENERAL" },
              provider: options.provider ?? providerLabel(target),
              domain: options.domain ?? domainLabel(target),
              source,
              latencyMs: elapsedMs(started),
            });
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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
  body: unknown,
  contentType: string
): unknown {
  if (typeof target.status === "function") {
    const scoped = target.status(status) as typeof target | undefined;
    const responder = scoped && typeof scoped === "object" ? scoped : target;
    if (contentType === "application/json") {
      if (typeof responder.json === "function") return responder.json(body);
      if (typeof responder.send === "function") {
        if (typeof responder.setHeader === "function") {
          responder.setHeader("content-type", contentType);
        }
        return responder.send(body);
      }
    } else {
      const payload =
        typeof body === "string"
          ? body
          : typeof body === "undefined"
            ? ""
            : JSON.stringify(body);
      if (typeof responder.setHeader === "function") {
        responder.setHeader("content-type", contentType);
      } else if (typeof target.setHeader === "function") {
        target.setHeader("content-type", contentType);
      }
      if (typeof responder.send === "function") return responder.send(payload);
    }
  }
  if (typeof target.statusCode === "number") target.statusCode = status;
  if (typeof target.setHeader === "function") {
    target.setHeader("content-type", contentType);
  }
  const payload =
    contentType === "application/json" ? JSON.stringify(body) : String(body);
  if (typeof target.end === "function") {
    target.end(payload);
    return undefined;
  }
  if (typeof target.json === "function") return target.json(body);
  if (typeof target.send === "function") return target.send(payload);
  return body;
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

/** Options for {@link createFeatureFlagMetricsHandler}. */
export interface FeatureFlagMetricsHandlerOptions {
  /** Metrics collector to expose; defaults to {@link featureFlagMetrics}. */
  metrics?: FeatureFlagMetrics;
  /** Fixed output format; otherwise negotiated from the `Accept` header. */
  format?: "json" | "prometheus";
}

/**
 * Creates a framework-agnostic metrics handler. Writes JSON or Prometheus text
 * (negotiated from `Accept` when no format is fixed) to a response-like
 * object, or returns the body directly when none is supplied.
 *
 * @param options - Collector and format options.
 * @returns The metrics request handler.
 */
export function createFeatureFlagMetricsHandler(
  options: FeatureFlagMetricsHandlerOptions = {}
): (reqOrRes?: unknown, res?: unknown) => unknown {
  return (reqOrRes?: unknown, res?: unknown) => {
    const metrics = options.metrics ?? featureFlagMetrics;
    const request = res ? (reqOrRes as { headers?: Record<string, unknown> } | undefined) : undefined;
    const accept =
      request?.headers?.accept ?? request?.headers?.Accept ?? "";
    const format =
      options.format ??
      (typeof accept === "string" &&
      (accept.includes("text/plain") || accept.includes("prometheus"))
        ? "prometheus"
        : "json");
    const body =
      format === "prometheus" ? metrics.renderPrometheus() : metrics.snapshot();
    const contentType =
      format === "prometheus"
        ? "text/plain; version=0.0.4; charset=utf-8"
        : "application/json";
    const target = res ?? (looksLikeResponse(reqOrRes) ? reqOrRes : undefined);
    if (!target) return body;
    return writeResponse(
      target as Parameters<typeof writeResponse>[0],
      200,
      body,
      contentType
    );
  };
}

