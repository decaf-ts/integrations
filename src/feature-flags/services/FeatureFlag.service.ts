import {
  Condition,
  ModelService,
  Repository,
  repository,
  service,
} from "@decaf-ts/core";
import type { Repo } from "@decaf-ts/core";
import { InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import { FeatureFlagEnvironment } from "../environment";
import { FeatureFlagAccess } from "../models/FeatureFlagAccess.model";
import { FeatureFlag } from "../models/FeatureFlag.model";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlagReader,
  FeatureFlagReaderLike,
} from "../readers";
import type {
  FeatureFlagAccessInput,
  FeatureFlagAccessQuery,
  FeatureFlagAccessSubject,
  FeatureFlagConfig,
  FeatureFlagReaderConfig,
  FeatureFlagReaderInput,
  FeatureFlagRegistry,
} from "../types";
import {
  cloneFeatureRegistry,
  featureFlagValueToBoolean,
  isFeatureFlagEnabled,
  isFeatureFlagEnabledByName,
  normalizeFeatureName,
  normalizeFeatureSubjectKey,
  normalizeFeatureSubjectType,
} from "../utils";

export type FeatureFlagServiceStatus = "NOT_READY" | "READY" | "ERROR";
export type FeatureFlagRepositoryFailurePolicy = "fail-closed" | "ignore";

export interface FeatureFlagServiceConfig extends FeatureFlagReaderConfig {
  reader?: FeatureFlagReaderLike;
  repository?: Repository<FeatureFlag, any>;
  /** Time-to-live of the merged snapshot; `0` means refresh only on demand. */
  cacheTtlMs?: number;
  /**
   * Explicit policy when the repository read fails. `fail-closed` (default)
   * surfaces the failure and fails initialization/refresh; `ignore` keeps the
   * environment snapshot and reports the failure through `onRepositoryError`.
   */
  repositoryFailurePolicy?: FeatureFlagRepositoryFailurePolicy;
  onRepositoryError?: (error: unknown) => void;
}

@service(FeatureFlag)
export class FeatureFlagService extends ModelService<FeatureFlag> {
  private reader: FeatureFlagReader = new EnvironmentFeatureFlagReader();
  private cachedRegistry: FeatureFlagRegistry = {};
  private readerConfig: FeatureFlagReaderInput = {};
  private refreshedAt = 0;
  private statusValue: FeatureFlagServiceStatus = "NOT_READY";
  private lastErrorValue?: unknown;
  private initialized = false;
  private cacheTtlMs = 0;
  private repositoryFailurePolicy: FeatureFlagRepositoryFailurePolicy = "fail-closed";
  private onRepositoryError?: (error: unknown) => void;
  @repository(FeatureFlagAccess)
  protected accessRepository!: Repo<FeatureFlagAccess>;

  constructor() {
    super(FeatureFlag);
  }

  get providerStatus(): FeatureFlagServiceStatus {
    return this.statusValue;
  }

  get lastError(): unknown {
    return this.lastErrorValue;
  }

  async initialize(
    ...args: any[]
  ): Promise<{ config: FeatureFlagServiceConfig; client: FeatureFlagReader }> {
    const config = (args[0] as FeatureFlagServiceConfig | undefined) ?? {};
    if (config.repository) {
      this._repository = config.repository as any;
    }
    this.reader = !config.reader
      ? new EnvironmentFeatureFlagReader()
      : typeof config.reader === "function"
        ? new config.reader()
        : config.reader;
    this.readerConfig = {
      ...(config.readerConfig ?? {}),
      source: config.readerConfig?.source ?? FeatureFlagEnvironment,
    };
    this.cacheTtlMs = config.cacheTtlMs ?? 0;
    this.repositoryFailurePolicy =
      config.repositoryFailurePolicy ?? "fail-closed";
    this.onRepositoryError = config.onRepositoryError;
    this.cachedRegistry = await this.refreshCachedRegistry(
      this.readerConfig,
      ...args
    );
    this.initialized = true;
    if (this.statusValue !== "ERROR") this.statusValue = "READY";
    const effectiveConfig: FeatureFlagServiceConfig = {
      ...config,
      reader: this.reader,
      readerConfig: this.readerConfig,
    };
    return { config: effectiveConfig, client: this.reader };
  }

