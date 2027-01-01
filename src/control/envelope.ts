import {
  CONTROL_METHODS,
  CONTROL_RESULT_VIEWS,
  DEFAULT_CONTROL_LIMITS,
  DCP_VERSION,
  MAX_SUBSCRIPTION_BUFFER_SIZE,
  MAX_SUBSCRIPTION_TTL_MS,
  type ControlLimits,
  type ControlMethod,
} from "./constants";
import { controlError } from "./errors";
import { isControlCursor, isEventCursor } from "./handles";
import { isValidIdempotencyKey } from "./idempotency";
import type { SchemaValidationIssue } from "./schema";
import type { ControlEnvelope } from "./types";

/**
 * @description Result of control envelope validation.
 * @summary Reports validity, the inferred or declared method, and collected
 * validation issues.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface EnvelopeValidationResult {
  valid: boolean;
  ok: boolean;
  method?: ControlMethod;
  issues: SchemaValidationIssue[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addIssue(
  issues: SchemaValidationIssue[],
  path: string,
  message: string,
  code: SchemaValidationIssue["code"] = "VALIDATION"
): void {
  issues.push({ path, message, code });
}

function checkNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: SchemaValidationIssue[],
  required = false
): void {
  const value = obj[key];
  if (value === undefined) {
    if (required) addIssue(issues, `${path}.${key}`, `${key} is required`);
    return;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    addIssue(issues, `${path}.${key}`, `${key} must be a non-empty string`);
  }
}

function checkOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  const value = obj[key];
  if (value !== undefined && typeof value !== "boolean") {
    addIssue(issues, `${path}.${key}`, `${key} must be a boolean`);
  }
}

function checkPositiveInteger(
  value: unknown,
  path: string,
  name: string,
  issues: SchemaValidationIssue[],
  max?: number
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || (value as number) <= 0) {
    addIssue(issues, path, `${name} must be a positive integer`);
    return;
  }
  if (max !== undefined && (value as number) > max) {
    addIssue(
      issues,
      path,
      `${name} exceeds maximum (${max})`,
      "VALIDATION"
    );
  }
}

function checkArgsObject(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  if (obj.args !== undefined && !isPlainObject(obj.args)) {
    addIssue(issues, `${path}.args`, "args must be a JSON object");
  }
}

function checkCursor(
  value: unknown,
  path: string,
  name: string,
  issues: SchemaValidationIssue[]
): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length === 0) {
    addIssue(issues, path, `${name} must be a non-empty cursor string`);
    return;
  }
  if (!isControlCursor(value) && !isEventCursor(value)) {
    addIssue(issues, path, `${name} is not a valid control cursor`);
  }
}

function checkIdem(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  const value = obj.idem;
  if (value !== undefined && !isValidIdempotencyKey(value)) {
    addIssue(issues, `${path}.idem`, "idem must be a valid idempotency key");
  }
}

function checkExpect(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  const value = obj.expect;
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    addIssue(issues, `${path}.expect`, "expect must be an object");
    return;
  }
  const rev = value.rev;
  if (!Number.isInteger(rev) || (rev as number) < 0) {
    addIssue(
      issues,
      `${path}.expect.rev`,
      "expect.rev must be a non-negative integer"
    );
  }
}

function checkReturn(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  const value = obj.return;
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    addIssue(issues, `${path}.return`, "return must be an object");
    return;
  }
  if (value.view !== undefined) {
    if (
      typeof value.view !== "string" ||
      !(CONTROL_RESULT_VIEWS as readonly string[]).includes(value.view)
    ) {
      addIssue(
        issues,
        `${path}.return.view`,
        `return.view must be one of ${CONTROL_RESULT_VIEWS.join(", ")}`
      );
    }
  }
  if (value.fields !== undefined) {
    if (
      !Array.isArray(value.fields) ||
      value.fields.some(
        (field) => typeof field !== "string" || field.trim().length === 0
      )
    ) {
      addIssue(
        issues,
        `${path}.return.fields`,
        "return.fields must be an array of non-empty strings"
      );
    } else if (
      value.fields.some((field) =>
        (field as string)
          .split(".")
          .some((segment) =>
            ["__proto__", "prototype", "constructor"].includes(segment)
          )
      )
    ) {
      addIssue(
        issues,
        `${path}.return.fields`,
        "return.fields must not reference reserved property names"
      );
    }
  }
}

function checkEventList(
  value: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  requireNonEmpty = true
): void {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    (requireNonEmpty && value.length === 0) ||
    value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
  ) {
    addIssue(issues, path, "events must be an array of non-empty strings");
  }
}

function checkDescribeSelector(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  checkNonEmptyString(obj, "surface", path, issues);
  checkNonEmptyString(obj, "prefix", path, issues);
  if (obj.tags !== undefined) {
    if (
      !Array.isArray(obj.tags) ||
      obj.tags.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
    ) {
      addIssue(issues, `${path}.tags`, "tags must be an array of non-empty strings");
    }
  }
  if (obj.detail !== undefined) {
    if (
      typeof obj.detail !== "string" ||
      !["compact", "schema", "full"].includes(obj.detail)
    ) {
      addIssue(
        issues,
        `${path}.detail`,
        "detail must be one of compact, schema, full"
      );
    }
  }
  checkCursor(obj.cursor, `${path}.cursor`, "cursor", issues);
  checkPositiveInteger(obj.limit, `${path}.limit`, "limit", issues);
}

function checkSubscribeSelector(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  checkNonEmptyString(obj, "surface", path, issues);
  checkNonEmptyString(obj, "event", path, issues);
  checkEventList(obj.events, `${path}.events`, issues);
  checkNonEmptyString(obj, "target", path, issues);
  checkCursor(obj.after, `${path}.after`, "after", issues);
  checkCursor(obj.cursor, `${path}.cursor`, "cursor", issues);
  checkPositiveInteger(obj.limit, `${path}.limit`, "limit", issues);
  checkPositiveInteger(
    obj.ttlMs,
    `${path}.ttlMs`,
    "ttlMs",
    issues,
    MAX_SUBSCRIPTION_TTL_MS
  );
  checkPositiveInteger(
    obj.bufferSize,
    `${path}.bufferSize`,
    "bufferSize",
    issues,
    MAX_SUBSCRIPTION_BUFFER_SIZE
  );
  if (obj.filter !== undefined && !isPlainObject(obj.filter)) {
    addIssue(issues, `${path}.filter`, "filter must be a JSON object");
  }
}

function checkWaitSelector(
  obj: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[],
  maxWaitMs: number
): void {
  checkNonEmptyString(obj, "surface", path, issues);
  checkNonEmptyString(obj, "event", path, issues);
  checkEventList(obj.events, `${path}.events`, issues);
  checkNonEmptyString(obj, "target", path, issues);
  checkNonEmptyString(obj, "until", path, issues);
  checkCursor(obj.after, `${path}.after`, "after", issues);
  checkCursor(obj.cursor, `${path}.cursor`, "cursor", issues);
  checkPositiveInteger(obj.limit, `${path}.limit`, "limit", issues);
  checkPositiveInteger(obj.timeoutMs, `${path}.timeoutMs`, "timeoutMs", issues, maxWaitMs);
}

function validateBatchStep(
  step: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  maxWaitMs: number
): void {
  if (!isPlainObject(step)) {
    addIssue(issues, path, "batch step must be an object");
    return;
  }
  checkNonEmptyString(step, "surface", path, issues, true);
  const hasOp = step.op !== undefined;
  const hasQuery = step.query !== undefined;
  if (hasOp === hasQuery) {
    addIssue(issues, path, "batch step must specify exactly one of op or query");
  }
  if (hasOp) checkNonEmptyString(step, "op", path, issues);
  if (hasQuery) checkNonEmptyString(step, "query", path, issues);
  checkNonEmptyString(step, "target", path, issues);
  checkArgsObject(step, path, issues);
  checkExpect(step, path, issues);
  checkReturn(step, path, issues);
  checkIdem(step, path, issues);
  checkPositiveInteger(step.timeoutMs, `${path}.timeoutMs`, "timeoutMs", issues, maxWaitMs);
}

function inferMethod(obj: Record<string, unknown>): ControlMethod | undefined {
  if (Array.isArray(obj.steps) || "steps" in obj) return "batch";
  if (typeof obj.query === "string") return "query";
  if (typeof obj.op === "string") return "execute";
  if (
    "job" in obj ||
    "jobId" in obj ||
    Array.isArray(obj.jobs) ||
    typeof obj.action === "string"
  ) {
    return "jobs";
  }
  if ("wait" in obj || typeof obj.until === "string") return "wait";
  if (
    "subscribe" in obj ||
    "event" in obj ||
    "events" in obj ||
    "filter" in obj
  ) {
    return "subscribe";
  }
  if (
    "describe" in obj ||
    "detail" in obj ||
    "prefix" in obj ||
    ("surface" in obj && !("op" in obj) && !("query" in obj))
  ) {
    return "describe";
  }
  return undefined;
}

/**
 * @description Validates a control envelope object.
 * @summary Checks protocol version, common fields (including idempotency keys and
 * revision expectations), the declared or inferred method, and method-specific
 * selectors and limits (batch size, wait timeout, cursors, return selectors
 * rejecting reserved prototype segments, event lists, subscription bounds, and
 * args objects).
 *
 * @param {unknown} envelope Candidate envelope object.
 * @param {ControlMethod} [expectedMethod] Method the envelope must resolve to.
 * @param {Partial<ControlLimits>} [limits] Optional protocol limit overrides.
 * @returns {EnvelopeValidationResult} Validity, resolved method, and issues.
 * @function validateEnvelope
 * @memberOf module:integrations.control
 */
