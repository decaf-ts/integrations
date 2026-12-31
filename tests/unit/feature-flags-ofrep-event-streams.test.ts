import { jest } from "@jest/globals";
import {
  OFREP_SSE_INACTIVITY_DELAY_SEC,
  OfrepEventStreamClient,
  OfrepProvider,
  OfrepSseFrameParser,
  parseOfrepEventData,
  parseOfrepEventStreams,
  toOfrepRefetchEvent,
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

describe("parseOfrepEventStreams", () => {
  it("parses url and endpoint descriptors, normalizes inactivity and ignores unsupported entries", () => {
    const parsed = parseOfrepEventStreams(
      [
        {
          type: "sse",
          url: "https://events.test/stream?token=a",
          inactivityDelaySec: 5.9,
        },
        {
          type: "sse",
          endpoint: {
            origin: "https://streams.test",
            requestUri: "/ofrep/v1/events",
          },
          inactivityDelaySec: "7",
        },
        {
          type: "sse",
          endpoint: { requestUri: "events/stream" },
        },
        {
          type: "sse",
          endpoint: { requestUri: "/x" },
          inactivityDelaySec: 0,
        },
        {
          type: "sse",
          url: "https://events.test/stream?token=a",
        },
        { type: "websocket", url: "wss://events.test/stream" },
        { type: "sse", endpoint: {} },
        { type: "sse" },
        null,
        "not-an-object",
        42,
        { type: "sse", endpoint: { requestUri: "/x" } },
      ],
      "https://flags.test/api",
      { allowedOrigins: ["https://events.test", "https://streams.test"] }
    );

    expect(parsed).toEqual([
      {
        type: "sse",
        url: "https://events.test/stream?token=a",
        inactivityDelaySec: 5,
      },
      {
        type: "sse",
        url: "https://streams.test/ofrep/v1/events",
        inactivityDelaySec: 7,
      },
      {
        type: "sse",
        url: "https://flags.test/events/stream",
        inactivityDelaySec: OFREP_SSE_INACTIVITY_DELAY_SEC,
      },
      {
        type: "sse",
        url: "https://flags.test/x",
        inactivityDelaySec: OFREP_SSE_INACTIVITY_DELAY_SEC,
      },
    ]);
  });

  it("returns an empty list for non-arrays and unresolvable base URLs", () => {
    expect(parseOfrepEventStreams(undefined)).toEqual([]);
    expect(parseOfrepEventStreams({ type: "sse" })).toEqual([]);
    expect(
      parseOfrepEventStreams(
        [{ type: "sse", endpoint: { requestUri: "/x" } }],
        "not a url"
      )
    ).toEqual([]);
  });

  it("accepts same-origin or explicitly allowlisted HTTP(S) streams and rejects SSRF candidates", () => {
    const value = [
      { type: "sse", url: "https://flags.test/events" },
      { type: "sse", url: "https://stream.test/events" },
      { type: "sse", url: "https://evil.test/events" },
      { type: "sse", url: "http://169.254.169.254/latest/meta-data" },
      { type: "sse", url: "http://127.0.0.1:8080/internal" },
      { type: "sse", url: "http://[fe80::1]/events" },
      { type: "sse", url: "file:///etc/passwd" },
      { type: "sse", url: "ftp://flags.test/events" },
      { type: "sse", url: "javascript:alert(1)" },
      {
        type: "sse",
        endpoint: { origin: "http://169.254.169.254", requestUri: "/latest" },
      },
      { type: "sse", endpoint: { origin: "https://evil.test", requestUri: "/x" } },
    ];

    expect(
      parseOfrepEventStreams(value, "https://flags.test", {
        allowedOrigins: ["https://stream.test"],
      }).map((stream) => stream.url)
    ).toEqual([
      "https://flags.test/events",
      "https://stream.test/events",
    ]);

    expect(
      parseOfrepEventStreams(
        [{ type: "sse", url: "https://flags.test/events" }],
        "https://flags.test"
      )
    ).toHaveLength(1);
    expect(
      parseOfrepEventStreams(
        [{ type: "sse", url: "https://flags.test/events" }],
        "not a url"
      )
    ).toEqual([]);
  });
});

describe("OfrepSseFrameParser", () => {
  it("parses incremental chunks, comments, multi-line data, ids and retry", () => {
    const parser = new OfrepSseFrameParser();
    expect(parser.push(": keepalive\n\nevent: refetchEvaluation\nda")).toEqual(
      []
    );
    const frames = parser.push(
      'ta: {"type":"refetchEvaluation"}\nid: 7\nretry: 250\n\n'
    );
    expect(frames).toEqual([
      {
        id: "7",
        event: "refetchEvaluation",
        data: '{"type":"refetchEvaluation"}',
        retry: 250,
      },
    ]);

    const crlf = new OfrepSseFrameParser();
    expect(crlf.push("data: line1\r\ndata: line2\r\n\r\n")).toEqual([
      {
        id: undefined,
        event: undefined,
        data: "line1\nline2",
        retry: undefined,
      },
    ]);
  });

  it("ignores invalid retry/id fields and resets state on reset", () => {
    const parser = new OfrepSseFrameParser();
    const frames = parser.push(
      "retry: nope\nid: has\u0000null\ndata: a\n\n"
    );
    expect(frames).toHaveLength(1);
    expect(frames[0].retry).toBeUndefined();
    expect(frames[0].id).toBeUndefined();
    expect(frames[0].data).toBe("a");

    parser.reset();
    expect(parser.flush()).toEqual([]);
  });
});

describe("parseOfrepEventData and toOfrepRefetchEvent", () => {
  it("uses the default JSON parser, a custom parser, and ignores invalid data", () => {
    const stream = {
      type: "sse" as const,
      url: "https://events.test/stream",
      inactivityDelaySec: 120,
    };
    expect(parseOfrepEventData('{"type":"refetchEvaluation"}')).toEqual({
      type: "refetchEvaluation",
    });
    expect(parseOfrepEventData("not-json")).toBeUndefined();

    const parser = jest.fn((raw: string, received: typeof stream) => ({
      raw,
      url: received.url,
    }));
    expect(parseOfrepEventData("payload", parser, stream)).toEqual({
      raw: "payload",
      url: stream.url,
    });
    expect(parser).toHaveBeenCalledWith("payload", stream);
    expect(
      parseOfrepEventData("x", () => {
        throw new Error("bad parser");
      }, stream)
    ).toBeUndefined();
  });

  it("extracts only well-formed refetchEvaluation payloads", () => {
    expect(toOfrepRefetchEvent(null)).toBeUndefined();
    expect(toOfrepRefetchEvent([])).toBeUndefined();
    expect(toOfrepRefetchEvent({ type: "other" })).toBeUndefined();
    expect(
      toOfrepRefetchEvent({
        type: "refetchEvaluation",
        etag: '"v2"',
        lastModified: 1234,
      })
    ).toEqual({
      type: "refetchEvaluation",
      etag: '"v2"',
      lastModified: 1234,
    });
    expect(
      toOfrepRefetchEvent({
        type: "refetchEvaluation",
        etag: 42,
        lastModified: Number.NaN,
      })
    ).toEqual({ type: "refetchEvaluation" });
  });
});

describe("OfrepEventStreamClient", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("sends SSE headers and resumes with Last-Event-ID after reconnecting", async () => {
    const encoder = new TextEncoder();
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const streams: Array<{ push: (chunk: string) => void; close: () => void }> =
      [];
    const fetchImpl = jest.fn(
      async (input: unknown, init: RequestInit = {}) => {
        calls.push({
          url: String(input),
          headers: (init.headers ?? {}) as Record<string, string>,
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
        return new Response(body as unknown as BodyInit, { status: 200 });
      }
    ) as unknown as typeof fetch;
    const onRefetch = jest.fn();
    const onReconnect = jest.fn();
    const client = new OfrepEventStreamClient({
      fetchImpl,
      headers: { Authorization: "Bearer test" },
      baseUrl: "https://events.test",
      onRefetch,
      onReconnect,
      reconnectDelayMs: 0,
      maxReconnectDelayMs: 0,
    });

    await client.connect([
      {
        type: "sse",
        url: "https://events.test/stream",
        inactivityDelaySec: 120,
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers).toMatchObject({
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      Authorization: "Bearer test",
    });

    streams[0].push(
      'id: 42\nevent: refetchEvaluation\ndata: {"type":"refetchEvaluation"}\n\n'
    );
    await waitFor(() => onRefetch.mock.calls.length === 1);
    streams[0].close();

    await waitFor(() => calls.length >= 2);
    expect(calls[1].headers["Last-Event-ID"]).toBe("42");
    expect(onReconnect).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("closes an inactive stream and reports inactivity", async () => {
    jest.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchImpl = jest.fn(
      async (_input: unknown, init: RequestInit = {}) => {
        if (init.signal) signals.push(init.signal);
        const body = new ReadableStream<Uint8Array>({
          start() {
            // never produces data
          },
        });
        return new Response(body as unknown as BodyInit, { status: 200 });
      }
    ) as unknown as typeof fetch;
    const onInactivity = jest.fn();
    const client = new OfrepEventStreamClient({
      fetchImpl,
      baseUrl: "https://events.test",
      onRefetch: jest.fn(),
      onInactivity,
      inactivityDelaySec: 1,
      reconnect: false,
    });

    await client.connect([
      {
        type: "sse",
        url: "https://events.test/stream",
        inactivityDelaySec: 120,
      },
    ]);
    expect(client.isConnected).toBe(true);

    await jest.advanceTimersByTimeAsync(1000);
    expect(onInactivity).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(true);
    expect(client.active).toEqual([]);
    client.close();
  });

  it("reopens an inactive connection on a later connect()", async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start() {
          // never produces data
        },
      });
      return new Response(body as unknown as BodyInit, { status: 200 });
    }) as unknown as typeof fetch;
    const client = new OfrepEventStreamClient({
      fetchImpl,
      baseUrl: "https://events.test",
      onRefetch: jest.fn(),
      inactivityDelaySec: 1,
      reconnect: false,
    });
    const streams = [
      {
        type: "sse" as const,
        url: "https://events.test/stream",
        inactivityDelaySec: 120,
      },
    ];

    await client.connect(streams);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(client.isConnected).toBe(false);

    await client.connect(streams);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(client.isConnected).toBe(true);
    client.close();
  });

  it("retries failed connections with exponential backoff capped at maxReconnectDelayMs", async () => {
    jest.useFakeTimers();
    const fetchImpl = jest.fn(async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const onError = jest.fn();
    const client = new OfrepEventStreamClient({
      fetchImpl,
      baseUrl: "https://events.test",
      onRefetch: jest.fn(),
      onError,
      reconnect: true,
      reconnectDelayMs: 100,
      maxReconnectDelayMs: 250,
    });

    await client.connect([
      {
        type: "sse",
        url: "https://events.test/stream",
        inactivityDelaySec: 120,
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(99);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(199);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(3);

    client.close();
  });

  it("rejects disallowed stream URLs and strips sensitive headers cross-origin", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      redirect?: RequestRedirect;
    }> = [];
    const fetchImpl = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      calls.push({
        url: String(input),
        headers: (init.headers ?? {}) as Record<string, string>,
        redirect: init.redirect,
      });
      return new Response(
        new ReadableStream<Uint8Array>({ start() {} }) as unknown as BodyInit,
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const onError = jest.fn();
    const client = new OfrepEventStreamClient({
      fetchImpl,
      baseUrl: "https://flags.test",
      allowedOrigins: ["https://stream.test"],
      headers: {
        Authorization: "Bearer provider-secret",
        "X-Api-Key": "api-secret",
        Cookie: "session=secret",
        "X-Custom": "safe",
      },
      onRefetch: jest.fn(),
      onError,
      reconnect: false,
    });

    await client.connect([
      {
        type: "sse",
        url: "http://169.254.169.254/latest/meta-data",
        inactivityDelaySec: 120,
      },
      {
        type: "sse",
        url: "https://evil.test/stream",
        inactivityDelaySec: 120,
      },
      {
        type: "sse",
        url: "file:///etc/passwd",
        inactivityDelaySec: 120,
      },
      {
        type: "sse",
        url: "https://stream.test/stream",
        inactivityDelaySec: 120,
      },
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(calls[0].url).toBe("https://stream.test/stream");
    expect(calls[0].redirect).toBe("error");
    expect(calls[0].headers["Authorization"]).toBeUndefined();
    expect(calls[0].headers["X-Api-Key"]).toBeUndefined();
    expect(calls[0].headers["Cookie"]).toBeUndefined();
    expect(calls[0].headers).toMatchObject({
      Accept: "text/event-stream",
      "X-Custom": "safe",
    });
    expect(onError).toHaveBeenCalled();
    expect(
      onError.mock.calls.every(
        ([error]) =>
          !String((error as Error)?.message ?? error).includes("169.254")
      )
    ).toBe(true);
    client.close();
  });

  it("strips newly covered credential, secret, key, token and session headers cross-origin while preserving custom headers", async () => {
    const calls: Array<{ headers: Record<string, string> }> = [];
    const fetchImpl = jest.fn(
      async (_input: unknown, init: RequestInit = {}) => {
        calls.push({ headers: (init.headers ?? {}) as Record<string, string> });
        return new Response(
          new ReadableStream<Uint8Array>({ start() {} }) as unknown as BodyInit,
          { status: 200 }
        );
      }
    ) as unknown as typeof fetch;
    const client = new OfrepEventStreamClient({
      fetchImpl,
      baseUrl: "https://flags.test",
      allowedOrigins: ["https://stream.test"],
      headers: {
        "x-subscription-key": "subscription-secret",
        "ocp-apim-subscription-key": "apim-secret",
        "private-token": "private-secret",
        "x-goog-api-key": "goog-secret",
        "x-amz-security-token": "amz-secret",
        "x-functions-key": "functions-secret",
        "x-session-id": "session-secret",
        "X-Signature": "signature-secret",
        "X-Secret": "secret-value",
        "X-Password": "password-value",
        "X-Credential": "credential-value",
        "X-Trace": "trace-ok",
        "X-Custom": "custom-ok",
      },
      onRefetch: jest.fn(),
      onError: jest.fn(),
      reconnect: false,
    });

    await client.connect([
      {
        type: "sse",
        url: "https://stream.test/stream",
        inactivityDelaySec: 120,
      },
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const headers = calls[0].headers;
    for (const key of [
      "x-subscription-key",
      "ocp-apim-subscription-key",
      "private-token",
      "x-goog-api-key",
      "x-amz-security-token",
      "x-functions-key",
      "x-session-id",
      "X-Signature",
      "X-Secret",
      "X-Password",
      "X-Credential",
    ]) {
      expect(headers[key]).toBeUndefined();
    }
    expect(headers).toMatchObject({
      Accept: "text/event-stream",
      "X-Trace": "trace-ok",
      "X-Custom": "custom-ok",
    });
    client.close();
  });
});

describe("OfrepProvider eventStreams", () => {
  it("parses eventStreams from bulk and single responses and polling mode does not open SSE", async () => {
    const sseFetch = jest.fn() as unknown as typeof fetch;
    const bulkFetch = jest.fn(async () =>
      jsonResponse(200, {
        flags: [{ key: "alpha", value: true }],
        eventStreams: [
          {
            type: "sse",
            endpoint: { requestUri: "/ofrep/v1/events?token=abc" },
            inactivityDelaySec: 0,
          },
        ],
      })
    ) as unknown as typeof fetch;
    const bulkProvider = new OfrepProvider({
      baseUrl: "https://flags.test/ofrep/v1",
      fetchImpl: bulkFetch,
      eventStreamFetchImpl: sseFetch,
    });

    await bulkProvider.snapshot({ targetingKey: "u1" });
    expect(bulkProvider.eventStreams).toEqual([
      {
        type: "sse",
        url: "https://flags.test/ofrep/v1/events?token=abc",
        inactivityDelaySec: OFREP_SSE_INACTIVITY_DELAY_SEC,
      },
    ]);
    expect(bulkProvider.sseConnected).toBe(false);
    expect(sseFetch).not.toHaveBeenCalled();

    const singleFetch = jest.fn(async () =>
      jsonResponse(200, {
        key: "alpha",
        value: true,
        reason: "STATIC",
        eventStreams: [
          {
            type: "sse",
            url: "https://stream.test/sse",
            inactivityDelaySec: 5,
          },
        ],
      })
    ) as unknown as typeof fetch;
    const singleProvider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl: singleFetch,
      eventStreamFetchImpl: sseFetch,
    });
    await expect(
      singleProvider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });
    expect(singleProvider.eventStreams).toEqual([
      {
        type: "sse",
        url: "https://stream.test/sse",
        inactivityDelaySec: 5,
      },
    ]);
    expect(sseFetch).not.toHaveBeenCalled();
  });

  it("sse mode connects, ignores unknown/malformed frames, re-fetches with SSE query metadata and emits invalidation", async () => {
    const evalCalls: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];
    let version = 1;
    const fetchImpl = jest.fn(
      async (input: unknown, init: RequestInit = {}) => {
        evalCalls.push({
          url: String(input),
          body: init.body ? JSON.parse(String(init.body)) : {},
        });
        if (version === 1) {
          return jsonResponse(
            200,
            {
              flags: [{ key: "alpha", value: { enabled: true } }],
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
        return jsonResponse(
          200,
          {
            flags: [{ key: "alpha", value: { enabled: false } }],
            eventStreams: [
              {
                type: "sse",
                url: "https://stream.test/events?token=secret",
              },
            ],
          },
          { ETag: '"v2"' }
        );
      }
    ) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const onInvalidation = jest.fn();
    const onError = jest.fn();
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamHeaders: { "X-Stream": "yes" },
      eventStreamReconnect: false,
      onInvalidation,
      onError,
    });

    await provider.initialize({ targetingKey: "u1" });
    await waitFor(
      () =>
        eventStreamFetch.calls.length === 1 && provider.sseConnected
    );
    expect(provider.eventStreams).toHaveLength(1);
    expect(eventStreamFetch.calls[0].url).toBe(
      "https://stream.test/events?token=secret"
    );
    expect(eventStreamFetch.calls[0].headers).toMatchObject({
      Accept: "text/event-stream",
      "X-Stream": "yes",
    });

    const subscriber = jest.fn();
    const unsubscribe = provider.subscribe(subscriber);
    eventStreamFetch.streams[0].push(
      ': keepalive\n\nevent: unknown\ndata: {"type":"other"}\n\ndata: not-json\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(evalCalls).toHaveLength(1);
    expect(onInvalidation).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    version = 2;
    eventStreamFetch.streams[0].push(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e2","lastModified":12345}\n\n'
    );
    await waitFor(() => onInvalidation.mock.calls.length === 1);
    expect(evalCalls).toHaveLength(2);
    const bulkUrl = new URL(evalCalls[1].url);
    expect(bulkUrl.pathname).toBe("/ofrep/v1/evaluate/flags");
    expect(bulkUrl.searchParams.get("flagConfigEtag")).toBe("e2");
    expect(bulkUrl.searchParams.get("flagConfigLastModified")).toBe("12345");
    expect(evalCalls[1].body).toEqual({
      context: { targetingKey: "u1" },
    });
    expect(onInvalidation.mock.calls[0][0]).toMatchObject({
      type: "invalidation",
      source: "ofrep-sse",
      reason: "invalidation",
      etag: "e2",
      lastModified: 12345,
    });
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(subscriber.mock.calls[0][0]).toMatchObject({
      source: "ofrep-sse",
      reason: "invalidation",
    });

    provider.stop();
    expect(provider.sseConnected).toBe(false);
    expect(eventStreamFetch.calls[0].signal?.aborted).toBe(true);
    unsubscribe();
    await provider.shutdown();
  });

  it("ignores non-HTTP and cross-origin eventStreams by default", async () => {
    const sseFetch = jest.fn() as unknown as typeof fetch;
    const evalFetch = jest.fn(async () =>
      jsonResponse(200, {
        flags: [],
        eventStreams: [
          { type: "sse", url: "http://169.254.169.254/latest/meta-data" },
          { type: "sse", url: "http://127.0.0.1:9999/internal" },
          { type: "sse", url: "file:///etc/passwd" },
          { type: "sse", url: "ftp://flags.test/events" },
          { type: "sse", url: "https://evil.test/events" },
        ],
      })
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      fetchImpl: evalFetch,
      changeDetection: "sse",
      eventStreamFetchImpl: sseFetch,
      headers: { Authorization: "Bearer provider-secret" },
      eventStreamReconnect: false,
    });

    await provider.snapshot();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(provider.eventStreams).toEqual([]);
    expect(sseFetch).not.toHaveBeenCalled();
    expect(provider.sseConnected).toBe(false);
    await provider.shutdown();
  });

  it("never forwards sensitive provider headers to allowlisted cross-origin streams", async () => {
    const eventStreamFetch = createEventStreamFetch();
    const evalFetch = jest.fn(async () =>
      jsonResponse(200, {
        flags: [],
        eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
      })
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      fetchImpl: evalFetch,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamAllowedOrigins: ["https://stream.test"],
      headers: {
        Authorization: "Bearer provider-secret",
        "X-Api-Key": "api-secret",
        "x-subscription-key": "subscription-secret",
        "ocp-apim-subscription-key": "apim-secret",
        "private-token": "private-secret",
        "x-goog-api-key": "goog-secret",
        "x-amz-security-token": "amz-secret",
        "x-functions-key": "functions-secret",
        "X-Trace": "trace-ok",
      },
      eventStreamReconnect: false,
    });

    await provider.snapshot();
    await waitFor(
      () => eventStreamFetch.calls.length === 1 && provider.sseConnected
    );
    expect(eventStreamFetch.calls[0].headers["Authorization"]).toBeUndefined();
    expect(eventStreamFetch.calls[0].headers["X-Api-Key"]).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["x-subscription-key"]
    ).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["ocp-apim-subscription-key"]
    ).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["private-token"]
    ).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["x-goog-api-key"]
    ).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["x-amz-security-token"]
    ).toBeUndefined();
    expect(
      eventStreamFetch.calls[0].headers["x-functions-key"]
    ).toBeUndefined();
    expect(eventStreamFetch.calls[0].headers).toMatchObject({
      Accept: "text/event-stream",
      "X-Trace": "trace-ok",
    });
    await provider.shutdown();
  });

  it("changeDetection none never opens an SSE connection", async () => {
    const sseFetch = jest.fn() as unknown as typeof fetch;
    const evalFetch = jest.fn(async () =>
      jsonResponse(200, {
        flags: [],
        eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
      })
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl: evalFetch,
      changeDetection: "none",
      eventStreamFetchImpl: sseFetch,
    });

    await provider.snapshot();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sseFetch).not.toHaveBeenCalled();
    expect(provider.sseConnected).toBe(false);
    await provider.shutdown();
  });

  it("does not leak SSE stream URLs in error messages", async () => {
    const onError = jest.fn();
    const secretUrl = "https://stream.test/events?token=super-secret";
    const evalFetch = jest.fn(async () =>
      jsonResponse(200, {
        flags: [],
        eventStreams: [{ type: "sse", url: secretUrl }],
      })
    ) as unknown as typeof fetch;
    const sseFetch = jest.fn(
      async () => new Response(null, { status: 500 })
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl: evalFetch,
      changeDetection: "sse",
      eventStreamFetchImpl: sseFetch,
      eventStreamReconnect: false,
      onError,
    });

    await provider.snapshot();
    await waitFor(() => onError.mock.calls.length >= 1);
    const error = onError.mock.calls[0][0] as Error;
    expect(error.message).toContain("HTTP 500");
    expect(error.message).not.toContain("super-secret");
    expect(error.message).not.toContain(secretUrl);
    await provider.shutdown();
  });

  it("uses a custom parseEventData parser and re-fetches with its metadata", async () => {
    const evalCalls: string[] = [];
    const fetchImpl = jest.fn(async (input: unknown) => {
      const url = String(input);
      evalCalls.push(url);
      if (evalCalls.length === 1) {
        return jsonResponse(200, {
          flags: [{ key: "alpha", value: true }],
          eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
        });
      }
      return jsonResponse(200, {
        flags: [{ key: "alpha", value: false }],
        eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
      });
    }) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const parseEventData = jest.fn(
      (raw: string, stream: { url: string }) => ({
        type: "refetchEvaluation",
        etag: `${raw}:${stream.url}`,
      })
    );
    const onInvalidation = jest.fn();
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamReconnect: false,
      parseEventData,
      onInvalidation,
    });

    await provider.initialize();
    await waitFor(() => provider.sseConnected);
    eventStreamFetch.streams[0].push("data: custom-payload\n\n");
    await waitFor(() => onInvalidation.mock.calls.length === 1);
    expect(parseEventData).toHaveBeenCalledWith("custom-payload", {
      type: "sse",
      url: "https://stream.test/events",
      inactivityDelaySec: 120,
    });
    expect(new URL(evalCalls[1]).searchParams.get("flagConfigEtag")).toBe(
      "custom-payload:https://stream.test/events"
    );
    await provider.shutdown();
  });

  it("coalesces concurrent refetch events into one in-flight snapshot", async () => {
    let bulkCalls = 0;
    let releaseSecond: (() => void) | undefined;
    const fetchImpl = jest.fn(async () => {
      bulkCalls += 1;
      if (bulkCalls === 1) {
        return jsonResponse(200, {
          flags: [{ key: "alpha", value: true }],
          eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
        });
      }
      if (bulkCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
        return jsonResponse(200, {
          flags: [{ key: "alpha", value: false }],
          eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
        });
      }
      return jsonResponse(200, {
        flags: [{ key: "alpha", value: true }],
        eventStreams: [{ type: "sse", url: "https://stream.test/events" }],
      });
    }) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const onInvalidation = jest.fn();
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamReconnect: false,
      onInvalidation,
    });

    await provider.snapshot();
    await waitFor(() => provider.sseConnected);
    eventStreamFetch.streams[0].push(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e2"}\n\n' +
        'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e3"}\n\n'
    );
    await waitFor(() => bulkCalls === 2);
    expect(releaseSecond).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bulkCalls).toBe(2);
    releaseSecond!();
    await waitFor(() => onInvalidation.mock.calls.length === 1);
    expect(bulkCalls).toBe(2);

    eventStreamFetch.streams[0].push(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e4"}\n\n'
    );
    await waitFor(() => bulkCalls === 3);
    expect(onInvalidation).toHaveBeenCalledTimes(2);
    await provider.shutdown();
  });

  it("reconnects with an unconditional refetch without If-None-Match or SSE query params and shutdown closes streams", async () => {
    const evalCalls: Array<{
      url: string;
      headers: Record<string, string>;
    }> = [];
    const fetchImpl = jest.fn(
      async (input: unknown, init: RequestInit = {}) => {
        evalCalls.push({
          url: String(input),
          headers: (init.headers ?? {}) as Record<string, string>,
        });
        return jsonResponse(
          200,
          {
            flags: [{ key: "alpha", value: evalCalls.length === 1 }],
            eventStreams: [
              { type: "sse", url: "https://stream.test/events?token=a" },
            ],
          },
          { ETag: '"v1"' }
        );
      }
    ) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamReconnect: true,
      eventStreamReconnectDelayMs: 0,
    });

    await provider.snapshot({ targetingKey: "u1" });
    await waitFor(
      () => provider.sseConnected && eventStreamFetch.calls.length >= 1
    );
    expect(evalCalls).toHaveLength(1);

    eventStreamFetch.streams[0].close();
    await waitFor(() => evalCalls.length >= 2);
    const reconnectRequest = evalCalls[1];
    expect(reconnectRequest.headers["If-None-Match"]).toBeUndefined();
    expect(reconnectRequest.url).not.toContain("flagConfigEtag");
    expect(reconnectRequest.url).not.toContain("flagConfigLastModified");

    await provider.shutdown();
    expect(provider.sseConnected).toBe(false);
    expect(
      eventStreamFetch.calls[eventStreamFetch.calls.length - 1].signal?.aborted
    ).toBe(true);
  });

  it("primes sse mode on initialize, re-snapshots on context change and keeps polling initialize lazy", async () => {
    const evalCalls: Array<{
      url: string;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }> = [];
    const fetchImpl = jest.fn(
      async (input: unknown, init: RequestInit = {}) => {
        evalCalls.push({
          url: String(input),
          body: init.body ? JSON.parse(String(init.body)) : {},
          headers: (init.headers ?? {}) as Record<string, string>,
        });
        return jsonResponse(
          200,
          {
            flags: [{ key: "alpha", value: true }],
            eventStreams: [
              { type: "sse", url: "https://stream.test/events" },
            ],
          },
          { ETag: '"v1"' }
        );
      }
    ) as unknown as typeof fetch;
    const eventStreamFetch = createEventStreamFetch();
    const sseProvider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
      changeDetection: "sse",
      eventStreamFetchImpl: eventStreamFetch.fetchImpl,
      eventStreamReconnect: false,
    });

    await sseProvider.initialize({ targetingKey: "u1" });
    expect(evalCalls).toHaveLength(1);
    await waitFor(() => sseProvider.sseConnected);
    await sseProvider.onContextChanged({}, { targetingKey: "u2" });
    expect(evalCalls).toHaveLength(2);
    expect(evalCalls[1].body).toEqual({
      context: { targetingKey: "u2" },
    });

    await sseProvider.refresh();
    expect(evalCalls).toHaveLength(3);
    expect(evalCalls[2].headers["If-None-Match"]).toBeUndefined();
    expect(evalCalls[2].url).not.toContain("flagConfigEtag");
    expect(evalCalls[2].url).not.toContain("flagConfigLastModified");
    await sseProvider.shutdown();

    const pollingFetch = jest.fn(async () =>
      jsonResponse(200, { flags: [], eventStreams: [] })
    ) as unknown as typeof fetch;
    const pollingProvider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl: pollingFetch,
    });
    await pollingProvider.initialize({ targetingKey: "u1" });
    expect(pollingFetch).not.toHaveBeenCalled();
    await pollingProvider.onContextChanged({}, { targetingKey: "u2" });
    expect(pollingFetch).not.toHaveBeenCalled();
  });

  it("rejects bulk outages without serving stale cache but serves server-validated 304 as CACHED", async () => {
    let mode: "ok" | "error" | "not-modified" = "ok";
    const requests: Array<{ headers: Record<string, string> }> = [];
    const fetchImpl = jest.fn(
      async (_input: unknown, init: RequestInit = {}) => {
        requests.push({
          headers: (init.headers ?? {}) as Record<string, string>,
        });
        if (mode === "error") return jsonResponse(500);
        if (mode === "not-modified") return jsonResponse(304);
        return jsonResponse(
          200,
          { flags: [{ key: "alpha", value: true }], eventStreams: [] },
          { ETag: '"v1"' }
        );
      }
    ) as unknown as typeof fetch;
    const provider = new OfrepProvider({
      baseUrl: "https://flags.test",
      eventStreamAllowedOrigins: ["https://stream.test"],
      fetchImpl,
    });

    await expect(provider.snapshot()).resolves.toMatchObject({
      alpha: { value: true },
    });

    mode = "error";
    await expect(provider.snapshot()).rejects.toThrow(/HTTP 500/);

    mode = "not-modified";
    const cached = await provider.snapshot();
    expect(cached.alpha).toMatchObject({ value: true, reason: "CACHED" });
    expect(requests[2].headers["If-None-Match"]).toBe('"v1"');
  });

  it("returns fail-closed single-evaluation errors with the caller default", async () => {
    let mode: "ok" | "500" | "404" | "400" | "network" = "ok";
    const fetchImpl = jest.fn(async () => {
      if (mode === "network") throw new Error("timed out");
      if (mode === "500") return jsonResponse(500);
      if (mode === "404") return jsonResponse(404);
      if (mode === "400") return jsonResponse(400);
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
    });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    mode = "500";
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "OFREP HTTP 500",
    });

    mode = "404";
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });

    mode = "400";
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "INVALID_CONTEXT",
    });

    mode = "network";
    await expect(
      provider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "timed out",
    });
  });
});
