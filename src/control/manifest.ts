import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical";
import {
  CONTROL_TIERS,
  CONTROL_CHANNELS,
  DEFAULT_CONTROL_LIMITS,
  DCP_VERSION,
  MANIFEST_DETAILS,
  type ControlChannel,
  type ControlLimits,
  type ControlRisk,
  type ControlTier,
  type DcpVersion,
  type ManifestDetail,
} from "./constants";
import { controlError, isControlError } from "./errors";
import {
  createPolicyEvaluator,
  isPolicyEvaluator,
  type ControlPolicyEvaluator,
} from "./policy";
import {
  schemaByteSize,
  validateJsonSchema,
  type SchemaValidationIssue,
  type SchemaValidationResult,
} from "./schema";
import type {
  ControlEventDescriptor,
  ControlManifest,
  ControlOpDescriptor,
  ControlPolicy,
  ControlQueryDescriptor,
  ControlServerDescriptor,
  ControlSurfaceDescriptor,
} from "./types";

const SURFACE_ID_PATTERN = /^[a-z][a-z0-9_-]*$/;
const RISK_PATTERN = /^[a-z][a-z0-9_-]*$/;
const MANIFEST_REV_PATTERN = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addIssue(
  issues: SchemaValidationIssue[],
  path: string,
  message: string,
  code?: SchemaValidationIssue["code"]
): void {
  const issue: SchemaValidationIssue = { path, message };
  if (code) issue.code = code;
  issues.push(issue);
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneForProjection<T>(value: unknown, label: string): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch (error) {
    throw controlError("VALIDATION", `${label} is not JSON-serializable`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

function toManifestValidationError(error: unknown): never {
  if (isControlError(error)) throw error;
  throw controlError("VALIDATION", "manifest is not JSON-serializable", {
    reason: error instanceof Error ? error.message : String(error),
  });
}

function sortValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw controlError("VALIDATION", "manifest is not JSON-serializable", {
        reason: "circular reference",
      });
    }
    seen.add(value);
    const output = value.map((entry) => sortValue(entry, seen));
    seen.delete(value);
    return output;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw controlError("VALIDATION", "manifest is not JSON-serializable", {
        reason: "circular reference",
      });
    }
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        setOwnProperty(output, key, sortValue(value[key], seen));
      }
    }
    seen.delete(value);
    return output;
  }
  const type = typeof value;
  if (type === "bigint" || type === "function" || type === "symbol") {
    throw controlError("VALIDATION", "manifest is not JSON-serializable", {
      reason: `${type} value is not JSON-serializable`,
    });
  }
  return value;
}

function sortedRecord<T>(record: Record<string, T> | undefined): Record<string, T> {
  const output: Record<string, T> = {};
  if (!record) return output;
  for (const key of Object.keys(record).sort()) {
    setOwnProperty(output, key, record[key]);
  }
  return output;
}

/**
 * @description Normalizes and validates control limits.
 * @summary Applies defaults from {@link DEFAULT_CONTROL_LIMITS}, requires each
 * limit to be a positive integer, and rejects values above the protocol maximum.
 *
 * @param {Partial<ControlLimits>} [limits] Optional limit overrides.
 * @returns {ControlLimits} Complete validated limits.
 * @throws {ControlError} With code `VALIDATION` for invalid or oversized limits.
 * @function normalizeLimits
 * @memberOf module:integrations.control
 */
export function normalizeLimits(limits: Partial<ControlLimits> = {}): ControlLimits {
  const result: ControlLimits = {
    maxBatchSteps:
      limits.maxBatchSteps ?? DEFAULT_CONTROL_LIMITS.maxBatchSteps,
    maxSchemaBytes:
      limits.maxSchemaBytes ?? DEFAULT_CONTROL_LIMITS.maxSchemaBytes,
    maxWaitMs: limits.maxWaitMs ?? DEFAULT_CONTROL_LIMITS.maxWaitMs,
    maxResultBytes:
      limits.maxResultBytes ?? DEFAULT_CONTROL_LIMITS.maxResultBytes,
  };
  for (const key of Object.keys(result) as (keyof ControlLimits)[]) {
    const value = result[key];
    const hardMax = DEFAULT_CONTROL_LIMITS[key];
    if (!Number.isInteger(value) || value <= 0) {
      throw controlError("VALIDATION", `${key} must be a positive integer`, {
        [key]: value,
      });
    }
    if (value > hardMax) {
      throw controlError(
        "VALIDATION",
        `${key} exceeds protocol maximum (${hardMax})`,
        { [key]: value, max: hardMax }
      );
    }
  }
  return result;
}

function validateLimitsValue(
  limits: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  allowPartial = false
): void {
  if (!isPlainObject(limits)) {
    addIssue(issues, path, "limits must be an object");
    return;
  }
  for (const key of Object.keys(DEFAULT_CONTROL_LIMITS) as (keyof ControlLimits)[]) {
    const value = limits[key];
    if (value === undefined) {
      if (!allowPartial) {
        addIssue(issues, `${path}.${key}`, `${key} is required`);
      }
      continue;
    }
    if (!Number.isInteger(value) || (value as number) <= 0) {
      addIssue(issues, `${path}.${key}`, `${key} must be a positive integer`);
      continue;
    }
    const hardMax = DEFAULT_CONTROL_LIMITS[key];
    if ((value as number) > hardMax) {
      addIssue(
        issues,
        `${path}.${key}`,
        `${key} exceeds protocol maximum (${hardMax})`
      );
    }
  }
}

