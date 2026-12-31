import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  OfrepProvider,
  type EvaluationContext,
  type OfrepProviderOptions,
} from "../../src/feature-flags";
import { OfrepTestServer } from "../helpers/ofrep/server";
import { OFREP_FLAGS_FIXTURE } from "../fixtures/ofrep/flags.fixture";
import { OFREP_CONTEXT_FIXTURE } from "../fixtures/ofrep/context.fixture";

let server: OfrepTestServer;
let providers: OfrepProvider[] = [];

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function cloneFlags(): typeof OFREP_FLAGS_FIXTURE {
  return JSON.parse(
    JSON.stringify(OFREP_FLAGS_FIXTURE)
  ) as typeof OFREP_FLAGS_FIXTURE;
}

function headerValue(
  headers: Record<string, unknown>,
  name: string
): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? value[0] : undefined;
  }
  return typeof value === "string" ? value : undefined;
}

function createProvider(
  options: Partial<OfrepProviderOptions> = {}
): OfrepProvider {
  const provider = new OfrepProvider({
    baseUrl: server.baseUrl,
    ...options,
  });
  providers.push(provider);
  return provider;
}

beforeEach(async () => {
  server = new OfrepTestServer({ flags: cloneFlags() });
  await server.start();
  providers = [];
});

afterEach(async () => {
  const active = providers;
  providers = [];
  await Promise.allSettled(active.map((provider) => provider.shutdown()));
  await server.stop();
});

describe("OFREP 0.4 conformance: endpoints and transport", () => {
  it("sends single evaluations to the key endpoint with URL-encoded key, JSON body, and standard/custom headers", async () => {
    server.setFlag({
      key: "flag with/slash",
      value: "encoded-value",
      reason: "STATIC",
      variant: "encoded",
    });
    const provider = createProvider({
      headers: {
        "X-Custom-Header": "custom-value",
        Authorization: "Bearer test-token",
      },
    });

    const result = await provider.resolveStringEvaluation(
      "flag with/slash",
      "fallback",
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: "encoded-value",
      reason: "STATIC",
      variant: "encoded",
    });
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request.method).toBe("POST");
    expect(request.pathname).toBe(
      "/ofrep/v1/evaluate/flags/flag%20with%2Fslash"
    );
    expect(headerValue(request.headers, "Content-Type")).toBe(
      "application/json"
    );
    expect(headerValue(request.headers, "Accept")).toBe("application/json");
    expect(headerValue(request.headers, "X-Custom-Header")).toBe(
      "custom-value"
    );
    expect(headerValue(request.headers, "Authorization")).toBe(
      "Bearer test-token"
    );
    expect(request.body).toEqual({ context: OFREP_CONTEXT_FIXTURE });
    expect(request.context).toEqual(OFREP_CONTEXT_FIXTURE);
  });

  it("sends bulk evaluations to the bulk endpoint with context forwarded verbatim and custom headers", async () => {
    const provider = createProvider({
      headers: { "X-Custom-Header": "bulk-custom" },
    });

    const snapshot = await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    expect(snapshot.boolFlag.value).toBe(true);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request.method).toBe("POST");
    expect(request.pathname).toBe("/ofrep/v1/evaluate/flags");
    expect(headerValue(request.headers, "Content-Type")).toBe(
      "application/json"
    );
    expect(headerValue(request.headers, "Accept")).toBe("application/json");
    expect(headerValue(request.headers, "X-Custom-Header")).toBe(
      "bulk-custom"
    );
    expect(request.body).toEqual({ context: OFREP_CONTEXT_FIXTURE });
    expect(request.context).toEqual(OFREP_CONTEXT_FIXTURE);
  });
});

