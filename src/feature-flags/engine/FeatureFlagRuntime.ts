/**
 * @module integrations/feature-flags/engine/FeatureFlagRuntime
 * @summary Process-wide active feature-flag client, refresh, polling, and invalidation wiring.
 */
import { FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS } from "../constants";
import { FeatureFlagRefreshScheduler } from "../FeatureFlagRefreshScheduler";
import type {
  EvaluationContext,
  FeatureFlagClient,
} from "../openfeature/types";
import type {
  FeatureFlagEngineRuntimeOptions,
  FeatureFlagEventListener,
  FeatureFlagRefreshReason,
  FeatureFlagRuntimeEvent,
  FeatureFlagUnsubscribe,
} from "../types";
import { FeatureFlagEngine } from "./FeatureFlagEngine";
import type {
  FeatureFlagInvalidationAdapter,
  FeatureFlagInvalidationEvent,
} from "../invalidation/types";
import { sanitizeFeatureFlagError } from "../utils";

type RegistrableClient = FeatureFlagClient & {
  register?: (...keys: string[]) => void;
  refresh?: (
    context?: EvaluationContext,
    reason?: FeatureFlagRefreshReason
  ) => Promise<void>;
  currentContext?: EvaluationContext;
  subscribe?: (
    listener: FeatureFlagEventListener
  ) => FeatureFlagUnsubscribe;
  stopPolling?: () => void;
  snapshot?: () => Record<string, unknown>;
  readonly metadata?: { domain: string; name?: string };
};

/**
 * @summary Process-wide holder for the active feature-flag client.
 * @description Decorators read `FeatureFlagRuntime.client()` lazily at
 * evaluation time. `configure` installs and initializes an engine, `useClient`
 * accepts an already-built client (e.g. `OpenFeature.getClient()`), and the
 * lazy default is a synchronous environment-backed engine. Refresh/change
 * notifications use the plain contract exported from `feature-flags/types`.
 */
export class FeatureFlagRuntime {
  private static clientInstance?: FeatureFlagClient;
  private static pendingKeys = new Set<string>();
  private static listeners = new Set<FeatureFlagEventListener>();
  private static clientUnsubscribe?: FeatureFlagUnsubscribe;
  private static providerCleanup?: FeatureFlagUnsubscribe;
  private static scheduler?: FeatureFlagRefreshScheduler;
  private static configuredPollIntervalMs = FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
  private static invalidators = new Map<
    FeatureFlagInvalidationAdapter,
    FeatureFlagUnsubscribe
  >();

