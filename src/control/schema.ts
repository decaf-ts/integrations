import { isDeepStrictEqual } from "node:util";
import {
  CONTROL_ERROR_CODES,
  DEFAULT_CONTROL_LIMITS,
  type ControlErrorCode,
  type ControlLimits,
} from "./constants";
import { controlError } from "./errors";
import type { ControlJsonSchema } from "./types";

/**
 * @description Single JSON Schema or argument validation issue.
 * @summary Carries the JSON path of the problem, a message, and optional schema
 * keyword and control error code.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface SchemaValidationIssue {
  path: string;
  message: string;
  keyword?: string;
  code?: ControlErrorCode;
}

/**
 * @description Outcome of schema or argument validation.
 * @summary Exposes `valid`/`ok` aliases plus the collected issue list.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface SchemaValidationResult {
  valid: boolean;
  ok: boolean;
  errors: SchemaValidationIssue[];
}

const VALID_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function makeResult(issues: SchemaValidationIssue[]): SchemaValidationResult {
  return {
    valid: issues.length === 0,
    ok: issues.length === 0,
    errors: issues,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function formatMatches(format: string, value: string): boolean {
  switch (format) {
    case "date":
      return isValidDate(value);
    case "date-time": {
      if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return false;
      return !Number.isNaN(Date.parse(value));
    }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value
      );
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "uri":
      try {
        const parsed = new URL(value);
        return Boolean(parsed.protocol);
      } catch {
        return false;
      }
    default:
      return true;
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function validateSchemaDefinitionInternal(
  schema: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  depth: number
): void {
  if (depth > 100) {
    issues.push({
      path,
      message: "schema nesting exceeds supported depth",
      keyword: "depth",
    });
    return;
  }
  if (typeof schema === "boolean") return;
  if (!isPlainObject(schema)) {
    issues.push({
      path,
      message: "schema must be an object or boolean",
      keyword: "schema",
    });
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      types.length === 0 ||
      types.some(
        (entry) => typeof entry !== "string" || !VALID_SCHEMA_TYPES.has(entry)
      )
    ) {
      issues.push({
        path: `${path}.type`,
        message: "type must be a valid JSON Schema type or array of types",
        keyword: "type",
      });
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      issues.push({
        path: `${path}.properties`,
        message: "properties must be an object",
        keyword: "properties",
      });
    } else {
      for (const [key, child] of Object.entries(schema.properties)) {
        validateSchemaDefinitionInternal(
          child,
          `${path}.properties.${key}`,
          issues,
          depth + 1
        );
      }
    }
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((entry) => typeof entry !== "string")
    ) {
      issues.push({
        path: `${path}.required`,
        message: "required must be an array of strings",
        keyword: "required",
      });
    }
  }
  if (schema.additionalProperties !== undefined) {
    if (
      typeof schema.additionalProperties !== "boolean" &&
      !isPlainObject(schema.additionalProperties)
    ) {
      issues.push({
        path: `${path}.additionalProperties`,
        message: "additionalProperties must be boolean or a schema",
        keyword: "additionalProperties",
      });
    } else if (isPlainObject(schema.additionalProperties)) {
      validateSchemaDefinitionInternal(
        schema.additionalProperties,
        `${path}.additionalProperties`,
        issues,
        depth + 1
      );
    }
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    issues.push({
      path: `${path}.enum`,
      message: "enum must be an array",
      keyword: "enum",
    });
  }
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      schema.items.forEach((entry, index) =>
        validateSchemaDefinitionInternal(
          entry,
          `${path}.items[${index}]`,
          issues,
          depth + 1
        )
      );
    } else if (typeof schema.items === "boolean" || isPlainObject(schema.items)) {
      validateSchemaDefinitionInternal(
        schema.items,
        `${path}.items`,
        issues,
        depth + 1
      );
    } else {
      issues.push({
        path: `${path}.items`,
        message: "items must be a schema or array of schemas",
        keyword: "items",
      });
    }
  }
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0) {
      issues.push({
        path: `${path}.${keyword}`,
        message: `${keyword} must be a non-empty array of schemas`,
        keyword,
      });
      continue;
    }
    value.forEach((entry, index) =>
      validateSchemaDefinitionInternal(
        entry,
        `${path}.${keyword}[${index}]`,
        issues,
        depth + 1
      )
    );
  }
  if (schema.not !== undefined) {
    validateSchemaDefinitionInternal(
      schema.not,
      `${path}.not`,
      issues,
      depth + 1
    );
  }
  for (const keyword of [
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
    "minLength",
    "maxLength",
  ] as const) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0
    ) {
      issues.push({
        path: `${path}.${keyword}`,
        message: `${keyword} must be a non-negative integer`,
        keyword,
      });
    }
  }
  for (const keyword of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
  ] as const) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({
        path: `${path}.${keyword}`,
        message: `${keyword} must be a finite number`,
        keyword,
      });
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") {
      issues.push({
        path: `${path}.pattern`,
        message: "pattern must be a string",
        keyword: "pattern",
      });
    } else {
      try {
        new RegExp(schema.pattern);
      } catch {
        issues.push({
          path: `${path}.pattern`,
          message: "pattern must be a valid regular expression",
          keyword: "pattern",
        });
      }
    }
  }
  if (schema.format !== undefined && typeof schema.format !== "string") {
    issues.push({
      path: `${path}.format`,
      message: "format must be a string",
      keyword: "format",
    });
  }
}

/**
 * @description Validates the structure of a JSON Schema definition.
 * @summary Checks supported schema keywords, type names, property and item
 * shapes, combinators, numeric/string bounds, and pattern syntax up to a nesting
 * depth of 100.
 *
 * @param {unknown} schema Candidate JSON Schema object or boolean.
 * @returns {SchemaValidationResult} Validation result with collected issues.
 * @function validateJsonSchema
 * @memberOf module:integrations.control
 */
