import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical";
import { controlError, controlErrorInfo, toControlError } from "./errors";
import type {
  ControlIdempotencyRecord,
  ControlIdempotencyRequest,
  ControlIdempotencyStore,
} from "./types";

const IDEMPOTENCY_KEY_PATTERN = /^\S{1,256}$/;

/**
 * @description Type guard for a valid idempotency key.
 * @summary Keys must be non-empty strings of at most 256 non-whitespace
 * characters.
 *
 * @param {unknown} key Value to test.
 * @returns {boolean} `true` when the value is a valid idempotency key.
 * @function isValidIdempotencyKey
 * @memberOf module:integrations.control
 */
export function isValidIdempotencyKey(key: unknown): key is string {
  return typeof key === "string" && IDEMPOTENCY_KEY_PATTERN.test(key);
}

/**
 * @description Asserts that a value is a valid idempotency key.
 * @param {unknown} key Value to validate.
 * @returns {void}
 * @throws {ControlError} With code `VALIDATION` when the key is invalid.
 * @function assertValidIdempotencyKey
 * @memberOf module:integrations.control
 */
export function assertValidIdempotencyKey(key: unknown): asserts key is string {
  if (!isValidIdempotencyKey(key)) {
    throw controlError(
      "VALIDATION",
      "idempotency key must be 1-256 non-whitespace characters"
    );
  }
}

/**
 * @description Computes a request fingerprint for idempotency conflict checks.
 * @summary Hashes the canonical JSON of the request with SHA-256.
 *
 * @param {ControlIdempotencyRequest | Record<string, unknown>} input Request identity to hash.
 * @returns {string} Hex SHA-256 fingerprint.
 * @function fingerprintIdempotencyRequest
 * @memberOf module:integrations.control
 */
export function fingerprintIdempotencyRequest(
  input: ControlIdempotencyRequest | Record<string, unknown>
): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

/**
 * @description Computes a deterministic idempotency key for a request.
 * @summary Requires treating surface and operation, then hashes session, surface,
 * operation, target, and args after canonicalization to form an `idem_` key.
 *
 * @param {ControlIdempotencyRequest} input Request identity.
 * @returns {string} Key in the `idem_<32 hex>` format.
 * @throws {ControlError} With code `VALIDATION` when the request, surface, or
 * operation is missing.
 * @function computeIdempotencyKey
 * @memberOf module:integrations.control
 */
export function computeIdempotencyKey(input: ControlIdempotencyRequest): string {
  if (!input || typeof input !== "object") {
    throw controlError("VALIDATION", "idempotency request is required");
  }
  const { session, surface, op, target, args } = input;
  if (typeof surface !== "string" || surface.trim().length === 0) {
    throw controlError("VALIDATION", "idempotency request requires a surface");
  }
  if (typeof op !== "string" || op.trim().length === 0) {
    throw controlError("VALIDATION", "idempotency request requires an op");
  }
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        session: session ?? null,
        surface,
        op,
        target: target ?? null,
        args: args ?? null,
      })
    )
    .digest("hex");
  return `idem_${digest.slice(0, 32)}`;
}

/**
 * @description Alias of {@link computeIdempotencyKey}.
 * @summary Convenience export for computing request idempotency keys.
 *
 * @constant
 * @type {function(ControlIdempotencyRequest): string}
 * @memberOf module:integrations.control
 */
export const createIdempotencyKey = computeIdempotencyKey;

/**
 * @description In-memory idempotency store backed by a `Map`.
 * @summary Synchronous implementation of {@link ControlIdempotencyStore} suitable
 * for tests and single-process runtimes.
 *
 * @class MemoryIdempotencyStore
 * @memberOf module:integrations.control
 */
export class MemoryIdempotencyStore implements ControlIdempotencyStore {
  private readonly records = new Map<string, ControlIdempotencyRecord>();

  /**
   * @description Number of stored idempotency records.
   * @returns {number} Record count.
   */
  get size(): number {
    return this.records.size;
  }

  /**
   * @description Retrieves a stored idempotency record.
   * @template T Stored result type.
   * @param {string} key Idempotency key.
   * @returns {ControlIdempotencyRecord<T> | undefined} Stored record or undefined.
   */
  get<T = unknown>(
    key: string
  ): ControlIdempotencyRecord<T> | undefined {
    return this.records.get(key) as ControlIdempotencyRecord<T> | undefined;
  }

  /**
   * @description Stores an idempotency record.
   * @template T Stored result type.
   * @param {string} key Idempotency key.
   * @param {ControlIdempotencyRecord<T>} record Record to store.
   * @returns {void}
   */
  set<T = unknown>(key: string, record: ControlIdempotencyRecord<T>): void {
    this.records.set(key, record as ControlIdempotencyRecord);
  }

  /**
   * @description Reserves an idempotency key when no live record occupies it.
   * @summary Stores the supplied record when the key is absent or only holds a
   * failed record, and returns `false` when a pending or completed record
   * already exists.
   *
   * @template T Stored result type.
   * @param {string} key Idempotency key to reserve.
   * @param {ControlIdempotencyRecord<T>} record Pending record to store.
   * @returns {boolean} `true` when the record was stored, `false` when an
   * existing non-failed record blocked the reservation.
   */
  reserve<T = unknown>(
    key: string,
    record: ControlIdempotencyRecord<T>
  ): boolean {
    const existing = this.records.get(key);
    if (existing && existing.status !== "failed") return false;
    this.records.set(key, record as ControlIdempotencyRecord);
    return true;
  }