describe("OFREP 0.4 conformance: types", () => {
  it("resolves boolean, string, integer, and float values through typed single resolvers", async () => {
    const provider = createProvider();

    const boolResult = await provider.resolveBooleanEvaluation(
      "boolFlag",
      false,
      OFREP_CONTEXT_FIXTURE
    );
    expect(boolResult).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
      variant: "on",
      flagMetadata: { source: "fixture", tier: 1, enabled: true },
    });

    const stringResult = await provider.resolveStringEvaluation(
      "stringFlag",
      "fallback",
      OFREP_CONTEXT_FIXTURE
    );
    expect(stringResult).toMatchObject({
      value: "hello-world",
      reason: "STATIC",
      variant: "greeting",
      flagMetadata: { source: "fixture" },
    });

    const integerResult = await provider.resolveNumberEvaluation(
      "integerFlag",
      0,
      OFREP_CONTEXT_FIXTURE
    );
    expect(integerResult).toMatchObject({
      value: 42,
      reason: "SPLIT",
      variant: "int-42",
    });
    expect(Number.isInteger(integerResult.value)).toBe(true);

    const floatResult = await provider.resolveNumberEvaluation(
      "floatFlag",
      0,
      OFREP_CONTEXT_FIXTURE
    );
    expect(floatResult).toMatchObject({
      value: 3.5,
      reason: "TARGETING_MATCH",
      variant: "float-3_5",
    });
  });

  it("resolves object values through the object resolver", async () => {
    const provider = createProvider();

    const result = await provider.resolveObjectEvaluation(
      "objectFlag",
      { fallback: true },
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: {
        enabled: true,
        levels: [1, 2, 3],
        nested: { label: "object" },
      },
      reason: "STATIC",
      variant: "object-variant",
      flagMetadata: { source: "fixture" },
    });
  });

  it("preserves all spec evaluation reasons", async () => {
    const provider = createProvider();
    const expectations: Array<[string, string]> = [
      ["stringFlag", "STATIC"],
      ["boolFlag", "TARGETING_MATCH"],
      ["integerFlag", "SPLIT"],
      ["disabledFlag", "DISABLED"],
      ["unknownReasonFlag", "UNKNOWN"],
    ];

    for (const [key, reason] of expectations) {
      const result = await provider.resolveEvaluation(
        key,
        OFREP_CONTEXT_FIXTURE
      );
      expect(result.reason).toBe(reason);
    }
  });

  it("returns every value type plus mixed success/failure items from bulk snapshot", async () => {
    const provider = createProvider();

    const snapshot = await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    expect(snapshot.boolFlag.value).toBe(true);
    expect(snapshot.stringFlag.value).toBe("hello-world");
    expect(snapshot.integerFlag.value).toBe(42);
    expect(snapshot.floatFlag.value).toBe(3.5);
    expect(snapshot.objectFlag.value).toEqual({
      enabled: true,
      levels: [1, 2, 3],
      nested: { label: "object" },
    });
    expect(snapshot.targetingKeyMissingFlag).toMatchObject({
      value: undefined,
      reason: "ERROR",
      errorCode: "TARGETING_KEY_MISSING",
      errorMessage: "targetingKey is required",
      flagMetadata: { retryable: false, code: 42 },
    });
    expect(snapshot.unknownCodeFlag).toMatchObject({
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "unknown error code",
    });
    expect(snapshot.codeDefaultFlag).toMatchObject({
      value: undefined,
      reason: "DEFAULT",
      variant: "code-default",
      flagMetadata: { source: "fixture", fallback: true },
    });
  });

  it("falls back to caller defaults with TYPE_MISMATCH when the server value type disagrees", async () => {
    const provider = createProvider();

    await expect(
      provider.resolveBooleanEvaluation(
        "stringFlag",
        false,
        OFREP_CONTEXT_FIXTURE
      )
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "TYPE_MISMATCH",
    });
    await expect(
      provider.resolveNumberEvaluation(
        "boolFlag",
        7,
        OFREP_CONTEXT_FIXTURE
      )
    ).resolves.toMatchObject({
      value: 7,
      reason: "ERROR",
      errorCode: "TYPE_MISMATCH",
    });
  });

  it("rejects arrays and non-object values through the object resolver", async () => {
    server.setFlag({
      key: "arrayValueFlag",
      value: [1, 2, 3],
      reason: "STATIC",
    });
    server.setFlag({
      key: "nullValueFlag",
      value: null,
      reason: "STATIC",
    });
    const provider = createProvider();
    const fallback = { safe: true };

    await expect(
      provider.resolveObjectEvaluation(
        "arrayValueFlag",
        fallback,
        OFREP_CONTEXT_FIXTURE
      )
    ).resolves.toMatchObject({
      value: fallback,
      reason: "ERROR",
      errorCode: "TYPE_MISMATCH",
    });
    await expect(
      provider.resolveObjectEvaluation(
        "stringFlag",
        fallback,
        OFREP_CONTEXT_FIXTURE
      )
    ).resolves.toMatchObject({
      value: fallback,
      reason: "ERROR",
      errorCode: "TYPE_MISMATCH",
    });
    await expect(
      provider.resolveObjectEvaluation(
        "nullValueFlag",
        fallback,
        OFREP_CONTEXT_FIXTURE
      )
    ).resolves.toMatchObject({
      value: fallback,
      reason: "ERROR",
      errorCode: "TYPE_MISMATCH",
    });
  });
});

