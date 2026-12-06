/**
 * @module integrations/devops/totp/service
 * @summary Time-based one-time password (RFC 6238) service.
 * @description Generates and verifies HOTP/TOTP codes over a base32 shared
 * secret using Node's HMAC implementation, with configurable `digits`,
 * `period`, and hash `algorithm`, plus `otpauth://` URI parsing/building for
 * authenticator apps. The service is stateless: each call may override the
 * secret and time base, so one instance can evaluate several credentials.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { base32Decode, base32Encode, generateBase32Secret } from "./base32";
import { totpError } from "./errors";

/** Hash algorithms accepted by RFC 6238 (HMAC-* families). */
export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

/** Configuration for a single TOTP evaluation. */
export interface TotpConfig {
  /** Base32 shared secret (required unless supplied per call). */
  secret?: string;
  /** Number of digits in the generated code (6 or 8; default 6). */
  digits?: number;
  /** Time step in seconds (default 30). */
  period?: number;
  /** HMAC hash algorithm (default SHA1). */
  algorithm?: TotpAlgorithm;
  /** Unix epoch (seconds) the counter is measured from (default 0). */
  t0?: number;
  /** Clock used to resolve "now" in milliseconds (default `Date.now`). */
  now?: () => number;
}

/** Options accepted by {@link TotpService.verify}. */
export interface TotpVerifyOptions {
  /** Number of time steps tolerated on either side of the current counter (default 1). */
  window?: number;
  /** Explicit time in milliseconds; defaults to the service clock. */
  t?: number;
}

/** Parameters used to build an `otpauth://` provisioning URI. */
export interface TotpOtpauthOptions {
  /** Base32 shared secret. */
  secret: string;
  /** Issuer label (e.g. the application name). */
  issuer?: string;
  /** Account name shown by the authenticator (e.g. an email address). */
  account?: string;
  digits?: number;
  period?: number;
  algorithm?: TotpAlgorithm;
}

/** Parsed `otpauth://totp/...` URI. */
export interface ParsedTotpUri {
  secret: string;
  issuer?: string;
  account?: string;
  digits: number;
  period: number;
  algorithm: TotpAlgorithm;
}

/** Validates and normalizes the digit count (6 or 8). */
function digitsOf(value: number | undefined): number {
  const digits = value === undefined ? 6 : Math.floor(value);
  if (digits !== 6 && digits !== 8) {
    throw totpError(
      `TOTP digits must be 6 or 8 (received ${String(value)})`,
      "TOTP_DIGITS_INVALID",
      { digits: value }
    );
  }
  return digits;
}

/** Validates and normalizes the time period in seconds. */
function periodOf(value: number | undefined): number {
  const period = value === undefined ? 30 : Math.floor(value);
  if (!Number.isFinite(period) || period <= 0) {
    throw totpError(
      `TOTP period must be a positive number of seconds (received ${String(value)})`,
      "TOTP_PERIOD_INVALID",
      { period: value }
    );
  }
  return period;
}

/** Normalizes the hash algorithm to a supported value. */
function algorithmOf(value: TotpAlgorithm | undefined): TotpAlgorithm {
  const algorithm = (value ?? "SHA1").toUpperCase() as TotpAlgorithm;
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") {
    throw totpError(
      `TOTP algorithm '${String(value)}' is not supported`,
      "TOTP_ALGORITHM_UNSUPPORTED",
      { algorithm: value }
    );
  }
  return algorithm;
}

/** Resolves the secret to raw bytes, requiring it to be present. */
function secretBytesOf(secret: string | undefined): Buffer {
  if (!secret || !String(secret).trim()) {
    throw totpError("TOTP secret is required", "TOTP_SECRET_REQUIRED");
  }
  return base32Decode(secret);
}

/** Computes an HOTP value for an explicit counter. */
export function hotp(
  secretBytes: Buffer,
  counter: number | bigint,
  digits: number,
  algorithm: TotpAlgorithm
): string {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter) & 0xffffffffffffffffn);
  const digest = createHmac(algorithm.toLowerCase(), secretBytes)
    .update(counterBuffer)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

/** Constant-time string comparison for codes of equal length. */
function safeEqual(expected: string, candidate: string): boolean {
  if (expected.length !== candidate.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(candidate));
}

/**
 * Stateless TOTP/HOTP service.
 *
 * @example
 * ```ts
 * const totp = new TotpService({ secret: "JBSWY3DPEHPK3PXP" });
 * const token = totp.generate();
 * totp.verify(token); // true within the current window
 * ```
 */
export class TotpService {
  private readonly config: TotpConfig;

  constructor(config: TotpConfig = {}) {
    this.config = config;
  }

  /** Returns the current time in milliseconds from the configured clock. */
  private now(): number {
    return (this.config.now ?? Date.now)();
  }

  /** Resolves the runtime options for a call, applying service defaults. */
  private resolved(overrides: TotpConfig = {}): Required<
    Pick<TotpConfig, "secret" | "digits" | "period" | "algorithm" | "t0">
  > {
    return {
      secret: overrides.secret ?? this.config.secret ?? "",
      digits: digitsOf(overrides.digits ?? this.config.digits),
      period: periodOf(overrides.period ?? this.config.period),
      algorithm: algorithmOf(overrides.algorithm ?? this.config.algorithm),
      t0: Math.floor(overrides.t0 ?? this.config.t0 ?? 0),
    };
  }

