import { jest } from "@jest/globals";
import {
  CompositeFeatureFlagProvider,
  EngineManifestFeatureFlagProvider,
  EnvironmentFeatureFlagProvider,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  InMemoryFeatureFlagProvider,
  OfrepProvider,
  OpenFeatureProvider,
  RepositoryFeatureFlagProvider,
} from "../../src/feature-flags";

describe("EnvironmentFeatureFlagProvider", () => {
  it("resolves static values, explicit false and raw keys", async () => {
    const provider = new EnvironmentFeatureFlagProvider({
      registry: {
        alpha: true,
        beta: { enabled: false },
        gamma: false,
        "billing.v2": { enabled: true },
      },
    });

    await expect(provider.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
      reason: "STATIC",
    });
    await expect(provider.resolveBooleanEvaluation("beta", true)).resolves.toMatchObject({
      value: false,
    });
    await expect(provider.resolveBooleanEvaluation("gamma", true)).resolves.toMatchObject({
      value: false,
    });
    // opaque provider key is not camelized
    await expect(
      provider.resolveBooleanEvaluation("billing.v2", false)
    ).resolves.toMatchObject({ value: true });
  });

  it("resolves legacy normalized aliases for raw keys", async () => {
    const provider = new EnvironmentFeatureFlagProvider({
      registry: {
        FEATURE_ALPHA: true,
        feature_beta: { enabled: false },
      },
    });
    await expect(
      provider.resolveBooleanEvaluation("featureAlpha", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      provider.resolveBooleanEvaluation("FEATURE_BETA", true)
    ).resolves.toMatchObject({ value: false });
    // raw registry keys are still directly resolvable
    await expect(
      provider.resolveBooleanEvaluation("FEATURE_ALPHA", false)
    ).resolves.toMatchObject({ value: true });
  });

  it("reports type mismatches instead of coercing across types", async () => {
    const provider = new EnvironmentFeatureFlagProvider({
      registry: { alpha: true, beta: { description: "no scalar" } },
    });
    await expect(provider.resolveStringEvaluation("alpha", "fallback")).resolves
      .toMatchObject({ value: "fallback", errorCode: "TYPE_MISMATCH" });
    await expect(provider.resolveNumberEvaluation("beta", 7)).resolves.toMatchObject({
      value: 7,
      errorCode: "TYPE_MISMATCH",
    });
  });
});

describe("RepositoryFeatureFlagProvider", () => {
  it("merges repository rows over the fallback registry", async () => {
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ alpha: true, beta: { x: 1 } })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, {
      fallback: { alpha: false, gamma: true },
      // cache across the multiple lookups in this test
      ttlMs: 60_000,
    });

    await expect(provider.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
    });
    await expect(provider.resolveObjectEvaluation("beta", {})).resolves.toMatchObject({
      value: { x: 1 },
    });
    await expect(provider.resolveBooleanEvaluation("gamma", false)).resolves.toMatchObject({
      value: true,
    });
    await expect(provider.resolveBooleanEvaluation("missing", true)).resolves.toMatchObject({
      value: true,
      errorCode: "FLAG_NOT_FOUND",
    });
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(1);
  });

  it("serves the snapshot until refresh() or ttl expiry", async () => {
    let value = true;
    const source = {
      resolveFeatureFlags: jest.fn(async () => ({ alpha: value })),
    };
    const provider = new RepositoryFeatureFlagProvider(source as any, { ttlMs: 1_000 });

    expect((await provider.resolveBooleanEvaluation("alpha", false)).value).toBe(true);
    value = false;
    // still cached inside the TTL
    expect((await provider.resolveBooleanEvaluation("alpha", true)).value).toBe(true);
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(1);

    provider.refresh();
    expect((await provider.resolveBooleanEvaluation("alpha", true)).value).toBe(false);
    expect(source.resolveFeatureFlags).toHaveBeenCalledTimes(2);
  });

  it("fails closed by default and ignores on the configured policy", async () => {
    const failure = new Error("repo boom");
    const onError = jest.fn();
    const failing = { resolveFeatureFlags: jest.fn(async () => Promise.reject(failure)) };

    const closed = new RepositoryFeatureFlagProvider(failing as any, { onError });
    await expect(closed.resolveBooleanEvaluation("alpha", false)).rejects.toThrow(
      "repo boom"
    );
    expect(closed.lastError).toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure);

    const ignored = new RepositoryFeatureFlagProvider(failing as any, {
      failurePolicy: "ignore",
      fallback: { alpha: true },
      onError,
    });
    await expect(ignored.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
    });
    expect(ignored.lastError).toBe(failure);
    expect(onError).toHaveBeenCalledWith(failure);
  });
});

