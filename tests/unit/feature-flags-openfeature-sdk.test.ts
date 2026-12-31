import { Metadata } from "@decaf-ts/decoration";
import {
  ErrorCode,
  InMemoryProvider,
  OpenFeature,
  OpenFeatureEventEmitter,
  ProviderEvents,
  StandardResolutionReasons,
  type EvaluationContext as SdkEvaluationContext,
  type Hook as SdkHook,
  type JsonValue as SdkJsonValue,
  type Provider as SdkProvider,
  type ResolutionDetails as SdkResolutionDetails,
} from "@openfeature/server-sdk";
import {
  FeatureFlagEngine,
  FeatureFlagRuntime,
  featureFlag,
  InMemoryFeatureFlagProvider,
  OpenFeatureProvider,
  type EvaluationContext,
  type FeatureFlagClient,
  type FeatureFlagProvider,
} from "../../src/feature-flags";

function createInMemoryProvider(
  boolDefaultVariant: "on" | "off" = "on"
): InMemoryProvider {
  return new InMemoryProvider({
    "flag.bool": {
      variants: { on: true, off: false },
      defaultVariant: boolDefaultVariant,
      disabled: false,
    },
    "flag.string": {
      variants: { greeting: "hello" },
      defaultVariant: "greeting",
      disabled: false,
    },
    "flag.number": {
      variants: { answer: 42 },
      defaultVariant: "answer",
      disabled: false,
    },
    "flag.object": {
      variants: { config: { enabled: true, retries: 3 } },
      defaultVariant: "config",
      disabled: false,
    },
    "flag.disabled": {
      variants: { on: true, off: false },
      defaultVariant: "on",
      disabled: true,
    },
    "flag.targeted": {
      variants: { vip: true, standard: false },
      defaultVariant: "standard",
      disabled: false,
      contextEvaluator: (context) =>
        context.targetingKey === "vip" ? "vip" : "standard",
    },
  });
}

class CustomSdkProvider implements SdkProvider {
  readonly metadata: { name: string };
  readonly runsOn = "server" as const;
  readonly domainScoped = true;
  readonly events = new OpenFeatureEventEmitter();
  readonly hooks?: SdkHook[];
  readonly initializeCalls: Array<{
    context?: SdkEvaluationContext;
    domain?: string;
  }> = [];
  readonly shutdownCalls: number[] = [];
  readonly onCloseCalls: number[] = [];
  readonly contextChangeCalls: Array<{
    oldContext: SdkEvaluationContext;
    newContext: SdkEvaluationContext;
  }> = [];
  private readonly failInitialize: boolean;

  constructor(
    options: {
      name?: string;
      failInitialize?: boolean;
      hooks?: SdkHook[];
    } = {}
  ) {
    this.metadata = { name: options.name ?? "custom-sdk" };
    this.failInitialize = options.failInitialize ?? false;
    this.hooks = options.hooks;
  }

  async initialize(
    context?: SdkEvaluationContext,
    domain?: string
  ): Promise<void> {
    this.initializeCalls.push({ context, domain });
    if (this.failInitialize) {
      throw new Error("custom provider init failure");
    }
  }

  async onClose(): Promise<void> {
    this.onCloseCalls.push(Date.now());
  }

  async shutdown(): Promise<void> {
    this.shutdownCalls.push(Date.now());
  }

  async onContextChanged(
    oldContext: SdkEvaluationContext,
    newContext: SdkEvaluationContext
  ): Promise<void> {
    this.contextChangeCalls.push({ oldContext, newContext });
  }

