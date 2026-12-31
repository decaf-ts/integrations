/**
 * @module integrations/feature-flags/models/FeatureFlagAudit.model
 * @summary Persisted audit-trail model for feature-flag mutations.
 */
import { description } from "@decaf-ts/decoration";
import { BaseModel } from "@decaf-ts/core";
import { column, createdAt, pk, table, uuid } from "@decaf-ts/core";
import { model, required } from "@decaf-ts/decorator-validation";

/** Lifecycle action recorded in a feature-flag audit entry. */
export type FeatureFlagAuditAction = "create" | "update" | "delete";

/** Before/after values of one changed feature-flag property. */
export interface FeatureFlagAuditChange {
  /** Previous value, when one existed. */
  from?: unknown;
  /** New value, when one exists. */
  to?: unknown;
}

/**
 * Persisted audit trail entry for a feature-flag change, storing the actor,
 * flag key, action, and before/after snapshots.
 */
@description("Persisted audit trail entry for a feature flag change")
@table("feature_flag_audits")
@model()
export class FeatureFlagAudit extends BaseModel {
  /**
   * Creates an audit entry populated from the supplied partial data.
   *
   * @param data - Optional initial field values.
   */
  constructor(data?: Partial<FeatureFlagAudit>) {
    super(data);
  }

  /** Primary key of the audit entry. */
  @pk()
  @uuid()
  id!: string;

  /** Key of the feature flag that changed. */
  @required()
  @column()
  flagKey!: string;

  /** Action that produced the audit entry. */
  @required()
  @column()
  action!: FeatureFlagAuditAction;

  /** Identifier of the actor responsible for the change. */
  @column()
  actor?: string;

  /** Enabled state of the flag at the time of the change. */
  @column()
  enabled?: boolean;

  /** Snapshot of the flag before the change. */
  @column()
  previous?: Record<string, unknown>;

  /** Snapshot of the flag after the change. */
  @column()
  next?: Record<string, unknown>;

  /** Per-property before/after differences. */
  @column()
  changes?: Record<string, FeatureFlagAuditChange>;

  /** Origin of the change (for example an API, CLI, or scheduler). */
  @column()
  source?: string;

  /** Timestamp when the audit entry was created. */
  @createdAt()
  createdAt!: Date;
}
