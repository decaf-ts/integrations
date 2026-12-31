/**
 * @module integrations/feature-flags
 * @summary Feature flag constants and metadata keys.
 */

/** Environment/logging root key holding the feature-flag registry. */
export const FEATURE_FLAG_ENV_ROOT = "featureFlag";
/** Environment-variable prefix used to configure feature flags. */
export const FEATURE_FLAG_ENV_PREFIX = "FEATURE_FLAG";

/**
 * Default snapshot time-to-live (ms) for repository-backed providers and
 * `FeatureFlagService`. `0` is an explicit no-cache opt-out.
 */
export const FEATURE_FLAG_DEFAULT_TTL_MS = 60_000;

/** Default interval (ms) for the opt-in background polling scheduler. */
export const FEATURE_FLAG_DEFAULT_POLL_INTERVAL_MS = 60_000;

/** Default max-stale bound (ms) for the `"ignore"` repository failure policy. */
export const FEATURE_FLAG_DEFAULT_MAX_STALE_MS = FEATURE_FLAG_DEFAULT_TTL_MS;

/** Metadata key storing a model-level feature-flag rule. */
export const FEATURE_FLAG_MODEL_KEY = "feature-flags:model";
/** Metadata key storing a service-level feature-flag rule. */
export const FEATURE_FLAG_SERVICE_KEY = "feature-flags:service";
/**
 * @deprecated Legacy metadata key written by `@featureAuth` for v5
 * compatibility. It is not consumed for auth enforcement and does not combine
 * feature flags with auth or namespaces; use `@featureFlag` for flag rules and
 * `@auth`/`@uiguard` for auth.
 */
export const FEATURE_FLAG_AUTH_KEY = "feature-flags:auth";
/** Metadata key storing a legacy block-rule feature rule. */
export const FEATURE_FLAG_BLOCK_KEY = "feature-flags:block";
/** Metadata key storing a render-if feature predicate. */
export const FEATURE_FLAG_RENDER_KEY = "feature-flags:render-if";
/** Metadata key storing a hide-on feature predicate. */
export const FEATURE_FLAG_HIDE_KEY = "feature-flags:hide-on";
/** Metadata key listing the applications/consumers a flag applies to. */
export const FEATURE_FLAG_APPLICATIONS_KEY = "feature-flags:applications";
/** Metadata key of the UI guard contract shared with `ui-decorators`. */
export const FEATURE_FLAG_UI_GUARD_KEY = "uiguard";

/** Cross-package UI contract: `{ id, kind: "show" | "hide", predicate }[]`. */
export const FEATURE_FLAG_UI_GATE_KEY = "ui.visibility-gates";

