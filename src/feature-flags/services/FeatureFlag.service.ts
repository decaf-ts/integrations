/**
 * @module integrations/feature-flags/services/FeatureFlag.service
 * @summary Repository-backed feature-flag service with snapshot caching, polling, access grants, and audit trail.
 */
import {
  Condition,
  ModelService,
  Repository,
  repository,
  service,
} from "@decaf-ts/core";
import type { Repo } from "@decaf-ts/core";
import { InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import {
  FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS,
  FEATURE_FLAG_DEFAULT_TTL_MS,
} from "../constants";
import { FeatureFlagEnvironment } from "../environment";
import {
  FeatureFlagRefreshScheduler,
  diffFeatureFlagSnapshots,
} from "../FeatureFlagRefreshScheduler";
import {
  buildFeatureFlagAuditEntry,
  cloneFeatureFlagAuditValue,
  resolveFeatureFlagActorFromArgs,
} from "../audit";
import { FeatureFlagAccess } from "../models/FeatureFlagAccess.model";
import { FeatureFlag } from "../models/FeatureFlag.model";
import {
  FeatureFlagAudit,
  type FeatureFlagAuditAction,
} from "../models/FeatureFlagAudit.model";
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
  FeatureFlagErrorEvent,
  FeatureFlagEventListener,
  FeatureFlagReaderConfig,
  FeatureFlagReaderInput,
  FeatureFlagRefreshEvent,
  FeatureFlagRefreshReason,
  FeatureFlagRegistry,
  FeatureFlagRuntimeEvent,
  FeatureFlagUnsubscribe,
} from "../types";
import {
  cloneFeatureRegistry,
  featureFlagValueToBoolean,
  isFeatureFlagEnabled,
  isFeatureFlagEnabledByName,
  normalizeFeatureName,
  normalizeFeatureSubjectKey,
  normalizeFeatureSubjectType,
  sanitizeFeatureFlagError,
} from "../utils";

/** Lifecycle status of a `FeatureFlagService` snapshot. */
export type FeatureFlagServiceStatus = "NOT_READY" | "READY" | "ERROR";
/** Behavior when a repository read fails during refresh. */
export type FeatureFlagRepositoryFailurePolicy = "fail-closed" | "ignore";

/** Configuration accepted by {@link FeatureFlagService.initialize}. */
export interface FeatureFlagServiceConfig extends FeatureFlagReaderConfig {
  /** Reader instance, class, or factory used to load environment flags. */
  reader?: FeatureFlagReaderLike;
  /** Repository override used to persist and load flag rows. */
  repository?: Repository<FeatureFlag, any>;
  /**
   * Time-to-live of the merged snapshot in ms. Defaults to
   * `FEATURE_FLAG_DEFAULT_TTL_MS` (60 000); `0` is an explicit no-cache opt-out
   * that refreshes on every async read.
   */
  cacheTtlMs?: number;
  /**
   * Opt-in background polling refresh. Defaults to `false`. Staleness is
   * bounded by `min(cacheTtlMs, pollIntervalMs)`.
   */
  polling?: boolean;
  /** Poll interval in ms. Defaults to 60 000. */
  pollIntervalMs?: number;
  /**
   * Maximum age (ms) the `"ignore"` policy may retain the last-known-good
   * snapshot after a failed refresh. Defaults to `cacheTtlMs`.
   */
  maxStaleMs?: number;
  /**
   * Explicit policy when the repository read fails. `fail-closed` (default)
   * surfaces the failure and fails initialization/refresh without ever serving
   * stale values beyond TTL; `ignore` retains the last-known-good snapshot up
   * to `maxStaleMs` and reports the failure through `onRepositoryError`.
   */
  repositoryFailurePolicy?: FeatureFlagRepositoryFailurePolicy;
  /** Callback notified when a repository read fails under either policy. */
  onRepositoryError?: (error: unknown) => void;
}

/**
 * Repository-backed feature-flag service.
 *
 * Merges environment flags with persisted rows into a cached registry, supports
 * TTL/polling refresh, exposes synchronous and asynchronous evaluation, manages
 * per-subject access grants, and records an audit trail on flag mutations.
 */
