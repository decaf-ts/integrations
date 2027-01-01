/**
 * @description Current control protocol version identifier.
 * @summary Literal `"dcp-1"` carried in every control envelope and manifest as
 * the `v` field.
 *
 * @constant
 * @type {string}
 * @memberOf module:integrations.control
 */
export const DCP_VERSION = "dcp-1" as const;

/**
 * @description Literal type of {@link DCP_VERSION}.
 * @summary Only the current protocol version string is assignable.
 *
 * @typedef {string} DcpVersion
 * @memberOf module:integrations.control
 */
export type DcpVersion = typeof DCP_VERSION;

/**
 * @description All canonical control error codes.
 * @summary Closed list of machine-readable error identifiers used by
 * {@link ControlError}, envelopes, policy decisions, and registry checks.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_ERROR_CODES = [
  "VALIDATION",
  "UNKNOWN_SURFACE",
  "UNKNOWN_OP",
  "UNKNOWN_QUERY",
  "NOT_FOUND",
  "STALE_REVISION",
  "CONFLICT",
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "APPROVAL_EXPIRED",
  "POLICY_DENIED",
  "CAPABILITY_NOT_ALLOWED",
  "LOCAL_DEPLOYMENT_REQUIRED",
  "DESKTOP_SESSION_REQUIRED",
  "TENANT_FORBIDDEN",
  "CAPABILITY_UNAVAILABLE",
  "TIMEOUT",
  "CANCELLED",
  "RATE_LIMITED",
  "VERSION_UNSUPPORTED",
  "INTERNAL",
] as const;

/**
 * @description Canonical control error identifier.
 * @summary Union of the literal values in {@link CONTROL_ERROR_CODES}.
 *
 * @typedef {string} ControlErrorCode
 * @memberOf module:integrations.control
 */
export type ControlErrorCode = (typeof CONTROL_ERROR_CODES)[number];

/**
 * @description Supported control invocation channels.
 * @summary Channel identifiers used by policy evaluation and registry
 * projection.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_CHANNELS = ["tool", "command", "voice"] as const;

/**
 * @description Control invocation channel.
 * @summary Union of the literal values in {@link CONTROL_CHANNELS}.
 *
 * @typedef {string} ControlChannel
 * @memberOf module:integrations.control
 */
export type ControlChannel = (typeof CONTROL_CHANNELS)[number];

/**
 * @description Built-in control risk categories.
 * @summary Risk identifiers used by descriptors and policy rules; arbitrary
 * string risks are also accepted by {@link ControlRisk}.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_RISKS = [
  "read",
  "write",
  "ui",
  "guarded",
  "os",
  "admin",
  "network",
  "external",
  "destructive",
] as const;

/**
 * @description Risk classification of a control operation.
 * @summary One of {@link CONTROL_RISKS} or an open-ended string identifier.
 *
 * @typedef {string} ControlRisk
 * @memberOf module:integrations.control
 */
export type ControlRisk = (typeof CONTROL_RISKS)[number] | (string & {});

/**
 * @description Control permission tiers from most to least restricted.
 * @summary Tier identifiers evaluated by policy rules via `tier:` prefixes.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_TIERS = [
  "read",
  "app",
  "workflow",
  "creator",
  "os",
  "admin",
] as const;

/**
 * @description Control permission tier.
 * @summary Union of the literal values in {@link CONTROL_TIERS}.
 *
 * @typedef {string} ControlTier
 * @memberOf module:integrations.control
 */
export type ControlTier = (typeof CONTROL_TIERS)[number];

/**
 * @description Supported operation kinds exposed by surfaces.
 * @summary Operations are either queries or execute-style operations.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_OP_KINDS = ["query", "execute"] as const;

/**
 * @description Kind of a control operation.
 * @summary Union of the literal values in {@link CONTROL_OP_KINDS}.
 *
 * @typedef {string} ControlOpKind
 * @memberOf module:integrations.control
 */
export type ControlOpKind = (typeof CONTROL_OP_KINDS)[number];