  /** Generates a 160-bit random base32 secret suitable for TOTP. */
  generateSecret(bytes = 20): string {
    return generateBase32Secret(bytes);
  }

  /** Generates the current TOTP code. */
  generate(overrides: TotpConfig = {}, t?: number): string {
    const options = this.resolved(overrides);
    const bytes = secretBytesOf(options.secret);
    const counter = Math.floor(
      ((t ?? this.now()) / 1000 - options.t0) / options.period
    );
    return hotp(bytes, counter, options.digits, options.algorithm);
  }

  /** Generates a code for an explicit counter (HOTP). */
  generateHotp(counter: number | bigint, overrides: TotpConfig = {}): string {
    const options = this.resolved(overrides);
    return hotp(
      secretBytesOf(options.secret),
      counter,
      options.digits,
      options.algorithm
    );
  }

  /** Verifies a token against the current time step and a ±`window` tolerance. */
  verify(
    token: string,
    overrides: TotpConfig = {},
    verifyOptions: TotpVerifyOptions = {}
  ): boolean {
    const candidate = String(token ?? "").replace(/\s/g, "");
    if (!candidate) {
      throw totpError("TOTP token is required", "TOTP_TOKEN_INVALID");
    }
    const options = this.resolved(overrides);
    const bytes = secretBytesOf(options.secret);
    const counter = Math.floor(
      ((verifyOptions.t ?? this.now()) / 1000 - options.t0) / options.period
    );
    const window = Math.max(
      0,
      Math.min(10, Math.floor(verifyOptions.window ?? 1))
    );
    for (let offset = -window; offset <= window; offset += 1) {
      const expected = hotp(
        bytes,
        counter + offset,
        options.digits,
        options.algorithm
      );
      if (safeEqual(expected, candidate)) return true;
    }
    return false;
  }

  /** Seconds remaining until the current time step rolls over. */
  remaining(
    overrides: TotpConfig = {},
    t?: number
  ): number {
    const options = this.resolved(overrides);
    const elapsed = ((t ?? this.now()) / 1000 - options.t0) % options.period;
    return options.period - (elapsed < 0 ? elapsed + options.period : elapsed);
  }

  /** Builds an `otpauth://totp/` provisioning URI. */
  otpauthUrl(params: TotpOtpauthOptions): string {
    const digits = digitsOf(params.digits);
    const period = periodOf(params.period);
    const algorithm = algorithmOf(params.algorithm);
    const label = [params.issuer, params.account]
      .filter((part) => !!part)
      .map((part) => encodeURIComponent(String(part)))
      .join(":");
    const query = new URLSearchParams({
      secret: String(params.secret ?? "").replace(/=+$/g, "").toUpperCase(),
      digits: String(digits),
      period: String(period),
      algorithm,
    });
    if (params.issuer) query.set("issuer", params.issuer);
    return `otpauth://totp/${label || "account"}?${query.toString()}`;
  }

  /** Parses an `otpauth://totp/` URI into its secret and parameters. */
  parseUri(uri: string): ParsedTotpUri {
    let parsed: URL;
    try {
      parsed = new URL(String(uri ?? ""));
    } catch {
      throw totpError("TOTP URI is not a valid URL", "TOTP_URI_INVALID");
    }
    if (parsed.protocol !== "otpauth:" || parsed.host !== "totp") {
      throw totpError(
        "TOTP URI must use the otpauth://totp scheme",
        "TOTP_URI_INVALID",
        { uri }
      );
    }
    const secret = parsed.searchParams.get("secret");
    if (!secret) {
      throw totpError("TOTP URI is missing its secret", "TOTP_URI_INVALID");
    }
    const label = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    const [issuerFromLabel, account] = label.includes(":")
      ? (label.split(":") as [string, string])
      : [undefined, label || undefined];
    const issuer = parsed.searchParams.get("issuer") ?? issuerFromLabel;
    const digitsRaw = parsed.searchParams.get("digits");
    const periodRaw = parsed.searchParams.get("period");
    const algorithmRaw = parsed.searchParams.get("algorithm");
    return {
      secret: secret.replace(/=+$/g, "").toUpperCase(),
      issuer: issuer ?? undefined,
      account: account || undefined,
      digits: digitsOf(digitsRaw ? Number(digitsRaw) : undefined),
      period: periodOf(periodRaw ? Number(periodRaw) : undefined),
      algorithm: algorithmOf(
        algorithmRaw ? (algorithmRaw.toUpperCase() as TotpAlgorithm) : undefined
      ),
    };
  }

  /** Computes a SHA-256 hex fingerprint for a base32 secret (diagnostics only; not a secret store). */
  fingerprint(secret: string): string {
    return createHash("sha256")
      .update(secretBytesOf(secret))
      .digest("hex");
  }
}

/** Re-exported base32 helpers so consumers can round-trip raw secrets. */
export { base32Decode, base32Encode };