function validateSchemaField(
  schema: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  requireAdditionalPropertiesFalse: boolean,
  maxSchemaBytes: number
): void {
  if (!isPlainObject(schema) && typeof schema !== "boolean") {
    addIssue(issues, path, "schema must be a JSON Schema object");
    return;
  }
  const result = validateJsonSchema(schema);
  for (const issue of result.errors) {
    addIssue(
      issues,
      `${path}${issue.path === "$" ? "" : issue.path.slice(1)}`,
      issue.message
    );
  }
  if (requireAdditionalPropertiesFalse) {
    if (!isPlainObject(schema) || schema.additionalProperties !== false) {
      addIssue(
        issues,
        `${path}.additionalProperties`,
        "args schema must set additionalProperties: false"
      );
    }
  }
  const bytes = schemaByteSize(schema);
  if (bytes > maxSchemaBytes) {
    addIssue(
      issues,
      path,
      `schema exceeds maxSchemaBytes (${bytes} > ${maxSchemaBytes})`
    );
  }
}

function validateCommandBinding(
  command: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  maxSchemaBytes: number
): void {
  if (command === false) return;
  if (!isPlainObject(command)) {
    addIssue(issues, path, "command must be false or an object");
    return;
  }
  for (const key of ["name", "title"] as const) {
    if (typeof command[key] !== "string" || (command[key] as string).trim().length === 0) {
      addIssue(issues, `${path}.${key}`, `${key} must be a non-empty string`);
    }
  }
  if (command.hint !== undefined && typeof command.hint !== "string") {
    addIssue(issues, `${path}.hint`, "hint must be a string");
  }
  if (command.input !== undefined) {
    validateSchemaField(command.input, `${path}.input`, issues, false, maxSchemaBytes);
  }
}

function validateOpDescriptorValue(
  op: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  maxSchemaBytes: number
): void {
  if (!isPlainObject(op)) {
    addIssue(issues, path, "op descriptor must be an object");
    return;
  }
  if (op.kind !== "query" && op.kind !== "execute") {
    addIssue(issues, `${path}.kind`, "kind must be query or execute");
  }
  if (typeof op.risk !== "string" || !RISK_PATTERN.test(op.risk)) {
    addIssue(issues, `${path}.risk`, "risk must be a non-empty risk identifier");
  }
  if (
    typeof op.tier !== "string" ||
    !(CONTROL_TIERS as readonly string[]).includes(op.tier)
  ) {
    addIssue(
      issues,
      `${path}.tier`,
      `tier must be one of ${CONTROL_TIERS.join(", ")}`
    );
  }
  if (!Number.isInteger(op.version) || (op.version as number) <= 0) {
    addIssue(issues, `${path}.version`, "version must be a positive integer");
  }
  if (typeof op.summary !== "string" || op.summary.trim().length === 0) {
    addIssue(issues, `${path}.summary`, "summary must be a non-empty string");
  }
  if (op.args === undefined) {
    addIssue(issues, `${path}.args`, "args schema is required");
  } else {
    validateSchemaField(op.args, `${path}.args`, issues, true, maxSchemaBytes);
  }
  if (op.result !== undefined) {
    if (typeof op.result === "string") {
      if (op.result.trim().length === 0) {
        addIssue(issues, `${path}.result`, "result name must be non-empty");
      }
    } else {
      validateSchemaField(op.result, `${path}.result`, issues, false, maxSchemaBytes);
    }
  }
  if (op.command !== undefined) {
    validateCommandBinding(op.command, `${path}.command`, issues, maxSchemaBytes);
  }
  if (op.phrases !== undefined) {
    if (
      !Array.isArray(op.phrases) ||
      op.phrases.some(
        (phrase) => typeof phrase !== "string" || phrase.trim().length === 0
      )
    ) {
      addIssue(issues, `${path}.phrases`, "phrases must be an array of non-empty strings");
    }
  }
  if (op.backing !== undefined) {
    if (!isPlainObject(op.backing)) {
      addIssue(issues, `${path}.backing`, "backing must be an object");
    } else if (
      typeof op.backing.type !== "string" ||
      op.backing.type.trim().length === 0
    ) {
      addIssue(issues, `${path}.backing.type`, "backing.type must be a non-empty string");
    }
  }
  if (op.fallback !== undefined && op.fallback !== true) {
    addIssue(issues, `${path}.fallback`, "fallback must be true when present");
  }
  if (op.tags !== undefined) {
    if (
      !Array.isArray(op.tags) ||
      op.tags.some((tag) => typeof tag !== "string" || tag.trim().length === 0)
    ) {
      addIssue(issues, `${path}.tags`, "tags must be an array of non-empty strings");
    }
  }
  if (op.requiresApproval !== undefined && typeof op.requiresApproval !== "boolean") {
    addIssue(issues, `${path}.requiresApproval`, "requiresApproval must be a boolean");
  }
}