export function validateJsonSchema(schema: unknown): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  validateSchemaDefinitionInternal(schema, "$", issues, 0);
  return makeResult(issues);
}

function validateValueInternal(
  schema: unknown,
  value: unknown,
  path: string,
  issues: SchemaValidationIssue[],
  depth: number
): void {
  if (depth > 100) {
    issues.push({
      path,
      message: "value validation exceeds supported depth",
      keyword: "depth",
    });
    return;
  }
  if (schema === true || schema === undefined || schema === null) return;
  if (schema === false) {
    issues.push({
      path,
      message: "value is not allowed by schema",
      keyword: "false",
    });
    return;
  }
  if (!isPlainObject(schema)) return;

  if (value === null && schema.nullable === true) return;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      !types.some(
        (entry) => typeof entry === "string" && matchesType(value, entry)
      )
    ) {
      issues.push({
        path,
        message: `expected type ${types.join("|")}`,
        keyword: "type",
      });
      return;
    }
  }

  if (schema.const !== undefined && !isDeepStrictEqual(value, schema.const)) {
    issues.push({
      path,
      message: "value does not match const",
      keyword: "const",
    });
  }

  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((entry) => isDeepStrictEqual(value, entry))
  ) {
    issues.push({
      path,
      message: "value is not one of the allowed enum values",
      keyword: "enum",
    });
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (
      typeof schema.minLength === "number" &&
      length < schema.minLength
    ) {
      issues.push({
        path,
        message: `string length must be at least ${schema.minLength}`,
        keyword: "minLength",
      });
    }
    if (
      typeof schema.maxLength === "number" &&
      length > schema.maxLength
    ) {
      issues.push({
        path,
        message: `string length must be at most ${schema.maxLength}`,
        keyword: "maxLength",
      });
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({
            path,
            message: `string does not match pattern ${schema.pattern}`,
            keyword: "pattern",
          });
        }
      } catch {
        issues.push({
          path,
          message: "schema pattern is not a valid regular expression",
          keyword: "pattern",
        });
      }
    }
    if (typeof schema.format === "string" && !formatMatches(schema.format, value)) {
      issues.push({
        path,
        message: `string does not match format ${schema.format}`,
        keyword: "format",
      });
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({
        path,
        message: `number must be >= ${schema.minimum}`,
        keyword: "minimum",
      });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({
        path,
        message: `number must be <= ${schema.maximum}`,
        keyword: "maximum",
      });
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    ) {
      issues.push({
        path,
        message: `number must be > ${schema.exclusiveMinimum}`,
        keyword: "exclusiveMinimum",
      });
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    ) {
      issues.push({
        path,
        message: `number must be < ${schema.exclusiveMaximum}`,
        keyword: "exclusiveMaximum",
      });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({
        path,
        message: `array must contain at least ${schema.minItems} items`,
        keyword: "minItems",
      });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push({
        path,
        message: `array must contain at most ${schema.maxItems} items`,
        keyword: "maxItems",
      });
    }
    if (schema.uniqueItems === true) {
      for (let index = 0; index < value.length; index += 1) {
        for (let other = index + 1; other < value.length; other += 1) {
          if (isDeepStrictEqual(value[index], value[other])) {
            issues.push({
              path: `${path}[${other}]`,
              message: "array items must be unique",
              keyword: "uniqueItems",
            });
            index = value.length;
            break;
          }
        }
      }
    }
    const items = schema.items as
      | ControlJsonSchema
      | ControlJsonSchema[]
      | undefined;
    if (Array.isArray(items)) {
      value.forEach((entry, index) => {
        if (index < items.length) {
          validateValueInternal(
            items[index],
            entry,
            `${path}[${index}]`,
            issues,
            depth + 1
          );
        }
      });
    } else if (items !== undefined) {
      value.forEach((entry, index) =>
        validateValueInternal(
          items,
          entry,
          `${path}[${index}]`,
          issues,
          depth + 1
        )
      );
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (
      typeof schema.minProperties === "number" &&
      keys.length < schema.minProperties
    ) {
      issues.push({
        path,
        message: `object must contain at least ${schema.minProperties} properties`,
        keyword: "minProperties",
      });
    }
    if (
      typeof schema.maxProperties === "number" &&
      keys.length > schema.maxProperties
    ) {
      issues.push({
        path,
        message: `object must contain at most ${schema.maxProperties} properties`,
        keyword: "maxProperties",
      });
    }
    if (Array.isArray(schema.required)) {
      for (const required of schema.required) {
        if (typeof required !== "string") continue;
        if (!Object.prototype.hasOwnProperty.call(value, required)) {
          issues.push({
            path: `${path}.${required}`,
            message: `missing required property ${required}`,
            keyword: "required",
          });
        }
      }
    }
    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateValueInternal(
          propertySchema,
          value[key],
          `${path}.${key}`,
          issues,
          depth + 1
        );
      }
    }
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
      if (schema.additionalProperties === false) {
        issues.push({
          path: `${path}.${key}`,
          message: `additional property ${key} is not allowed`,
          keyword: "additionalProperties",
        });
      } else if (isPlainObject(schema.additionalProperties)) {
        validateValueInternal(
          schema.additionalProperties,
          value[key],
          `${path}.${key}`,
          issues,
          depth + 1
        );
      } else if (schema.additionalProperties === true) {
        continue;
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateValueInternal(branch, value, path, issues, depth + 1);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((branch) => {
      const branchIssues: SchemaValidationIssue[] = [];
      validateValueInternal(branch, value, path, branchIssues, depth + 1);
      return branchIssues.length === 0;
    });
    if (!matched) {
      issues.push({
        path,
        message: "value does not match anyOf schema",
        keyword: "anyOf",
      });
    }
  }
  if (Array.isArray(schema.oneOf)) {
    let matched = 0;
    for (const branch of schema.oneOf) {
      const branchIssues: SchemaValidationIssue[] = [];
      validateValueInternal(branch, value, path, branchIssues, depth + 1);
      if (branchIssues.length === 0) matched += 1;
    }
    if (matched !== 1) {
      issues.push({
        path,
        message: "value must match exactly one oneOf schema",
        keyword: "oneOf",
      });
    }
  }
  if (schema.not !== undefined) {
    const branchIssues: SchemaValidationIssue[] = [];
    validateValueInternal(schema.not, value, path, branchIssues, depth + 1);
    if (branchIssues.length === 0) {
      issues.push({
        path,
        message: "value must not match the not schema",
        keyword: "not",
      });
    }
  }
}

