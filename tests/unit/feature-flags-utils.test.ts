import {
  cloneFeatureRegistry,
  composeFeatureRules,
  featureFlagValueToBoolean,
  featureRuleList,
  isFeatureFlagEnabled,
  normalizeFeatureName,
  normalizeFeatureRegistry,
  readRawFeatureRegistry,
} from "../../src/feature-flags";

describe("feature-flag value normalization", () => {
  it("implements the truth table for featureFlagValueToBoolean", () => {
    // Missing / null are disabled.
    expect(featureFlagValueToBoolean(undefined)).toBe(false);
    expect(featureFlagValueToBoolean(null as never)).toBe(false);

    // Booleans pass through.
    expect(featureFlagValueToBoolean(true)).toBe(true);
    expect(featureFlagValueToBoolean(false)).toBe(false);

    // A present config object without an explicit `enabled` is enabled.
    expect(featureFlagValueToBoolean({})).toBe(true);
    expect(featureFlagValueToBoolean({ rolloutPercent: 25 })).toBe(true);
    expect(featureFlagValueToBoolean({ enabled: true })).toBe(true);

    // Explicit false forms are disabled, including string/number encodings.
    expect(featureFlagValueToBoolean({ enabled: false })).toBe(false);
    expect(featureFlagValueToBoolean({ enabled: "false" } as never)).toBe(false);
    expect(featureFlagValueToBoolean({ enabled: 0 } as never)).toBe(false);
    expect(featureFlagValueToBoolean("false" as never)).toBe(false);
    expect(featureFlagValueToBoolean(0 as never)).toBe(false);

    // Explicit truthy encodings remain enabled.
    expect(featureFlagValueToBoolean({ enabled: "true" } as never)).toBe(true);
    expect(featureFlagValueToBoolean(1 as never)).toBe(true);
  });

  it("exposes the same path through isFeatureFlagEnabled", () => {
    const samples: unknown[] = [
      undefined,
      true,
      false,
      {},
      { enabled: false },
      "false",
      0,
    ];
    for (const sample of samples) {
      expect(isFeatureFlagEnabled(sample as never)).toBe(
        featureFlagValueToBoolean(sample as never)
      );
    }
  });

  it("normalizes legacy names while preserving raw provider keys", () => {
    expect(normalizeFeatureName("FEATURE_ALPHA")).toBe("featureAlpha");
    expect(normalizeFeatureName("featureAlpha")).toBe("featureAlpha");

    expect(
      normalizeFeatureRegistry({ FEATURE_ALPHA: true, billing_v2: false })
    ).toEqual({ featureAlpha: true, billingV2: false });
    expect(
      readRawFeatureRegistry({ FEATURE_ALPHA: true, "billing.v2": true })
    ).toEqual({ FEATURE_ALPHA: true, "billing.v2": true });
  });

  it("deep-clones registries so cached snapshots cannot be mutated", () => {
    const original = {
      alpha: true,
      beta: { nested: { value: 1 }, list: [1, 2] },
    } as never;
    const clone = cloneFeatureRegistry(original);
    (clone as any).beta.nested.value = 99;
    (clone as any).beta.list.push(3);
    expect((original as any).beta.nested.value).toBe(1);
    expect((original as any).beta.list).toEqual([1, 2]);
  });

  it("composes stacked rules with AND semantics without losing keys", () => {
    const x = { features: ["x"], match: "any" as const };
    const y = { features: ["y"], match: "any" as const };
    const composed = composeFeatureRules(x, y);

    expect(composed.features.slice().sort()).toEqual(["x", "y"]);
    expect(composed.match).toBe("all");
    // individual rules are preserved non-enumerably for evaluation
    expect(featureRuleList(composed)).toEqual([x, y]);
    expect(Object.keys(composed)).not.toContain("rules");
  });
});
