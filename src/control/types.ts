import type {
  ControlChannel,
  ControlErrorCode,
  ControlLimits,
  ControlMethod,
  ControlOpKind,
  ControlResultView,
  ControlRisk,
  ControlTier,
  DcpVersion,
  ManifestDetail,
} from "./constants";

/**
 * @description Control surface handle identifier.
 * @summary Opaque string in the `s:<kind>:<id>` format created by {@link createHandle}.
 *
 * @typedef {string} ControlHandle
 * @memberOf module:integrations.control
 */
export type ControlHandle = string;

/**
 * @description Pagination or event cursor.
 * @summary Opaque string produced by {@link createCursor} or {@link createEventCursor}.
 *
 * @typedef {string} ControlCursor
 * @memberOf module:integrations.control
 */
export type ControlCursor = string;

/**
 * @description Monotonic entity revision.
 * @summary Non-negative integer incremented by {@link nextRevision}.
 *
 * @typedef {string} ControlRevision
 * @memberOf module:integrations.control
 */
export type ControlRevision = number;

/**
 * @description JSON primitive value.
 * @summary String, number, boolean, or null.
 *
 * @typedef {string|number|boolean|null} ControlJsonPrimitive
 * @memberOf module:integrations.control
 */
export type ControlJsonPrimitive = string | number | boolean | null;

/**
 * @description Arbitrary JSON value.
 * @summary Primitive, array, or object recursively restricted to JSON values.
 *
 * @typedef {ControlJsonPrimitive|Array|Object} ControlJsonValue
 * @memberOf module:integrations.control
 */
export type ControlJsonValue =
  | ControlJsonPrimitive
  | ControlJsonValue[]
  | { [key: string]: ControlJsonValue };

/**
 * @description JSON object.
 * @summary String-keyed record whose values are JSON values.
 *
 * @typedef {Object} ControlJsonObject
 * @memberOf module:integrations.control
 */
export type ControlJsonObject = { [key: string]: ControlJsonValue };

/**
 * @description Subset JSON Schema describing control arguments and results.
 * @summary Supports type, properties, required, additionalProperties, combinators, numeric/string/array bounds, and selected formats.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlJsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, ControlJsonSchema>;
  required?: string[];
  additionalProperties?: boolean | ControlJsonSchema;
  enum?: unknown[];
  const?: unknown;
  items?: ControlJsonSchema | ControlJsonSchema[];
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  format?: string;
  default?: unknown;
  nullable?: boolean;
  anyOf?: ControlJsonSchema[];
  oneOf?: ControlJsonSchema[];
  allOf?: ControlJsonSchema[];
  not?: ControlJsonSchema;
  [key: string]: unknown;
}

/**
 * @description Command-channel binding for an operation.
 * @summary Declares the command name, title, optional hint, and input schema.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlCommandBinding {
  name: string;
  title: string;
  hint?: string;
  input?: ControlJsonSchema;
}

/**
 * @description Implementation backing descriptor for an operation or query.
 * @summary Identifies whether the capability is backed by a workflow, provider, or query and carries provider-specific fields.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlBacking {
  type: "workflow" | "query" | (string & {});
  workflowId?: string;
  provider?: string;
  query?: string;
  [key: string]: unknown;
}

/**
 * @description Descriptor of a control operation.
 * @summary Defines kind, risk, tier, version, summary, argument schema, optional result schema, command/voice bindings, backing, tags, and approval flag.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlOpDescriptor {
  kind: ControlOpKind;
  risk: ControlRisk;
  tier: ControlTier;
  version: number;
  summary: string;
  args: ControlJsonSchema;
  result?: string | ControlJsonSchema;
  command?: ControlCommandBinding | false;
  phrases?: string[];
  backing?: ControlBacking;
  fallback?: true;
  tags?: string[];
  requiresApproval?: boolean;
}

/**
 * @description Descriptor of a control query.
 * @summary Defines version, optional summary, view, argument/result schemas, risk, tier, tags, and backing.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlQueryDescriptor {
  version: number;
  summary?: string;
  view?: string[] | string;
  args?: ControlJsonSchema;
  result?: string | ControlJsonSchema;
  risk?: ControlRisk;
  tier?: ControlTier;
  tags?: string[];
  backing?: ControlBacking;
}

/**
 * @description Descriptor of a control event.
 * @summary Defines version, optional summary, payload schema or name, risk, tier, and tags.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlEventDescriptor {
  version: number;
  summary?: string;
  payload?: string | ControlJsonSchema;
  risk?: ControlRisk;
  tier?: ControlTier;
  tags?: string[];
}

/**
 * @description Descriptor of a control surface.
 * @summary Groups a surface identity and version with optional metadata, availability requirements, tags, operations, queries, and events.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSurfaceDescriptor {
  id: string;
  title?: string;
  version: number;
  provider?: string;
  tier?: ControlTier;
  localDeploymentOnly?: boolean;
  requiresDesktopSession?: boolean;
  tags?: string[];
  ops?: Record<string, ControlOpDescriptor>;
  queries?: Record<string, ControlQueryDescriptor>;
  events?: Record<string, ControlEventDescriptor>;
}

/**
 * @description Descriptor of the control server.
 * @summary Carries server name, owning plugin, version, and deployment kind.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlServerDescriptor {
  name: string;
  plugin: string;
  version: string;
  deployment: string;
}

/**
 * @description Complete control manifest.
 * @summary Versioned server descriptor, manifest and policy revisions, generation timestamp, surfaces, and limits.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlManifest {
  v: DcpVersion;
  server: ControlServerDescriptor;
  manifestRev: string;
  policyRev: string;
  generatedAt: string;
  surfaces: ControlSurfaceDescriptor[];
  limits: ControlLimits;
}

/**
 * @description Short response indicating an unchanged manifest.
 * @summary Returned by describe when the client already has the current manifest and policy revisions.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlManifestUnchanged {
  unchanged: true;
  manifestRev: string;
  policyRev: string;
}

/**
 * @description Result of a describe request.
 * @summary Either a full {@link ControlManifest} or a {@link ControlManifestUnchanged} marker.
 *
 * @typedef {ControlManifest | ControlManifestUnchanged} ControlDescribeResult
 * @memberOf module:integrations.control
 */