function validateQueryDescriptorValue(
  query: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  maxSchemaBytes: number
): void {
  if (!isPlainObject(query)) {
    addIssue(issues, path, "query descriptor must be an object");
    return;
  }
  if (!Number.isInteger(query.version) || (query.version as number) <= 0) {
    addIssue(issues, `${path}.version`, "version must be a positive integer");
  }
  if (query.summary !== undefined && typeof query.summary !== "string") {
    addIssue(issues, `${path}.summary`, "summary must be a string");
  }
  if (query.view !== undefined) {
    if (
      typeof query.view !== "string" &&
      (!Array.isArray(query.view) ||
        query.view.some((entry) => typeof entry !== "string" || entry.trim().length === 0))
    ) {
      addIssue(issues, `${path}.view`, "view must be a string or array of strings");
    }
  }
  if (query.args !== undefined) {
    validateSchemaField(query.args, `${path}.args`, issues, true, maxSchemaBytes);
  }
  if (query.result !== undefined) {
    if (typeof query.result === "string") {
      if (query.result.trim().length === 0) {
        addIssue(issues, `${path}.result`, "result name must be non-empty");
      }
    } else {
      validateSchemaField(query.result, `${path}.result`, issues, false, maxSchemaBytes);
    }
  }
  if (query.risk !== undefined && (typeof query.risk !== "string" || !RISK_PATTERN.test(query.risk))) {
    addIssue(issues, `${path}.risk`, "risk must be a risk identifier");
  }
  if (
    query.tier !== undefined &&
    (typeof query.tier !== "string" ||
      !(CONTROL_TIERS as readonly string[]).includes(query.tier))
  ) {
    addIssue(issues, `${path}.tier`, `tier must be one of ${CONTROL_TIERS.join(", ")}`);
  }
  if (query.tags !== undefined) {
    if (
      !Array.isArray(query.tags) ||
      query.tags.some((tag) => typeof tag !== "string" || tag.trim().length === 0)
    ) {
      addIssue(issues, `${path}.tags`, "tags must be an array of non-empty strings");
    }
  }
  if (query.backing !== undefined && !isPlainObject(query.backing)) {
    addIssue(issues, `${path}.backing`, "backing must be an object");
  }
}

function validateEventDescriptorValue(
  event: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  maxSchemaBytes: number
): void {
  if (!isPlainObject(event)) {
    addIssue(issues, path, "event descriptor must be an object");
    return;
  }
  if (!Number.isInteger(event.version) || (event.version as number) <= 0) {
    addIssue(issues, `${path}.version`, "version must be a positive integer");
  }
  if (event.summary !== undefined && typeof event.summary !== "string") {
    addIssue(issues, `${path}.summary`, "summary must be a string");
  }
  if (event.payload !== undefined) {
    if (typeof event.payload === "string") {
      if (event.payload.trim().length === 0) {
        addIssue(issues, `${path}.payload`, "payload name must be non-empty");
      }
    } else {
      validateSchemaField(event.payload, `${path}.payload`, issues, false, maxSchemaBytes);
    }
  }
  if (event.risk !== undefined && (typeof event.risk !== "string" || !RISK_PATTERN.test(event.risk))) {
    addIssue(issues, `${path}.risk`, "risk must be a risk identifier");
  }
  if (
    event.tier !== undefined &&
    (typeof event.tier !== "string" ||
      !(CONTROL_TIERS as readonly string[]).includes(event.tier))
  ) {
    addIssue(issues, `${path}.tier`, `tier must be one of ${CONTROL_TIERS.join(", ")}`);
  }
  if (event.tags !== undefined) {
    if (
      !Array.isArray(event.tags) ||
      event.tags.some((tag) => typeof tag !== "string" || tag.trim().length === 0)
    ) {
      addIssue(issues, `${path}.tags`, "tags must be an array of non-empty strings");
    }
  }
}

/**
 * @description Validates a surface descriptor and its operations, queries, and
 * events.
 * @summary Checks identifiers, version fields, flags, tags, op/query/event
 * descriptors, argument schemas, command bindings, backing descriptors, and
 * schema byte limits.
 *
 * @param {unknown} surface Candidate surface descriptor.
 * @param {string} [path] JSON path prefix used in reported issues.
 * @param {Partial<ControlLimits>} [limits] Optional limit overrides.
 * @returns {SchemaValidationResult} Validation outcome with collected issues.
 * @function validateSurfaceDescriptor
 * @memberOf module:integrations.control
 */