  async resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: SdkEvaluationContext
  ): Promise<SdkResolutionDetails<boolean>> {
    if (key === "flag.bool") {
      return {
        value: true,
        variant: "on",
        reason: StandardResolutionReasons.TARGETING_MATCH,
        flagMetadata: { owner: "platform", rollout: 42, beta: true },
      };
    }
    if (key === "flag.targeted") {
      const vip = context?.targetingKey === "vip";
      return {
        value: vip,
        variant: vip ? "vip" : "standard",
        reason: StandardResolutionReasons.TARGETING_MATCH,
      };
    }
    if (key === "flag.missing") {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: "missing flag",
      };
    }
    if (key === "flag.error") {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.GENERAL,
        errorMessage: "provider failure",
      };
    }
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveStringEvaluation(
    key: string,
    defaultValue: string
  ): Promise<SdkResolutionDetails<string>> {
    if (key === "flag.string") {
      return {
        value: "blue",
        variant: "blue",
        reason: StandardResolutionReasons.STATIC,
      };
    }
    if (key === "flag.missing") {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: "missing flag",
      };
    }
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveNumberEvaluation(
    key: string,
    defaultValue: number
  ): Promise<SdkResolutionDetails<number>> {
    if (key === "flag.number") {
      return {
        value: 7,
        variant: "seven",
        reason: StandardResolutionReasons.STATIC,
      };
    }
    if (key === "flag.missing") {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: "missing flag",
      };
    }
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveObjectEvaluation<T extends SdkJsonValue>(
    key: string,
    defaultValue: T
  ): Promise<SdkResolutionDetails<T>> {
    if (key === "flag.object") {
      return {
        value: { nested: true, labels: ["a", "b"] } as unknown as T,
        variant: "obj",
        reason: StandardResolutionReasons.STATIC,
      };
    }
    if (key === "flag.missing") {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: "missing flag",
      };
    }
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }
}

class OnCloseOnlySdkProvider implements SdkProvider {
  readonly metadata = { name: "onclose-only-sdk" };
  readonly runsOn = "server" as const;
  readonly events = new OpenFeatureEventEmitter();
  onCloseCalls = 0;

  async onClose(): Promise<void> {
    this.onCloseCalls += 1;
  }