export type ControlDescribeResult =
  | ControlManifest
  | ControlManifestUnchanged;

/**
 * @description Result projection selector.
 * @summary Selects a result view and optional fields to include.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlReturnSelector {
  view?: ControlResultView;
  fields?: string[];
}

/**
 * @description Optimistic concurrency expectation.
 * @summary Carries the expected entity revision.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlExpectation {
  rev: ControlRevision;
}

/**
 * @description Fields common to all control envelopes.
 * @summary Protocol version, optional method kind, request/session/idempotency identifiers, revision expectation, return selector, and timeout.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlEnvelopeBase {
  v: DcpVersion | string;
  kind?: ControlMethod;
  id?: string;
  session?: string;
  idem?: string;
  expect?: ControlExpectation;
  return?: ControlReturnSelector;
  timeoutMs?: number;
}

/**
 * @description Filters for a describe request.
 * @summary Selects by surface, prefix, tags, detail level, cursor, and limit.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlDescribeSelector {
  surface?: string;
  prefix?: string;
  tags?: string[];
  detail?: ManifestDetail;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Describe envelope.
 * @summary Requests the control manifest or a filtered/projected view of it.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlDescribeEnvelope extends ControlEnvelopeBase {
  kind?: "describe";
  describe?: true | ControlDescribeSelector;
  surface?: string;
  prefix?: string;
  tags?: string[];
  detail?: ManifestDetail;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Query envelope.
 * @summary Requests a named query on a surface with optional target, args, cursor, and limit.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlQueryEnvelope extends ControlEnvelopeBase {
  kind?: "query";
  surface: string;
  query: string;
  target?: string;
  args?: Record<string, unknown>;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Execute envelope.
 * @summary Requests a named operation on a surface with optional target, args, and approval identifier.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlExecuteEnvelope extends ControlEnvelopeBase {
  kind?: "execute";
  surface: string;
  op: string;
  target?: string;
  args?: Record<string, unknown>;
  approvalId?: string;
}

/**
 * @description Single step in a batch envelope.
 * @summary Specifies either an operation or query on a surface with optional target, args, expectation, idempotency key, return selector, and timeout.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlBatchStep {
  surface: string;
  op?: string;
  query?: string;
  target?: string;
  args?: Record<string, unknown>;
  expect?: ControlExpectation;
  idem?: string;
  return?: ControlReturnSelector;
  timeoutMs?: number;
}

/**
 * @description Batch envelope.
 * @summary Runs an ordered list of batch steps with optional stop-on-error and atomic behavior.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlBatchEnvelope extends Omit<ControlEnvelopeBase, "expect"> {
  kind?: "batch";
  stopOnError?: boolean;
  atomic?: boolean;
  steps: ControlBatchStep[];
}

/**
 * @description Subscribe envelope.
 * @summary Subscribes to surface events with optional selectors, cursor, limit, TTL, buffer size, and filter.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSubscribeEnvelope extends ControlEnvelopeBase {
  kind?: "subscribe";
  subscribe?: true | Record<string, unknown>;
  surface?: string;
  event?: string;
  events?: string[];
  target?: string;
  after?: ControlCursor;
  cursor?: ControlCursor;
  limit?: number;
  ttlMs?: number;
  bufferSize?: number;
  filter?: Record<string, unknown>;
}

/**
 * @description Filters for a wait request.
 * @summary Selects events by until condition, surface, name(s), target, cursor, and limit.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlWaitSelector {
  until?: string;
  surface?: string;
  event?: string;
  events?: string[];
  target?: string;
  after?: ControlCursor;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Wait envelope.
 * @summary Waits for matching events with either top-level or nested selector fields.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlWaitEnvelope extends ControlEnvelopeBase {
  kind?: "wait";
  wait?: true | ControlWaitSelector;
  until?: string;
  surface?: string;
  event?: string;
  events?: string[];
  target?: string;
  after?: ControlCursor;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Jobs envelope.
 * @summary Requests job listing or job actions with optional job identifiers, status, cursor, and limit.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlJobsEnvelope extends ControlEnvelopeBase {
  kind?: "jobs";
  action?: string;
  job?: string;
  jobId?: string;
  jobs?: string[];
  status?: string;
  cursor?: ControlCursor;
  limit?: number;
}

/**
 * @description Any control protocol envelope.
 * @summary Discriminated union of describe, query, execute, batch, subscribe, wait, and jobs envelopes.
 *
 * @typedef {ControlDescribeEnvelope | ControlQueryEnvelope | ControlExecuteEnvelope | ControlBatchEnvelope | ControlSubscribeEnvelope | ControlWaitEnvelope | ControlJobsEnvelope} ControlEnvelope
 * @memberOf module:integrations.control
 */