describe("OFREP 0.4 conformance: field mapping", () => {
  it("maps errorDetails to errorMessage and metadata to flagMetadata on single 200 failure items", async () => {
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "targetingKeyMissingFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "TARGETING_KEY_MISSING",
      errorMessage: "targetingKey is required",
      flagMetadata: { retryable: false, code: 42 },
    });
  });

  it("preserves known failure errorCodes and maps unknown codes to GENERAL on single and bulk responses", async () => {
    const provider = createProvider();
    const known: Array<[string, string, string]> = [
      [
        "targetingKeyMissingFlag",
        "TARGETING_KEY_MISSING",
        "targetingKey is required",
      ],
      [
        "parseErrorFlag",
        "PARSE_ERROR",
        "could not parse the evaluation",
      ],
      ["invalidContextFlag", "INVALID_CONTEXT", "invalid evaluation context"],
      ["generalErrorFlag", "GENERAL", "general evaluation failure"],
      [
        "flagNotFoundFailureFlag",
        "FLAG_NOT_FOUND",
        "failure item reports flag not found",
      ],
    ];

    for (const [key, code, message] of known) {
      const result = await provider.resolveEvaluation(
        key,
        OFREP_CONTEXT_FIXTURE
      );
      expect(result).toMatchObject({
        reason: "ERROR",
        errorCode: code,
        errorMessage: message,
      });
    }
    await expect(
      provider.resolveEvaluation("unknownCodeFlag", OFREP_CONTEXT_FIXTURE)
    ).resolves.toMatchObject({
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "unknown error code",
    });

    const snapshot = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(snapshot.flagNotFoundFailureFlag).toMatchObject({
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
      errorMessage: "failure item reports flag not found",
    });
    expect(snapshot.parseErrorFlag).toMatchObject({
      reason: "ERROR",
      errorCode: "PARSE_ERROR",
      errorMessage: "could not parse the evaluation",
      flagMetadata: { retryable: false },
    });
    expect(snapshot.unknownCodeFlag).toMatchObject({
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "unknown error code",
    });
  });

  it("maps errorDetails and metadata on 404 error bodies", async () => {
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "missingFlagKey",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
      errorMessage: "flag 'missingFlagKey' not found",
      flagMetadata: { server: "ofrep-0.4-test-server" },
    });
  });

  it("maps errorDetails and metadata on 400 error bodies", async () => {
    server.enqueueFailure({
      status: 400,
      errorCode: "TARGETING_KEY_MISSING",
      errorDetails: "context needs a targetingKey",
      metadata: { requestId: "req-400" },
    });
    const provider = createProvider();

    const result = await provider.resolveStringEvaluation(
      "stringFlag",
      "fallback",
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: "fallback",
      reason: "ERROR",
      errorCode: "TARGETING_KEY_MISSING",
      errorMessage: "context needs a targetingKey",
      flagMetadata: { requestId: "req-400" },
    });
  });

  it("maps errorDetails and metadata on 500 error bodies", async () => {
    server.enqueueFailure({
      status: 500,
      errorDetails: "upstream exploded",
      metadata: { requestId: "req-500" },
    });
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "upstream exploded",
      flagMetadata: { requestId: "req-500" },
    });
  });
});

