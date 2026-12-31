import type { EvaluationContext } from "../../../src/feature-flags";

export const OFREP_CONTEXT_FIXTURE: EvaluationContext = {
  targetingKey: "user-123",
  user: {
    id: "user-123",
    roles: ["beta", "admin"],
  },
  account: {
    plan: "pro",
  },
  namespace: "acme",
  customString: "custom-value",
  customNumber: 7,
  customBoolean: true,
  customNull: null,
  customArray: [1, "two", false],
  customObject: { nested: "value" },
};