export function validateSurfaceDescriptor(
  surface: unknown,
  path = "$",
  limits: Partial<ControlLimits> = {}
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  const maxSchemaBytes =
    limits.maxSchemaBytes ?? DEFAULT_CONTROL_LIMITS.maxSchemaBytes;
  if (!isPlainObject(surface)) {
    addIssue(issues, path, "surface descriptor must be an object");
    return { valid: false, ok: false, errors: issues };
  }
  if (typeof surface.id !== "string" || !SURFACE_ID_PATTERN.test(surface.id)) {
    addIssue(issues, `${path}.id`, "surface id must match ^[a-z][a-z0-9_-]*$");
  }
  if (surface.title !== undefined && typeof surface.title !== "string") {
    addIssue(issues, `${path}.title`, "title must be a string");
  }
  if (!Number.isInteger(surface.version) || (surface.version as number) <= 0) {
    addIssue(issues, `${path}.version`, "version must be a positive integer");
  }
  if (surface.provider !== undefined && typeof surface.provider !== "string") {
    addIssue(issues, `${path}.provider`, "provider must be a string");
  }
  if (
    surface.tier !== undefined &&
    (typeof surface.tier !== "string" ||
      !(CONTROL_TIERS as readonly string[]).includes(surface.tier))
  ) {
    addIssue(issues, `${path}.tier`, `tier must be one of ${CONTROL_TIERS.join(", ")}`);
  }
  if (
    surface.localDeploymentOnly !== undefined &&
    typeof surface.localDeploymentOnly !== "boolean"
  ) {
    addIssue(issues, `${path}.localDeploymentOnly`, "localDeploymentOnly must be a boolean");
  }
  if (
    surface.requiresDesktopSession !== undefined &&
    typeof surface.requiresDesktopSession !== "boolean"
  ) {
    addIssue(
      issues,
      `${path}.requiresDesktopSession`,
      "requiresDesktopSession must be a boolean"
    );
  }
  if (surface.tags !== undefined) {
    if (
      !Array.isArray(surface.tags) ||
      surface.tags.some((tag) => typeof tag !== "string" || tag.trim().length === 0)
    ) {
      addIssue(issues, `${path}.tags`, "tags must be an array of non-empty strings");
    }
  }
  if (surface.ops !== undefined) {
    if (!isPlainObject(surface.ops)) {
      addIssue(issues, `${path}.ops`, "ops must be an object");
    } else {
      for (const [name, op] of Object.entries(surface.ops)) {
        if (!name.trim()) {
          addIssue(issues, `${path}.ops`, "op names must be non-empty");
          continue;
        }
        validateOpDescriptorValue(op, `${path}.ops.${name}`, issues, maxSchemaBytes);
      }
    }
  }
  if (surface.queries !== undefined) {
    if (!isPlainObject(surface.queries)) {
      addIssue(issues, `${path}.queries`, "queries must be an object");
    } else {
      for (const [name, query] of Object.entries(surface.queries)) {
        validateQueryDescriptorValue(
          query,
          `${path}.queries.${name}`,
          issues,
          maxSchemaBytes
        );
      }
    }
  }
  if (surface.events !== undefined) {
    if (!isPlainObject(surface.events)) {
      addIssue(issues, `${path}.events`, "events must be an object");
    } else {
      for (const [name, event] of Object.entries(surface.events)) {
        validateEventDescriptorValue(
          event,
          `${path}.events.${name}`,
          issues,
          maxSchemaBytes
        );
      }
    }
  }
  return { valid: issues.length === 0, ok: issues.length === 0, errors: issues };
}

/**
 * @description Asserts that a value is a valid surface descriptor.
 * @param {unknown} surface Candidate surface descriptor.
 * @param {string} [path] JSON path prefix used in reported issues.
 * @param {Partial<ControlLimits>} [limits] Optional limit overrides.
 * @returns {void}
 * @throws {ControlError} With code `VALIDATION` and the validation issues when
 * the descriptor is invalid.
 * @function assertValidSurfaceDescriptor
 * @memberOf module:integrations.control
 */
export function assertValidSurfaceDescriptor(
  surface: unknown,
  path = "$",
  limits: Partial<ControlLimits> = {}
): asserts surface is ControlSurfaceDescriptor {
  const result = validateSurfaceDescriptor(surface, path, limits);
  if (!result.valid) {
    throw controlError("VALIDATION", "surface descriptor validation failed", {
      issues: result.errors.map((issue) => ({
        path: issue.path,
        message: issue.message,
      })),
    });
  }
}

/**
 * @description Validates a control manifest.
 * @summary Checks protocol version, server descriptor, manifest and policy
 * revisions, generated timestamp, limits, and surfaces, deduplicating duplicate
 * surface ids. With `verifyHash` it also recomputes and compares the manifest
 * digest.
 *
 * @param {unknown} manifest Candidate manifest object.
 * @param {Object} [options] Validation options (`verifyHash`).
 * @returns {SchemaValidationResult} Validation outcome with collected issues.
 * @function validateManifest
 * @memberOf module:integrations.control
 */