  override refresh(
    table: any,
    event: string,
    id: any,
    ...args: any[]
  ): Promise<void>;
  refresh(...args: any[]): Promise<FeatureFlagRegistry>;
  override async refresh(...args: any[]): Promise<any> {
    if (args.length >= 3 && typeof args[0] === "function") {
      return super.refresh(args[0], args[1], args[2], ...(args.slice(3) as any));
    }
    return this.refreshSnapshot(...args);
  }

  /**
   * @summary Rebuilds and atomically swaps the merged environment+repository
   * snapshot. Use after a TTL expiry or an external change event.
   */
  async refreshSnapshot(...args: any[]): Promise<FeatureFlagRegistry> {
    this.cachedRegistry = await this.refreshCachedRegistry(
      this.readerConfig,
      ...args
    );
    this.initialized = true;
    if (this.statusValue !== "ERROR") this.statusValue = "READY";
    return cloneFeatureRegistry(this.cachedRegistry);
  }

  private hasRepository(): boolean {
    if ((this as any)._repository) return true;
    try {
      (this as any)._repository = Repository.forModel((this as any).clazz);
      return true;
    } catch {
      return false;
    }
  }

  private async refreshCachedRegistry(
    options: FeatureFlagReaderInput = {},
    ...args: any[]
  ): Promise<FeatureFlagRegistry> {
    const envRegistry = await this.reader.read({
      ...options,
      source: options.source ?? FeatureFlagEnvironment,
    });
    let persisted: FeatureFlag[];
    let repositoryFailed = false;
    if (!this.hasRepository()) {
      this.cachedRegistry = cloneFeatureRegistry(envRegistry);
      this.refreshedAt = Date.now();
      this.statusValue = "READY";
      return cloneFeatureRegistry(this.cachedRegistry);
    }
    try {
      persisted = await this.repo.select().execute(...args);
      this.lastErrorValue = undefined;
    } catch (error) {
      repositoryFailed = true;
      this.lastErrorValue = error;
      this.onRepositoryError?.(error);
      if (this.repositoryFailurePolicy === "fail-closed") {
        this.statusValue = "ERROR";
        throw new InternalError(
          `Failed to read feature flags from the repository (fail-closed): ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
      persisted = [];
    }

    const registry = cloneFeatureRegistry(envRegistry);
    for (const flag of persisted) {
      registry[flag.key] = flag.enabled ? (flag.config ?? true) : false;
    }
    this.cachedRegistry = cloneFeatureRegistry(registry);
    this.refreshedAt = Date.now();
    this.statusValue = repositoryFailed ? "ERROR" : "READY";
    return cloneFeatureRegistry(this.cachedRegistry);
  }

  private async ensureFresh(...args: any[]): Promise<void> {
    if (!this.cacheTtlMs) return;
    if (Date.now() - this.refreshedAt < this.cacheTtlMs) return;
    await this.refreshSnapshot(...args);
  }

  private setCachedFlag(flag: FeatureFlag): void {
    const next = cloneFeatureRegistry(this.cachedRegistry);
    next[flag.key] = flag.enabled ? (flag.config ?? true) : false;
    this.cachedRegistry = next;
  }

  private getAccessRepository(): Repo<FeatureFlagAccess> {
    return this.accessRepository ?? Repository.forModel(FeatureFlagAccess);
  }

  private assertInitialized(): void {
    if (!this.initialized || this.statusValue === "NOT_READY") {
      throw new InternalError(
        "FeatureFlagService is not initialized (PROVIDER_NOT_READY)"
      );
    }
  }

  private normalizeFeatureAccessInput(
    input: FeatureFlagAccessInput
  ): FeatureFlagAccessInput {
    return {
      ...input,
      featureKey: normalizeFeatureName(input.featureKey),
      subjectType: normalizeFeatureSubjectType(input.subjectType),
      subjectKey: normalizeFeatureSubjectKey(input.subjectKey),
    };
  }

  private buildAccessCondition(
    query: FeatureFlagAccessQuery
  ): Condition<FeatureFlagAccess> {
    let condition = Condition.attr<FeatureFlagAccess>("subjectType").eq(
      normalizeFeatureSubjectType(query.subjectType)
    );
    condition = condition.and(
      Condition.attr<FeatureFlagAccess>("subjectKey").eq(
        normalizeFeatureSubjectKey(query.subjectKey)
      )
    );
    if (typeof query.enabled !== "undefined") {
      condition = condition.and(
        Condition.attr<FeatureFlagAccess>("enabled").eq(query.enabled)
      );
    }
    const featureKeys =
      query.featureKeys ??
      (query.featureKey ? [query.featureKey] : undefined);
    if (featureKeys && featureKeys.length > 0) {
      condition = condition.and(
        Condition.attr<FeatureFlagAccess>("featureKey").in(
          featureKeys.map(normalizeFeatureName)
        )
      );
    }
    return condition;
  }

  override async create(
    model: FeatureFlag,
    ...args: any[]
  ): Promise<FeatureFlag> {
    model.key = normalizeFeatureName(model.key);
    model.enabled ??= true;
    const created = await super.create(model, ...args);
    this.setCachedFlag(created);
    return created;
  }

  override async update(
    model: FeatureFlag,
    ...args: any[]
  ): Promise<FeatureFlag> {
    model.key = normalizeFeatureName(model.key);
    model.enabled ??= true;
    const updated = await super.update(model, ...args);
    this.setCachedFlag(updated);
    return updated;
  }

  override async findOneBy(
    key: keyof FeatureFlag,
    value: any,
    ...args: any[]
  ): Promise<FeatureFlag> {
    const normalizedValue =
      key === "key" && typeof value === "string"
        ? normalizeFeatureName(value)
        : value;
    return this.repo.findOneBy(key, normalizedValue, ...args);
  }

  override async readAll(keys: any[], ...args: any[]): Promise<FeatureFlag[]> {
    const result = await this.repo.readAll(keys, ...args);
    for (const flag of result) this.setCachedFlag(flag);
    return result;
  }

  async listEnabled(...args: any[]): Promise<FeatureFlag[]> {
    return this.repo
      .select()
      .where(Condition.attr<FeatureFlag>("enabled").eq(true))
      .execute(...args);
  }

  async grantFeatureAccess(
    input: FeatureFlagAccessInput,
    ...args: any[]
  ): Promise<FeatureFlagAccess> {
    const normalized = this.normalizeFeatureAccessInput(input);
    const existing = await this.findFeatureAccess(
      {
        subjectType: normalized.subjectType,
        subjectKey: normalized.subjectKey,
        featureKeys: [normalized.featureKey],
      },
      ...args
    ).catch(() => undefined);
    if (!existing) {
      return this.getAccessRepository().create(
        new FeatureFlagAccess(normalized),
        ...args
      );
    }
    return this.getAccessRepository().update(
      Object.assign(existing, normalized),
      ...args
    );
  }

  async revokeFeatureAccess(
    input: FeatureFlagAccessSubject & { featureKey: string },
    ...args: any[]
  ): Promise<FeatureFlagAccess | undefined> {
    const existing = await this.findFeatureAccess(
      {
        subjectType: input.subjectType,
        subjectKey: input.subjectKey,
        featureKeys: [input.featureKey],
      },
      ...args
    ).catch(() => undefined);
    if (!existing) return undefined;
    return this.getAccessRepository().delete(existing.id, ...args);
  }

  async findFeatureAccess(
    query: FeatureFlagAccessQuery,
    ...args: any[]
  ): Promise<FeatureFlagAccess> {
    const condition = this.buildAccessCondition(query);
    const results = await this.getAccessRepository()
      .select()
      .where(condition)
      .execute(...args);
    const existing = results[0];
    if (!existing) {
      throw new NotFoundError(
        `Feature access for ${normalizeFeatureSubjectType(query.subjectType)}:${normalizeFeatureSubjectKey(query.subjectKey)} not found`
      );
    }
    return existing;
  }

  async listFeatureAccess(
    query: FeatureFlagAccessQuery,
    ...args: any[]
  ): Promise<FeatureFlagAccess[]> {
    return this.getAccessRepository()
      .select()
      .where(this.buildAccessCondition(query))
      .execute(...args);
  }

  async resolveFeatureFlagsForSubject(
    subject: FeatureFlagAccessSubject,
    ...args: any[]
  ): Promise<FeatureFlagRegistry> {
    this.assertInitialized();
    await this.ensureFresh(...args);
    const access = await this.listFeatureAccess(
      {
        ...subject,
        enabled: true,
      },
      ...args
    );
    const granted = new Set(
      access.map((item) => normalizeFeatureName(item.featureKey))
    );
    if (granted.size === 0) return {};

    const registry = cloneFeatureRegistry(this.cachedRegistry);
    return Object.fromEntries(
      Object.entries(registry).filter(
        ([key, value]) =>
          granted.has(normalizeFeatureName(key)) &&
          featureFlagValueToBoolean(value)
      )
    ) as FeatureFlagRegistry;
  }

  async isEnabledForSubject(
    key: string,
    subject: FeatureFlagAccessSubject,
    ...args: any[]
  ): Promise<boolean> {
    const registry = await this.resolveFeatureFlagsForSubject(subject, ...args);
    return isFeatureFlagEnabledByName(registry, key);
  }

  isEnabled(key: string): boolean {
    this.assertInitialized();
    const normalizedKey = normalizeFeatureName(key);
    return isFeatureFlagEnabledByName(this.cachedRegistry, normalizedKey);
  }

  async resolveFeatureFlags(...args: any[]): Promise<FeatureFlagRegistry> {
    this.assertInitialized();
    await this.ensureFresh(...args);
    return cloneFeatureRegistry(this.cachedRegistry);
  }

  /** Alias matching the provider/OpenFeature snapshot vocabulary. */
  async snapshot(): Promise<FeatureFlagRegistry> {
    return this.resolveFeatureFlags();
  }

  async syncFromEnvironment(
    options: FeatureFlagReaderInput = {},
    ...args: any[]
  ): Promise<FeatureFlag[]> {
    this.assertInitialized();
    const registry = await this.reader.read({
      ...options,
      source: options.source ?? FeatureFlagEnvironment,
    });
    const results: FeatureFlag[] = [];
    for (const [key, value] of Object.entries(registry)) {
      const config =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as FeatureFlagConfig)
          : { enabled: Boolean(value) };
      const { enabled: _ignoredEnabled, ...restConfig } = config;
      const normalizedKey = normalizeFeatureName(key);
      const existing = await this.findOneBy(
        "key",
        normalizedKey,
        ...args
      ).catch(() => undefined);
      const model = existing
        ? Object.assign(existing, {
            enabled: isFeatureFlagEnabled(value),
            description: restConfig.description ?? existing.description,
            scope: restConfig.scope ?? existing.scope,
            metadata: restConfig.metadata ?? existing.metadata,
            config: {
              ...restConfig,
              enabled: isFeatureFlagEnabled(value),
            },
          })
        : new FeatureFlag({
            key: normalizedKey,
            enabled: isFeatureFlagEnabled(value),
            description: restConfig.description,
            scope: restConfig.scope,
            metadata: restConfig.metadata,
            config: {
              ...restConfig,
              enabled: isFeatureFlagEnabled(value),
            },
          });
      results.push(
        existing
          ? await this.update(model, ...args)
          : await this.create(model, ...args)
      );
    }
    await this.refreshSnapshot(
      { ...options, source: options.source ?? FeatureFlagEnvironment },
      ...args
    );
    return results;
  }
}