describe("EngineManifestFeatureFlagProvider", () => {
  it("resolves declared keys and fails closed for undeclared ones", async () => {
    const fromArray = new EngineManifestFeatureFlagProvider(["alpha"]);
    await expect(fromArray.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
    });
    await expect(fromArray.resolveBooleanEvaluation("beta", true)).resolves.toMatchObject({
      value: true,
      errorCode: "FLAG_NOT_FOUND",
    });

    const fromFlags = new EngineManifestFeatureFlagProvider({
      flags: { alpha: false, beta: true },
    });
    await expect(fromFlags.resolveBooleanEvaluation("alpha", true)).resolves.toMatchObject({
      value: false,
    });
    await expect(fromFlags.resolveBooleanEvaluation("beta", false)).resolves.toMatchObject({
      value: true,
    });
  });
});

describe("CompositeFeatureFlagProvider", () => {
  it("applies repository > manifest > environment precedence", async () => {
    const repo = new RepositoryFeatureFlagProvider({
      resolveFeatureFlags: async () => ({ alpha: true }),
    } as any);
    const manifest = new EngineManifestFeatureFlagProvider({
      flags: { alpha: false, beta: true },
    });
    const env = new EnvironmentFeatureFlagProvider({
      registry: { alpha: false, beta: false, gamma: true },
    });

    const composite = new CompositeFeatureFlagProvider([repo, manifest, env]);
    expect((await composite.resolveBooleanEvaluation("alpha", false)).value).toBe(true);
    expect((await composite.resolveBooleanEvaluation("beta", false)).value).toBe(true);
    expect((await composite.resolveBooleanEvaluation("gamma", false)).value).toBe(true);
    expect(
      (await composite.resolveBooleanEvaluation("missing", true)).value
    ).toBe(true);
  });

  it("skips a throwing provider and continues the chain", async () => {
    const throwing = {
      metadata: { name: "throwing" },
      resolveBooleanEvaluation: async () => {
        throw new Error("nope");
      },
    };
    const composite = new CompositeFeatureFlagProvider([
      throwing as any,
      new EnvironmentFeatureFlagProvider({ registry: { alpha: true } }),
    ]);
    expect((await composite.resolveBooleanEvaluation("alpha", false)).value).toBe(true);
  });
});

describe("InMemoryFeatureFlagProvider", () => {
  it("supports typed set/delete/clear resolution", async () => {
    const provider = new InMemoryFeatureFlagProvider();
    provider
      .setFlag("bool", true)
      .setFlag("str", "hello")
      .setFlag("num", 42)
      .setFlag("obj", { a: 1 })
      .setFlag("off", { enabled: false });

    await expect(provider.resolveBooleanEvaluation("bool", false)).resolves.toMatchObject({
      value: true,
    });
    await expect(provider.resolveStringEvaluation("str", "")).resolves.toMatchObject({
      value: "hello",
    });
    await expect(provider.resolveNumberEvaluation("num", 0)).resolves.toMatchObject({
      value: 42,
    });
    await expect(provider.resolveObjectEvaluation("obj", {})).resolves.toMatchObject({
      value: { a: 1 },
    });
    await expect(provider.resolveBooleanEvaluation("off", true)).resolves.toMatchObject({
      value: false,
    });

    expect(provider.deleteFlag("bool")).toBe(true);
    expect(provider.deleteFlag("bool")).toBe(false);
    await expect(provider.resolveBooleanEvaluation("bool", false)).resolves.toMatchObject({
      value: false,
      errorCode: "FLAG_NOT_FOUND",
    });

    provider.clear();
    expect(provider.keys()).toEqual([]);
    await expect(provider.resolveStringEvaluation("str", "fallback")).resolves.toMatchObject({
      value: "fallback",
    });
  });
});

