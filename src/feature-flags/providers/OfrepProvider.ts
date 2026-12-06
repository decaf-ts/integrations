import type {
  ErrorCode,
  EvaluationContext,
  EvaluationReason,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
  SnapshotCapableProvider,
} from "../openfeature/types";

export interface OfrepProviderOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

interface OfrepFlag {
  key: string;
  value?: unknown;
  reason?: string;
  variant?: string;
  metadata?: Record<string, string | number | boolean>;
  errorCode?: string;
  errorDetails?: string;
}

interface OfrepBulkResponse {
  flags?: OfrepFlag[];
  eventStreams?: unknown[];
  metadata?: unknown;
}

type OfrepResult =
  | ResolutionDetails<unknown>
  | { errorCode?: string; errorDetails?: string; value?: undefined };

function mapErrorCode(code?: string): ErrorCode {
  switch (code) {
    case "PROVIDER_NOT_READY":
    case "PROVIDER_FATAL":
    case "FLAG_NOT_FOUND":
    case "PARSE_ERROR":
    case "TYPE_MISMATCH":
    case "TARGETING_KEY_MISSING":
    case "INVALID_CONTEXT":
    case "GENERAL":
      return code;
    default:
      return "GENERAL";
  }
}

function toResolution(flag: OfrepFlag): ResolutionDetails<unknown> {
  if (flag.errorCode) {
    return {
      value: undefined,
      reason: "ERROR",
      errorCode: mapErrorCode(flag.errorCode),
      errorMessage: flag.errorDetails,
      flagMetadata: flag.metadata,
    };
  }
  return {
    value: flag.value,
    variant: flag.variant,
    reason: (flag.reason as EvaluationReason | undefined) ?? "STATIC",
    flagMetadata: flag.metadata,
  };
}

function cloneDetails(
  details: ResolutionDetails<unknown>
): ResolutionDetails<unknown> {
  return { ...details, flagMetadata: details.flagMetadata };
}

/**
 * @summary OFREP 0.4 client provider.
 * @description Single and bulk evaluation over plain HTTP with ETag/304 reuse,
 * timeout/retry, and standard error mapping. No vendor client is used.
 */
export class OfrepProvider
  implements FeatureFlagProvider, SnapshotCapableProvider
{
  readonly metadata = { name: "ofrep" };
  private etag?: string;
  private cached: Record<string, ResolutionDetails<unknown>> = {};
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  constructor(private readonly options: OfrepProviderOptions) {
    this.fetchImpl =
      options.fetchImpl ?? (globalThis.fetch as typeof fetch).bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.retries = options.retries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 100;
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async request(
    path: string,
    context: EvaluationContext,
    options: { bulk?: boolean } = {}
  ): Promise<Response> {
    const url = `${this.options.baseUrl.replace(/\/$/, "")}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(this.options.headers ?? {}),
    };
    if (options.bulk && this.etag) headers["If-None-Match"] = this.etag;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ context }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (
          (response.status === 429 || response.status >= 500) &&
          attempt < this.retries
        ) {
          await this.delay(this.retryDelayMs * (attempt + 1));
          continue;
        }
        return response;
      } catch (error) {
        clearTimeout(timer);
        lastError = error;
        if (attempt < this.retries) {
          await this.delay(this.retryDelayMs * (attempt + 1));
          continue;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("OFREP request failed");
  }

  private async body(flag: OfrepFlag): Promise<ResolutionDetails<unknown>> {
    return toResolution(flag);
  }

  private async single(
    key: string,
    context: EvaluationContext,
    type: "boolean" | "string" | "number" | "object",
    defaultValue: unknown
  ): Promise<ResolutionDetails<unknown>> {
    let response: Response;
    try {
      response = await this.request(
        `/ofrep/v1/evaluate/flags/${encodeURIComponent(key)}`,
        context
      );
    } catch (error) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "GENERAL",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    if (response.status === 404) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "FLAG_NOT_FOUND",
      };
    }
    if (response.status === 400) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "INVALID_CONTEXT",
      };
    }
    if (!response.ok) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "GENERAL",
        errorMessage: `OFREP HTTP ${response.status}`,
      };
    }
    let flag: OfrepFlag;
    try {
      flag = (await response.json()) as OfrepFlag;
    } catch (error) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "PARSE_ERROR",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    const details = await this.body(flag);
    if (details.errorCode) return { ...details, value: defaultValue };
    if (type === "boolean") {
      if (typeof details.value !== "boolean") {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (type === "string") {
      if (typeof details.value !== "string") {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (type === "number") {
      if (
        typeof details.value !== "number" ||
        !Number.isFinite(details.value)
      ) {
        return {
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
    } else if (
      !details.value ||
      typeof details.value !== "object" ||
      Array.isArray(details.value)
    ) {
      return {
        value: defaultValue,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
      };
    }
    return details;
  }

  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    return this.single(key, context, "boolean", defaultValue) as Promise<
      ResolutionDetails<boolean>
    >;
  }

  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    return this.single(key, context, "string", defaultValue) as Promise<
      ResolutionDetails<string>
    >;
  }

  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    return this.single(key, context, "number", defaultValue) as Promise<
      ResolutionDetails<number>
    >;
  }

  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    return this.single(key, context, "object", defaultValue) as Promise<
      ResolutionDetails<T>
    >;
  }

  async resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    return this.single(key, context, "object", undefined);
  }

  async snapshot(
    context: EvaluationContext = {}
  ): Promise<Record<string, ResolutionDetails<unknown>>> {
    let response: Response;
    try {
      response = await this.request("/ofrep/v1/evaluate/flags", context, {
        bulk: true,
      });
    } catch (error) {
      throw error instanceof Error
        ? error
        : new Error("OFREP bulk request failed");
    }
    if (response.status === 304) {
      return Object.fromEntries(
        Object.entries(this.cached).map(([key, details]) => [
          key,
          { ...cloneDetails(details), reason: "CACHED" },
        ])
      );
    }
    if (response.status === 400) {
      throw new Error("OFREP bulk request rejected the evaluation context");
    }
    if (!response.ok) {
      throw new Error(`OFREP bulk request failed with HTTP ${response.status}`);
    }
    this.etag = response.headers.get("ETag") ?? this.etag;
    let body: OfrepBulkResponse;
    try {
      body = (await response.json()) as OfrepBulkResponse;
    } catch (error) {
      throw new Error(
        `OFREP bulk response was not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }
    const next: Record<string, ResolutionDetails<unknown>> = {};
    for (const flag of body.flags ?? []) {
      next[flag.key] = toResolution(flag);
    }
    this.cached = next;
    return Object.fromEntries(
      Object.entries(next).map(([key, details]) => [key, cloneDetails(details)])
    );
  }
}

export type { OfrepResult };