/**
 * @description Validates argument values against a control JSON Schema subset.
 * @summary Validates the schema definition first and then the value, supporting
 * types, const, enum, string/array/object constraints, formats, required
 * properties, additionalProperties, and allOf/anyOf/oneOf/not combinators.
 * Object required checks and property validation use own-property semantics, so
 * inherited properties are ignored.
 *
 * @param {ControlJsonSchema | undefined | boolean} schema Schema to validate
 * against; undefined behaves like `true`.
 * @param {unknown} value Argument value to validate.
 * @returns {SchemaValidationResult} Validation result with collected issues.
 * @function validateArgs
 * @memberOf module:integrations.control
 */
export function validateArgs(
  schema: ControlJsonSchema | undefined | boolean,
  value: unknown
): SchemaValidationResult {
  const schemaIssues: SchemaValidationIssue[] = [];
  validateSchemaDefinitionInternal(schema ?? true, "$", schemaIssues, 0);
  if (schemaIssues.length > 0) return makeResult(schemaIssues);
  const issues: SchemaValidationIssue[] = [];
  validateValueInternal(schema, value, "$", issues, 0);
  return makeResult(issues);
}

/**
 * @description Asserts that argument values match a control JSON Schema.
 * @param {ControlJsonSchema | undefined | boolean} schema Schema to validate
 * against.
 * @param {unknown} value Argument value to validate.
 * @param {string} [label] Label used in the error message and context.
 * @returns {void}
 * @throws {ControlError} With code `VALIDATION` and the validation issues when
 * the value does not conform.
 * @function assertValidArgs
 * @memberOf module:integrations.control
 */