export type ControlEnvelope =
  | ControlDescribeEnvelope
  | ControlQueryEnvelope
  | ControlExecuteEnvelope
  | ControlBatchEnvelope
  | ControlSubscribeEnvelope
  | ControlWaitEnvelope
  | ControlJobsEnvelope;

/**
 * @description Runtime execution context handed to handlers.
 * @summary Carries principal, tenancy, session, channel, policy revision, request id, abort signal, and extension fields.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlExecutionContext {
  principal?: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel?: ControlChannel;
  policyRev?: string;
  requestId?: string;
  signal?: AbortSignal;
  [key: string]: unknown;
}

/**
 * @description Control operation or query handler signature.
 * @template TArgs Argument object type passed to the handler.
 * @template TResult Value type returned by the handler.
 * @summary Receives validated arguments and an execution context, and returns a
 * result synchronously or asynchronously.
 *
 * @typedef {function(TArgs, ControlExecutionContext): TResult | Promise<TResult>} ControlHandler
 * @memberOf module:integrations.control
 */
export type ControlHandler<
  TArgs = Record<string, unknown>,
  TResult = unknown,
> = (args: TArgs, context: ControlExecutionContext) => TResult | Promise<TResult>;

/**
 * @description Control event handler signature.
 * @summary Handles event payloads using the generic {@link ControlHandler}
 * contract.
 *
 * @typedef {function(Record<string, unknown>, ControlExecutionContext): unknown} ControlEventHandler
 * @memberOf module:integrations.control
 */
export type ControlEventHandler = ControlHandler<Record<string, unknown>, unknown>;