describe("OpenFeatureProvider", () => {
  it("forwards a structural provider and falls back to boolean resolution", async () => {
    const inner = {
      metadata: { name: "fake-sdk" },
      initialize: jest.fn(async () => undefined),
      shutdown: jest.fn(async () => undefined),
      onContextChanged: jest.fn(async () => undefined),
      track: jest.fn(),
      resolveBooleanEvaluation: jest.fn(async () => ({ value: true, reason: "STATIC" })),
      resolveStringEvaluation: jest.fn(async () => ({ value: "s", reason: "STATIC" })),
      resolveNumberEvaluation: jest.fn(async () => ({ value: 3, reason: "STATIC" })),
      resolveObjectEvaluation: jest.fn(async () => ({ value: { a: 1 }, reason: "STATIC" })),
    };
    const provider = new OpenFeatureProvider(inner as any);

    expect(provider.metadata.name).toBe("fake-sdk");
    await provider.initialize({}, "domain");
    expect(inner.initialize).toHaveBeenCalledWith({}, "domain");
    await provider.onContextChanged({}, { targetingKey: "u" });
    expect(inner.onContextChanged).toHaveBeenCalled();

    expect((await provider.resolveBooleanEvaluation("alpha", false, {})).value).toBe(true);
    expect((await provider.resolveStringEvaluation("alpha", "", {})).value).toBe("s");
    expect((await provider.resolveNumberEvaluation("alpha", 0, {})).value).toBe(3);
    expect((await provider.resolveObjectEvaluation("alpha", {}, {})).value).toEqual({ a: 1 });
    // no resolveEvaluation on the fake -> raw falls back to boolean
    expect((await provider.resolveEvaluation("alpha", {})).value).toBe(true);

    await provider.shutdown();
    expect(inner.shutdown).toHaveBeenCalled();
  });
});

describe("FeatureFlagRuntime provider swap", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("swaps from the lazy environment client to a composite client", async () => {
    const environment = FeatureFlagRuntime.client();
    expect(environment.getBooleanValue("alpha", false)).toBe(false);

    const composite = new CompositeFeatureFlagProvider([
      new RepositoryFeatureFlagProvider({
        resolveFeatureFlags: async () => ({ alpha: true }),
      } as any),
      new EnvironmentFeatureFlagProvider({ registry: { alpha: false } }),
    ]);
    const engine = new FeatureFlagEngine({
      provider: composite,
      keys: ["alpha"],
    });
    await engine.initialize();
    FeatureFlagRuntime.useClient(engine);

    expect(FeatureFlagRuntime.client()).toBe(engine);
    expect(FeatureFlagRuntime.client().getBooleanValue("alpha", false)).toBe(true);
  });

  it("registers pending keys on the client installed by useClient", async () => {
    FeatureFlagRuntime.reset();
    FeatureFlagRuntime.register("lateFlag");
    const provider = new InMemoryFeatureFlagProvider({ lateFlag: true });
    const engine = new FeatureFlagEngine({ provider, keys: [] });
    await engine.initialize();
    FeatureFlagRuntime.useClient(engine);
    // useClient re-registers pending keys, preloading them from resolveSync (absent here)
    expect(engine.registeredKeys()).toEqual(["lateFlag"]);
  });
});