  async resolveBooleanEvaluation(
    _key: string,
    defaultValue: boolean
  ): Promise<SdkResolutionDetails<boolean>> {
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveStringEvaluation(
    _key: string,
    defaultValue: string
  ): Promise<SdkResolutionDetails<string>> {
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveNumberEvaluation(
    _key: string,
    defaultValue: number
  ): Promise<SdkResolutionDetails<number>> {
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }

  async resolveObjectEvaluation<T extends SdkJsonValue>(
    _key: string,
    defaultValue: T
  ): Promise<SdkResolutionDetails<T>> {
    return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
  }
}

/**
 * Runtime seam for passing a real SDK 1.23.0 Provider into Decaf's structural
 * wrapper. TS rejects direct assignability for two type-only reasons recorded
 * as supported-version limits: Decaf `Hook` is a weak `{ name?: string }` shape
 * with no properties in common with the SDK callback `Hook`, and Decaf's
 * `EvaluationContext` index signature permits `undefined` while the SDK's does
 * not. The object handed to the wrapper is the real SDK provider instance.
 */
function wrapSdkProvider(provider: SdkProvider): OpenFeatureProvider {
  return new OpenFeatureProvider(provider as unknown as FeatureFlagProvider);
}

class ProviderSwapConsumer {
  @featureFlag({ routes: "none" }, "flag.bool")
  public action(): string {
    return "ok";
  }
}

function swapGatePredicate() {
  const gates = Metadata.get(
    ProviderSwapConsumer,
    "ui.properties.action.visibility-gates"
  ) as Array<{ predicate: (context: object) => boolean }>;
  expect(gates).toHaveLength(1);
  return gates[0].predicate;
}

describe("integrations feature-flags OpenFeature SDK 1.23.0 contract", () => {
  afterEach(async () => {
    FeatureFlagRuntime.reset();
    OpenFeature.clearHooks();
    OpenFeature.clearHandlers();
    OpenFeature.setContext({});
    await OpenFeature.clearProviders();
  });

  it("wraps a real SDK InMemoryProvider and forwards typed resolution details", async () => {
    const sdkProvider = createInMemoryProvider("on");
    const provider = wrapSdkProvider(sdkProvider);

    expect(provider.metadata).toEqual({ name: "in-memory" });
    expect(provider.runsOn).toBe("server");
    expect(provider.domainScoped).toBeUndefined();

    await expect(
      provider.resolveBooleanEvaluation("flag.bool", false, {})
    ).resolves.toMatchObject({
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.STATIC,
    });
    await expect(
      provider.resolveStringEvaluation("flag.string", "", {})
    ).resolves.toMatchObject({
      value: "hello",
      variant: "greeting",
      reason: StandardResolutionReasons.STATIC,
    });
    await expect(
      provider.resolveNumberEvaluation("flag.number", 0, {})
    ).resolves.toMatchObject({
      value: 42,
      variant: "answer",
      reason: StandardResolutionReasons.STATIC,
    });
    await expect(
      provider.resolveObjectEvaluation("flag.object", {}, {})
    ).resolves.toMatchObject({
      value: { enabled: true, retries: 3 },
      variant: "config",
      reason: StandardResolutionReasons.STATIC,
    });
  });

  it("preserves full real SDK ResolutionDetails and forwards wrapper lifecycle calls", async () => {
    const sdkProvider = new CustomSdkProvider();
    const provider = wrapSdkProvider(sdkProvider);

    expect(provider.metadata).toEqual({ name: "custom-sdk" });
    expect(provider.runsOn).toBe("server");
    expect(provider.domainScoped).toBe(true);

    const context: EvaluationContext = { targetingKey: "user-1" };
    await provider.initialize(context, "billing");
    expect(sdkProvider.initializeCalls).toEqual([
      { context, domain: "billing" },
    ]);

    await provider.onContextChanged(
      { targetingKey: "user-1" },
      { targetingKey: "user-2" }
    );
    expect(sdkProvider.contextChangeCalls).toEqual([
      {
        oldContext: { targetingKey: "user-1" },
        newContext: { targetingKey: "user-2" },
      },
    ]);

    await expect(
      provider.resolveBooleanEvaluation("flag.bool", false, context)
    ).resolves.toEqual({
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.TARGETING_MATCH,
      flagMetadata: { owner: "platform", rollout: 42, beta: true },
    });
    await expect(
      provider.resolveStringEvaluation("flag.string", "", context)
    ).resolves.toMatchObject({
      value: "blue",
      variant: "blue",
      reason: StandardResolutionReasons.STATIC,
    });
    await expect(
      provider.resolveNumberEvaluation("flag.number", 0, context)
    ).resolves.toMatchObject({
      value: 7,
      variant: "seven",
      reason: StandardResolutionReasons.STATIC,
    });
    await expect(
      provider.resolveObjectEvaluation("flag.object", {}, context)
    ).resolves.toMatchObject({
      value: { nested: true, labels: ["a", "b"] },
      variant: "obj",
      reason: StandardResolutionReasons.STATIC,
    });

    await expect(
      provider.resolveBooleanEvaluation("flag.missing", true, context)
    ).resolves.toEqual({
      value: true,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
      errorMessage: "missing flag",
    });
    await expect(
      provider.resolveBooleanEvaluation("flag.error", true, context)
    ).resolves.toEqual({
      value: true,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.GENERAL,
      errorMessage: "provider failure",
    });

    await provider.shutdown();
    expect(sdkProvider.shutdownCalls).toHaveLength(1);
  });

  it("surfaces real SDK match, disabled and error details through the wrapped engine", async () => {
    const inMemoryEngine = new FeatureFlagEngine({
      provider: wrapSdkProvider(createInMemoryProvider("on")),
      keys: ["flag.bool", "flag.disabled", "flag.targeted"],
    });
    await inMemoryEngine.initialize({ targetingKey: "vip" });

    expect(inMemoryEngine.getBooleanDetails("flag.bool", false)).toMatchObject({
      flagKey: "flag.bool",
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.STATIC,
    });
    expect(
      inMemoryEngine.getBooleanDetails("flag.disabled", true)
    ).toMatchObject({
      flagKey: "flag.disabled",
      value: false,
      reason: StandardResolutionReasons.DISABLED,
    });
    expect(
      inMemoryEngine.getBooleanDetails("flag.targeted", false)
    ).toMatchObject({
      flagKey: "flag.targeted",
      value: true,
      variant: "vip",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });
    await inMemoryEngine.close();

    const customSdkProvider = new CustomSdkProvider();
    const customEngine = new FeatureFlagEngine({
      provider: wrapSdkProvider(customSdkProvider),
      keys: ["flag.bool", "flag.missing", "flag.error"],
    });
    await customEngine.initialize({ targetingKey: "vip" });

    expect(customEngine.getBooleanDetails("flag.bool", false)).toMatchObject({
      flagKey: "flag.bool",
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.TARGETING_MATCH,
      flagMetadata: { owner: "platform", rollout: 42, beta: true },
    });
    expect(customEngine.getBooleanDetails("flag.missing", true)).toMatchObject({
      flagKey: "flag.missing",
      value: true,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
      errorMessage: "missing flag",
    });
    expect(customEngine.getBooleanDetails("flag.error", true)).toMatchObject({
      flagKey: "flag.error",
      value: true,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.GENERAL,
      errorMessage: "provider failure",
    });
    await customEngine.close();

    await OpenFeature.setProviderAndWait(customSdkProvider);
    const sdkClient = OpenFeature.getClient();
    expect(
      await sdkClient.getBooleanDetails("flag.bool", false)
    ).toMatchObject({
      flagKey: "flag.bool",
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.TARGETING_MATCH,
      flagMetadata: { owner: "platform", rollout: 42, beta: true },
    });
    expect(
      await sdkClient.getBooleanDetails("flag.missing", true)
    ).toMatchObject({
      flagKey: "flag.missing",
      value: true,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
      errorMessage: "missing flag",
    });
  });

  it("applies real SDK context changes through the API, client and Decaf engine snapshot", async () => {
    const sdkProvider = createInMemoryProvider("on");
    await OpenFeature.setProviderAndWait(sdkProvider);

    OpenFeature.setContext({ targetingKey: "vip" });
    const sdkClient = OpenFeature.getClient();
    expect(
      await sdkClient.getBooleanDetails("flag.targeted", false)
    ).toMatchObject({
      value: true,
      variant: "vip",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });

    OpenFeature.setContext({ targetingKey: "standard" });
    expect(
      await sdkClient.getBooleanDetails("flag.targeted", false)
    ).toMatchObject({
      value: false,
      variant: "standard",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });

    sdkClient.setContext({ targetingKey: "vip" });
    expect(
      await sdkClient.getBooleanDetails("flag.targeted", false)
    ).toMatchObject({
      value: true,
      variant: "vip",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });

    const engine = new FeatureFlagEngine({
      provider: wrapSdkProvider(createInMemoryProvider("on")),
      keys: ["flag.targeted"],
    });
    const events: Array<Record<string, unknown>> = [];
    engine.subscribe((event) => events.push(event as unknown as Record<string, unknown>));
    await engine.initialize({ targetingKey: "standard" });
    expect(engine.getBooleanDetails("flag.targeted", false)).toMatchObject({
      value: false,
      variant: "standard",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });
    expect(engine.snapshot()["flag.targeted"]).toMatchObject({
      flagKey: "flag.targeted",
      value: false,
      variant: "standard",
    });

    await engine.setContext({ targetingKey: "vip" });
    expect(engine.getBooleanValue("flag.targeted", false)).toBe(true);
    expect(engine.getBooleanDetails("flag.targeted", false)).toMatchObject({
      value: true,
      variant: "vip",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });
    expect(engine.snapshot()["flag.targeted"]).toMatchObject({
      flagKey: "flag.targeted",
      value: true,
      variant: "vip",
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "refresh", reason: "context" }),
      ])
    );
    await engine.close();
  });