export function validateManifest(
  manifest: unknown,
  options: { verifyHash?: boolean } = {}
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  if (!isPlainObject(manifest)) {
    addIssue(issues, "$", "manifest must be an object");
    return { valid: false, ok: false, errors: issues };
  }
  if (manifest.v !== DCP_VERSION) {
    addIssue(
      issues,
      "$.v",
      `unsupported protocol version; expected ${DCP_VERSION}`,
      "VERSION_UNSUPPORTED"
    );
  }
  if (!isPlainObject(manifest.server)) {
    addIssue(issues, "$.server", "server must be an object");
  } else {
    for (const key of ["name", "plugin", "version", "deployment"] as const) {
      if (
        typeof manifest.server[key] !== "string" ||
        (manifest.server[key] as string).trim().length === 0
      ) {
        addIssue(issues, `$.server.${key}`, `${key} must be a non-empty string`);
      }
    }
  }
  if (
    typeof manifest.manifestRev !== "string" ||
    !MANIFEST_REV_PATTERN.test(manifest.manifestRev)
  ) {
    addIssue(
      issues,
      "$.manifestRev",
      "manifestRev must be a sha256:<64 hex> digest"
    );
  }
  if (typeof manifest.policyRev !== "string" || manifest.policyRev.trim().length === 0) {
    addIssue(issues, "$.policyRev", "policyRev must be a non-empty string");
  }
  if (typeof manifest.generatedAt !== "string" || Number.isNaN(Date.parse(manifest.generatedAt))) {
    addIssue(issues, "$.generatedAt", "generatedAt must be an ISO timestamp");
  }
  validateLimitsValue(manifest.limits, "$.limits", issues, false);
  const maxSchemaBytes =
    isPlainObject(manifest.limits) &&
    typeof manifest.limits.maxSchemaBytes === "number"
      ? manifest.limits.maxSchemaBytes
      : DEFAULT_CONTROL_LIMITS.maxSchemaBytes;
  if (!Array.isArray(manifest.surfaces)) {
    addIssue(issues, "$.surfaces", "surfaces must be an array");
  } else {
    const ids = new Set<string>();
    manifest.surfaces.forEach((surface, index) => {
      const path = `$.surfaces[${index}]`;
      const result = validateSurfaceDescriptor(surface, path, {
        maxSchemaBytes,
      });
      for (const issue of result.errors) {
        if (!issues.some((existing) => existing.path === issue.path && existing.message === issue.message)) {
          issues.push(issue);
        }
      }
      if (isPlainObject(surface) && typeof surface.id === "string") {
        if (ids.has(surface.id)) {
          addIssue(issues, `${path}.id`, `duplicate surface id ${surface.id}`);
        }
        ids.add(surface.id);
      }
    });
  }
  if (options.verifyHash === true && manifest.v === DCP_VERSION) {
    try {
      const expected = computeManifestRev({
        v: manifest.v as DcpVersion,
        server: manifest.server as unknown as ControlServerDescriptor,
        surfaces: manifest.surfaces as unknown as ControlSurfaceDescriptor[],
        limits: manifest.limits as unknown as ControlLimits,
      });
      if (expected !== manifest.manifestRev) {
        addIssue(
          issues,
          "$.manifestRev",
          "manifestRev does not match manifest content"
        );
      }
    } catch (error) {
      addIssue(
        issues,
        "$.manifestRev",
        error instanceof Error ? error.message : "cannot compute manifest hash"
      );
    }
  }
  return { valid: issues.length === 0, ok: issues.length === 0, errors: issues };
}

/**
 * @description Asserts that a value is a valid control manifest.
 * @param {unknown} manifest Candidate manifest object.
 * @param {Object} [options] Validation options (`verifyHash`).
 * @returns {void}
 * @throws {ControlError} With `VERSION_UNSUPPORTED` for wrong protocol versions
 * or `VALIDATION` for other issues.
 * @function assertValidManifest
 * @memberOf module:integrations.control
 */
export function assertValidManifest(
  manifest: unknown,
  options: { verifyHash?: boolean } = {}
): asserts manifest is ControlManifest {
  const result = validateManifest(manifest, options);
  if (!result.valid) {
    const versionIssue = result.errors.find(
      (issue) => issue.code === "VERSION_UNSUPPORTED"
    );
    throw controlError(
      versionIssue ? "VERSION_UNSUPPORTED" : "VALIDATION",
      "manifest validation failed",
      {
        issues: result.errors.map((issue) => ({
          path: issue.path,
          message: issue.message,
          code: issue.code,
        })),
      }
    );
  }
}

function normalizeSurfaceForManifest(
  descriptor: ControlSurfaceDescriptor
): ControlSurfaceDescriptor {
  const surface: ControlSurfaceDescriptor = {
    id: descriptor.id,
    version: descriptor.version,
    localDeploymentOnly: descriptor.localDeploymentOnly === true,
    ops: sortedRecord(descriptor.ops),
    queries: sortedRecord(descriptor.queries),
    events: sortedRecord(descriptor.events),
  };
  if (descriptor.title !== undefined) surface.title = descriptor.title;
  if (descriptor.provider !== undefined) surface.provider = descriptor.provider;
  if (descriptor.tier !== undefined) surface.tier = descriptor.tier;
  if (descriptor.requiresDesktopSession !== undefined) {
    surface.requiresDesktopSession = descriptor.requiresDesktopSession;
  }
  if (descriptor.tags !== undefined) surface.tags = [...descriptor.tags];
  return sortValue(surface) as ControlSurfaceDescriptor;
}

