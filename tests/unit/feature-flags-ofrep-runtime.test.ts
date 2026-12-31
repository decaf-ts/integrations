import { jest } from "@jest/globals";
import {
  FeatureFlagEngine,
  FeatureFlagRuntime,
  OfrepProvider,
} from "../../src/feature-flags";

function jsonResponse(
  status: number,
  body?: unknown,
  headers: Record<string, string> = {}
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createEventStreamFetch() {
  const encoder = new TextEncoder();
  const calls: Array<{
    url: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
  }> = [];
  const streams: Array<{ push: (chunk: string) => void; close: () => void }> =
    [];
  const fetchImpl = jest.fn(
    async (input: unknown, init: RequestInit = {}) => {
      calls.push({
        url: String(input),
        headers: (init.headers ?? {}) as Record<string, string>,
        signal: init.signal as AbortSignal | undefined,
      });
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      streams.push({
        push: (chunk: string) =>
          controller.enqueue(encoder.encode(chunk)),
        close: () => controller.close(),
      });
      return new Response(body as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
  ) as unknown as typeof fetch;
  return { fetchImpl, calls, streams };
}

function mutableProvider(initial: Record<string, unknown>) {
  const state = {
    registry: { ...initial } as Record<string, unknown>,
  };
  const provider = {
    metadata: { name: "mutable-test" },
    async resolveEvaluation(key: string) {
      return { value: state.registry[key], reason: "STATIC" as const };
    },
    async resolveBooleanEvaluation(key: string, defaultValue: boolean) {
      const value = state.registry[key];
      return typeof value === "boolean"
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveStringEvaluation(key: string, defaultValue: string) {
      const value = state.registry[key];
      return typeof value === "string"
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveNumberEvaluation(key: string, defaultValue: number) {
      const value = state.registry[key];
      return typeof value === "number" && Number.isFinite(value)
        ? { value, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
    async resolveObjectEvaluation<T>(key: string, defaultValue: T) {
      const value = state.registry[key];
      return value && typeof value === "object"
        ? { value: value as T, reason: "STATIC" as const }
        : { value: defaultValue, reason: "DEFAULT" as const };
    },
  };
  return { provider, state };
}

describe("OFREP runtime polling and SSE invalidation", () => {
  afterEach(() => {
    FeatureFlagRuntime.reset();
    jest.useRealTimers();
  });

  it("refreshes on the configured poll interval when the runtime enables polling", async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn(async () =>
      jsonResponse(200, {
        key: "alpha",
        value: { enabled: true },
        reason: "STATIC",
      })
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "polling",
    });
    const events: Array<Record<string, unknown>> = [];
    FeatureFlagRuntime.subscribe((event) =>
      events.push(event as unknown as Record<string, unknown>)
    );

    await FeatureFlagRuntime.configure({
      provider,
      keys: ["alpha"],
      polling: true,
      pollIntervalMs: 1000,
    });
    const afterConfigure = fetchImpl.mock.calls.length;
    expect(afterConfigure).toBeGreaterThanOrEqual(1);
    expect(
      FeatureFlagRuntime.client().getObjectValue("alpha", {})
    ).toEqual({ enabled: true });

    await jest.advanceTimersByTimeAsync(1000);
    expect(fetchImpl.mock.calls.length).toBe(afterConfigure + 1);
    expect(
      events.some(
        (event) => event.type === "refresh" && event.reason === "poll"
      )
    ).toBe(true);

    await jest.advanceTimersByTimeAsync(2000);
    expect(fetchImpl.mock.calls.length).toBe(afterConfigure + 3);
  });

  it("auto-attaches OFREP SSE invalidation and refreshes the engine snapshot with reason invalidation", async () => {
    let alpha = { enabled: true };
    const evalCalls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = jest.fn(
      async (input: unknown, init: RequestInit = {}) => {
        evalCalls.push({ url: String(input), init });
        const pathname = new URL(String(input)).pathname;
        if (pathname === "/ofrep/v1/evaluate/flags") {
          return jsonResponse(
            200,
            {
              flags: [{ key: "alpha", value: { ...alpha } }],
              eventStreams: [
                {
                  type: "sse",
                  url: "https://stream.test/events?token=secret",
                },
              ],
            },
            { ETag: '"v1"' }
          );
        }
        return jsonResponse(200, {
          key: "alpha",
          value: { ...alpha },
          reason: "STATIC",
        });
      }
    ) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamReconnect: false,
    });
    const events: Array<Record<string, unknown>> = [];
    FeatureFlagRuntime.subscribe((event) =>
      events.push(event as unknown as Record<string, unknown>)
    );

    await FeatureFlagRuntime.configure({ provider, keys: ["alpha"] });
    await waitFor(
      () => eventStreamFetch.calls.length === 1 && provider.sseConnected
    );
    expect(
      FeatureFlagRuntime.client().getObjectValue("alpha", {})
    ).toEqual({ enabled: true });

    alpha = { enabled: false };
    eventStreamFetch.streams[0].push(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e2","lastModified":"1700"}\n\n'
    );
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === "refresh" && event.reason === "invalidation"
      )
    );
    expect(
      FeatureFlagRuntime.client().getObjectValue("alpha", { enabled: true })
    ).toEqual({ enabled: false });

    const bulkRequests = evalCalls.filter(
      (call) =>
        new URL(call.url).pathname === "/ofrep/v1/evaluate/flags"
    );
    expect(
      bulkRequests.some(
        (call) =>
          call.url.includes("flagConfigEtag=e2") &&
          call.url.includes("flagConfigLastModified=1700")
      )
    ).toBe(true);

    FeatureFlagRuntime.reset();
    expect(provider.sseConnected).toBe(false);
    expect(eventStreamFetch.calls[0].signal?.aborted).toBe(true);
  });

  it("resolves boolean OFREP flags through the runtime engine", async () => {
    const fetchImpl = jest.fn(async (input: unknown) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/ofrep/v1/evaluate/flags") {
        return jsonResponse(200, {
          flags: [{ key: "alpha", value: true }],
          eventStreams: [],
        });
      }
      return jsonResponse(200, {
        key: "alpha",
        value: true,
        reason: "STATIC",
      });
    }) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "polling",
    });

    await FeatureFlagRuntime.configure({ provider, keys: ["alpha"] });
    expect(
      FeatureFlagRuntime.client().getBooleanValue("alpha", false)
    ).toBe(true);
  });

  it("returns fail-closed defaults when the engine snapshot TTL expires", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const { provider } = mutableProvider({ alpha: true });
    const engine = new FeatureFlagEngine({
      provider: provider as never,
      keys: ["alpha"],
      ttlMs: 1_000,
    });

    await engine.initialize();
    expect(engine.getBooleanValue("alpha", false)).toBe(true);

    now.mockReturnValue(2_000);
    const details = engine.getBooleanDetails("alpha", false);
    expect(details).toMatchObject({
      flagKey: "alpha",
      value: false,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(details.errorMessage).toContain("expired");
    await new Promise((resolve) => setImmediate(resolve));
    now.mockRestore();
  });
});