  it("runs real SDK client and provider hooks during evaluation", async () => {
    const hookEvents: string[] = [];
    const providerHook: SdkHook = {
      before: (context) => {
        hookEvents.push(
          `provider:before:${context.flagKey}:${context.context.targetingKey}`
        );
      },
      after: (context, details) => {
        hookEvents.push(
          `provider:after:${context.flagKey}:${String(details.value)}`
        );
      },
      finally: (context) => {
        hookEvents.push(`provider:finally:${context.flagKey}`);
      },
    };
    const clientHook: SdkHook = {
      before: (context) => {
        hookEvents.push(
          `client:before:${context.flagKey}:${context.context.targetingKey}`
        );
      },
      after: (context, details) => {
        hookEvents.push(
          `client:after:${context.flagKey}:${String(details.value)}`
        );
      },
      finally: (context) => {
        hookEvents.push(`client:finally:${context.flagKey}`);
      },
    };

    const sdkProvider = new CustomSdkProvider({ hooks: [providerHook] });
    await OpenFeature.setProviderAndWait(sdkProvider);
    const sdkClient = OpenFeature.getClient();
    sdkClient.addHooks(clientHook);

    await expect(
      sdkClient.getBooleanDetails("flag.bool", false, {
        targetingKey: "vip",
      })
    ).resolves.toMatchObject({
      value: true,
      variant: "on",
      reason: StandardResolutionReasons.TARGETING_MATCH,
      flagMetadata: { owner: "platform", rollout: 42, beta: true },
    });

    expect(hookEvents).toEqual(
      expect.arrayContaining([
        "client:before:flag.bool:vip",
        "provider:before:flag.bool:vip",
        "provider:after:flag.bool:true",
        "client:after:flag.bool:true",
        "provider:finally:flag.bool",
        "client:finally:flag.bool",
      ])
    );
  });