/**
 * @description Input for {@link buildControlManifest}.
 * @summary Server descriptor, surfaces, optional policy revision, generation
 * timestamp, and partial limits.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface BuildManifestInput {
  server: ControlServerDescriptor;
  surfaces: readonly ControlSurfaceDescriptor[];
  policyRev?: string;
  generatedAt?: string | Date;
  limits?: Partial<ControlLimits>;
}

function manifestHashContent(
  content: Pick<ControlManifest, "v" | "server" | "surfaces" | "limits">
): Pick<ControlManifest, "v" | "server" | "surfaces" | "limits"> {
  return {
    v: sortValue(content.v) as DcpVersion,
    server: sortValue(content.server) as ControlServerDescriptor,
    surfaces: [...content.surfaces]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((surface) => normalizeSurfaceForManifest(surface)),
    limits: sortValue(content.limits) as ControlLimits,
  };
}

/**
 * @description Computes a deterministic manifest revision digest.
 * @summary Normalizes server, surface, and limit content with cycle-safe
 * sorting and hashes the canonical JSON with SHA-256; circular references,
 * non-JSON-safe values (`bigint`, `function`, `symbol`), and excessively deep
 * nesting raise a {@link ControlError} with code `VALIDATION` and the message
 * `manifest is not JSON-serializable`. The top-level `v` value is also
 * validated through `sortValue`, so a `bigint`, `function`, or `symbol` `v`
 * raises the same `VALIDATION` error even when the rest of the manifest is
 * serializable.
 *
 * @param {Pick<ControlManifest, "v" | "server" | "surfaces" | "limits">} content Manifest content to hash.
 * @throws {ControlError} With code `VALIDATION` (`manifest is not
 * JSON-serializable`) when manifest content contains circular references,
 * `bigint`, `function`, or `symbol` values (including a top-level `v` of those
 * types, which is validated through `sortValue`), or exceeds the supported
 * nesting depth.
 * @returns {string} Revision in the `sha256:<64 hex>` format.
 * @function computeManifestRev
 * @memberOf module:integrations.control
 */
export function computeManifestRev(
  content: Pick<ControlManifest, "v" | "server" | "surfaces" | "limits">
): string {
  try {
    const normalized = manifestHashContent({
      v: content.v ?? DCP_VERSION,
      server: content.server,
      surfaces: content.surfaces,
      limits: content.limits ?? DEFAULT_CONTROL_LIMITS,
    });
    const hash = createHash("sha256")
      .update(canonicalJson(normalized))
      .digest("hex");
    return `sha256:${hash}`;
  } catch (error) {
    return toManifestValidationError(error);
  }
}

/**
 * @description Builds a normalized control manifest.
 * @summary Normalizes limits and surfaces with cycle-safe sorting, sorts
 * surfaces by id, computes the manifest revision, and sets the policy revision
 * and generation timestamp. Circular server, surface, or descriptor input,
 * non-JSON-safe values (`bigint`, `function`, `symbol`), and excessively deep
 * nesting raise a {@link ControlError} with code `VALIDATION` and the message
 * `manifest is not JSON-serializable`.
 *
 * @param {BuildManifestInput} input Manifest inputs.
 * @returns {ControlManifest} Complete manifest with revision digest.
 * @throws {ControlError} With code `VALIDATION` when limits are invalid or
 * manifest input is not JSON-serializable (for example circular references,
 * `bigint`, `function`, or `symbol` values, or excessively deep nesting).
 * @function buildControlManifest
 * @memberOf module:integrations.control
 */
export function buildControlManifest(input: BuildManifestInput): ControlManifest {
  try {
    const limits = normalizeLimits(input.limits);
    const surfaces = [...input.surfaces]
      .map((surface) => normalizeSurfaceForManifest(surface))
      .sort((a, b) => a.id.localeCompare(b.id));
    const generatedAt =
      input.generatedAt instanceof Date
        ? input.generatedAt.toISOString()
        : input.generatedAt ?? new Date().toISOString();
    const base = {
      v: DCP_VERSION,
      server: sortValue(input.server) as ControlServerDescriptor,
      surfaces,
      limits,
    };
    const manifestRev = computeManifestRev(base);
    return {
      v: DCP_VERSION,
      server: base.server,
      manifestRev,
      policyRev: input.policyRev ?? "pv_0",
      generatedAt,
      surfaces,
      limits,
    };
  } catch (error) {
    return toManifestValidationError(error);
  }
}