export function assertValidArgs(
  schema: ControlJsonSchema | undefined | boolean,
  value: unknown,
  label = "args"
): void {
  const result = validateArgs(schema, value);
  if (!result.valid) {
    throw controlError("VALIDATION", `${label} validation failed`, {
      issues: result.errors.map((issue) => ({
        path: issue.path,
        message: issue.message,
        keyword: issue.keyword,
      })),
    });
  }
}

/**
 * @description Computes the UTF-8 serialized byte size of a schema value.
 * @param {unknown} schema Schema value to serialize.
 * @returns {number} Serialized byte length, or `0` when there is no JSON output.
 * @throws {ControlError} With code `VALIDATION` when the schema is not JSON
 * serializable.
 * @function schemaByteSize
 * @memberOf module:integrations.control
 */
export function schemaByteSize(schema: unknown): number {
  try {
    const serialized = JSON.stringify(schema);
    if (serialized === undefined) return 0;
    return Buffer.byteLength(serialized, "utf8");
  } catch (error) {
    throw controlError("VALIDATION", "schema is not JSON serializable", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * @description Asserts that a schema fits within the protocol byte limit.
 * @param {unknown} schema Schema value to measure.
 * @param {Partial<ControlLimits>} [limits] Optional limit overrides.
 * @returns {number} Measured serialized byte size when within the limit.
 * @throws {ControlError} With code `VALIDATION` when the schema exceeds
 * `maxSchemaBytes`.
 * @function assertSchemaWithinLimits
 * @memberOf module:integrations.control
 */
export function assertSchemaWithinLimits(
  schema: unknown,
  limits: Partial<ControlLimits> = {}
): number {
  const maxSchemaBytes =
    limits.maxSchemaBytes ?? DEFAULT_CONTROL_LIMITS.maxSchemaBytes;
  const bytes = schemaByteSize(schema);
  if (bytes > maxSchemaBytes) {
    throw controlError(
      "VALIDATION",
      `schema exceeds maxSchemaBytes (${bytes} > ${maxSchemaBytes})`,
      { bytes, maxSchemaBytes }
    );
  }
  return bytes;
}

/**
 * @description Type guard for canonical control error codes.
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value is present in
 * {@link CONTROL_ERROR_CODES}.
 * @function isValidControlErrorCode
 * @memberOf module:integrations.control
 */
export function isValidControlErrorCode(value: unknown): value is ControlErrorCode {
  return (
    typeof value === "string" &&
    (CONTROL_ERROR_CODES as readonly string[]).includes(value)
  );
}
