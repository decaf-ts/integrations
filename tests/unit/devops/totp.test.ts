/**
 * @module integrations/tests/unit/devops/totp
 * @summary P4-04 unit coverage for the TOTP (RFC 6238) service and its base32
 * codec: published RFC test vectors for SHA-1/SHA-256/SHA-512, tolerant secret
 * decoding, verify windows, `otpauth://` build/parse, and secret generation.
 * @description Exercises the reusable `TotpService`/`base32` module directly —
 * no network, no external dependency. The RFC vectors are the authoritative
 * interoperability check for authenticator compatibility.
 */
import { describe, it, expect } from "@jest/globals";

import {
  TotpError,
  TotpService,
  base32Decode,
  base32Encode,
} from "../../../src/devops/totp";

/** RFC 6238 Appendix B shared secrets (ASCII; 20/32/64 bytes respectively). */
const RFC_SECRETS = {
  SHA1: Buffer.from("12345678901234567890", "ascii"),
  SHA256: Buffer.from("12345678901234567890123456789012", "ascii"),
  SHA512: Buffer.from(
    "1234567890123456789012345678901234567890123456789012345678901234",
    "ascii"
  ),
} as const;

interface RfcVector {
  /** Time in Unix epoch seconds (RFC 6238 uses `T`). */
  t: number;
  SHA1: string;
  SHA256: string;
  SHA512: string;
}

/** RFC 6238 Appendix B table (8-digit codes, 30s step). */
const RFC_VECTORS: RfcVector[] = [
  { t: 59, SHA1: "94287082", SHA256: "46119246", SHA512: "90693936" },
  { t: 1111111109, SHA1: "07081804", SHA256: "68084774", SHA512: "25091201" },
  { t: 1111111111, SHA1: "14050471", SHA256: "67062674", SHA512: "99943326" },
  { t: 1234567890, SHA1: "89005924", SHA256: "91819424", SHA512: "93441116" },
  { t: 2000000000, SHA1: "69279037", SHA256: "90698825", SHA512: "38618901" },
  { t: 20000000000, SHA1: "65353130", SHA256: "77737706", SHA512: "47863826" },
];

const algorithms = ["SHA1", "SHA256", "SHA512"] as const;

