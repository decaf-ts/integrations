/**
 * @module integrations/feature-flags/audit
 * @summary Audit snapshot, diff, and actor-resolution helpers for feature flags.
 * @description Produces redacted, deterministic snapshots and before/after
 * change maps suitable for persistence in `FeatureFlagAudit` entries.
 */
import type { FeatureFlag } from "./models/FeatureFlag.model";
import type {
  FeatureFlagAuditAction,
  FeatureFlagAuditChange,
} from "./models/FeatureFlagAudit.model";

const SENSITIVE_KEY =
  /secret|password|passwd|token|authorization|api[-_]?key|credential|private[-_]?key|session|cookie/i;
const REDACTED = "[REDACTED]";
const MAX_AUDIT_DEPTH = 8;

function isContextLike(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.get === "function" ||
    typeof candidate.getOrUndefined === "function"
  ) {
    return true;
  }
  return (
    "user" in candidate ||
    "UUID" in candidate ||
    "principalId" in candidate ||
    "actor" in candidate
  );
}

function readContextValue(context: Record<string, unknown>, key: string): unknown {
  const readable = context as {
    getOrUndefined?: (name: string) => unknown;
    get?: (name: string) => unknown;
    getFromChildren?: (name: string) => unknown;
  };
  try {
    if (typeof readable.getOrUndefined === "function") {
      const value = readable.getOrUndefined(key);
      if (typeof value !== "undefined" && value !== null) return value;
    }
  } catch {
    // Context lookups may throw for absent keys; fall through.
  }
  try {
    if (typeof readable.get === "function") {
      const value = readable.get(key);
      if (typeof value !== "undefined" && value !== null) return value;
    }
  } catch {
    // Context lookups may throw for absent keys; fall through.
  }
  try {
    if (typeof readable.getFromChildren === "function") {
      const value = readable.getFromChildren(key);
      if (typeof value !== "undefined" && value !== null) return value;
    }
  } catch {
    // Context lookups may throw for absent keys; fall through.
  }
  if (key in context) return context[key];
  return undefined;
}

function normalizeActor(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, 256) : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of [
      "id",
      "sub",
      "principalId",
      "userId",
      "username",
      "name",
    ]) {
      const candidate = normalizeActor(record[key]);
      if (candidate) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolves a stable actor label from a request/context-like value by checking
 * common identity keys in priority order.
 *
 * @param context - Request context, context object, or identity record.
 * @returns The normalized actor label, or `undefined` when none is found.
 */
export function resolveFeatureFlagActor(context: unknown): string | undefined {
  if (!isContextLike(context)) return undefined;
  for (const key of [
    "user",
    "principal",
    "actor",
    "UUID",
    "uuid",
    "principalId",
    "subject",
  ]) {
    const actor = normalizeActor(readContextValue(context, key));
    if (actor) return actor;
  }
  return undefined;
}

/**
 * Resolves an actor from a list of call arguments by scanning from last to
 * first, matching the common convention that context is the final argument.
 *
 * @param args - Call arguments to inspect.
 * @returns The normalized actor label, or `undefined` when none is found.
 */
export function resolveFeatureFlagActorFromArgs(
  args: unknown[]
): string | undefined {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const actor = resolveFeatureFlagActor(args[index]);
    if (actor) return actor;
  }
  return undefined;
}

function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_AUDIT_DEPTH) return REDACTED;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeAuditValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>
    )) {
      result[key] = SENSITIVE_KEY.test(key)
        ? REDACTED
        : sanitizeAuditValue(entry, depth + 1);
    }
    return result;
  }
  return undefined;
}

/**
 * Deep-clones a value for audit storage, preserving dates and arrays while
 * copying plain objects.
 *
 * @param value - Value to clone.
 * @returns A structural clone of `value`.
 */
export function cloneFeatureFlagAuditValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((entry) => cloneFeatureFlagAuditValue(entry)) as unknown as T;
  }
  const clone: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    clone[key] = cloneFeatureFlagAuditValue(entry);
  }
  return clone as T;
}