  /**
   * @description Deletes a stored idempotency record.
   * @param {string} key Idempotency key.
   * @returns {void}
   */
  delete(key: string): void {
    this.records.delete(key);
  }

  /**
   * @description Removes all stored records.
   * @returns {void}
   */
  clear(): void {
    this.records.clear();
  }
}

/**
 * @description Options for {@link executeIdempotent}.
 * @template T Result type produced by the execution callback.
 * @summary Idempotency key, store, execution callback, optional fingerprint and
 * request identity, and clock source.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ExecuteIdempotentOptions<T> {
  key: string;
  store: ControlIdempotencyStore;
  execute: () => T | Promise<T>;
  fingerprint?: string;
  request?: ControlIdempotencyRequest;
  now?: () => number;
}

/**
 * @description Result of an idempotent execution.
 * @template T Result type produced by the execution callback.
 * @summary Contains the result, replay flag, and stored idempotency record.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface IdempotentExecutionResult<T> {
  result: T;
  replayed: boolean;
  record: ControlIdempotencyRecord<T>;
}

/**
 * @description Executes an operation at most once per idempotency key.
 * @summary Returns the stored result for completed keys, rejects concurrent
 * pending keys and fingerprint conflicts, records pending/completed/failed
 * states, and preserves the original error while wrapping it as a control error.
 * Uses the store's optional `reserve` operation when available to claim the
 * pending record atomically and falls back to `set` otherwise.
 *
 * @template T Result type produced by the execution callback.
 * @param {ExecuteIdempotentOptions<T>} options Execution options.
 * @returns {Promise<IdempotentExecutionResult<T>>} Result, replay flag, and record.
 * @throws {ControlError} With code `VALIDATION` for invalid options or
 * `CONFLICT` for mismatched fingerprints or in-progress requests.
 * @function executeIdempotent
 * @memberOf module:integrations.control
 */
export async function executeIdempotent<T>(
  options: ExecuteIdempotentOptions<T>
): Promise<IdempotentExecutionResult<T>> {
  assertValidIdempotencyKey(options.key);
  if (!options.store || typeof options.store.get !== "function" || typeof options.store.set !== "function") {
    throw controlError("VALIDATION", "idempotency store is required");
  }
  if (typeof options.execute !== "function") {
    throw controlError("VALIDATION", "idempotent execute function is required");
  }
  const now = options.now ?? Date.now;
  const fingerprint =
    options.fingerprint ??
    (options.request ? fingerprintIdempotencyRequest(options.request) : "");

  const existing = await options.store.get<T>(options.key);
  if (existing) {
    if (existing.status === "pending") {
      throw controlError("CONFLICT", "idempotent request is already in progress", {
        key: options.key,
      });
    }
    if (!existing.fingerprint) {
      throw controlError(
        "CONFLICT",
        "stored idempotency record is missing a request fingerprint",
        { key: options.key }
      );
    }
    if (!fingerprint) {
      throw controlError(
        "VALIDATION",
        "idempotent execution requires request or fingerprint",
        { key: options.key }
      );
    }
    if (existing.fingerprint !== fingerprint) {
      throw controlError(
        "CONFLICT",
        "idempotency key was already used for a different request",
        { key: options.key }
      );
    }
    if (existing.status === "completed") {
      return {
        result: existing.result as T,
        replayed: true,
        record: existing,
      };
    }
  }
  if (!fingerprint) {
    throw controlError(
      "VALIDATION",
      "idempotent execution requires request or fingerprint",
      { key: options.key }
    );
  }

  const pending: ControlIdempotencyRecord<T> = {
    key: options.key,
    fingerprint,
    status: "pending",
    createdAt: now(),
  };
  if (typeof options.store.reserve === "function") {
    const reserved = await options.store.reserve(options.key, pending);
    if (!reserved) {
      const current = await options.store.get<T>(options.key);
      if (current?.status === "pending") {
        throw controlError(
          "CONFLICT",
          "idempotent request is already in progress",
          { key: options.key }
        );
      }
      if (current && current.fingerprint !== fingerprint) {
        throw controlError(
          "CONFLICT",
          "idempotency key was already used for a different request",
          { key: options.key }
        );
      }
      if (current?.status === "completed") {
        return {
          result: current.result as T,
          replayed: true,
          record: current,
        };
      }
      throw controlError(
        "CONFLICT",
        "idempotency key could not be reserved",
        { key: options.key }
      );
    }
  } else {
    await options.store.set(options.key, pending);
  }

  try {
    const result = await options.execute();
    const completed: ControlIdempotencyRecord<T> = {
      ...pending,
      status: "completed",
      completedAt: now(),
      result,
    };
    await options.store.set(options.key, completed);
    return { result, replayed: false, record: completed };
  } catch (error) {
    const info = controlErrorInfo(error);
    const failed: ControlIdempotencyRecord<T> = {
      ...pending,
      status: "failed",
      completedAt: now(),
      error: info,
    };
    await options.store.set(options.key, failed);
    throw toControlError(error);
  }
}