/**
 * @description Handler maps for a surface.
 * @summary Maps operation, query, and event names to their handlers.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSurfaceHandlers {
  ops?: Record<string, ControlHandler>;
  queries?: Record<string, ControlHandler>;
  events?: Record<string, ControlEventHandler>;
}

/**
 * @description Surface descriptor paired with handlers.
 * @summary Internal registration record stored by {@link ControlRegistry}.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface RegisteredControlSurface {
  descriptor: ControlSurfaceDescriptor;
  handlers: ControlSurfaceHandlers;
}

/**
 * @description Principal scoping rules for a policy profile.
 * @summary Restricts a profile to matching user, tenant, workspace, or session values.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyScope {
  user?: string | string[];
  tenant?: string | string[];
  workspace?: string | string[];
  session?: string | string[];
}

/**
 * @description Allow and deny rule lists.
 * @summary Lists policy rule entries evaluated by {@link evaluatePolicy}.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyRuleSet {
  allow?: string[];
  deny?: string[];
}

/**
 * @description Per-channel policy rule overrides.
 * @summary Optional rule sets for tool, command, and voice channels.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyChannelOverrides {
  tool?: ControlPolicyRuleSet;
  command?: ControlPolicyRuleSet;
  voice?: ControlPolicyRuleSet;
}

/**
 * @description Named policy profile.
 * @summary Combines allow/deny rules, scopes, channel overrides, id, and mode.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyProfile extends ControlPolicyRuleSet {
  id: string;
  mode?: string;
  scopes?: ControlPolicyScope;
  channels?: ControlPolicyChannelOverrides;
}

/**
 * @description Control policy document.
 * @summary Policy revision, optional default profile, and list of profiles.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicy {
  policyRev: string;
  defaultProfile?: string;
  profiles: ControlPolicyProfile[];
}

/**
 * @description Policy evaluation target.
 * @summary Identifies the surface, operation/query/event name, kind, risk, tier, tags, and optional full name.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyOpTarget {
  surface: string;
  name?: string;
  op?: string;
  kind?: "op" | "query" | "event";
  risk?: ControlRisk;
  tier?: ControlTier;
  tags?: string[];
  fullName?: string;
}

/**
 * @description Policy evaluation request.
 * @summary Combines principal and scope details, channel, target operation, args, setting key, and target.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyRequest {
  principal: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel?: ControlChannel;
  op: ControlPolicyOpTarget;
  args?: Record<string, unknown>;
  settingKey?: string;
  target?: string;
}

/**
 * @description Reason code for a policy decision.
 * @summary Machine-readable explanation of an allow or deny outcome.
 *
 * @typedef {string} PolicyReasonCode
 * @memberOf module:integrations.control
 */
export type PolicyReasonCode =
  | "ALLOWED"
  | "EXPLICIT_DENY"
  | "CHANNEL_DENY"
  | "CHANNEL_NOT_ALLOWED"
  | "NOT_ALLOWED"
  | "NO_APPLICABLE_PROFILE"
  | "PROTECTED_SETTING"
  | "INVALID_REQUEST";

