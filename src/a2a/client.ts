// Reusable A2A JSON-RPC client (P2-04). It talks the A2A v0.3 wire protocol
// (agent card discovery, message/send, tasks/get, tasks/cancel) over HTTP and
// fails closed when no transport is bound or the external agent is unreachable.

import { egressFetch } from "../web/egress";
import {
  a2aAgentCardFromJson,
  a2aCardUrlFor,
  a2aMessageOf,
  a2aTaskFromJson,
  normalizeA2AAgentConfig,
} from "./config";
import {
  A2AAgentError,
  A2ABindingError,
  A2ATransportError,
  A2AValidationError,
} from "./errors";
import {
  A2A_DEFAULT_BACKOFF_MS,
  A2A_DEFAULT_MAX_BACKOFF_MS,
  A2A_DEFAULT_RETRIES,
  A2A_DEFAULT_TIMEOUT_MS,
  type A2AAgentCard,
  type A2AAgentConfig,
  type A2AClientOptions,
  type A2AJsonRpcError,
  type A2AJsonRpcRequest,
  type A2AJsonRpcResponse,
  type A2AMessage,
  type A2AOperationOptions,
  type A2ASendResult,
  type A2ATask,
} from "./types";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function jsonRpcErrorOf(value: unknown): A2AJsonRpcError | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const code = typeof record["code"] === "number" ? record["code"] : undefined;
  const message =
    typeof record["message"] === "string" ? record["message"] : undefined;
  if (code === undefined && message === undefined) return undefined;
  return {
    code: code ?? -32603,
    message: message ?? "unknown JSON-RPC error",
    ...(record["data"] !== undefined ? { data: record["data"] } : {}),
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface HttpResult {
  status: number;
  body: unknown;
  text: string;
}

export class A2AClient {
  private readonly fetchImpl?: typeof fetch;
  private readonly headers?: Record<string, string>;
  private readonly credentials?: A2AAgentConfig["credentials"];
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowPrivateHosts: boolean;
  private readonly signal?: AbortSignal;
  private requestId = 0;

  constructor(options: A2AClientOptions = {}) {
    this.fetchImpl = options.fetch;
    this.headers = options.headers;
    this.credentials = options.credentials;
    this.timeoutMs = options.timeoutMs ?? A2A_DEFAULT_TIMEOUT_MS;
    this.retries = options.retries ?? A2A_DEFAULT_RETRIES;
    this.backoffMs = options.backoffMs ?? A2A_DEFAULT_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? A2A_DEFAULT_MAX_BACKOFF_MS;
    this.allowPrivateHosts = options.allowPrivateHosts === true;
    this.signal = options.signal;
  }

  private requireFetch(): typeof fetch {
    const impl =
      this.fetchImpl ??
      (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof impl !== "function") {
      throw new A2ABindingError(
        "A2A client requires a fetch implementation; no transport is bound"
      );
    }
    return impl;
  }

  private normalize(config: A2AAgentConfig): A2AAgentConfig {
    return normalizeA2AAgentConfig(config, {
      allowPrivateHosts: this.allowPrivateHosts,
    });
  }

  private signalFor(signal?: AbortSignal): AbortSignal | undefined {
    return signal ?? this.signal;
  }

  private mergedHeaders(config: A2AAgentConfig): Record<string, string> {
    return {
      accept: "application/json",
      ...(this.headers ?? {}),
      ...(config.headers ?? {}),
    };
  }

  private async fetchOnce(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    external?: AbortSignal
  ): Promise<HttpResult> {
    if (external?.aborted) {
      throw new A2ATransportError("A2A request aborted", 499);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort(external?.reason);
    external?.addEventListener("abort", onAbort, { once: true });
    const fetchImpl = this.requireFetch();
    try {
      const result = await egressFetch(
        url,
        {
          ...init,
          signal: controller.signal,
        },
        {
          ...(this.fetchImpl ? { fetchImpl } : {}),
          allowPrivateHosts: this.allowPrivateHosts,
          maxRedirects: 5,
        }
      );
      const response = result.response;
      const text = await response.text();
      let body: unknown = undefined;
      if (text.trim() !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
        }
      }
      return { status: response.status, body, text };
    } catch (error: unknown) {
      if (external?.aborted) {
        throw new A2ATransportError("A2A request aborted", 499);
      }
      if (controller.signal.aborted) {
        throw new A2ATransportError(
          `A2A request timed out after ${timeoutMs}ms`
        );
      }
      throw new A2ATransportError(
        error instanceof Error ? error : new Error(String(error))
      );
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    }
  }

  private async request(
    config: A2AAgentConfig,
    url: string,
    init: RequestInit,
    signal?: AbortSignal
  ): Promise<HttpResult> {
    const timeoutMs = config.timeoutMs ?? this.timeoutMs;
    const retries = config.retries ?? this.retries;
    const backoffMs = config.backoffMs ?? this.backoffMs;
    const maxBackoffMs = config.maxBackoffMs ?? this.maxBackoffMs;
    const external = this.signalFor(signal);
    let lastError: A2ATransportError | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const result = await this.fetchOnce(url, init, timeoutMs, external);
        if (result.status >= 200 && result.status < 300) return result;
        const rpcError = jsonRpcErrorOf(
          recordOf(result.body)?.["error"]
        );
        if (rpcError) {
          throw new A2AAgentError(
            `A2A agent '${config.name}' returned JSON-RPC error ${rpcError.code}: ${rpcError.message}`,
            rpcError.code
          );
        }
        const transport = new A2ATransportError(
          `A2A agent '${config.name}' responded with HTTP ${result.status}`,
          result.status
        );
        if (!isRetryableStatus(result.status)) throw transport;
        lastError = transport;
      } catch (error: unknown) {
        if (error instanceof A2AAgentError) throw error;
        if (error instanceof A2ABindingError) throw error;
        if (error instanceof A2ATransportError && error.status === 499) {
          throw error;
        }
        lastError =
          error instanceof A2ATransportError
            ? error
            : new A2ATransportError(
                error instanceof Error ? error : new Error(String(error))
              );
      }
      if (attempt >= retries) break;
      const wait = Math.min(backoffMs * 2 ** attempt, maxBackoffMs);
      if (wait > 0) await delay(wait, external);
    }
    throw (
      lastError ??
      new A2ATransportError(`A2A agent '${config.name}' is unreachable`)
    );
  }

  private async callRpc(
    config: A2AAgentConfig,
    method: string,
    params: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    const normalized = this.normalize(config);
    this.requestId += 1;
    const request: A2AJsonRpcRequest = {
      jsonrpc: "2.0",
      id: this.requestId,
      method,
      params,
    };
    const result = await this.request(
      normalized,
      normalized.url,
      {
        method: "POST",
        headers: {
          ...this.mergedHeaders(normalized),
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        credentials:
          normalized.credentials ?? this.credentials ?? "same-origin",
      },
      signal
    );
    const envelope = recordOf(result.body);
    const rpc = envelope as A2AJsonRpcResponse | undefined;
    if (!rpc) {
      throw new A2AAgentError(
        `A2A agent '${normalized.name}' returned a non-JSON-RPC response`
      );
    }
    const rpcError = jsonRpcErrorOf(rpc.error);
    if (rpcError) {
      throw new A2AAgentError(
        `A2A agent '${normalized.name}' returned JSON-RPC error ${rpcError.code}: ${rpcError.message}`,
        rpcError.code
      );
    }
    if (rpc.result === undefined || rpc.result === null) {
      throw new A2AAgentError(
        `A2A agent '${normalized.name}' returned no result for '${method}'`
      );
    }
    return rpc.result;
  }

  async resolveAgentCard(
    config: A2AAgentConfig,
    options: A2AOperationOptions = {}
  ): Promise<A2AAgentCard> {
    const normalized = this.normalize(config);
    const cardUrl = a2aCardUrlFor(normalized.url, normalized.cardPath);
    const result = await this.request(
      normalized,
      cardUrl,
      {
        method: "GET",
        headers: {
          ...this.mergedHeaders(normalized),
          accept: "application/json",
        },
        credentials:
          normalized.credentials ?? this.credentials ?? "same-origin",
      },
      options.signal
    );
    return a2aAgentCardFromJson(result.body);
  }

  async sendMessage(
    config: A2AAgentConfig,
    message: string | A2AMessage,
    options: A2AOperationOptions = {}
  ): Promise<A2ASendResult> {
    const params = { message: a2aMessageOf(message) };
    const result = await this.callRpc(
      config,
      "message/send",
      params,
      options.signal
    );
    const record = recordOf(result);
    if (!record) {
      throw new A2AAgentError("A2A message/send returned a non-object result");
    }
    if (record["status"] !== undefined && record["id"] !== undefined) {
      return { task: a2aTaskFromJson(record) };
    }
    if (Array.isArray(record["parts"])) {
      return { message: a2aMessageOf(record as unknown as A2AMessage, "agent") };
    }
    throw new A2AAgentError(
      "A2A message/send returned neither a task nor a message"
    );
  }

  async getTask(
    config: A2AAgentConfig,
    taskId: string,
    options: A2AOperationOptions = {}
  ): Promise<A2ATask> {
    if (typeof taskId !== "string" || taskId.trim() === "") {
      throw new A2AValidationError("A2A getTask requires a non-empty task id");
    }
    const result = await this.callRpc(
      config,
      "tasks/get",
      { id: taskId },
      options.signal
    );
    return a2aTaskFromJson(result);
  }

  async cancelTask(
    config: A2AAgentConfig,
    taskId: string,
    options: A2AOperationOptions = {}
  ): Promise<A2ATask> {
    if (typeof taskId !== "string" || taskId.trim() === "") {
      throw new A2AValidationError(
        "A2A cancelTask requires a non-empty task id"
      );
    }
    const result = await this.callRpc(
      config,
      "tasks/cancel",
      { id: taskId },
      options.signal
    );
    return a2aTaskFromJson(result);
  }
}