describe("OfrepProvider", () => {
  function response(
    status: number,
    body?: unknown,
    headers?: Record<string, string>
  ): Response {
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...(headers ?? {}) },
    });
  }

  function providerWith(fetchImpl: typeof fetch, options: Record<string, unknown> = {}) {
    return new OfrepProvider({ baseUrl: "https://flags.test", fetchImpl, ...options });
  }

  it("maps single evaluation 200 and errorDetails", async () => {
    const fetchImpl = jest.fn(async () =>
      response(200, { key: "alpha", value: true, reason: "TARGETING_MATCH" })
    ) as unknown as typeof fetch;
    const provider = providerWith(fetchImpl);
    await expect(provider.resolveBooleanEvaluation("alpha", false, { targetingKey: "u1" }))
      .resolves.toMatchObject({ value: true, reason: "TARGETING_MATCH" });

    const withError = providerWith(
      jest.fn(async () =>
        response(200, {
          key: "alpha",
          errorCode: "FLAG_NOT_FOUND",
          errorDetails: "no such flag",
        })
      ) as unknown as typeof fetch
    );
    await expect(withError.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: false,
      errorCode: "FLAG_NOT_FOUND",
      errorMessage: "no such flag",
    });
  });

  it("maps single 404/400/500 and timeouts", async () => {
    const notFound = providerWith(
      jest.fn(async () => response(404)) as unknown as typeof fetch
    );
    await expect(notFound.resolveBooleanEvaluation("alpha", true)).resolves.toMatchObject({
      value: true,
      errorCode: "FLAG_NOT_FOUND",
    });

    const badContext = providerWith(
      jest.fn(async () => response(400)) as unknown as typeof fetch
    );
    await expect(badContext.resolveBooleanEvaluation("alpha", true)).resolves.toMatchObject({
      value: true,
      errorCode: "INVALID_CONTEXT",
    });

    const serverError = providerWith(
      jest.fn(async () => response(500)) as unknown as typeof fetch
    );
    await expect(serverError.resolveBooleanEvaluation("alpha", true)).resolves.toMatchObject({
      value: true,
      errorCode: "GENERAL",
    });

    const timeout = providerWith(
      jest.fn(async () => Promise.reject(new Error("aborted"))) as unknown as typeof fetch
    );
    await expect(timeout.resolveBooleanEvaluation("alpha", true)).resolves.toMatchObject({
      value: true,
      errorCode: "GENERAL",
      errorMessage: "aborted",
    });
  });

  it("retries a 429 and reports a type mismatch", async () => {
    let attempts = 0;
    const retrying = providerWith(
      jest.fn(async () => {
        attempts += 1;
        return attempts === 1
          ? response(429)
          : response(200, { key: "alpha", value: true });
      }) as unknown as typeof fetch,
      { retries: 1, retryDelayMs: 0 }
    );
    await expect(retrying.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
    });
    expect(attempts).toBe(2);

    const mismatch = providerWith(
      jest.fn(async () => response(200, { key: "alpha", value: "not-a-bool" })) as unknown as typeof fetch
    );
    await expect(mismatch.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: false,
      errorCode: "TYPE_MISMATCH",
    });
  });

  it("bulk 200 populates the snapshot and 304 reuses it via ETag without clearing", async () => {
    let call = 0;
    const seenInit: RequestInit[] = [];
    const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
      seenInit.push(init);
      call += 1;
      if (call === 1) {
        return response(
          200,
          { flags: [{ key: "alpha", value: true }, { key: "beta", value: false }] },
          { ETag: '"v1"' }
        );
      }
      return response(304);
    }) as unknown as typeof fetch;
    const provider = providerWith(fetchImpl);

    const first = await provider.snapshot({ targetingKey: "u1" });
    expect(first.alpha).toMatchObject({ value: true });
    expect(first.beta).toMatchObject({ value: false });

    const second = await provider.snapshot({ targetingKey: "u1" });
    expect(second.alpha).toMatchObject({ value: true, reason: "CACHED" });
    expect(second.beta).toMatchObject({ value: false, reason: "CACHED" });
    expect((seenInit[1].headers as Record<string, string>)["If-None-Match"]).toBe('"v1"');
    expect(call).toBe(2);
  });

  it("throws on bulk 400/500 and network timeout", async () => {
    const bad = providerWith(
      jest.fn(async () => response(400)) as unknown as typeof fetch
    );
    await expect(bad.snapshot()).rejects.toThrow(/rejected the evaluation context/);

    const server = providerWith(
      jest.fn(async () => response(500)) as unknown as typeof fetch
    );
    await expect(server.snapshot()).rejects.toThrow(/HTTP 500/);

    const timeout = providerWith(
      jest.fn(async () => Promise.reject(new Error("timed out"))) as unknown as typeof fetch
    );
    await expect(timeout.snapshot()).rejects.toThrow(/timed out/);
  });

  it("sends redirect: error on single and bulk POSTs and fails closed on a redirect", async () => {
    const calls: Array<{ redirect?: RequestRedirect }> = [];
    const redirectingFetch = jest.fn(
      async (_url: unknown, init: RequestInit = {}) => {
        calls.push({ redirect: init.redirect });
        if (init.redirect !== "error") {
          return response(200, {
            key: "alpha",
            value: true,
            flags: [{ key: "alpha", value: true }],
          });
        }
        throw new TypeError("unexpected redirect");
      }
    ) as unknown as typeof fetch;

    const singleProvider = providerWith(redirectingFetch, { retries: 0 });
    const single = await singleProvider.resolveBooleanEvaluation("alpha", true);
    expect(single).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(single.errorMessage).toContain("unexpected redirect");

    const bulkProvider = providerWith(redirectingFetch, { retries: 0 });
    await expect(bulkProvider.snapshot()).rejects.toThrow(
      /unexpected redirect/
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].redirect).toBe("error");
    expect(calls[1].redirect).toBe("error");
  });

  it("sanitizes and truncates raw fetch errors and server errorDetails and surfaces them via the engine", async () => {
    const raw = `connect https://user:pass@flags.example.com/v1?token=abc&secret=xyz&other=ok ${"x".repeat(400)}`;
    const assertSanitized = (message: string | undefined) => {
      expect(message).toContain("//[REDACTED]@flags.example.com");
      expect(message).toContain("token=[REDACTED]");
      expect(message).toContain("secret=[REDACTED]");
      expect(message).toContain("other=ok");
      expect(message).not.toContain("user:pass");
      expect(message).not.toContain("abc");
      expect(message).not.toContain("xyz");
      expect(message!.length).toBeLessThanOrEqual(240);
    };

    const rawFailure = providerWith(
      jest.fn(async () => Promise.reject(new Error(raw))) as unknown as typeof fetch
    );
    const rawDetails = await rawFailure.resolveBooleanEvaluation("alpha", true);
    expect(rawDetails).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    assertSanitized(rawDetails.errorMessage);

    const rawEngine = new FeatureFlagEngine({
      provider: rawFailure,
      keys: ["alpha"],
    });
    await rawEngine.initialize();
    const rawEngineDetails = rawEngine.getBooleanDetails("alpha", true);
    expect(rawEngineDetails).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(rawEngineDetails.errorMessage).toBe(rawDetails.errorMessage);
    assertSanitized(rawEngineDetails.errorMessage);

    const flagError = providerWith(
      jest.fn(async () =>
        response(200, {
          key: "alpha",
          errorCode: "FLAG_NOT_FOUND",
          errorDetails: raw,
        })
      ) as unknown as typeof fetch
    );
    const flagErrorDetails = await flagError.resolveBooleanEvaluation("alpha", false);
    expect(flagErrorDetails).toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    assertSanitized(flagErrorDetails.errorMessage);

    const flagErrorEngine = new FeatureFlagEngine({
      provider: flagError,
      keys: ["alpha"],
    });
    await flagErrorEngine.initialize();
    const flagErrorEngineDetails = flagErrorEngine.getBooleanDetails("alpha", false);
    expect(flagErrorEngineDetails).toMatchObject({
      flagKey: "alpha",
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    expect(flagErrorEngineDetails.errorMessage).toBe(flagErrorDetails.errorMessage);
    assertSanitized(flagErrorEngineDetails.errorMessage);

    const serverError = providerWith(
      jest.fn(async () =>
        response(500, { errorCode: "INTERNAL", errorDetails: raw })
      ) as unknown as typeof fetch
    );
    const serverDetails = await serverError.resolveBooleanEvaluation("alpha", true);
    expect(serverDetails).toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    assertSanitized(serverDetails.errorMessage);

    const serverEngine = new FeatureFlagEngine({
      provider: serverError,
      keys: ["alpha"],
    });
    await serverEngine.initialize();
    const serverEngineDetails = serverEngine.getBooleanDetails("alpha", true);
    expect(serverEngineDetails).toMatchObject({
      flagKey: "alpha",
      value: true,
      reason: "ERROR",
      errorCode: "GENERAL",
    });
    expect(serverEngineDetails.errorMessage).toBe(serverDetails.errorMessage);
    assertSanitized(serverEngineDetails.errorMessage);
  });
});