export function validateEnvelope(
  envelope: unknown,
  expectedMethod?: ControlMethod,
  limits: Partial<ControlLimits> = {}
): EnvelopeValidationResult {
  const issues: SchemaValidationIssue[] = [];
  if (!isPlainObject(envelope)) {
    addIssue(issues, "$", "envelope must be a JSON object");
    return { valid: false, ok: false, issues };
  }
  const obj = envelope;
  const maxWaitMs = limits.maxWaitMs ?? DEFAULT_CONTROL_LIMITS.maxWaitMs;

  if (obj.v === undefined) {
    addIssue(issues, "$.v", "protocol version v is required");
  } else if (obj.v !== DCP_VERSION) {
    addIssue(
      issues,
      "$.v",
      `unsupported protocol version; expected ${DCP_VERSION}`,
      "VERSION_UNSUPPORTED"
    );
  }

  checkNonEmptyString(obj, "id", "$", issues);
  checkNonEmptyString(obj, "session", "$", issues);
  checkIdem(obj, "$", issues);
  checkExpect(obj, "$", issues);
  checkReturn(obj, "$", issues);

  let method: ControlMethod | undefined;
  if (obj.kind !== undefined) {
    if (
      typeof obj.kind !== "string" ||
      !(CONTROL_METHODS as readonly string[]).includes(obj.kind)
    ) {
      addIssue(
        issues,
        "$.kind",
        `kind must be one of ${CONTROL_METHODS.join(", ")}`
      );
    } else {
      method = obj.kind as ControlMethod;
    }
  } else {
    method = inferMethod(obj);
  }

  if (expectedMethod !== undefined && method !== expectedMethod) {
    addIssue(
      issues,
      "$.kind",
      `expected ${expectedMethod} envelope but received ${method ?? "unknown"}`
    );
  }

  if (method === undefined) {
    if (issues.length === 0) {
      addIssue(
        issues,
        "$",
        "cannot determine control operation from envelope fields"
      );
    }
    return { valid: false, ok: false, method, issues };
  }

  if (obj.timeoutMs !== undefined) {
    checkPositiveInteger(
      obj.timeoutMs,
      "$.timeoutMs",
      "timeoutMs",
      issues,
      maxWaitMs
    );
  }

  switch (method) {
    case "describe": {
      checkDescribeSelector(obj, "$", issues);
      if (obj.describe !== undefined && obj.describe !== true) {
        if (!isPlainObject(obj.describe)) {
          addIssue(issues, "$.describe", "describe must be true or an object");
        } else {
          checkDescribeSelector(obj.describe, "$.describe", issues);
        }
      }
      break;
    }
    case "query": {
      checkNonEmptyString(obj, "surface", "$", issues, true);
      checkNonEmptyString(obj, "query", "$", issues, true);
      checkNonEmptyString(obj, "target", "$", issues);
      checkArgsObject(obj, "$", issues);
      checkCursor(obj.cursor, "$.cursor", "cursor", issues);
      checkPositiveInteger(obj.limit, "$.limit", "limit", issues);
      break;
    }
    case "execute": {
      checkNonEmptyString(obj, "surface", "$", issues, true);
      checkNonEmptyString(obj, "op", "$", issues, true);
      checkNonEmptyString(obj, "target", "$", issues);
      checkNonEmptyString(obj, "approvalId", "$", issues);
      checkArgsObject(obj, "$", issues);
      break;
    }
    case "batch": {
      checkOptionalBoolean(obj, "stopOnError", "$", issues);
      checkOptionalBoolean(obj, "atomic", "$", issues);
      if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
        addIssue(issues, "$.steps", "steps must be a non-empty array");
      } else {
        const maxBatchSteps =
          limits.maxBatchSteps ?? DEFAULT_CONTROL_LIMITS.maxBatchSteps;
        if (obj.steps.length > maxBatchSteps) {
          addIssue(
            issues,
            "$.steps",
            `steps exceeds maxBatchSteps (${maxBatchSteps})`
          );
        }
        obj.steps.forEach((step, index) =>
          validateBatchStep(step, `$.steps[${index}]`, issues, maxWaitMs)
        );
      }
      break;
    }
    case "subscribe": {
      checkSubscribeSelector(obj, "$", issues);
      if (obj.subscribe !== undefined && obj.subscribe !== true) {
        if (!isPlainObject(obj.subscribe)) {
          addIssue(issues, "$.subscribe", "subscribe must be true or an object");
        } else {
          checkSubscribeSelector(obj.subscribe, "$.subscribe", issues);
        }
      }
      if (
        obj.subscribe === undefined &&
        obj.surface === undefined &&
        obj.event === undefined &&
        obj.events === undefined
      ) {
        addIssue(
          issues,
          "$",
          "subscribe envelope requires subscribe, surface, event or events"
        );
      }
      break;
    }
    case "wait": {
      checkWaitSelector(obj, "$", issues, maxWaitMs);
      if (obj.wait !== undefined && obj.wait !== true) {
        if (!isPlainObject(obj.wait)) {
          addIssue(issues, "$.wait", "wait must be true or an object");
        } else {
          checkWaitSelector(obj.wait, "$.wait", issues, maxWaitMs);
        }
      }
      if (
        obj.wait === undefined &&
        obj.until === undefined &&
        obj.surface === undefined &&
        obj.event === undefined &&
        obj.events === undefined &&
        obj.target === undefined
      ) {
        addIssue(
          issues,
          "$",
          "wait envelope requires wait, until, surface, event or target"
        );
      }
      break;
    }
    case "jobs": {
      checkNonEmptyString(obj, "action", "$", issues);
      checkNonEmptyString(obj, "job", "$", issues);
      checkNonEmptyString(obj, "jobId", "$", issues);
      checkNonEmptyString(obj, "status", "$", issues);
      checkEventList(obj.jobs, "$.jobs", issues, false);
      checkCursor(obj.cursor, "$.cursor", "cursor", issues);
      checkPositiveInteger(obj.limit, "$.limit", "limit", issues);
      break;
    }
    default:
      break;
  }

  return {
    valid: issues.length === 0,
    ok: issues.length === 0,
    method,
    issues,
  };
}

/**
 * @description Asserts that a value is a valid control envelope.
 * @param {unknown} envelope Candidate envelope object.
 * @param {ControlMethod} [expectedMethod] Method the envelope must resolve to.
 * @param {Partial<ControlLimits>} [limits] Optional protocol limit overrides.
 * @returns {void}
 * @throws {ControlError} Using the first issue code (or `VALIDATION`) with all
 * issues attached as details.
 * @function assertValidEnvelope
 * @memberOf module:integrations.control
 */
export function assertValidEnvelope(
  envelope: unknown,
  expectedMethod?: ControlMethod,
  limits: Partial<ControlLimits> = {}
): asserts envelope is ControlEnvelope {
  const result = validateEnvelope(envelope, expectedMethod, limits);
  if (!result.valid) {
    const first = result.issues[0];
    throw controlError(
      first?.code ?? "VALIDATION",
      "control envelope validation failed",
      {
        issues: result.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
          code: issue.code,
        })),
      }
    );
  }
}
