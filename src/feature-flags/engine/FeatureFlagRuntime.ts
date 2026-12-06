import type {
  EvaluationContext,
  FeatureFlagClient,
  FeatureFlagEngineOptions,
} from "../openfeature/types";
import { FeatureFlagEngine } from "./FeatureFlagEngine";

type RegistrableClient = FeatureFlagClient & {
  register?: (...keys: string[]) => void;
  refresh?: (context?: EvaluationContext) => Promise<void>;
  currentContext?: EvaluationContext;
};

/**
 * @summary Process-wide holder for the active feature-flag client.
 * @description Decorators read `FeatureFlagRuntime.client()` lazily at
 * evaluation time. `configure` installs and initializes an engine, `useClient`
 * accepts an already-built client (e.g. `OpenFeature.getClient()`), and the
 * lazy default is a synchronous environment-backed engine.
 */
export class FeatureFlagRuntime {
  private static clientInstance?: FeatureFlagClient;
  private static pendingKeys = new Set<string>();

  static configure(
    options: FeatureFlagEngineOptions = {}
  ): Promise<FeatureFlagClient> {
    const keys = [
      ...new Set([...FeatureFlagRuntime.pendingKeys, ...(options.keys ?? [])]),
    ];
    const engine = new FeatureFlagEngine({ ...options, keys });
    FeatureFlagRuntime.clientInstance = engine;
    return engine.initialize().then(() => engine as FeatureFlagClient);
  }

  static useClient(client: FeatureFlagClient): FeatureFlagClient {
    FeatureFlagRuntime.clientInstance = client;
    (client as RegistrableClient).register?.(
      ...FeatureFlagRuntime.pendingKeys
    );
    return client;
  }

  static client(): FeatureFlagClient {
    return (FeatureFlagRuntime.clientInstance ??= FeatureFlagEngine.withEnvironment(
      [...FeatureFlagRuntime.pendingKeys]
    ));
  }

  static register(...keys: string[]): void {
    for (const key of keys) FeatureFlagRuntime.pendingKeys.add(key);
    (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)?.register?.(
      ...keys
    );
  }

  static context(): EvaluationContext {
    return (
      (FeatureFlagRuntime.clientInstance as RegistrableClient | undefined)
        ?.currentContext ?? {}
    );
  }

  /** Re-warms the current client snapshot when it supports refresh. */
  static async refresh(
    context?: EvaluationContext
  ): Promise<void> {
    await (
      FeatureFlagRuntime.clientInstance as RegistrableClient | undefined
    )?.refresh?.(context);
  }

  /** Clears the active client (primarily for tests/application teardown). */
  static reset(): void {
    FeatureFlagRuntime.clientInstance = undefined;
    FeatureFlagRuntime.pendingKeys.clear();
  }

  /** A synchronous environment-backed engine, regardless of prior config. */
  static withEnvironment(): FeatureFlagEngine {
    const engine = FeatureFlagEngine.withEnvironment([
      ...FeatureFlagRuntime.pendingKeys,
    ]);
    FeatureFlagRuntime.clientInstance = engine;
    return engine;
  }
}