/**
 * @description Result of policy evaluation.
 * @summary Reports allow/deny, reason code and text, policy revision, channel, operation, surface, profile, entry, and matched profiles.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlPolicyDecision {
  allow: boolean;
  decision: "allow" | "deny";
  reasonCode: PolicyReasonCode;
  reason: string;
  policyRev: string;
  channel: ControlChannel;
  op: string;
  surface: string;
  profileId?: string;
  entry?: string;
  matchedProfiles: string[];
}

/**
 * @description Policy audit record.
 * @summary Serializable record of a policy decision with timestamp, principal, scope, channel, revision, operation, decision, and reason.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlAuditRecord {
  timestamp: string;
  principal: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel: ControlChannel;
  policyRev: string;
  op: string;
  surface: string;
  target?: string;
  decision: "allow" | "deny";
  reasonCode: PolicyReasonCode;
  reason: string;
  profileId?: string;
}

/**
 * @description Descriptor of a control setting.
 * @summary Carries key, display metadata, value constraints, control-writable flag, protection flag, and reason.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSettingDescriptor {
  key: string;
  title?: string;
  description?: string;
  type?: string;
  values?: unknown[];
  controlWritable?: boolean;
  protected?: boolean;
  reason?: string;
}

/**
 * @description Options for result projection.
 * @summary Selects view, fields, limits, and maximum result bytes.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlResultProjectionOptions {
  view?: ControlResultView;
  fields?: string[];
  limits?: Partial<ControlLimits>;
  maxResultBytes?: number;
}

/**
 * @description Projected result with metadata.
 * @summary Contains projected result, serialized byte count, truncation flag, and applied view.
 * @template T Result payload type.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlProjectedResult<T = unknown> {
  result: T;
  bytes: number;
  truncated: boolean;
  view: ControlResultView;
}

/**
 * @description Event buffered with a sequence cursor.
 * @summary Contains cursor, sequence, event name, optional payload, and epoch timestamp.
 * @template T Event payload type.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlEventCursorEvent<T = unknown> {
  cursor: ControlCursor;
  seq: number;
  name: string;
  payload?: T;
  timestamp: number;
}

/**
 * @description Options for an event buffer.
 * @summary Configures buffer size, TTL, and clock source.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSubscriptionOptions {
  bufferSize?: number;
  ttlMs?: number;
  now?: () => number;
}

/**
 * @description Options for reading buffered events.
 * @summary Selects events after a cursor with an optional limit.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSubscriptionReadOptions {
  after?: ControlCursor;
  limit?: number;
}

/**
 * @description Batch of buffered events.
 * @summary Contains events, the resulting cursor, has-more flag, and truncation flag.
 * @template T Event payload type.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSubscriptionBatch<T = unknown> {
  events: ControlEventCursorEvent<T>[];
  cursor: ControlCursor;
  hasMore: boolean;
  truncated: boolean;
}

/**
 * @description Options for waiting on buffered events.
 * @template T Event payload type.
 * @summary Extends read options with timeout, limits, predicate, abort signal,
 * and timeout-throw behavior.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlSubscriptionWaitOptions<T = unknown>
  extends ControlSubscriptionReadOptions {
  timeoutMs?: number;
  limits?: Partial<ControlLimits>;
  predicate?: (event: ControlEventCursorEvent<T>) => boolean;
  signal?: AbortSignal;
  throwOnTimeout?: boolean;
}

/**
 * @description Idempotency request identity.
 * @summary Session, surface, operation, target, and arguments used to compute a fingerprint and key.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlIdempotencyRequest {
  session?: string;
  surface: string;
  op: string;
  target?: string;
  args?: unknown;
}

/**
 * @description Stored idempotency record.
 * @summary Tracks key, fingerprint, pending/completed/failed status, timestamps, result, and error.
 * @template T Stored result type.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlIdempotencyRecord<T = unknown> {
  key: string;
  fingerprint: string;
  status: "pending" | "completed" | "failed";
  createdAt: number;
  completedAt?: number;
  result?: T;
  error?: { code: ControlErrorCode; message: string; details?: Record<string, unknown> };
}

/**
 * @description Storage contract for idempotency records.
 * @summary Async- or sync-capable get, set, and optional atomic reserve and
 * delete operations.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlIdempotencyStore {
  get<T = unknown>(
    key: string
  ):
    | ControlIdempotencyRecord<T>
    | undefined
    | Promise<ControlIdempotencyRecord<T> | undefined>;
  set<T = unknown>(
    key: string,
    record: ControlIdempotencyRecord<T>
  ): void | Promise<void>;
  /**
   * @description Atomically reserves an idempotency key with a pending record.
   * @summary Optional capability used by {@link executeIdempotent} to claim a
   * key without overwriting a live pending or completed record. Returns `false`
   * when the key already holds a non-failed record.
   *
   * @template T Stored result type.
   * @param {string} key Idempotency key to reserve.
   * @param {ControlIdempotencyRecord<T>} record Pending record stored when the
   * key is available.
   * @returns {boolean | Promise<boolean>} `true` when the key was reserved,
   * `false` when an existing non-failed record blocks the reservation.
   */
  reserve?<T = unknown>(
    key: string,
    record: ControlIdempotencyRecord<T>
  ): boolean | Promise<boolean>;
  delete?(key: string): void | Promise<void>;
}

/**
 * @description Binding for a single-use approval.
 * @summary Captures policy revision, surface, operation, target, revision, arguments digest, and single-use marker.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlApprovalBinding {
  policyRev: string;
  surface: string;
  op: string;
  target?: string;
  rev?: number;
  argsDigest?: string;
  singleUse: true;
}