@service(FeatureFlag)
export class FeatureFlagService extends ModelService<FeatureFlag> {
  private reader: FeatureFlagReader = new EnvironmentFeatureFlagReader();
  private cachedRegistry: FeatureFlagRegistry = {};
  private readerConfig: FeatureFlagReaderInput = {};
  private refreshedAt = 0;
  private statusValue: FeatureFlagServiceStatus = "NOT_READY";
  private lastErrorValue?: unknown;
  private initialized = false;
  private cacheTtlMs = FEATURE_FLAG_DEFAULT_TTL_MS;
  private maxStaleMs = FEATURE_FLAG_DEFAULT_TTL_MS;
  private pollIntervalMs = FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
  private repositoryFailurePolicy: FeatureFlagRepositoryFailurePolicy = "fail-closed";
  private onRepositoryError?: (error: unknown) => void;
  private refreshInFlight?: Promise<FeatureFlagRegistry>;
  private listeners = new Set<FeatureFlagEventListener>();
  private scheduler?: FeatureFlagRefreshScheduler;
  private auditEntries: FeatureFlagAudit[] = [];
  private readonly auditEntryLimit = 1000;
  protected auditRepository?: Repo<FeatureFlagAudit>;
  @repository(FeatureFlagAccess)
  protected accessRepository!: Repo<FeatureFlagAccess>;

  /** Creates a service bound to the `FeatureFlag` model. */
  constructor() {
    super(FeatureFlag);
  }

  /** Current service snapshot status. */
  get providerStatus(): FeatureFlagServiceStatus {
    return this.statusValue;
  }

  /** Last repository or refresh error, cleared after a successful refresh. */
  get lastError(): unknown {
    return this.lastErrorValue;
  }

  /** Epoch timestamp (ms) of the last successful snapshot refresh. */
  get lastRefreshedAt(): number {
    return this.refreshedAt;
  }

  /** Configured snapshot TTL in milliseconds. */
  get ttl(): number {
    return this.cacheTtlMs;
  }

  /** Whether background polling is currently running. */
  get polling(): boolean {
    return !!this.scheduler?.isRunning;
  }