/** Runs the callback and returns the `TotpError.reason` it throws. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TotpError);
    return (error as TotpError).reason;
  }
  throw new Error("expected the call to throw a TotpError");
}

describe("TotpService RFC 6238 vectors", () => {
  it.each(algorithms)(
    "matches the RFC 6238 table for %s (8 digits, 30s step)",
    (algorithm) => {
      const service = new TotpService();
      const secret = base32Encode(RFC_SECRETS[algorithm]);
      for (const vector of RFC_VECTORS) {
        expect(
          service.generate(
            { secret, digits: 8, period: 30, algorithm },
            vector.t * 1000
          )
        ).toBe(vector[algorithm]);
      }
    }
  );

  it("the T=59 SHA-1 vector is 94287082 and verifies inside the window", () => {
    const service = new TotpService();
    const secret = base32Encode(RFC_SECRETS.SHA1);
    const token = service.generate(
      { secret, digits: 8, algorithm: "SHA1" },
      59_000
    );
    expect(token).toBe("94287082");
    expect(
      service.verify(
        token,
        { secret, digits: 8, algorithm: "SHA1" },
        { t: 59_000 }
      )
    ).toBe(true);
  });

  it("the HOTP primitive agrees with generate() at the same counter", () => {
    const service = new TotpService();
    const secret = base32Encode(RFC_SECRETS.SHA1);
    const fromTime = service.generate(
      { secret, digits: 8, algorithm: "SHA1" },
      59_000
    );
    const fromCounter = service.generateHotp(1, {
      secret,
      digits: 8,
      algorithm: "SHA1",
    });
    expect(fromCounter).toBe(fromTime);
  });
});

describe("TotpService verify window", () => {
  const secret = base32Encode(RFC_SECRETS.SHA1);
  const service = new TotpService();
  const tokenAt = (t: number) =>
    service.generate({ secret, digits: 6, algorithm: "SHA1" }, t * 1000);

  it("accepts the current step and one step either side by default", () => {
    const token = tokenAt(59);
    expect(service.verify(token, { secret }, { t: 59_000 })).toBe(true);
    expect(service.verify(token, { secret }, { t: 89_000 })).toBe(true);
    expect(service.verify(token, { secret }, { t: 29_000 })).toBe(true);
  });

  it("rejects steps outside the window", () => {
    const token = tokenAt(59);
    expect(service.verify(token, { secret }, { t: 119_000 })).toBe(false);
    expect(service.verify(token, { secret }, { t: -1_000 })).toBe(false);
  });

  it("window=0 disables tolerance", () => {
    const token = tokenAt(59);
    expect(service.verify(token, { secret }, { t: 59_000, window: 0 })).toBe(
      true
    );
    expect(service.verify(token, { secret }, { t: 89_000, window: 0 })).toBe(
      false
    );
  });

  it("window is clamped to at most ten steps", () => {
    const token = tokenAt(59);
    // 11 steps away is beyond the clamp (10), so it must not verify.
    expect(service.verify(token, { secret }, { t: 59_000 + 11 * 30_000, window: 99 })).toBe(
      false
    );
    expect(service.verify(token, { secret }, { t: 59_000 + 10 * 30_000, window: 99 })).toBe(
      true
    );
  });

  it("rejects a code minted from a different secret", () => {
    const other = service.generate(
      { secret: base32Encode(RFC_SECRETS.SHA256), digits: 6 },
      59_000
    );
    expect(service.verify(other, { secret }, { t: 59_000, window: 0 })).toBe(
      false
    );
  });

  it("reports seconds remaining in the current step", () => {
    expect(service.remaining({ secret, period: 30 }, 59_000)).toBe(1);
    expect(service.remaining({ secret, period: 30 }, 30_000)).toBe(30);
  });
});

describe("base32 codec", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = Buffer.from([0, 1, 2, 3, 4, 250, 251, 252, 253, 254, 255]);
    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
  });

  it("tolerates lowercase, whitespace, hyphen grouping, and padding", () => {
    const bytes = Buffer.from("The quick brown fox", "utf8");
    const encoded = base32Encode(bytes);
    const grouped = encoded
      .toLowerCase()
      .replace(/(.{4})/g, "$1 - ")
      .trim();
    expect(base32Decode(` ${grouped} ==== `).equals(bytes)).toBe(true);
  });

  it("rejects non-base32 characters", () => {
    expect(reasonOf(() => base32Decode("JBSWY3DP1"))).toBe("TOTP_SECRET_INVALID");
  });

  it("rejects empty secrets", () => {
    expect(reasonOf(() => base32Decode("   "))).toBe("TOTP_SECRET_INVALID");
  });

  it("generates random secrets of the requested byte length", () => {
    const service = new TotpService();
    const secret = service.generateSecret(20);
    expect(base32Decode(secret)).toHaveLength(20);

    const short = service.generateSecret(1);
    // generateBase32Secret clamps to a 10-byte minimum.
    expect(base32Decode(short)).toHaveLength(10);

    expect(service.generateSecret(20)).not.toBe(secret);
  });
});

describe("TotpService otpauth:// provisioning", () => {
  const service = new TotpService();

  it("builds and parses a full provisioning URI", () => {
    const url = service.otpauthUrl({
      secret: "JBSWY3DPEHPK3PXP",
      issuer: "Acme Co",
      account: "ada@example.com",
      digits: 8,
      period: 60,
      algorithm: "SHA512",
    });
    expect(url.startsWith("otpauth://totp/Acme%20Co:ada%40example.com?")).toBe(
      true
    );
    expect(url).toContain("algorithm=SHA512");
    expect(url).toContain("digits=8");
    expect(url).toContain("period=60");

    expect(service.parseUri(url)).toEqual({
      secret: "JBSWY3DPEHPK3PXP",
      issuer: "Acme Co",
      account: "ada@example.com",
      digits: 8,
      period: 60,
      algorithm: "SHA512",
    });
  });

  it("uses the label as the account when no issuer is given", () => {
    const url = service.otpauthUrl({
      secret: "JBSWY3DPEHPK3PXP",
      account: "ada@example.com",
    });
    const parsed = service.parseUri(url);
    expect(parsed.account).toBe("ada@example.com");
    expect(parsed.issuer).toBeUndefined();
    expect(parsed.digits).toBe(6);
    expect(parsed.period).toBe(30);
    expect(parsed.algorithm).toBe("SHA1");
  });

  it("round-trips a secret generated for the authenticator", () => {
    const secret = service.generateSecret();
    const url = service.otpauthUrl({ secret, issuer: "with-ai", account: "bob" });
    expect(service.parseUri(url).secret).toBe(secret);
  });

  it("rejects non-otpauth schemes and missing secrets", () => {
    expect(reasonOf(() => service.parseUri("https://example.com"))).toBe(
      "TOTP_URI_INVALID"
    );
    expect(
      reasonOf(() => service.parseUri("otpauth://totp/ada@example.com"))
    ).toBe("TOTP_URI_INVALID");
    expect(reasonOf(() => service.parseUri("not a url"))).toBe(
      "TOTP_URI_INVALID"
    );
  });
});

describe("TotpService validation and errors", () => {
  it("requires a secret to generate", () => {
    expect(reasonOf(() => new TotpService().generate())).toBe(
      "TOTP_SECRET_REQUIRED"
    );
  });

  it("requires a token to verify", () => {
    expect(reasonOf(() => new TotpService().verify("   ", { secret: "JBSWY3DPEHPK3PXP" }))).toBe(
      "TOTP_TOKEN_INVALID"
    );
  });

  it("rejects unsupported digit counts, periods, and algorithms", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    expect(
      reasonOf(() => new TotpService().generate({ secret, digits: 7 }))
    ).toBe("TOTP_DIGITS_INVALID");
    expect(
      reasonOf(() => new TotpService().generate({ secret, period: 0 }))
    ).toBe("TOTP_PERIOD_INVALID");
    expect(
      reasonOf(() =>
        new TotpService().generate({
          secret,
          algorithm: "MD5" as never,
        })
      )
    ).toBe("TOTP_ALGORITHM_UNSUPPORTED");
  });

  it("exposes a stable SHA-256 fingerprint for diagnostics", () => {
    const service = new TotpService();
    const secret = "JBSWY3DPEHPK3PXP";
    const fingerprint = service.fingerprint(secret);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(service.fingerprint(secret)).toBe(fingerprint);
    expect(service.fingerprint("GEZDGNBVGY3TQOJQ")).not.toBe(fingerprint);
  });
});