describe("OFREP 0.4 conformance: HTTP status handling", () => {
  it("returns 400 INVALID_CONTEXT from the stub for missing or invalid contexts", async () => {
    for (const body of [
      {},
      { context: null },
      { context: "not-an-object" },
      { context: [] },
    ]) {
      const response = await fetch(server.baseUrl + "/ofrep/v1/evaluate/flags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        errorCode: "INVALID_CONTEXT",
        errorDetails: expect.any(String),
      });
    }
  });

  it("maps an invalid context 400 to INVALID_CONTEXT with the caller default", async () => {
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      null as unknown as EvaluationContext
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "INVALID_CONTEXT",
      errorMessage:
        "evaluation request must include a context object",
    });
    expect(server.responseStatuses).toEqual([400]);
    expect(server.requests[0].body).toEqual({ context: null });
  });

  it("maps 400 payload errorCodes TARGETING_KEY_MISSING, PARSE_ERROR, and GENERAL", async () => {
    const provider = createProvider();

    for (const code of [
      "TARGETING_KEY_MISSING",
      "PARSE_ERROR",
      "GENERAL",
    ]) {
      server.enqueueFailure({
        status: 400,
        errorCode: code,
        errorDetails: `rejected: ${code}`,
        metadata: { code },
      });
      const result = await provider.resolveBooleanEvaluation(
        "boolFlag",
        true,
        OFREP_CONTEXT_FIXTURE
      );
      expect(result).toMatchObject({
        value: true,
        reason: "ERROR",
        errorCode: code,
        errorMessage: `rejected: ${code}`,
        flagMetadata: { code },
      });
    }
    expect(server.requests).toHaveLength(3);
  });

  it("maps 401 to GENERAL without retrying", async () => {
    server.enqueueFailure({
      status: 401,
      errorDetails: "bad token",
      metadata: { auth: "failed" },
    });
    const provider = createProvider({ retries: 3, retryDelayMs: 0 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "bad token",
      flagMetadata: { auth: "failed" },
    });
    expect(server.requests).toHaveLength(1);
  });

  it("maps 403 to GENERAL without retrying", async () => {
    server.enqueueFailure({
      status: 403,
      errorDetails: "forbidden resource",
      metadata: { auth: "forbidden" },
    });
    const provider = createProvider({ retries: 3, retryDelayMs: 0 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "forbidden resource",
      flagMetadata: { auth: "forbidden" },
    });
    expect(server.requests).toHaveLength(1);
  });

  it("retries 429 when retries > 0 then succeeds, ignoring Retry-After", async () => {
    server.enqueueFailure({
      status: 429,
      errorDetails: "slow down",
      headers: { "Retry-After": "3600" },
    });
    const provider = createProvider({ retries: 1, retryDelayMs: 0 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      false,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });
    expect(server.requests).toHaveLength(2);
    expect(server.responseStatuses).toEqual([429, 200]);
  });

  it("returns GENERAL after 429 retries are exhausted", async () => {
    server.enqueueFailure({
      status: 429,
      errorDetails: "first limit",
    });
    server.enqueueFailure({
      status: 429,
      errorDetails: "final limit",
      metadata: { attempt: 2 },
    });
    const provider = createProvider({ retries: 1, retryDelayMs: 0 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "final limit",
      flagMetadata: { attempt: 2 },
    });
    expect(server.requests).toHaveLength(2);
    expect(server.responseStatuses).toEqual([429, 429]);
  });

  it("maps 500 errorDetails to errorMessage", async () => {
    server.enqueueFailure({
      status: 500,
      errorDetails: "database offline",
      metadata: { requestId: "r-500" },
    });
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "database offline",
      flagMetadata: { requestId: "r-500" },
    });
    expect(server.requests).toHaveLength(1);
  });

  it("retries 500 when configured then succeeds", async () => {
    server.enqueueFailure({
      status: 500,
      errorDetails: "transient failure",
    });
    const provider = createProvider({ retries: 1, retryDelayMs: 0 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      false,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });
    expect(server.requests).toHaveLength(2);
    expect(server.responseStatuses).toEqual([500, 200]);
  });

  it("returns caller default + GENERAL when a single evaluation times out", async () => {
    server.delayMs = 250;
    const provider = createProvider({ timeoutMs: 25 });

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(result.errorMessage).toEqual(expect.any(String));
    expect(result.errorMessage?.length).toBeGreaterThan(0);
    expect(server.requests).toHaveLength(1);
  });

  it("rejects bulk evaluation when the request times out", async () => {
    server.delayMs = 250;
    const provider = createProvider({ timeoutMs: 25 });

    await expect(
      provider.snapshot(OFREP_CONTEXT_FIXTURE)
    ).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
  });
});

describe("OFREP 0.4 conformance: ETag and 304 reuse", () => {
  it("stores the bulk ETag, sends If-None-Match verbatim, and serves matching 304 as CACHED while retaining the validator", async () => {
    const provider = createProvider();

    const first = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(first.boolFlag).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });
    expect(server.etag).toBe('"ofrep-v1"');

    const second = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[1].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(second.boolFlag).toMatchObject({
      value: true,
      reason: "CACHED",
      variant: "on",
      flagMetadata: { source: "fixture", tier: 1, enabled: true },
    });
    expect(second.targetingKeyMissingFlag).toMatchObject({
      reason: "CACHED",
      errorCode: "TARGETING_KEY_MISSING",
      errorMessage: "targetingKey is required",
      flagMetadata: { retryable: false, code: 42 },
    });

    const third = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(third.boolFlag).toMatchObject({
      value: true,
      reason: "CACHED",
    });
    expect(server.responseStatuses).toEqual([200, 304, 304]);
  });

  it("uses a new ETag and replaces values when the flag configuration changes", async () => {
    const provider = createProvider();

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    server.setFlag({
      key: "boolFlag",
      value: false,
      reason: "TARGETING_MATCH",
      variant: "off",
      metadata: { source: "fixture" },
    });

    const second = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[1].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(second.boolFlag).toMatchObject({
      value: false,
      reason: "TARGETING_MATCH",
      variant: "off",
    });

    const third = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBe(server.etag);
    expect(third.boolFlag).toMatchObject({
      value: false,
      reason: "CACHED",
    });
    expect(server.responseStatuses).toEqual([200, 200, 304]);
  });

  it("omits If-None-Match on refresh() and unconditional snapshots", async () => {
    const provider = createProvider();

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    const refreshed = await provider.refresh(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[1].headers["if-none-match"]).toBeUndefined();
    expect(refreshed.boolFlag).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });

    const unconditional = await provider.snapshot(OFREP_CONTEXT_FIXTURE, {
      unconditional: true,
    });
    expect(server.requests[2].headers["if-none-match"]).toBeUndefined();
    expect(unconditional.boolFlag).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });
    expect(server.responseStatuses).toEqual([200, 200, 200]);

    const conditional = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[3].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(conditional.boolFlag).toMatchObject({
      value: true,
      reason: "CACHED",
    });
  });

  it("clears the stored ETag when a 200 bulk response omits ETag", async () => {
    const provider = createProvider();

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    server.omitEtag = true;

    const second = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[1].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(second.boolFlag).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });

    const third = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBeUndefined();
    expect(third.boolFlag).toMatchObject({
      value: true,
      reason: "TARGETING_MATCH",
    });
    expect(server.responseStatuses).toEqual([200, 200, 200]);
  });
});