/**
 * @description Principal context used while projecting a manifest.
 * @summary Optional principal, tenancy, session, and channel used for policy
 * evaluation.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ManifestProjectionContext {
  principal?: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel?: ControlChannel;
}

/**
 * @description Options for {@link projectManifest}.
 * @summary Policy, evaluation context, detail level, and surface/prefix/tag
 * filters.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ProjectManifestOptions {
  policy: ControlPolicy | ControlPolicyEvaluator;
  context?: ManifestProjectionContext;
  detail?: ManifestDetail;
  surface?: string;
  prefix?: string;
  tags?: string[];
}

function mergedTags(
  surface: ControlSurfaceDescriptor,
  descriptorTags?: string[]
): string[] {
  const tags = new Set<string>();
  for (const tag of surface.tags ?? []) tags.add(tag);
  for (const tag of descriptorTags ?? []) tags.add(tag);
  return [...tags];
}

function matchesFilters(
  surfaceId: string,
  fullName: string,
  tags: string[],
  options: ProjectManifestOptions
): boolean {
  if (options.surface !== undefined && options.surface !== surfaceId) {
    return false;
  }
  if (
    options.prefix !== undefined &&
    options.prefix.length > 0 &&
    !fullName.startsWith(options.prefix) &&
    !surfaceId.startsWith(options.prefix)
  ) {
    return false;
  }
  if (options.tags && options.tags.length > 0) {
    if (!options.tags.some((tag) => tags.includes(tag))) return false;
  }
  return true;
}

function opFullName(surfaceId: string, name: string): string {
  return name.includes(".") ? name : `${surfaceId}.${name}`;
}

function projectOpDescriptor(
  op: ControlOpDescriptor,
  detail: ManifestDetail,
  commandAllowed: boolean,
  voiceAllowed: boolean
): ControlOpDescriptor {
  if (detail === "full") {
    const full = cloneForProjection<ControlOpDescriptor>(
      op,
      "op descriptor"
    );
    if (!commandAllowed) delete full.command;
    if (!voiceAllowed) delete full.phrases;
    return full;
  }
  const projected = {
    kind: op.kind,
    risk: op.risk,
    tier: op.tier,
    version: op.version,
    summary: op.summary,
  } as unknown as ControlOpDescriptor;
  if (detail === "schema") {
    projected.args = op.args;
    if (op.result !== undefined) projected.result = op.result;
    if (op.command !== undefined && op.command !== false && commandAllowed) {
      projected.command = op.command;
    }
    if (op.phrases !== undefined && op.phrases.length > 0 && voiceAllowed) {
      projected.phrases = op.phrases;
    }
    if (op.backing !== undefined) projected.backing = op.backing;
    if (op.fallback !== undefined) projected.fallback = op.fallback;
    if (op.requiresApproval !== undefined) {
      projected.requiresApproval = op.requiresApproval;
    }
  }
  return projected;
}

function projectQueryDescriptor(
  query: ControlQueryDescriptor,
  detail: ManifestDetail
): ControlQueryDescriptor {
  if (detail === "full") {
    return cloneForProjection<ControlQueryDescriptor>(
      query,
      "query descriptor"
    );
  }
  const projected: ControlQueryDescriptor = { version: query.version };
  if (query.summary !== undefined) projected.summary = query.summary;
  if (query.view !== undefined) projected.view = query.view;
  if (detail === "schema") {
    if (query.args !== undefined) projected.args = query.args;
    if (query.result !== undefined) projected.result = query.result;
    if (query.backing !== undefined) projected.backing = query.backing;
  }
  return projected;
}

function projectEventDescriptor(
  event: ControlEventDescriptor,
  detail: ManifestDetail
): ControlEventDescriptor {
  if (detail === "full") {
    return cloneForProjection<ControlEventDescriptor>(
      event,
      "event descriptor"
    );
  }
  const projected: ControlEventDescriptor = { version: event.version };
  if (event.summary !== undefined) projected.summary = event.summary;
  if (detail === "schema" && event.payload !== undefined) {
    projected.payload = event.payload;
  }
  return projected;
}

function policyRequestTarget(
  surface: ControlSurfaceDescriptor,
  name: string,
  kind: "op" | "query" | "event",
  risk: ControlRisk,
  tier: ControlTier | undefined,
  tags: string[]
): {
  surface: string;
  name: string;
  kind: "op" | "query" | "event";
  risk: ControlRisk;
  tier: ControlTier | undefined;
  tags: string[];
} {
  return {
    surface: surface.id,
    name,
    kind,
    risk,
    tier: tier ?? surface.tier ?? "read",
    tags,
  };
}

/**
 * @description Projects a manifest to the operations visible to a principal.
 * @summary Filters operations, queries, and events through the policy evaluator
 * for the effective channel, applies surface/prefix/tag filters, trims compact
 * and schema detail levels, and omits surfaces with no visible capabilities.
 * Full-detail descriptors are cloned through JSON projection, converting
 * serialization failures (such as circular references or `BigInt` values) into
 * `ControlError` with code `VALIDATION`; projected maps use own-property
 * assignment to avoid prototype issues.
 *
 * @param {ControlManifest} manifest Manifest to project.
 * @param {ProjectManifestOptions} options Policy, context, detail, and filters.
 * @returns {ControlManifest} Projected manifest.
 * @throws {ControlError} With code `VALIDATION` for an unknown detail level or
 * a full-detail descriptor that is not JSON-serializable.
 * @function projectManifest
 * @memberOf module:integrations.control
 */
