import type { OfrepFlagDefinition } from "../../helpers/ofrep/server";

export const OFREP_FLAGS_FIXTURE: OfrepFlagDefinition[] = [
  {
    key: "boolFlag",
    value: true,
    reason: "TARGETING_MATCH",
    variant: "on",
    metadata: { source: "fixture", tier: 1, enabled: true },
  },
  {
    key: "stringFlag",
    value: "hello-world",
    reason: "STATIC",
    variant: "greeting",
    metadata: { source: "fixture" },
  },
  {
    key: "integerFlag",
    value: 42,
    reason: "SPLIT",
    variant: "int-42",
    metadata: { source: "fixture" },
  },
  {
    key: "floatFlag",
    value: 3.5,
    reason: "TARGETING_MATCH",
    variant: "float-3_5",
  },
  {
    key: "objectFlag",
    value: {
      enabled: true,
      levels: [1, 2, 3],
      nested: { label: "object" },
    },
    reason: "STATIC",
    variant: "object-variant",
    metadata: { source: "fixture" },
  },
  {
    key: "disabledFlag",
    value: true,
    reason: "DISABLED",
    variant: "off",
  },
  {
    key: "unknownReasonFlag",
    value: "mystery",
    reason: "UNKNOWN",
  },
  {
    key: "targetingKeyMissingFlag",
    errorCode: "TARGETING_KEY_MISSING",
    errorDetails: "targetingKey is required",
    metadata: { retryable: false, code: 42 },
  },
  {
    key: "parseErrorFlag",
    errorCode: "PARSE_ERROR",
    errorDetails: "could not parse the evaluation",
    metadata: { retryable: false },
  },
  {
    key: "invalidContextFlag",
    errorCode: "INVALID_CONTEXT",
    errorDetails: "invalid evaluation context",
  },
  {
    key: "generalErrorFlag",
    errorCode: "GENERAL",
    errorDetails: "general evaluation failure",
  },
  {
    key: "flagNotFoundFailureFlag",
    errorCode: "FLAG_NOT_FOUND",
    errorDetails: "failure item reports flag not found",
  },
  {
    key: "unknownCodeFlag",
    errorCode: "NOT_AN_OFREP_CODE",
    errorDetails: "unknown error code",
  },
  {
    key: "codeDefaultFlag",
    variant: "code-default",
    metadata: { source: "fixture", fallback: true },
  },
];