describe("OFREP 0.4 conformance: robustness and malformed responses", () => {
  it("returns PARSE_ERROR with caller default for malformed JSON single responses", async () => {
    server.enqueueResponse({
      status: 200,
      rawBody: '{"key": "boolFlag"',
      headers: { "Content-Type": "application/json" },
    });
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "boolFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "PARSE_ERROR",
    });
    expect(result.errorMessage).toEqual(expect.any(String));
  });

  it("rejects malformed JSON bulk responses and keeps the cached snapshot and validator", async () => {
    const provider = createProvider();

    const first = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(first.boolFlag).toMatchObject({ value: true });

    server.enqueueResponse({
      status: 200,
      rawBody: "{not-json",
      headers: {
        "Content-Type": "application/json",
        ETag: '"malformed"',
      },
    });
    await expect(
      provider.snapshot(OFREP_CONTEXT_FIXTURE)
    ).rejects.toThrow(/not valid JSON/);

    const cached = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(cached.boolFlag).toMatchObject({
      value: true,
      reason: "CACHED",
    });
    expect(server.responseStatuses).toEqual([200, 200, 304]);
  });

  it("returns PARSE_ERROR with caller default for malformed single 200 schemas", async () => {
    const provider = createProvider();
    const cases: unknown[] = [
      "not-an-object",
      [],
      { value: true },
      { key: 42, value: true },
    ];

    for (const body of cases) {
      server.enqueueResponse({ status: 200, body });
      const result = await provider.resolveBooleanEvaluation(
        "boolFlag",
        true,
        OFREP_CONTEXT_FIXTURE
      );
      expect(result).toMatchObject({
        value: true,
        reason: "ERROR",
        errorCode: "PARSE_ERROR",
      });
      expect(result.errorMessage).toEqual(expect.any(String));
    }
    expect(server.requests).toHaveLength(cases.length);
  });

  it("rejects malformed bulk 200 schemas without poisoning the cached snapshot", async () => {
    const provider = createProvider();
    await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    const invalidBodies: Array<{ body: unknown; message: RegExp }> = [
      { body: [], message: /not a valid JSON object/ },
      { body: {}, message: /missing a flags array/ },
      { body: { flags: {} }, message: /missing a flags array/ },
      { body: { flags: null }, message: /missing a flags array/ },
      {
        body: { flags: [{ value: true }] },
        message: /invalid flag evaluation/,
      },
      { body: { flags: [null] }, message: /invalid flag evaluation/ },
    ];

    for (const entry of invalidBodies) {
      server.enqueueResponse({
        status: 200,
        body: entry.body,
        headers: { ETag: '"ofrep-v1"' },
      });
      await expect(
        provider.snapshot(OFREP_CONTEXT_FIXTURE)
      ).rejects.toThrow(entry.message);
      const cached = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
      expect(cached.boolFlag).toMatchObject({
        value: true,
        reason: "CACHED",
      });
    }
  });

  it("rejects bulk outages without serving stale cache while a server-validated 304 still returns CACHED", async () => {
    const provider = createProvider();

    const first = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(first.boolFlag).toMatchObject({ value: true });

    server.enqueueFailure({
      status: 500,
      errorDetails: "upstream outage",
    });
    await expect(
      provider.snapshot(OFREP_CONTEXT_FIXTURE)
    ).rejects.toThrow(/HTTP 500.*upstream outage/);
    expect(server.requests).toHaveLength(2);

    const cached = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(cached.boolFlag).toMatchObject({
      value: true,
      reason: "CACHED",
    });
    expect(server.responseStatuses).toEqual([200, 500, 304]);
  });

  it("includes server errorCode and errorDetails in bulk 400 rejection messages", async () => {
    server.enqueueFailure({
      status: 400,
      errorCode: "TARGETING_KEY_MISSING",
      errorDetails: "evaluation context requires targetingKey",
    });
    const provider = createProvider();

    await expect(
      provider.snapshot(OFREP_CONTEXT_FIXTURE)
    ).rejects.toThrow(
      /rejected the evaluation context: TARGETING_KEY_MISSING: evaluation context requires targetingKey/
    );
  });

  it("returns the caller default with reason DEFAULT for a single codeDefaultFlag", async () => {
    const provider = createProvider();

    const result = await provider.resolveBooleanEvaluation(
      "codeDefaultFlag",
      true,
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({
      value: true,
      reason: "DEFAULT",
      variant: "code-default",
      flagMetadata: { source: "fixture", fallback: true },
    });
    expect(result.errorCode).toBeUndefined();
  });

  it("keeps codeDefaultFlag value-less DEFAULT entries in bulk snapshots", async () => {
    const provider = createProvider();

    const snapshot = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    const entry = snapshot.codeDefaultFlag;

    expect(entry.value).toBeUndefined();
    expect(entry.reason).toBe("DEFAULT");
    expect(entry.variant).toBe("code-default");
    expect(entry.flagMetadata).toEqual({
      source: "fixture",
      fallback: true,
    });
  });
});