export function projectManifest(
  manifest: ControlManifest,
  options: ProjectManifestOptions
): ControlManifest {
  const detail = options.detail ?? "compact";
  if (!(MANIFEST_DETAILS as readonly string[]).includes(detail)) {
    throw controlError("VALIDATION", `unknown manifest detail level ${detail}`);
  }
  const evaluator = isPolicyEvaluator(options.policy)
    ? options.policy
    : createPolicyEvaluator(options.policy);
  const context = options.context ?? {};
  const channel: ControlChannel = context.channel ?? "tool";
  const baseRequest = {
    principal: context.principal ?? "",
    tenant: context.tenant,
    workspace: context.workspace,
    session: context.session,
  };
  const surfaces: ControlSurfaceDescriptor[] = [];

  for (const surface of manifest.surfaces) {
    const ops: Record<string, ControlOpDescriptor> = {};
    const queries: Record<string, ControlQueryDescriptor> = {};
    const events: Record<string, ControlEventDescriptor> = {};

    const surfaceOps = surface.ops ?? {};
    for (const name of Object.keys(surfaceOps).sort()) {
      const descriptor = surfaceOps[name];
      const tags = mergedTags(surface, descriptor.tags);
      const fullName = opFullName(surface.id, name);
      const target = policyRequestTarget(
        surface,
        name,
        "op",
        descriptor.risk,
        descriptor.tier,
        tags
      );
      const decision = evaluator.decide({
        ...baseRequest,
        channel,
        op: target,
      });
      if (!decision.allow) continue;
      if (!matchesFilters(surface.id, fullName, tags, options)) continue;
      const commandAllowed =
        descriptor.command !== undefined &&
        descriptor.command !== false &&
        evaluator.decide({
          ...baseRequest,
          channel: "command",
          op: target,
        }).allow;
      const voiceAllowed =
        descriptor.phrases !== undefined &&
        descriptor.phrases.length > 0 &&
        evaluator.decide({
          ...baseRequest,
          channel: "voice",
          op: target,
        }).allow;
      setOwnProperty(
        ops,
        name,
        projectOpDescriptor(descriptor, detail, commandAllowed, voiceAllowed)
      );
    }

    const surfaceQueries = surface.queries ?? {};
    for (const name of Object.keys(surfaceQueries).sort()) {
      const descriptor = surfaceQueries[name];
      const tags = mergedTags(surface, descriptor.tags);
      const fullName = opFullName(surface.id, name);
      const target = policyRequestTarget(
        surface,
        name,
        "query",
        descriptor.risk ?? "read",
        descriptor.tier,
        tags
      );
      if (
        !evaluator.decide({ ...baseRequest, channel, op: target }).allow
      ) {
        continue;
      }
      if (!matchesFilters(surface.id, fullName, tags, options)) continue;
      setOwnProperty(queries, name, projectQueryDescriptor(descriptor, detail));
    }

    const surfaceEvents = surface.events ?? {};
    for (const name of Object.keys(surfaceEvents).sort()) {
      const descriptor = surfaceEvents[name];
      const tags = mergedTags(surface, descriptor.tags);
      const fullName = opFullName(surface.id, name);
      const target = policyRequestTarget(
        surface,
        name,
        "event",
        descriptor.risk ?? "read",
        descriptor.tier,
        tags
      );
      if (
        !evaluator.decide({ ...baseRequest, channel, op: target }).allow
      ) {
        continue;
      }
      if (!matchesFilters(surface.id, fullName, tags, options)) continue;
      setOwnProperty(events, name, projectEventDescriptor(descriptor, detail));
    }

    if (
      Object.keys(ops).length === 0 &&
      Object.keys(queries).length === 0 &&
      Object.keys(events).length === 0
    ) {
      continue;
    }

    const projectedSurface: ControlSurfaceDescriptor = {
      id: surface.id,
      version: surface.version,
      localDeploymentOnly: surface.localDeploymentOnly === true,
      ops,
      queries,
      events,
    };
    if (surface.title !== undefined) projectedSurface.title = surface.title;
    if (surface.provider !== undefined) projectedSurface.provider = surface.provider;
    if (surface.tier !== undefined) projectedSurface.tier = surface.tier;
    if (surface.requiresDesktopSession !== undefined) {
      projectedSurface.requiresDesktopSession = surface.requiresDesktopSession;
    }
    if (surface.tags !== undefined) projectedSurface.tags = [...surface.tags];
    surfaces.push(projectedSurface);
  }

  return {
    v: manifest.v,
    server: manifest.server,
    manifestRev: manifest.manifestRev,
    policyRev: manifest.policyRev,
    generatedAt: manifest.generatedAt,
    surfaces,
    limits: manifest.limits,
  };
}

/**
 * @description Builds a manifest cache key from revisions.
 * @param {string} manifestRev Manifest revision.
 * @param {string} policyRev Policy revision.
 * @returns {string} Composite cache key.
 * @function manifestCacheKey
 * @memberOf module:integrations.control
 */
export function manifestCacheKey(manifestRev: string, policyRev: string): string {
  return `${manifestRev}|${policyRev}`;
}

/**
 * @description Reports whether cached manifest revisions match current ones.
 * @param {Object | undefined} known Known revisions (`manifestRev`, `policyRev`).
 * @param {Object} current Current revisions (`manifestRev`, `policyRev`).
 * @returns {boolean} `true` when both revisions match.
 * @function isManifestUnchanged
 * @memberOf module:integrations.control
 */
export function isManifestUnchanged(
  known: { manifestRev?: string; policyRev?: string } | undefined,
  current: { manifestRev: string; policyRev: string }
): boolean {
  return (
    known !== undefined &&
    known.manifestRev === current.manifestRev &&
    known.policyRev === current.policyRev
  );
}

/**
 * @description Type guard for a known control channel.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value is in {@link CONTROL_CHANNELS}.
 * @function isKnownChannel
 * @memberOf module:integrations.control
 */
export function isKnownChannel(value: unknown): value is ControlChannel {
  return (
    typeof value === "string" &&
    (CONTROL_CHANNELS as readonly string[]).includes(value)
  );
}