  it("observes real SDK ProviderEvents from the API and client", async () => {
    const readyEvents: unknown[] = [];
    const readyHandler = (details?: unknown) => {
      readyEvents.push(details);
    };
    OpenFeature.addHandler(ProviderEvents.Ready, readyHandler);
    const sdkProvider = new CustomSdkProvider();
    await OpenFeature.setProviderAndWait(sdkProvider);
    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0]).toMatchObject({ providerName: "custom-sdk" });

    const configurationEvents: unknown[] = [];
    const configurationChanged = new Promise<void>((resolve) => {
      const sdkClient = OpenFeature.getClient();
      sdkClient.addHandler(
        ProviderEvents.ConfigurationChanged,
        (details?: unknown) => {
          configurationEvents.push(details);
          resolve();
        }
      );
    });
    sdkProvider.events.emit(ProviderEvents.ConfigurationChanged, {
      flagsChanged: ["flag.bool"],
    });
    await configurationChanged;
    expect(configurationEvents[0]).toMatchObject({
      providerName: "custom-sdk",
      flagsChanged: ["flag.bool"],
    });

    const errorEvents: unknown[] = [];
    const errorHandler = (details?: unknown) => {
      errorEvents.push(details);
    };
    OpenFeature.addHandler(ProviderEvents.Error, errorHandler);
    const failingProvider = new CustomSdkProvider({
      name: "failing-sdk",
      failInitialize: true,
    });
    await expect(
      OpenFeature.setProviderAndWait(failingProvider)
    ).rejects.toThrow("custom provider init failure");
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]).toMatchObject({
      providerName: "failing-sdk",
      message: "custom provider init failure",
    });
  });

  it("forwards shutdown through the wrapper and engine and uses real SDK onClose lifecycle", async () => {
    const sdkProvider = new CustomSdkProvider();
    const engine = new FeatureFlagEngine({
      provider: wrapSdkProvider(sdkProvider),
      keys: ["flag.bool"],
    });
    await engine.initialize({ targetingKey: "vip" });
    expect(sdkProvider.initializeCalls).toHaveLength(1);
    expect(sdkProvider.initializeCalls[0].context).toMatchObject({
      targetingKey: "vip",
    });

    await engine.close();
    expect(sdkProvider.shutdownCalls).toHaveLength(1);
    expect(engine.providerStatus).toBe("NOT_READY");

    await OpenFeature.setProviderAndWait(sdkProvider);
    expect(sdkProvider.onCloseCalls).toHaveLength(0);
    await OpenFeature.clearProviders();
    expect(sdkProvider.onCloseCalls).toHaveLength(1);
  });

  it("proves the supported FeatureFlagRuntime.useClient path with a wrapped real SDK provider", async () => {
    const sdkProvider = createInMemoryProvider("on");
    const engine = new FeatureFlagEngine({
      provider: wrapSdkProvider(sdkProvider),
      keys: ["flag.bool", "flag.targeted"],
    });
    await engine.initialize({ targetingKey: "vip" });
    FeatureFlagRuntime.useClient(engine);

    expect(FeatureFlagRuntime.client()).toBe(engine);
    expect(
      FeatureFlagRuntime.client().getBooleanValue("flag.bool", false)
    ).toBe(true);
    expect(
      FeatureFlagRuntime.client().getBooleanDetails("flag.targeted", false)
    ).toMatchObject({
      flagKey: "flag.targeted",
      value: true,
      variant: "vip",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    });
    await engine.close();
  });

  it("swaps runtime providers backed by different real SDK providers without decorator changes", async () => {
    const predicate = swapGatePredicate();

    FeatureFlagRuntime.reset();
    const enabledEngine = new FeatureFlagEngine({
      provider: wrapSdkProvider(createInMemoryProvider("on")),
      keys: ["flag.bool"],
    });
    await enabledEngine.initialize();
    FeatureFlagRuntime.useClient(enabledEngine);
    expect(predicate({})).toBe(true);

    const disabledEngine = new FeatureFlagEngine({
      provider: wrapSdkProvider(createInMemoryProvider("off")),
      keys: ["flag.bool"],
    });
    await disabledEngine.initialize();
    FeatureFlagRuntime.useClient(disabledEngine);
    expect(FeatureFlagRuntime.client()).toBe(disabledEngine);
    expect(FeatureFlagRuntime.client().getBooleanValue("flag.bool", true)).toBe(
      false
    );
    expect(predicate({})).toBe(false);

    await enabledEngine.close();
    await disabledEngine.close();
  });

  it("documents the direct FeatureFlagRuntime.useClient incompatibility with SDK 1.23.0 Client", async () => {
    const sdkProvider = createInMemoryProvider("on");
    await OpenFeature.setProviderAndWait(sdkProvider);
    const sdkClient = OpenFeature.getClient();

    const sdkValue = sdkClient.getBooleanValue("flag.bool", false);
    expect(sdkValue).toBeInstanceOf(Promise);
    await expect(sdkValue).resolves.toBe(true);
    expect(
      (sdkClient as unknown as { close?: unknown }).close
    ).toBeUndefined();
    expect(sdkClient.metadata.domain).toBeUndefined();
    expect(sdkClient.metadata.paradigm).toBe("server");

    // SDK 1.23.0 Client getters are async and Client has no close(), so it is
    // not assignable to Decaf's synchronous FeatureFlagClient contract.
    // @ts-expect-error @openfeature/server-sdk Client is not a Decaf FeatureFlagClient
    FeatureFlagRuntime.useClient(sdkClient);

    const installed = FeatureFlagRuntime.client();
    expect(installed).toBe(sdkClient as unknown as FeatureFlagClient);
    const valueFromDecafGetter: unknown = installed.getBooleanValue(
      "flag.bool",
      false
    );
    expect(valueFromDecafGetter).toBeInstanceOf(Promise);
    expect(
      (installed as unknown as { close?: unknown }).close
    ).toBeUndefined();
  });

  it("documents the SDK onClose/onContextChanged and non-boolean engine resolution limits", async () => {
    const onCloseOnly = new OnCloseOnlySdkProvider();
    const wrapped = wrapSdkProvider(onCloseOnly);
    const engine = new FeatureFlagEngine({
      provider: wrapped,
      keys: ["flag.bool"],
    });
    await engine.initialize();
    await engine.close();
    expect(onCloseOnly.onCloseCalls).toBe(0);
    await OpenFeature.setProviderAndWait(onCloseOnly);
    await OpenFeature.clearProviders();
    expect(onCloseOnly.onCloseCalls).toBe(1);

    const realProvider = createInMemoryProvider("on");
    const realWrapper = wrapSdkProvider(realProvider);
    expect((wrapped as FeatureFlagProvider).hooks).toBeUndefined();
    expect((realWrapper as FeatureFlagProvider).hooks).toBeUndefined();
    expect(
      (realProvider as unknown as { onContextChanged?: unknown })
        .onContextChanged
    ).toBeUndefined();
    await expect(
      realWrapper.onContextChanged({}, { targetingKey: "vip" })
    ).resolves.toBeUndefined();
    await expect(
      realWrapper.resolveEvaluation("flag.string", {})
    ).rejects.toMatchObject({ code: "TYPE_MISMATCH" });

    const typedEngine = new FeatureFlagEngine({
      provider: realWrapper,
      keys: ["flag.string"],
    });
    await typedEngine.initialize();
    const typedDetails = typedEngine.getStringDetails("flag.string", "fallback");
    expect(typedDetails).toMatchObject({
      flagKey: "flag.string",
      value: "fallback",
      reason: "ERROR",
      errorCode: "GENERAL",
      errorMessage: "",
    });
    await typedEngine.close();
  });

  it("keeps the in-memory Decaf provider path unaffected by an SDK provider", async () => {
    const engine = new FeatureFlagEngine({
      provider: new InMemoryFeatureFlagProvider({ "flag.bool": false }),
      keys: ["flag.bool"],
    });
    await engine.initialize();
    expect(engine.getBooleanValue("flag.bool", true)).toBe(false);
    await engine.close();
  });
});