  /**
   * Subscribes to plain refresh/change/error notifications from the service.
   *
   * @param listener - Event listener to register.
   * @returns An unsubscribe function.
   */
  subscribe(listener: FeatureFlagEventListener): FeatureFlagUnsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: FeatureFlagRuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observability handlers must never break evaluation.
      }
    }
  }

  private emitRepositoryError(
    reason: FeatureFlagRefreshReason,
    error: unknown
  ): void {
    const event: FeatureFlagErrorEvent = {
      type: "error",
      provider: "decaf-feature-flag-service",
      reason,
      error: sanitizeFeatureFlagError(error),
      refreshedAt: Date.now(),
    };
    this.emit(event);
  }

  /**
   * Configures the service, performs the initial snapshot refresh, and
   * optionally starts polling. Returns the effective configuration and reader.
   *
   * @param args - A leading {@link FeatureFlagServiceConfig} followed by context args.
   * @returns The effective configuration and resolved reader.
   */
  async initialize(
    ...args: any[]
  ): Promise<{ config: FeatureFlagServiceConfig; client: FeatureFlagReader }> {
    const config = (args[0] as FeatureFlagServiceConfig | undefined) ?? {};
    this.stopPolling();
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
    this.cacheTtlMs = config.cacheTtlMs ?? FEATURE_FLAG_DEFAULT_TTL_MS;
    this.maxStaleMs = config.maxStaleMs ?? this.cacheTtlMs;
    this.pollIntervalMs =
      config.pollIntervalMs ?? FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS;
    this.repositoryFailurePolicy =
      config.repositoryFailurePolicy ?? "fail-closed";
    this.onRepositoryError = config.onRepositoryError;
    this.cachedRegistry = await this.refreshNow("initialize", ...args);
    this.initialized = true;
    if (this.statusValue !== "ERROR") this.statusValue = "READY";
    if (config.polling) this.startPolling(this.pollIntervalMs);
    const effectiveConfig: FeatureFlagServiceConfig = {
      ...config,
      cacheTtlMs: this.cacheTtlMs,
      reader: this.reader,
      readerConfig: this.readerConfig,
    };
    return { config: effectiveConfig, client: this.reader };
  }

  /**
   * Overloaded refresh entry point: preserves the base service refresh when
   * called with repository-refresh arguments, and otherwise rebuilds the
   * feature-flag snapshot.
   */
  /**
   * Base-service refresh overload invoked with repository-refresh arguments.
   *
   * @param table - Model/table being refreshed.
   * @param event - Repository event name.
   * @param id - Record id being refreshed.
   * @param args - Remaining context arguments.
   */
  override refresh(
    table: any,
    event: string,
    id: any,
    ...args: any[]
  ): Promise<void>;
  /**
   * Feature-flag snapshot refresh overload; rebuilds the merged registry.
   *
   * @param args - Optional refresh/context arguments.
   * @returns The refreshed registry.
   */
  refresh(...args: any[]): Promise<FeatureFlagRegistry>;
  /** Dispatches between the base-service refresh and snapshot refresh. */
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
    return this.refreshNow("manual", ...args);
  }

  /**
   * Explicit refresh with a reason, used by the scheduler and invalidation
   * hooks. Concurrent triggers share a single in-flight refresh.
   *
   * @param reason - Reason label for emitted refresh events.
   * @param args - Context arguments forwarded to repository reads.
   * @returns A copy of the refreshed registry.
   */
  async refreshNow(
    reason: FeatureFlagRefreshReason = "manual",
    ...args: any[]
  ): Promise<FeatureFlagRegistry> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const run: Promise<FeatureFlagRegistry> = this.performRefresh(reason, ...args).finally(() => {
      if (this.refreshInFlight === run) this.refreshInFlight = undefined;
    });
    this.refreshInFlight = run;
    return run;
  }

  /**
   * Starts opt-in background polling refresh, bounded by `min(intervalMs, ttl)`.
   *
   * @param intervalMs - Polling interval in milliseconds.
   */
  startPolling(intervalMs: number = this.pollIntervalMs): void {
    this.stopPolling();
    const effective =
      this.cacheTtlMs > 0 ? Math.min(intervalMs, this.cacheTtlMs) : intervalMs;
    this.scheduler = new FeatureFlagRefreshScheduler({
      intervalMs: effective,
      provider: "decaf-feature-flag-service",
      refresh: () => this.refreshNow("poll"),
    });
    this.scheduler.start();
  }

  /** Stops background polling refresh. */
  stopPolling(): void {
    this.scheduler?.stop();
    this.scheduler = undefined;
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

  private applySnapshot(
    registry: FeatureFlagRegistry,
    reason: FeatureFlagRefreshReason,
    previous: FeatureFlagRegistry,
    now: number = Date.now()
  ): FeatureFlagRegistry {
    const hadPreviousSnapshot = this.refreshedAt > 0;
    this.cachedRegistry = cloneFeatureRegistry(registry);
    this.refreshedAt = now;
    const refreshEvent: FeatureFlagRefreshEvent = {
      type: "refresh",
      provider: "decaf-feature-flag-service",
      reason,
      refreshedAt: now,
    };
    this.emit(refreshEvent);
    if (hadPreviousSnapshot) {
      const diff = diffFeatureFlagSnapshots(previous, this.cachedRegistry);
      if (diff.hasChanges) {
        this.emit({
          type: "change",
          provider: "decaf-feature-flag-service",
          reason,
          changedKeys: diff.changedKeys,
          addedKeys: diff.addedKeys,
          removedKeys: diff.removedKeys,
          refreshedAt: now,
        });
      }
    }
    return cloneFeatureRegistry(this.cachedRegistry);
  }

  private async performRefresh(
    reason: FeatureFlagRefreshReason,
    ...args: any[]
  ): Promise<FeatureFlagRegistry> {
    const previous = cloneFeatureRegistry(this.cachedRegistry);
    const envRegistry = await this.reader.read({
      ...this.readerConfig,
      source: this.readerConfig.source ?? FeatureFlagEnvironment,
    });
    let persisted: FeatureFlag[];
    if (!this.hasRepository()) {
      this.statusValue = "READY";
      return this.applySnapshot(envRegistry, reason, previous);
    }
    try {
      persisted = await this.repo.select().execute(...args);
      this.lastErrorValue = undefined;
    } catch (error) {
      this.lastErrorValue = error;
      this.onRepositoryError?.(error);
      this.emitRepositoryError(reason, error);
      if (this.repositoryFailurePolicy === "fail-closed") {
        // Never serve stale values beyond TTL under fail-closed.
        this.cachedRegistry = {};
        this.refreshedAt = 0;
        this.statusValue = "ERROR";
        throw new InternalError(
          `Failed to read feature flags from the repository (fail-closed): ${sanitizeFeatureFlagError(error)}`
        );
      }
      const now = Date.now();
      if (this.refreshedAt && now - this.refreshedAt <= this.maxStaleMs) {
        // Retain last-known-good snapshot inside the explicit max-stale bound.
        this.statusValue = "ERROR";
        return cloneFeatureRegistry(this.cachedRegistry);
      }
      // Beyond maxStale (or no last-known-good): serve safe environment only.
      this.statusValue = "ERROR";
      return this.applySnapshot(envRegistry, reason, previous, now);
    }

    const registry = cloneFeatureRegistry(envRegistry);
    for (const flag of persisted) {
      registry[flag.key] = flag.enabled ? (flag.config ?? true) : false;
    }
    this.statusValue = "READY";
    return this.applySnapshot(registry, reason, previous);
  }

  private async ensureFresh(...args: any[]): Promise<void> {
    if (this.cacheTtlMs > 0 && this.refreshedAt) {
      const age = Date.now() - this.refreshedAt;
      const beyondStale =
        this.repositoryFailurePolicy === "ignore" &&
        this.statusValue === "ERROR" &&
        age > this.maxStaleMs;
      if (age < this.cacheTtlMs && !beyondStale) {
        return;
      }
    }
    try {
      await this.refreshNow("ttl-expired", ...args);
    } catch {
      // Fail-closed path already cleared the snapshot and recorded the error;
      // reads must return fail-closed defaults, not stale values.
    }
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

  private getAuditRepository(): Repo<FeatureFlagAudit> | undefined {
    if (this.auditRepository) return this.auditRepository;
    try {
      this.auditRepository = Repository.forModel(
        FeatureFlagAudit
      ) as unknown as Repo<FeatureFlagAudit>;
      return this.auditRepository;
    } catch {
      return undefined;
    }
  }

  private async readExistingFeatureFlag(
    model: FeatureFlag,
    ...args: any[]
  ): Promise<FeatureFlag | undefined> {
    try {
      const repo = this.repo as any;
      if (!repo || typeof repo.findOneBy !== "function") return undefined;
      if (model.id) {
        return (await repo.findOneBy("id", model.id, ...args)) as FeatureFlag;
      }
      if (model.key) {
        return (await repo.findOneBy(
          "key",
          model.key,
          ...args
        )) as FeatureFlag;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private auditSequence = 0;

  private nextAuditId(): string {
    this.auditSequence += 1;
    const cryptoLike = (
      globalThis as { crypto?: { randomUUID?: () => string } }
    ).crypto;
    if (cryptoLike && typeof cryptoLike.randomUUID === "function") {
      return cryptoLike.randomUUID();
    }
    return `feature-flag-audit-${Date.now()}-${this.auditSequence}`;
  }

  private async recordAuditEntry(
    action: FeatureFlagAuditAction,
    previous: FeatureFlag | Partial<FeatureFlag> | undefined,
    next: FeatureFlag | Partial<FeatureFlag> | undefined,
    actor: string | undefined,
    ...args: any[]
  ): Promise<FeatureFlagAudit> {
    const { log, ctxArgs } = (
      await this.logCtx(args, "featureFlagAudit", true)
    ).for(this.recordAuditEntry);
    const entry = buildFeatureFlagAuditEntry({
      action,
      previous,
      next,
      actor,
    });
    const createdAt = new Date();
    const record = new FeatureFlagAudit({
      ...entry,
      id: this.nextAuditId(),
      createdAt,
    });
    this.auditEntries.push(record);
    if (this.auditEntries.length > this.auditEntryLimit) {
      this.auditEntries.splice(
        0,
        this.auditEntries.length - this.auditEntryLimit
      );
    }
    const repo = this.getAuditRepository();
    if (repo && typeof repo.create === "function") {
      try {
        const persisted = await repo.create(
          new FeatureFlagAudit({ ...entry, createdAt }),
          ...ctxArgs
        );
        if (persisted?.id) record.id = persisted.id;
        log.debug("feature flag audit persisted", {
          flagKey: entry.flagKey,
          action: entry.action,
        });
      } catch (error) {
        log.warn("feature flag audit persistence failed", {
          flagKey: entry.flagKey,
          action: entry.action,
          error: sanitizeFeatureFlagError(error),
        });
      }
    }
    return record;
  }

  /**
   * Returns a copy of the in-memory audit trail, optionally filtered by flag
   * key (normalized for comparison).
   *
   * @param flagKey - Optional flag key to filter by.
   * @returns Audit entries ordered oldest to newest.
   */
  listAuditTrail(flagKey?: string): FeatureFlagAudit[] {
    const normalized =
      typeof flagKey === "string" ? normalizeFeatureName(flagKey) : undefined;
    return this.auditEntries
      .filter(
        (entry) =>
          !normalized ||
          normalizeFeatureName(entry.flagKey) === normalized ||
          entry.flagKey === flagKey
      )
      .map((entry) =>
        Object.assign(
          new FeatureFlagAudit(),
          cloneFeatureFlagAuditValue(entry)
        )
      );
  }

  /**
   * Creates a flag after normalizing its key, records the actor, updates the
   * cached snapshot, and writes an audit entry.
   *
   * @param model - Feature flag to create.
   * @param args - Context arguments.
   * @returns The created flag.
   */
  override async create(
    model: FeatureFlag,
    ...args: any[]
  ): Promise<FeatureFlag> {
    model.key = normalizeFeatureName(model.key);
    model.enabled ??= true;
    const actor = resolveFeatureFlagActorFromArgs(args);
    if (actor) {
      model.createdBy = actor;
      model.updatedBy = actor;
    }
    const created = await super.create(model, ...args);
    this.setCachedFlag(created);
    await this.recordAuditEntry(
      "create",
      undefined,
      created,
      actor ?? created.createdBy,
      ...args
    );
    return created;
  }

  /**
   * Updates a flag after normalizing its key, preserves the original creator,
   * records the actor, updates the cache, and writes a diffed audit entry.
   *
   * @param model - Feature flag to update.
   * @param args - Context arguments.
   * @returns The updated flag.
   */
  override async update(
    model: FeatureFlag,
    ...args: any[]
  ): Promise<FeatureFlag> {
    model.key = normalizeFeatureName(model.key);
    model.enabled ??= true;
    const actor = resolveFeatureFlagActorFromArgs(args);
    const previous = await this.readExistingFeatureFlag(model, ...args);
    if (!model.createdBy && previous?.createdBy) {
      model.createdBy = previous.createdBy;
    }
    if (actor) {
      model.updatedBy = actor;
    }
    const updated = await super.update(model, ...args);
    this.setCachedFlag(updated);
    await this.recordAuditEntry(
      "update",
      previous,
      updated,
      actor ?? updated.updatedBy,
      ...args
    );
    return updated;
  }

  /**
   * Deletes a flag, removes it from the cached snapshot, and writes a deletion
   * audit entry using the pre-delete state when readable.
   *
   * @param key - Primary key of the flag to delete.
   * @param args - Context arguments.
   * @returns The deleted flag.
   */
  override async delete(key: any, ...args: any[]): Promise<FeatureFlag> {
    const actor = resolveFeatureFlagActorFromArgs(args);
    let previous: FeatureFlag | undefined;
    try {
      const repo = this.repo as any;
      if (repo && typeof repo.read === "function") {
        previous = (await repo.read(key, ...args)) as FeatureFlag;
      }
    } catch {
      previous = undefined;
    }
    const deleted = await super.delete(key, ...args);
    if (deleted?.key) {
      const next = cloneFeatureRegistry(this.cachedRegistry);
      delete next[deleted.key];
      this.cachedRegistry = next;
    }
    await this.recordAuditEntry(
      "delete",
      previous ?? deleted,
      undefined,
      actor ?? deleted?.updatedBy ?? deleted?.createdBy,
      ...args
    );
    return deleted;
  }

  /**
   * Finds one flag by a field, normalizing string values when the field is `key`.
   *
   * @param key - Field to match.
   * @param value - Value to match.
   * @param args - Context arguments.
   * @returns The matching flag.
   */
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

  /**
   * Reads multiple flags by key and refreshes their entries in the cached
   * snapshot.
   *
   * @param keys - Primary keys to read.
   * @param args - Context arguments.
   * @returns The matching flags.
   */
  override async readAll(keys: any[], ...args: any[]): Promise<FeatureFlag[]> {
    const result = await this.repo.readAll(keys, ...args);
    for (const flag of result) this.setCachedFlag(flag);
    return result;
  }

  /**
   * Lists persisted flags whose `enabled` field is `true`.
   *
   * @param args - Context arguments.
   * @returns Enabled flags.
   */
  async listEnabled(...args: any[]): Promise<FeatureFlag[]> {
    return this.repo
      .select()
      .where(Condition.attr<FeatureFlag>("enabled").eq(true))
      .execute(...args);
  }

  /**
   * Grants a subject access to a feature, creating or updating the matching
   * `FeatureFlagAccess` record.
   *
   * @param input - Subject and feature access details.
   * @param args - Context arguments.
   * @returns The created or updated access record.
   */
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

  /**
   * Revokes a subject's access to a feature, deleting the matching access
   * record when present.
   *
   * @param input - Subject and feature key to revoke.
   * @param args - Context arguments.
   * @returns The deleted access record, or `undefined` when none existed.
   */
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

  /**
   * Finds the first feature-access record matching a query.
   *
   * @param query - Subject and feature filter.
   * @param args - Context arguments.
   * @returns The matching access record.
   * @throws {NotFoundError} When no access record matches.
   */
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

  /**
   * Lists every feature-access record matching a query.
   *
   * @param query - Subject and feature filter.
   * @param args - Context arguments.
   * @returns Matching access records.
   */
  async listFeatureAccess(
    query: FeatureFlagAccessQuery,
    ...args: any[]
  ): Promise<FeatureFlagAccess[]> {
    return this.getAccessRepository()
      .select()
      .where(this.buildAccessCondition(query))
      .execute(...args);
  }

  /**
   * Resolves the enabled feature registry a subject is granted access to,
   * ensuring the snapshot is fresh and filtering to enabled grants.
   *
   * @param subject - Subject to resolve grants for.
   * @param args - Context arguments.
   * @returns The subject's enabled feature registry.
   */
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

  /**
   * Checks whether a feature is enabled and granted for a subject.
   *
   * @param key - Feature key to check.
   * @param subject - Subject to check grants for.
   * @param args - Context arguments.
   * @returns `true` when the feature is enabled for the subject.
   */
  async isEnabledForSubject(
    key: string,
    subject: FeatureFlagAccessSubject,
    ...args: any[]
  ): Promise<boolean> {
    const registry = await this.resolveFeatureFlagsForSubject(subject, ...args);
    return isFeatureFlagEnabledByName(registry, key);
  }

  private isSyncSnapshotExpired(now: number = Date.now()): boolean {
    if (!this.refreshedAt) return this.cacheTtlMs > 0;
    const age = now - this.refreshedAt;
    if (
      this.repositoryFailurePolicy === "ignore" &&
      this.statusValue === "ERROR"
    ) {
      return age > this.maxStaleMs;
    }
    if (this.cacheTtlMs <= 0) return false;
    return age >= this.cacheTtlMs;
  }

  /**
   * Synchronously evaluates a feature flag from the cached snapshot. Throws
   * when the service is not initialized; an expired snapshot triggers a
   * background refresh and fails closed with `false`.
   *
   * @param key - Feature key to evaluate.
   * @returns Whether the feature is enabled.
   */
  isEnabled(key: string): boolean {
    this.assertInitialized();
    if (this.isSyncSnapshotExpired()) {
      void this.refreshNow("ttl-expired").catch(() => {
        // Fail-closed: the synchronous read below must not surface stale data.
      });
      return false;
    }
    const normalizedKey = normalizeFeatureName(key);
    return isFeatureFlagEnabledByName(this.cachedRegistry, normalizedKey);
  }

  /**
   * Resolves the current feature-flag registry, refreshing when the snapshot is
   * expired or missing.
   *
   * @param args - Context arguments.
   * @returns A copy of the merged registry.
   */
  async resolveFeatureFlags(...args: any[]): Promise<FeatureFlagRegistry> {
    this.assertInitialized();
    await this.ensureFresh(...args);
    return cloneFeatureRegistry(this.cachedRegistry);
  }

  /** Alias matching the provider/OpenFeature snapshot vocabulary. */
  async snapshot(): Promise<FeatureFlagRegistry> {
    return this.resolveFeatureFlags();
  }

  /**
   * Mirrors the environment registry into persisted rows.
   *
   * Upserts every key present in the environment registry and then reconciles
   * vanished keys: because the environment registry is authoritative for
   * `syncFromEnvironment`, any persisted row whose key is no longer present is
   * disabled (default) or deleted (`vanishedPolicy: "delete"`) so removed
   * environment rows are never left active. Set `pruneVanished: false` to keep
   * upsert-only behavior.
   *
   * @param options - Reader options plus prune policy.
   * @param args - Context arguments.
   * @returns The created or updated persisted flags.
   */
  async syncFromEnvironment(
    options: FeatureFlagReaderInput & {
      pruneVanished?: boolean;
      vanishedPolicy?: "disable" | "delete";
    } = {},
    ...args: any[]
  ): Promise<FeatureFlag[]> {
    this.assertInitialized();
    const {
      pruneVanished = true,
      vanishedPolicy = "disable",
      ...readerOptions
    } = options;
    const registry = await this.reader.read({
      ...readerOptions,
      source: readerOptions.source ?? FeatureFlagEnvironment,
    });
    const normalizedRegistry: FeatureFlagRegistry = {};
    for (const [key, value] of Object.entries(registry)) {
      normalizedRegistry[normalizeFeatureName(key)] = value;
    }
    const results: FeatureFlag[] = [];
    for (const [normalizedKey, value] of Object.entries(normalizedRegistry)) {
      const config =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as FeatureFlagConfig)
          : { enabled: Boolean(value) };
      const { enabled: _ignoredEnabled, ...restConfig } = config;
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
    if (pruneVanished && this.hasRepository()) {
      const persisted = await this.repo.select().execute(...args);
      for (const row of persisted) {
        const rowKey = normalizeFeatureName(row.key);
        if (Object.prototype.hasOwnProperty.call(normalizedRegistry, rowKey)) {
          continue;
        }
        if (vanishedPolicy === "delete") {
          await this.delete(row.id, ...args);
          continue;
        }
        if (row.enabled === false) continue;
        const disabled = Object.assign(row, {
          enabled: false,
          config: {
            ...(row.config ?? {}),
            enabled: false,
          },
        });
        await this.update(disabled, ...args);
      }
    }
    await this.refreshNow(
      "environment",
      { ...readerOptions, source: readerOptions.source ?? FeatureFlagEnvironment },
      ...args
    );
    return results;
  }
}
