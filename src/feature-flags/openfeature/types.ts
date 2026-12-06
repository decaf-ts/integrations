/**
 * @module integrations/feature-flags/openfeature/types
 * @summary Local, structural OpenFeature-compatible types.
 * @description The types are structurally compatible with
 * `@openfeature/server-sdk` without forcing it on browser bundles. No vendor
 * SDK is imported here.
 */
import type { Logger } from "@decaf-ts/logging";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/** OpenFeature evaluation context, including the required targeting key. */
export interface EvaluationContext {
  targetingKey?: string;
  user?: JsonObject & {
    id?: string;
    roles?: string[];
    namespaces?: string[];
  };
  account?: JsonObject & {
    id?: string;
    plan?: string;
    config?: JsonObject;
  };
  namespace?: string;
  model?: string;
  route?: string;
  service?: string;
  [key: string]: JsonValue | undefined;
}

export type EvaluationReason =
  | "STATIC"
  | "DEFAULT"
  | "TARGETING_MATCH"
  | "SPLIT"
  | "CACHED"
  | "DISABLED"
  | "UNKNOWN"
  | "STALE"
  | "ERROR"
  | (string & {});

export type ErrorCode =
  | "PROVIDER_NOT_READY"
  | "PROVIDER_FATAL"
  | "FLAG_NOT_FOUND"
  | "PARSE_ERROR"
  | "TYPE_MISMATCH"
  | "TARGETING_KEY_MISSING"
  | "INVALID_CONTEXT"
  | "GENERAL";

export type ProviderStatus =
  | "NOT_READY"
  | "READY"
  | "ERROR"
  | "STALE"
  | "FATAL"
  | "RECONCILING";

export const ProviderEvents = {
  PROVIDER_READY: "PROVIDER_READY",
  PROVIDER_ERROR: "PROVIDER_ERROR",
  PROVIDER_STALE: "PROVIDER_STALE",
  PROVIDER_CONFIGURATION_CHANGED: "PROVIDER_CONFIGURATION_CHANGED",
  PROVIDER_RECONCILING: "PROVIDER_RECONCILING",
} as const;

export type ProviderEvent =
  (typeof ProviderEvents)[keyof typeof ProviderEvents];
export type ProviderEventHandler = (details?: unknown) => void;

/** Minimal structural hook type; standard SDK hooks remain compatible. */
export interface Hook {
  readonly name?: string;
}

export interface ResolutionDetails<T> {
  value: T;
  variant?: string;
  reason?: EvaluationReason;
  errorCode?: ErrorCode;
  errorMessage?: string;
  flagMetadata?: Record<string, string | number | boolean>;
}

export interface FlagEvaluationDetails<T> extends ResolutionDetails<T> {
  flagKey: string;
}

export interface ProviderMetadata {
  name: string;
}

export interface EvaluationOptions {
  [key: string]: unknown;
}

export interface FeatureFlagProvider {
  readonly metadata: ProviderMetadata;
  readonly runsOn?: "server" | "client";
  readonly hooks?: Hook[];
  readonly domainScoped?: boolean;
  initialize?(context?: EvaluationContext, domain?: string): Promise<void>;
  shutdown?(): Promise<void>;
  onContextChanged?(
    oldContext: EvaluationContext,
    newContext: EvaluationContext
  ): Promise<void>;
  track?(
    name: string,
    context: EvaluationContext,
    details: Record<string, JsonValue>
  ): void;
  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<boolean>>;
  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<string>>;
  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<number>>;
  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<T>>;
}

/**
 * @description Decaf extension: resolve the raw stored value without a type
 * constraint, so the synchronous engine can serve every typed getter from one
 * snapshot. Built-in providers implement it; the engine falls back to boolean
 * evaluation for external providers that do not.
 */
export interface RawResolvableProvider {
  resolveEvaluation?(
    key: string,
    context: EvaluationContext,
    logger?: Logger
  ): Promise<ResolutionDetails<unknown>>;
}

export interface FeatureFlagClient {
  readonly metadata: { domain: string };
  readonly providerStatus: ProviderStatus;

  getBooleanValue(
    key: string,
    defaultValue: boolean,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): boolean;
  getBooleanDetails(
    key: string,
    defaultValue: boolean,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): FlagEvaluationDetails<boolean>;
  getStringValue(
    key: string,
    defaultValue: string,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): string;
  getStringDetails(
    key: string,
    defaultValue: string,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): FlagEvaluationDetails<string>;
  getNumberValue(
    key: string,
    defaultValue: number,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): number;
  getNumberDetails(
    key: string,
    defaultValue: number,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): FlagEvaluationDetails<number>;
  getObjectValue<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): T;
  getObjectDetails<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context?: EvaluationContext,
    options?: EvaluationOptions
  ): FlagEvaluationDetails<T>;

  addHooks(...hooks: Hook[]): void;
  addHandler(event: ProviderEvent, handler: ProviderEventHandler): void;
  removeHandler(event: ProviderEvent, handler: ProviderEventHandler): void;
  setContext(context: EvaluationContext): Promise<void>;
  close(): Promise<void>;
}

/** A provider that can produce a bulk snapshot for hot-path consumers. */
export interface SnapshotCapableProvider {
  snapshot(
    context: EvaluationContext
  ): Promise<Record<string, ResolutionDetails<unknown>>>;
}

export interface FeatureFlagEngineOptions {
  provider?: FeatureFlagProvider;
  domain?: string;
  keys?: string[];
}
