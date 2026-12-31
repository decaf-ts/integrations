import { redactFeatureFlagsDatabaseUrl } from "../helpers/feature-flags/postgres";

describe("feature-flags postgres test helper URL redaction", () => {
  it("redacts userinfo from database URLs before logging", () => {
    const redacted = redactFeatureFlagsDatabaseUrl(
      "postgresql://decaf:decaf-integration@localhost:55435/decaf_integration"
    );
    expect(redacted).toBe(
      "postgresql://localhost:55435/decaf_integration"
    );
    expect(redacted).not.toContain("decaf-integration");
  });

  it("falls back to pattern redaction for malformed URLs", () => {
    expect(
      redactFeatureFlagsDatabaseUrl("postgresql://user:secret@[bad-host/db")
    ).toBe("postgresql://[REDACTED]@[bad-host/db");
  });
});
