-- Feature-flag persistence schema migration fixture.
-- Mirrors src/feature-flags/models/FeatureFlag.model.ts and
-- src/feature-flags/models/FeatureFlagAccess.model.ts: UUID primary keys,
-- required columns, the unique feature_flags.key constraint, nullable JSONB
-- metadata/config payloads, and created/updated timestamps.
--
-- Idempotent: every statement is safe to replay on an already-migrated
-- database.

CREATE TABLE IF NOT EXISTS feature_flags (
  id uuid PRIMARY KEY,
  "key" text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  description text,
  scope text,
  metadata jsonb,
  config jsonb,
  "createdBy" text,
  "updatedBy" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_feature_flags_key
  ON feature_flags ("key");

CREATE TABLE IF NOT EXISTS feature_flag_access (
  id uuid PRIMARY KEY,
  "featureKey" text NOT NULL,
  "subjectType" text NOT NULL,
  "subjectKey" text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  metadata jsonb,
  "createdBy" text,
  "updatedBy" text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_feature_flag_access_subject
  ON feature_flag_access ("subjectType", "subjectKey");

CREATE INDEX IF NOT EXISTS ix_feature_flag_access_feature
  ON feature_flag_access ("featureKey");