  private static dispatch(event: FeatureFlagRuntimeEvent): void {
    if (
      event.type === "change" &&
      event.reason !== "invalidation" &&
      FeatureFlagRuntime.invalidators.size > 0
    ) {
      const keys = [
        ...event.changedKeys,
        ...event.addedKeys,
        ...event.removedKeys,
      ];
      void FeatureFlagRuntime.publishInvalidation(keys).catch(() => {
        // Invalidation transport failures must never break evaluation.
      });
    }
    for (const listener of FeatureFlagRuntime.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break evaluation.
      }
    }
  }

  private static dispatchError(
    error: unknown,
    reason: FeatureFlagRefreshReason = "invalidation",
    provider?: string
  ): void {
    FeatureFlagRuntime.dispatch({
      type: "error",
      provider,
      reason,
      error: sanitizeFeatureFlagError(error),
      refreshedAt: Date.now(),
    });
  }

  private static attachProviderEvents(provider: unknown): void {
    FeatureFlagRuntime.detachProviderEvents();
    const subscribable = provider as
      | {
          subscribe?: (
            listener: (event: unknown) => void
          ) => FeatureFlagUnsubscribe | void;
          stop?: () => void | Promise<void>;
        }
      | undefined;
    if (!subscribable || typeof subscribable.subscribe !== "function") return;
    const unsubscribe = subscribable.subscribe(() => {
      void FeatureFlagRuntime.invalidate().catch((error) =>
        FeatureFlagRuntime.dispatchError(error, "invalidation")
      );
    });
    FeatureFlagRuntime.providerCleanup = () => {
      if (typeof unsubscribe === "function") unsubscribe();
      try {
        const stopped = subscribable.stop?.();
        if (stopped && typeof (stopped as Promise<unknown>).catch === "function") {
          void (stopped as Promise<unknown>).catch((error) =>
            FeatureFlagRuntime.dispatchError(error, "invalidation")
          );
        }
      } catch (error) {
        FeatureFlagRuntime.dispatchError(error, "invalidation");
      }
    };
  }

  private static detachProviderEvents(): void {
    const cleanup = FeatureFlagRuntime.providerCleanup;
    FeatureFlagRuntime.providerCleanup = undefined;
    cleanup?.();
  }

  private static attachClientEvents(client: FeatureFlagClient): void {
    FeatureFlagRuntime.clientUnsubscribe?.();
    FeatureFlagRuntime.clientUnsubscribe = undefined;
    const registrable = client as RegistrableClient;
    if (typeof registrable.subscribe === "function") {
      FeatureFlagRuntime.clientUnsubscribe = registrable.subscribe((event) =>
        FeatureFlagRuntime.dispatch(event)
      );
    }
  }

  /**
   * Installs, initializes, and activates a new engine using the supplied
   * options, preserving any keys registered before configuration.
   *
   * @param options - Engine, provider, TTL, and polling options.
   * @returns The initialized client.
   */
  static configure(
    options: FeatureFlagEngineRuntimeOptions = {}
  ): Promise<FeatureFlagClient> {
    FeatureFlagRuntime.stopPolling();
    FeatureFlagRuntime.configuredPollIntervalMs =
      options.pollIntervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    const keys = [
      ...new Set([...FeatureFlagRuntime.pendingKeys, ...(options.keys ?? [])]),
    ];
    const engine = new FeatureFlagEngine({ ...options, keys });
    FeatureFlagRuntime.clientInstance = engine;
    FeatureFlagRuntime.attachClientEvents(engine);
    FeatureFlagRuntime.attachProviderEvents(options.provider);
    return engine.initialize().then(() => engine as FeatureFlagClient);
  }

  /**
   * Activates an already-built client (for example an OpenFeature SDK client),
   * forwarding previously registered keys and optional polling options.
   *
   * @param client - Existing feature-flag client to adopt.
   * @param options - Runtime options such as polling and poll interval.
   * @returns The adopted client.
   */
  static useClient(
    client: FeatureFlagClient,
    options: FeatureFlagEngineRuntimeOptions = {}
  ): FeatureFlagClient {
    FeatureFlagRuntime.stopPolling();
    FeatureFlagRuntime.configuredPollIntervalMs =
      options.pollIntervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    FeatureFlagRuntime.clientInstance = client;
    FeatureFlagRuntime.attachClientEvents(client);
    FeatureFlagRuntime.attachProviderEvents(undefined);
    (client as RegistrableClient).register?.(
      ...FeatureFlagRuntime.pendingKeys
    );
    if (options.polling) {
      FeatureFlagRuntime.startPolling(options.pollIntervalMs);
    }
    return client;
  }

  /**
   * Returns the active client, lazily creating a synchronous
   * environment-backed engine when none has been configured.
   *
   * @returns The active feature-flag client.
   */
  static client(): FeatureFlagClient {
    if (!FeatureFlagRuntime.clientInstance) {
      const engine = FeatureFlagEngine.withEnvironment([
        ...FeatureFlagRuntime.pendingKeys,
      ]);
      FeatureFlagRuntime.clientInstance = engine;
      FeatureFlagRuntime.attachClientEvents(engine);
      FeatureFlagRuntime.attachProviderEvents(undefined);
    }
    return FeatureFlagRuntime.clientInstance;
  }

  /**
   * Registers flag keys with the runtime and the active client (when it
   * supports registration). Keys are retained for later configuration.
   *
   * @param keys - Flag keys to register.
   */
  static register(...keys: string[]): void {
    for (const key of keys) FeatureFlagRuntime.pendingKeys.add(key);
    (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)?.register?.(
      ...keys
    );
  }

  /**
   * Returns the active client's current evaluation context, or an empty
   * context when no client is configured.
   */
  static context(): EvaluationContext {
    return (
      (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)
        ?.currentContext ?? {}
    );
  }

  /**
   * Subscribes to plain refresh/change/error notifications from the active
   * client or runtime scheduler.
   *
   * @param listener - Event listener to register.
   * @returns An unsubscribe function.
   */
  static subscribe(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    FeatureFlagRuntime.listeners.add(listener);
    const registrable = FeatureFlagRuntime.clientInstance as
      | RegistrableClient
      | undefined;
    if (
      registrable &&
      typeof registrable.subscribe === "function" &&
      !FeatureFlagRuntime.clientUnsubscribe
    ) {
      FeatureFlagRuntime.attachClientEvents(registrable);
    }
    return () => {
      FeatureFlagRuntime.listeners.delete(listener);
    };
  }

  /**
   * Alias of {@link subscribe}.
   *
   * @param listener - Event listener to register.
   * @returns An unsubscribe function.
   */
  static addListener(
    listener: FeatureFlagEventListener
  ): FeatureFlagUnsubscribe {
    return FeatureFlagRuntime.subscribe(listener);
  }

  /**
   * Subscribes to refresh events only.
   *
   * @param listener - Refresh event listener.
   * @returns An unsubscribe function.
   */
  static onRefresh(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    return FeatureFlagRuntime.subscribe((event) => {
      if (event.type === "refresh") listener(event);
    });
  }

  /**
   * Subscribes to change events only.
   *
   * @param listener - Change event listener.
   * @returns An unsubscribe function.
   */
  static onChange(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    return FeatureFlagRuntime.subscribe((event) => {
      if (event.type === "change") listener(event);
    });
  }

  /**
   * Starts opt-in polling for the active client when it exposes `refresh()`.
   *
   * @param intervalMs - Poll interval in milliseconds.
   */
  static startPolling(
    intervalMs: number = FeatureFlagRuntime.configuredPollIntervalMs
  ): void {
    FeatureFlagRuntime.stopPolling();
    const client = FeatureFlagRuntime.client() as RegistrableClient;
    if (typeof client.refresh !== "function") return;
    const hasNativeEvents = typeof client.subscribe === "function";
    FeatureFlagRuntime.scheduler = new FeatureFlagRefreshScheduler({
      intervalMs,
      provider: client.metadata?.name,
      refresh: () =>
        (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)
          ?.refresh?.(FeatureFlagRuntime.context(), "poll") ?? undefined,
      snapshot:
        typeof client.snapshot === "function"
          ? () =>
              (
                FeatureFlagRuntime.clientInstance as RegistrableClient
              ).snapshot!()
          : undefined,
      onEvent: hasNativeEvents
        ? undefined
        : (event) =>
            FeatureFlagRuntime.dispatch(
              event.type === "error"
                ? { ...event, error: sanitizeFeatureFlagError(event.error) }
                : event
            ),
    });
    FeatureFlagRuntime.scheduler.start();
  }

  /** Stops runtime-owned polling and asks the active client to stop polling. */
  static stopPolling(): void {
    FeatureFlagRuntime.scheduler?.stop();
    FeatureFlagRuntime.scheduler = undefined;
    (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)
      ?.stopPolling?.();
  }

  /**
   * Re-warms the current client snapshot when it supports refresh, emitting a
   * runtime refresh event when the client does not publish its own.
   *
   * @param context - Optional context to refresh.
   * @param reason - Reason label for emitted events.
   */
  static async refresh(
    context?: EvaluationContext,
    reason: FeatureFlagRefreshReason = "manual"
  ): Promise<void> {
    const target = FeatureFlagRuntime.clientInstance as
      | RegistrableClient
      | undefined;
    await target?.refresh?.(context, reason);
    if (!target || typeof target.subscribe !== "function") {
      FeatureFlagRuntime.dispatch({
        type: "refresh",
        provider: target?.metadata?.name,
        reason,
        refreshedAt: Date.now(),
      });
    }
  }

  /**
   * Attaches an invalidation adapter (shared-repository polling baseline,
   * optional Redis pub/sub, or a custom adapter).
   *
   * Adapter events trigger a runtime refresh with reason `"invalidation"`;
   * adapter failures surface as runtime error events and never break
   * evaluation. Returns a detach function.
   *
   * @param adapter - Invalidation adapter to attach and start.
   * @returns A function that detaches and stops the adapter.
   */
  static attachInvalidation(
    adapter: FeatureFlagInvalidationAdapter
  ): FeatureFlagUnsubscribe {
    const existing = FeatureFlagRuntime.invalidators.get(adapter);
    if (existing) return existing;
    let unsubscribe: FeatureFlagUnsubscribe = () => {};
    if (typeof adapter.subscribe === "function") {
      unsubscribe = adapter.subscribe((_event: FeatureFlagInvalidationEvent) => {
        void FeatureFlagRuntime.invalidate().catch((error) =>
          FeatureFlagRuntime.dispatchError(error, "invalidation", adapter.name)
        );
      });
    }
    const detach: FeatureFlagUnsubscribe = () => {
      const registered = FeatureFlagRuntime.invalidators.get(adapter);
      if (!registered) return;
      FeatureFlagRuntime.invalidators.delete(adapter);
      unsubscribe();
      try {
        const stopped = adapter.stop?.();
        if (stopped && typeof (stopped as Promise<unknown>).catch === "function") {
          void (stopped as Promise<unknown>).catch((error) =>
            FeatureFlagRuntime.dispatchError(error, "invalidation", adapter.name)
          );
        }
      } catch (error) {
        FeatureFlagRuntime.dispatchError(error, "invalidation", adapter.name);
      }
    };
    FeatureFlagRuntime.invalidators.set(adapter, detach);
    try {
      const started = adapter.start?.();
      if (started && typeof (started as Promise<unknown>).catch === "function") {
        void (started as Promise<unknown>).catch((error) =>
          FeatureFlagRuntime.dispatchError(error, "invalidation", adapter.name)
        );
      }
    } catch (error) {
      FeatureFlagRuntime.dispatchError(error, "invalidation", adapter.name);
    }
    return detach;
  }

  /**
   * Detaches a specific invalidation adapter, or every attached adapter when
   * none is specified.
   *
   * @param adapter - Optional adapter to detach.
   */
  static detachInvalidation(adapter?: FeatureFlagInvalidationAdapter): void {
    if (adapter) {
      FeatureFlagRuntime.invalidators.get(adapter)?.();
      return;
    }
    for (const detach of [...FeatureFlagRuntime.invalidators.values()]) {
      detach();
    }
  }

  /** Returns the currently attached invalidation adapters. */
  static invalidationAdapters(): FeatureFlagInvalidationAdapter[] {
    return [...FeatureFlagRuntime.invalidators.keys()];
  }

  /**
   * Publishes an invalidation notification through every attached adapter
   * that supports publishing (for example the optional Redis pub/sub adapter).
   * Publish failures are surfaced as runtime error events.
   *
   * @param keys - Optional flag keys to invalidate; all keys when omitted.
   */
  static async publishInvalidation(keys?: string[]): Promise<void> {
    const publishers = [...FeatureFlagRuntime.invalidators.keys()].filter(
      (adapter) => typeof adapter.publish === "function"
    );
    if (publishers.length === 0) return;
    const results = await Promise.allSettled(
      publishers.map(async (adapter) =>
        adapter.publish!(keys ? [...keys] : undefined)
      )
    );
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      if (result.status === "rejected") {
        FeatureFlagRuntime.dispatchError(
          result.reason,
          "invalidation",
          publishers[index].name
        );
      }
    }
  }

  /**
   * Refreshes the active client due to an external invalidation source. Used
   * by provider streams (e.g. OFREP SSE) and invalidation adapters.
   */
  static invalidate(): Promise<void> {
    return FeatureFlagRuntime.refresh(undefined, "invalidation");
  }

  /** Clears the active client (primarily for tests/application teardown). */
  static reset(): void {
    FeatureFlagRuntime.stopPolling();
    FeatureFlagRuntime.detachInvalidation();
    FeatureFlagRuntime.detachProviderEvents();
    FeatureFlagRuntime.clientUnsubscribe?.();
    FeatureFlagRuntime.clientUnsubscribe = undefined;
    FeatureFlagRuntime.clientInstance = undefined;
    FeatureFlagRuntime.pendingKeys.clear();
    FeatureFlagRuntime.listeners.clear();
    FeatureFlagRuntime.configuredPollIntervalMs =
      FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
  }

  /** A synchronous environment-backed engine, regardless of prior config. */
  static withEnvironment(): FeatureFlagEngine {
    FeatureFlagRuntime.stopPolling();
    const engine = FeatureFlagEngine.withEnvironment([
      ...FeatureFlagRuntime.pendingKeys,
    ]);
    FeatureFlagRuntime.clientInstance = engine;
    FeatureFlagRuntime.attachClientEvents(engine);
    FeatureFlagRuntime.attachProviderEvents(undefined);
    return engine;
  }
}
