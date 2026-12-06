/**
 * @module integrations/feature-flags
 * @summary Feature flag constants and metadata keys.
 */

export const FEATURE_FLAG_ENV_ROOT = "featureFlag";
export const FEATURE_FLAG_ENV_PREFIX = "FEATURE_FLAG";

export const FEATURE_FLAG_MODEL_KEY = "feature-flags:model";
export const FEATURE_FLAG_SERVICE_KEY = "feature-flags:service";
export const FEATURE_FLAG_AUTH_KEY = "feature-flags:auth";
export const FEATURE_FLAG_BLOCK_KEY = "feature-flags:block";
export const FEATURE_FLAG_RENDER_KEY = "feature-flags:render-if";
export const FEATURE_FLAG_HIDE_KEY = "feature-flags:hide-on";

/** Cross-package UI contract: `{ id, kind: "show" | "hide", predicate }[]`. */
export const FEATURE_FLAG_UI_GATE_KEY = "ui.visibility-gates";

