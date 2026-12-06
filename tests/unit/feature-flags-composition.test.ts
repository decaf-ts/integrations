import { jest } from "@jest/globals";
import {
  AccessGateProvider,
  AccountGateProvider,
  AuthGateProvider,
  EnvironmentFeatureFlagProvider,
  PrerequisiteGateProvider,
  RolloutGateProvider,
} from "../../src/feature-flags";

function base(registry: Record<string, unknown> = { alpha: true }) {
  return new EnvironmentFeatureFlagProvider({ registry });
}

describe("AccessGateProvider", () => {
  it("requires an enabled base value and a granted access row", async () => {
    const access = {
      isGranted: jest.fn(async () => true),
    };
    const provider = new AccessGateProvider(base(), access as any);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false, { user: { id: "u1" } })
    ).resolves.toMatchObject({ value: true });
    expect(access.isGranted).toHaveBeenCalledWith(
      "alpha",
      expect.objectContaining({ subjectType: "user", subjectKey: "u1" })
    );

    access.isGranted.mockResolvedValue(false);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false, { user: { id: "u1" } })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });

  it("fails closed when the context has no subject", async () => {
    const access = { isGranted: jest.fn(async () => true) };
    const provider = new AccessGateProvider(base(), access as any);
    await expect(provider.resolveBooleanEvaluation("alpha", false, {})).resolves
      .toMatchObject({ value: false, reason: "DISABLED" });
    expect(access.isGranted).not.toHaveBeenCalled();
  });

  it("does not gate a disabled base flag", async () => {
    const access = { isGranted: jest.fn(async () => true) };
    const provider = new AccessGateProvider(base({ alpha: false }), access as any);
    await expect(
      provider.resolveBooleanEvaluation("alpha", false, { user: { id: "u1" } })
    ).resolves.toMatchObject({ value: false });
    expect(access.isGranted).not.toHaveBeenCalled();
  });
});

describe("AuthGateProvider", () => {
  it("matches roles and claims from the evaluation context", async () => {
    const provider = new AuthGateProvider(base(), {
      rules: { alpha: { roles: ["admin"], claims: { tier: "pro" } } },
    });
    await expect(
      provider.resolveBooleanEvaluation("alpha", false, {
        user: { id: "u1", roles: ["admin"], tier: "pro" } as any,
      })
    ).resolves.toMatchObject({ value: true });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false, {
        user: { id: "u1", roles: ["viewer"], tier: "pro" } as any,
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false, {
        user: { id: "u1", roles: ["admin"], tier: "free" } as any,
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });
});

describe("AccountGateProvider", () => {
  it("matches the account plan and config", async () => {
    const provider = new AccountGateProvider(base(), {
      rules: { alpha: { plans: ["pro"], config: { seats: 5 } } },
    });
    await expect(
      provider.resolveBooleanEvaluation("alpha", false, {
        account: { id: "a1", plan: "pro", config: { seats: 5 } },
      })
    ).resolves.toMatchObject({ value: true });

    await expect(
      provider.resolveBooleanEvaluation("alpha", false, {
        account: { id: "a1", plan: "free", config: { seats: 5 } },
      })
    ).resolves.toMatchObject({ value: false, reason: "DISABLED" });
  });
});

describe("PrerequisiteGateProvider", () => {
  it("requires every transitive prerequisite and is cycle-safe", async () => {
    const provider = new PrerequisiteGateProvider(base({ alpha: true, beta: true, gamma: true }), {
      prerequisites: {
        alpha: ["beta"],
        beta: ["gamma"],
      },
    });
    await expect(provider.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: true,
    });

    const missing = new PrerequisiteGateProvider(base({ alpha: true, beta: false }), {
      prerequisites: { alpha: ["beta"] },
    });
    await expect(missing.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: false,
      reason: "DISABLED",
    });

    const cyclic = new PrerequisiteGateProvider(base({ alpha: true, beta: true }), {
      prerequisites: { alpha: ["beta"], beta: ["alpha"] },
    });
    await expect(cyclic.resolveBooleanEvaluation("alpha", false)).resolves.toMatchObject({
      value: false,
    });
  });
});

describe("RolloutGateProvider", () => {
  it("is deterministic per targetingKey and respects 0/100/missing", async () => {
    const half = new RolloutGateProvider(base(), {
      rollouts: { alpha: { percentage: 50, salt: "test" } },
    });
    const first = await half.resolveBooleanEvaluation("alpha", false, {
      targetingKey: "user-1",
    });
    const second = await half.resolveBooleanEvaluation("alpha", false, {
      targetingKey: "user-1",
    });
    expect(second.value).toBe(first.value);

    const other = new RolloutGateProvider(base(), {
      rollouts: { alpha: { percentage: 50, salt: "test" } },
    });
    const fromOther = await other.resolveBooleanEvaluation("alpha", false, {
      targetingKey: "user-1",
    });
    expect(fromOther.value).toBe(first.value);

    const none = new RolloutGateProvider(base(), {
      rollouts: { alpha: { percentage: 0 } },
    });
    await expect(
      none.resolveBooleanEvaluation("alpha", false, { targetingKey: "user-1" })
    ).resolves.toMatchObject({ value: false });

    const all = new RolloutGateProvider(base(), {
      rollouts: { alpha: { percentage: 100 } },
    });
    await expect(
      all.resolveBooleanEvaluation("alpha", false, { targetingKey: "user-1" })
    ).resolves.toMatchObject({ value: true });

    await expect(
      half.resolveBooleanEvaluation("alpha", false, {})
    ).resolves.toMatchObject({ value: false });
  });
});