/**
 * Builds a deterministically ordered snapshot of a feature flag's auditable
 * fields, redacting sensitive metadata/config keys.
 *
 * @param flag - Feature flag (or partial flag) to snapshot.
 * @returns The snapshot, or `undefined` when no flag is supplied.
 */
export function featureFlagAuditSnapshot(
  flag?: FeatureFlag | Partial<FeatureFlag> | null
): Record<string, unknown> | undefined {
  if (!flag) return undefined;
  const snapshot: Record<string, unknown> = {};
  for (const key of [
    "id",
    "key",
    "enabled",
    "description",
    "scope",
    "metadata",
    "config",
    "createdBy",
    "updatedBy",
  ] as const) {
    const value = (flag as Record<string, unknown>)[key];
    if (typeof value !== "undefined") {
      snapshot[key] =
        key === "metadata" || key === "config"
          ? sanitizeAuditValue(value)
          : value;
    }
  }
  return snapshot;
}

function stableAuditValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableAuditValue(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => typeof record[key] !== "undefined")
    .map((key) => `${JSON.stringify(key)}:${stableAuditValue(record[key])}`)
    .join(",")}}`;
}

/**
 * Computes before/after changes between two audit snapshots, ignoring the
 * `id` and `updatedBy` bookkeeping fields.
 *
 * @param previous - Snapshot before the change.
 * @param next - Snapshot after the change.
 * @returns A map of changed fields to `{ from, to }` values.
 */
export function diffFeatureFlagAuditSnapshots(
  previous?: Record<string, unknown>,
  next?: Record<string, unknown>
): Record<string, FeatureFlagAuditChange> {
  const changes: Record<string, FeatureFlagAuditChange> = {};
  const keys = new Set([
    ...Object.keys(previous ?? {}),
    ...Object.keys(next ?? {}),
  ]);
  for (const key of keys) {
    if (key === "updatedBy" || key === "id") continue;
    const before = previous?.[key];
    const after = next?.[key];
    if (stableAuditValue(before) === stableAuditValue(after)) continue;
    changes[key] = { from: before, to: after };
  }
  return changes;
}

/** Input describing a feature-flag audit entry to build. */
export interface FeatureFlagAuditInput {
  /** Mutation action that produced the audit entry. */
  action: FeatureFlagAuditAction;
  /** Flag state before the mutation. */
  previous?: FeatureFlag | Partial<FeatureFlag> | null;
  /** Flag state after the mutation. */
  next?: FeatureFlag | Partial<FeatureFlag> | null;
  /** Actor responsible for the mutation. */
  actor?: string;
  /** Origin of the mutation. Defaults to `"FeatureFlagService"`. */
  source?: string;
}

/**
 * Builds a ready-to-persist audit entry from a mutation input, deriving the
 * flag key, enabled state, redacted snapshots, and field-level diff.
 *
 * @param input - Mutation details.
 * @returns The audit entry fields without persistence bookkeeping.
 */
export function buildFeatureFlagAuditEntry(
  input: FeatureFlagAuditInput
): {
  flagKey: string;
  action: FeatureFlagAuditAction;
  actor?: string;
  enabled?: boolean;
  previous?: Record<string, unknown>;
  next?: Record<string, unknown>;
  changes: Record<string, FeatureFlagAuditChange>;
  source?: string;
} {
  const previous = featureFlagAuditSnapshot(input.previous);
  const next = featureFlagAuditSnapshot(input.next);
  const flagKey = String(next?.key ?? previous?.key ?? "");
  const enabled =
    typeof next?.enabled === "boolean"
      ? next.enabled
      : typeof previous?.enabled === "boolean"
        ? previous.enabled
        : undefined;
  return {
    flagKey,
    action: input.action,
    actor: input.actor,
    enabled,
    previous,
    next,
    changes: diffFeatureFlagAuditSnapshots(previous, next),
    source: input.source ?? "FeatureFlagService",
  };
}
