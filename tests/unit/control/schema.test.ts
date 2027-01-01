import { describe, it, expect } from "@jest/globals";
import {
  ControlError,
  assertSchemaWithinLimits,
  assertValidArgs,
  isValidControlErrorCode,
  schemaByteSize,
  validateArgs,
  validateJsonSchema,
} from "../../../src/control";
import type { ControlJsonSchema } from "../../../src/control";

describe("control JSON Schema subset", () => {
  const fullSchema: ControlJsonSchema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 2, maxLength: 10, pattern: "^[a-z]+$" },
      age: { type: "integer", minimum: 0, maximum: 120 },
      score: { type: "number", minimum: 0, maximum: 10 },
      role: { enum: ["admin", "user"] },
      active: { type: "boolean" },
      tags: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
      },
      birthday: { type: "string", format: "date" },
      nested: {
        type: "object",
        properties: { score: { type: "number", minimum: 0, maximum: 10 } },
        required: ["score"],
        additionalProperties: false,
      },
      kind: { type: ["string", "null"] },
    },
    required: ["name", "age"],
    additionalProperties: false,
  };

  it("validates well-formed schema definitions", () => {
    expect(validateJsonSchema(fullSchema)).toEqual({
      valid: true,
      ok: true,
      errors: [],
    });
    expect(validateJsonSchema(true).valid).toBe(true);
    expect(validateJsonSchema(false).valid).toBe(true);
    expect(validateJsonSchema(undefined as unknown).valid).toBe(false);
    expect(validateJsonSchema("object").valid).toBe(false);
  });

  it("reports invalid schema definitions with paths and keywords", () => {
    const result = validateJsonSchema({
      type: "bogus",
      properties: {
        bad: { type: "string", minimum: "1", pattern: "[" },
      },
      required: [1],
      additionalProperties: "no",
      enum: "not-array",
      items: 7,
      anyOf: [],
      minItems: -1,
      format: 4,
    });
    expect(result.valid).toBe(false);
    expect(result.ok).toBe(false);
    const keywords = result.errors.map((issue) => issue.keyword);
    expect(keywords).toEqual(
      expect.arrayContaining([
        "type",
        "minimum",
        "pattern",
        "required",
        "additionalProperties",
        "enum",
        "items",
        "anyOf",
        "minItems",
        "format",
      ])
    );
    expect(result.errors.some((issue) => issue.path === "$.properties.bad.minimum")).toBe(
      true
    );
  });

  it("validates supported values including nested objects and dates", () => {
    const validValue = {
      name: "alice",
      age: 30,
      score: 9.5,
      role: "user",
      active: true,
      tags: ["a", "b"],
      birthday: "2024-02-29",
      nested: { score: 5 },
      kind: null,
    };
    expect(validateArgs(fullSchema, validValue)).toEqual({
      valid: true,
      ok: true,
      errors: [],
    });
  });

  it("rejects missing required properties, extra properties, and wrong types", () => {
    const missing = validateArgs(fullSchema, { age: 10 });
    expect(missing.valid).toBe(false);
    expect(missing.errors).toContainEqual({
      path: "$.name",
      message: "missing required property name",
      keyword: "required",
    });

    const extra = validateArgs(fullSchema, {
      name: "alice",
      age: 10,
      unexpected: true,
    });
    expect(extra.valid).toBe(false);
    expect(extra.errors[0]).toMatchObject({
      path: "$.unexpected",
      keyword: "additionalProperties",
    });

    const wrongType = validateArgs(fullSchema, { name: "alice", age: 1.5 });
    expect(wrongType.valid).toBe(false);
    expect(wrongType.errors[0]).toMatchObject({
      path: "$.age",
      keyword: "type",
    });
  });

  it("enforces string length, pattern, enum, numeric bounds and formats", () => {
    const value = {
      name: "A",
      age: 200,
      score: -1,
      role: "guest",
      active: "yes",
      tags: [],
      birthday: "2024-02-30",
      nested: { score: 99 },
      kind: 5,
    };
    const result = validateArgs(fullSchema, value);
    expect(result.valid).toBe(false);
    const byPath = Object.fromEntries(
      result.errors.map((issue) => [issue.path, issue.keyword])
    );
    expect(byPath["$.name"]).toBeDefined();
    expect(byPath["$.age"]).toBe("maximum");
    expect(byPath["$.score"]).toBe("minimum");
    expect(byPath["$.role"]).toBe("enum");
    expect(byPath["$.active"]).toBe("type");
    expect(byPath["$.tags"]).toBe("minItems");
    expect(byPath["$.birthday"]).toBe("format");
    expect(byPath["$.nested.score"]).toBe("maximum");
    expect(byPath["$.kind"]).toBe("type");

    expect(validateArgs(fullSchema, { name: "alice", age: 20, birthday: "2024-02-29" }).valid).toBe(
      true
    );
    expect(validateArgs(fullSchema, { name: "alice", age: 20, birthday: "2023-02-29" }).valid).toBe(
      false
    );
  });

  it("enforces array and object constraints", () => {
    const arraySchema: ControlJsonSchema = {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
    };
    expect(validateArgs(arraySchema, ["a"]).valid).toBe(true);
    expect(validateArgs(arraySchema, []).errors[0].keyword).toBe("minItems");
    expect(validateArgs(arraySchema, ["a", "b", "c"]).errors[0].keyword).toBe(
      "maxItems"
    );
    expect(validateArgs(arraySchema, ["a", "a"]).errors[0].keyword).toBe(
      "uniqueItems"
    );
    expect(validateArgs(arraySchema, [1]).errors[0]).toMatchObject({
      path: "$[0]",
      keyword: "type",
    });

    const objectSchema: ControlJsonSchema = {
      type: "object",
      minProperties: 1,
      maxProperties: 2,
      properties: { a: { type: "string" } },
    };
    expect(validateArgs(objectSchema, {}).errors[0].keyword).toBe("minProperties");
    expect(
      validateArgs(objectSchema, { a: "x", b: "y", c: "z" }).errors[0].keyword
    ).toBe("maxProperties");
  });

  it("supports const, nullable, boolean schemas, anyOf, allOf, oneOf and not", () => {
    expect(validateArgs({ const: "x" }, "x").valid).toBe(true);
    expect(validateArgs({ const: "x" }, "y").valid).toBe(false);

    expect(validateArgs({ type: "string", nullable: true }, null).valid).toBe(true);
    expect(validateArgs({ type: "string" }, null).valid).toBe(false);

    expect(validateArgs(true, { anything: true }).valid).toBe(true);
    expect(validateArgs(false, "anything").valid).toBe(false);

    expect(validateArgs({ anyOf: [{ type: "string" }, { type: "number" }] }, 3).valid).toBe(
      true
    );
    expect(validateArgs({ anyOf: [{ type: "string" }, { type: "number" }] }, true).valid).toBe(
      false
    );

    const allOf = {
      allOf: [{ type: "string" }, { minLength: 3 }],
    };
    expect(validateArgs(allOf, "abcd").valid).toBe(true);
    expect(validateArgs(allOf, "ab").valid).toBe(false);

    const oneOf = {
      oneOf: [{ type: "string" }, { type: "number" }],
    };
    expect(validateArgs(oneOf, "x").valid).toBe(true);
    expect(validateArgs(oneOf, true).valid).toBe(false);

    expect(validateArgs({ not: { type: "string" } }, 1).valid).toBe(true);
    expect(validateArgs({ not: { type: "string" } }, "x").valid).toBe(false);
  });

  it("returns schema issues when the schema itself is invalid", () => {
    const result = validateArgs({ type: "nonsense" } as ControlJsonSchema, {
      a: 1,
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatchObject({ path: "$.type", keyword: "type" });
  });

  it("assertValidArgs throws ControlError VALIDATION for invalid args", () => {
    const schema: ControlJsonSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    expect(() => assertValidArgs(schema, { id: "ok" })).not.toThrow();
    let thrown: unknown;
    try {
      assertValidArgs(schema, { extra: 1 }, "payload");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");
    expect((thrown as ControlError).message).toContain("payload validation failed");
    expect(
      Array.isArray((thrown as ControlError).details?.issues)
    ).toBe(true);
  });

  it("measures schema bytes and enforces the maxSchemaBytes limit", () => {
    expect(schemaByteSize(undefined)).toBe(0);
    const schema = { type: "object", title: "é" };
    const expectedBytes = Buffer.byteLength(JSON.stringify(schema), "utf8");
    expect(schemaByteSize(schema)).toBe(expectedBytes);
    expect(expectedBytes).toBeGreaterThan(JSON.stringify(schema).length - 1);
    expect(assertSchemaWithinLimits(schema)).toBe(expectedBytes);
    expect(
      assertSchemaWithinLimits(schema, { maxSchemaBytes: expectedBytes })
    ).toBe(expectedBytes);

    let thrown: unknown;
    try {
      assertSchemaWithinLimits(schema, { maxSchemaBytes: expectedBytes - 1 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ControlError);
    expect((thrown as ControlError).controlCode).toBe("VALIDATION");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => schemaByteSize(circular)).toThrow(ControlError);
  });

  it("recognizes stable control error codes", () => {
    expect(isValidControlErrorCode("VALIDATION")).toBe(true);
    expect(isValidControlErrorCode("APPROVAL_REQUIRED")).toBe(true);
    expect(isValidControlErrorCode("NOPE")).toBe(false);
    expect(isValidControlErrorCode(123)).toBe(false);
  });
});