describe("OFREP 0.4 conformance: eventStreams", () => {
  it("parses and exposes eventStreams from bulk in default polling mode without opening SSE", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=bulk-token`;
    server.setEventStreams([
      { type: "sse", url: streamUrl },
      { type: "sse", url: streamUrl, inactivityDelaySec: 5 },
    ]);
    const provider = createProvider();

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    expect(provider.eventStreams).toEqual([
      {
        type: "sse",
        url: streamUrl,
        inactivityDelaySec: 120,
      },
    ]);
    expect(provider.sseConnected).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.sseConnections).toHaveLength(0);
  });

  it("accepts eventStreams on a single evaluation response without opening SSE in polling mode", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=single-token`;
    server.setFlag({
      key: "singleWithStreams",
      value: "ok",
      reason: "STATIC",
      eventStreams: [
        { type: "sse", url: streamUrl, inactivityDelaySec: 7 },
      ],
    });
    const provider = createProvider();

    const result = await provider.resolveStringEvaluation(
      "singleWithStreams",
      "fallback",
      OFREP_CONTEXT_FIXTURE
    );

    expect(result).toMatchObject({ value: "ok", reason: "STATIC" });
    expect(provider.eventStreams).toEqual([
      {
        type: "sse",
        url: streamUrl,
        inactivityDelaySec: 7,
      },
    ]);
    expect(provider.sseConnected).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.sseConnections).toHaveLength(0);
  });

  it("never opens SSE connections in changeDetection none mode", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=none-token`;
    server.setEventStreams([
      { type: "sse", url: streamUrl, inactivityDelaySec: 1 },
    ]);
    const provider = createProvider({ changeDetection: "none" });

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    expect(provider.eventStreams).toEqual([
      {
        type: "sse",
        url: streamUrl,
        inactivityDelaySec: 1,
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.sseConnections).toHaveLength(0);
    expect(provider.sseConnected).toBe(false);
  });

  it("resolves endpoint origin/requestUri forms and ignores unknown, malformed, and duplicate stream entries", async () => {
    const explicitUrl = `${server.baseUrl}/custom/events?token=explicit`;
    const endpointUrl = `${server.baseUrl}/ofrep/v1/events?token=endpoint`;
    const minimumDelayUrl = `${server.baseUrl}/ofrep/v1/events?token=relative`;
    server.setEventStreams([
      {
        type: "sse",
        endpoint: {
          origin: server.baseUrl,
          requestUri: "/custom/events?token=explicit",
        },
        inactivityDelaySec: 5,
      },
      {
        type: "sse",
        endpoint: { requestUri: "/ofrep/v1/events?token=endpoint" },
      },
      {
        type: "sse",
        endpoint: { requestUri: "/ofrep/v1/events?token=relative" },
        inactivityDelaySec: 1,
      },
      {
        type: "sse",
        endpoint: {
          origin: server.baseUrl,
          requestUri: "/custom/events?token=explicit",
        },
      },
      { type: "websocket", url: "wss://streams.test/ws" },
      { type: "sse" },
      { type: "sse", endpoint: {} },
      { type: "sse", url: 123 },
      null,
      "not-an-object",
      42,
    ]);
    const provider = createProvider();

    await provider.snapshot(OFREP_CONTEXT_FIXTURE);

    expect(provider.eventStreams).toEqual([
      {
        type: "sse",
        url: explicitUrl,
        inactivityDelaySec: 5,
      },
      {
        type: "sse",
        url: endpointUrl,
        inactivityDelaySec: 120,
      },
      {
        type: "sse",
        url: minimumDelayUrl,
        inactivityDelaySec: 1,
      },
    ]);
    expect(provider.sseConnected).toBe(false);
    expect(server.sseConnections).toHaveLength(0);
  });

  it("connects in sse mode, consumes refetchEvaluation, re-fetches with SSE query metadata, refreshes evaluated values, and fires invalidation listeners", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=top-secret`;
    server.setEventStreams([
      { type: "sse", url: streamUrl, inactivityDelaySec: 30 },
    ]);
    const onInvalidation = jest.fn();
    const onError = jest.fn();
    const provider = createProvider({
      changeDetection: "sse",
      eventStreamHeaders: { "X-Stream-Header": "stream-custom" },
      eventStreamReconnect: false,
      onInvalidation,
      onError,
    });

    await provider.initialize(OFREP_CONTEXT_FIXTURE);
    await waitFor(
      () => server.sseConnections.length === 1 && provider.sseConnected
    );
    const streamConnection = server.sseConnections[0];
    expect(streamConnection.pathname).toBe("/ofrep/v1/events");
    expect(streamConnection.searchParams).toEqual({ token: "top-secret" });
    expect(headerValue(streamConnection.headers, "Accept")).toBe(
      "text/event-stream"
    );
    expect(headerValue(streamConnection.headers, "X-Stream-Header")).toBe(
      "stream-custom"
    );
    expect(provider.eventStreams).toEqual([
      {
        type: "sse",
        url: streamUrl,
        inactivityDelaySec: 30,
      },
    ]);

    const subscriber = jest.fn();
    const unsubscribe = provider.subscribe(subscriber);
    server.setFlag({
      key: "boolFlag",
      value: false,
      reason: "TARGETING_MATCH",
      variant: "off",
      metadata: { source: "fixture" },
    });
    streamConnection.write(
      'id: 42\nevent: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"sse-etag-2","lastModified":1700000000000}\n\n'
    );

    await waitFor(
      () =>
        onInvalidation.mock.calls.length === 1 &&
        subscriber.mock.calls.length === 1
    );
    expect(onError).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(2);
    const refetch = server.requests[1];
    expect(refetch.pathname).toBe("/ofrep/v1/evaluate/flags");
    expect(refetch.searchParams).toMatchObject({
      flagConfigEtag: "sse-etag-2",
      flagConfigLastModified: "1700000000000",
    });
    expect(refetch.headers["if-none-match"]).toBe('"ofrep-v1"');
    expect(refetch.body).toEqual({ context: OFREP_CONTEXT_FIXTURE });
    expect(onInvalidation.mock.calls[0][0]).toMatchObject({
      type: "invalidation",
      source: "ofrep-sse",
      reason: "invalidation",
      etag: "sse-etag-2",
      lastModified: 1700000000000,
    });
    expect(subscriber.mock.calls[0][0]).toMatchObject({
      source: "ofrep-sse",
      reason: "invalidation",
      etag: "sse-etag-2",
    });
    expect(provider.lastInvalidationAt).toEqual(expect.any(Number));

    const refreshed = await provider.snapshot(OFREP_CONTEXT_FIXTURE);
    expect(server.requests[2].headers["if-none-match"]).toBe('"ofrep-v2"');
    expect(refreshed.boolFlag).toMatchObject({
      value: false,
      reason: "CACHED",
      variant: "off",
    });
    unsubscribe();
  });

  it("ignores comments, unknown SSE event types, and malformed JSON until a later valid event", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=resilient`;
    server.setEventStreams([
      { type: "sse", url: streamUrl, inactivityDelaySec: 30 },
    ]);
    const onInvalidation = jest.fn();
    const onError = jest.fn();
    const provider = createProvider({
      changeDetection: "sse",
      eventStreamReconnect: false,
      onInvalidation,
      onError,
    });

    await provider.initialize(OFREP_CONTEXT_FIXTURE);
    await waitFor(
      () => server.sseConnections.length === 1 && provider.sseConnected
    );
    const connection = server.sseConnections[0];
    connection.write(
      ': keepalive\n\nevent: custom\ndata: {"type":"unrelatedEvent"}\n\nevent: refetchEvaluation\ndata: {not-json\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(server.requests).toHaveLength(1);
    expect(onInvalidation).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(provider.sseConnected).toBe(true);

    connection.write(
      'event: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"e-later","lastModified":12345}\n\n'
    );
    await waitFor(() => onInvalidation.mock.calls.length === 1);

    expect(server.requests).toHaveLength(2);
    expect(server.requests[1].searchParams).toMatchObject({
      flagConfigEtag: "e-later",
      flagConfigLastModified: "12345",
    });
  });

  it("reconnects with Last-Event-ID and performs an unconditional re-fetch without If-None-Match or SSE query params", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=reconnect`;
    server.setEventStreams([
      { type: "sse", url: streamUrl, inactivityDelaySec: 30 },
    ]);
    const onInvalidation = jest.fn();
    const onError = jest.fn();
    const provider = createProvider({
      changeDetection: "sse",
      eventStreamReconnect: true,
      eventStreamReconnectDelayMs: 0,
      onInvalidation,
      onError,
    });

    await provider.initialize(OFREP_CONTEXT_FIXTURE);
    await waitFor(
      () => server.sseConnections.length === 1 && provider.sseConnected
    );
    const firstConnection = server.sseConnections[0];
    firstConnection.write(
      'id: 42\nevent: refetchEvaluation\ndata: {"type":"refetchEvaluation","etag":"sse-1","lastModified":123}\n\n'
    );
    await waitFor(
      () =>
        server.requests.length === 2 &&
        onInvalidation.mock.calls.length === 1
    );
    expect(server.requests[1].searchParams).toMatchObject({
      flagConfigEtag: "sse-1",
      flagConfigLastModified: "123",
    });

    firstConnection.close();
    await waitFor(
      () => server.sseConnections.length === 2 && server.requests.length >= 3
    );

    expect(server.sseConnections[1].headers["last-event-id"]).toBe("42");
    expect(headerValue(server.sseConnections[1].headers, "Accept")).toBe(
      "text/event-stream"
    );
    const reconnectRequest = server.requests[2];
    expect(reconnectRequest.pathname).toBe("/ofrep/v1/evaluate/flags");
    expect(reconnectRequest.searchParams).toEqual({});
    expect(reconnectRequest.headers["if-none-match"]).toBeUndefined();
    expect(reconnectRequest.body).toEqual({
      context: OFREP_CONTEXT_FIXTURE,
    });

    await waitFor(() => onInvalidation.mock.calls.length >= 2);
    expect(onInvalidation.mock.calls[1][0]).toMatchObject({
      source: "ofrep-sse",
      reason: "invalidation",
    });
    expect(onInvalidation.mock.calls[1][0].etag).toBeUndefined();
    expect(onInvalidation.mock.calls[1][0].lastModified).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it("aborts the SSE stream on stop() and shutdown() and clears invalidation listeners on shutdown", async () => {
    const streamUrl = `${server.baseUrl}/ofrep/v1/events?token=lifecycle`;
    server.setEventStreams([
      { type: "sse", url: streamUrl, inactivityDelaySec: 30 },
    ]);
    const provider = createProvider({
      changeDetection: "sse",
      eventStreamReconnect: false,
    });
    const listener = jest.fn();
    const unsubscribe = provider.subscribe(listener);

    await provider.initialize(OFREP_CONTEXT_FIXTURE);
    await waitFor(
      () => server.sseConnections.length === 1 && provider.sseConnected
    );

    provider.stop();
    await waitFor(() => server.sseConnections[0].closed);
    expect(provider.sseConnected).toBe(false);

    const internals = provider as unknown as {
      invalidationListeners: Set<unknown>;
    };
    await provider.shutdown();
    expect(internals.invalidationListeners.size).toBe(0);
    expect(provider.sseConnected).toBe(false);
    unsubscribe();
  });

  it("never includes SSE URL query tokens in onError messages", async () => {
    const secretToken = "super-secret-stream-token";
    const failingStreamUrl = `${server.baseUrl}/ofrep/v1/events-missing?token=${secretToken}`;
    server.setEventStreams([
      { type: "sse", url: failingStreamUrl, inactivityDelaySec: 30 },
    ]);
    const onError = jest.fn();
    const onInvalidation = jest.fn();
    const provider = createProvider({
      changeDetection: "sse",
      eventStreamReconnect: false,
      onError,
      onInvalidation,
    });

    await provider.initialize(OFREP_CONTEXT_FIXTURE);
    await waitFor(() => onError.mock.calls.length >= 1);

    const error = onError.mock.calls[0][0];
    const errorMessage = error instanceof Error ? error.message : String(error);
    const causeMessage =
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : "";
    for (const message of [String(error), errorMessage, causeMessage]) {
      expect(message).not.toContain(secretToken);
      expect(message).not.toContain(failingStreamUrl);
    }
    expect(errorMessage).toContain("HTTP 404");
    expect(onInvalidation).not.toHaveBeenCalled();
    await provider.shutdown();
  });
});