/**
 * @description Supported manifest detail levels.
 * @summary Controls how much descriptor information {@link projectManifest}
 * includes in each projected manifest.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const MANIFEST_DETAILS = ["compact", "schema", "full"] as const;

/**
 * @description Manifest detail level.
 * @summary Union of the literal values in {@link MANIFEST_DETAILS}.
 *
 * @typedef {string} ManifestDetail
 * @memberOf module:integrations.control
 */
export type ManifestDetail = (typeof MANIFEST_DETAILS)[number];

/**
 * @description Supported result projection views.
 * @summary View identifiers accepted by result projection and return selectors.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_RESULT_VIEWS = ["compact", "summary", "full"] as const;

/**
 * @description Result projection view.
 * @summary Union of the literal values in {@link CONTROL_RESULT_VIEWS}.
 *
 * @typedef {string} ControlResultView
 * @memberOf module:integrations.control
 */
export type ControlResultView = (typeof CONTROL_RESULT_VIEWS)[number];

/**
 * @description Supported control envelope methods.
 * @summary Method identifiers accepted by the `kind` field of an envelope.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const CONTROL_METHODS = [
  "describe",
  "query",
  "execute",
  "batch",
  "subscribe",
  "wait",
  "jobs",
] as const;

/**
 * @description Control envelope method.
 * @summary Union of the literal values in {@link CONTROL_METHODS}.
 *
 * @typedef {string} ControlMethod
 * @memberOf module:integrations.control
 */
export type ControlMethod = (typeof CONTROL_METHODS)[number];

/**
 * @description Protocol limits enforced by envelopes, manifests, and result
 * projection.
 * @summary Numeric upper bounds for batch size, schema size, wait duration, and
 * result byte size.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlLimits {
  /** Maximum number of steps allowed in a single batch. */
  maxBatchSteps: number;
  /** Maximum serialized JSON Schema size in bytes. */
  maxSchemaBytes: number;
  /** Maximum timeout allowed for wait operations in milliseconds. */
  maxWaitMs: number;
  /** Maximum serialized result size in bytes. */
  maxResultBytes: number;
}

/**
 * @description Default control protocol limits.
 * @summary Frozen set of default and hard-maximum limits applied when callers do
 * not override them.
 *
 * @constant
 * @type {ControlLimits}
 * @memberOf module:integrations.control
 */
export const DEFAULT_CONTROL_LIMITS: Readonly<ControlLimits> = Object.freeze({
  maxBatchSteps: 32,
  maxSchemaBytes: 65536,
  maxWaitMs: 120000,
  maxResultBytes: 262144,
});

/**
 * @description Alias of {@link DEFAULT_CONTROL_LIMITS}.
 * @summary Convenience export exposing the default control limits.
 *
 * @constant
 * @type {ControlLimits}
 * @memberOf module:integrations.control
 */
export const CONTROL_LIMITS = DEFAULT_CONTROL_LIMITS;

/**
 * @description Default event subscription buffer capacity.
 * @summary Maximum retained events when a subscription does not specify one.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const DEFAULT_SUBSCRIPTION_BUFFER_SIZE = 256;
/**
 * @description Maximum allowed event subscription buffer capacity.
 * @summary Upper bound accepted for subscription `bufferSize` values by envelope
 * validation and {@link ControlEventBuffer}.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const MAX_SUBSCRIPTION_BUFFER_SIZE = 1024;
/**
 * @description Maximum allowed event subscription time-to-live in milliseconds.
 * @summary Upper bound accepted for subscription `ttlMs` values by envelope
 * validation and {@link ControlEventBuffer}.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const MAX_SUBSCRIPTION_TTL_MS = 3600000;
/**
 * @description Default subscription event time-to-live in milliseconds.
 * @summary Oldest events are pruned once they exceed this age.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const DEFAULT_SUBSCRIPTION_TTL_MS = 300000;
/**
 * @description Default wait-for-events timeout in milliseconds.
 * @summary Applied when a wait request omits `timeoutMs`.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const DEFAULT_WAIT_TIMEOUT_MS = 30000;
/**
 * @description Default fallback HTTP status code.
 * @summary Status code used when no mapping is available.
 *
 * @constant
 * @type {number}
 * @memberOf module:integrations.control
 */
export const DEFAULT_STATUS_CODE = 500;
