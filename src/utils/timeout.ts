import { InternalError } from "@decaf-ts/db-decorators";

export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export class TimeoutReason extends Error {
  override name = "TimeoutReason";
  readonly code: string;
  readonly timeoutMs: number;

  constructor(code: string, timeoutMs: number) {
    super(`${code} after ${timeoutMs}ms`);
    this.code = code;
    this.timeoutMs = timeoutMs;
  }
}

function invalidTimeout(name: string, detail: string): InternalError {
  return new InternalError(
    `${name} ${detail}`,
    "TimeoutConfigurationError",
    400
  );
}

function assertTimerDelay(timeoutMs: number, name: string): void {
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMER_DELAY_MS
  ) {
    throw invalidTimeout(
      name,
      `must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`
    );
  }
}

export function clampTimeout(
  requested: number | undefined,
  def: number,
  max: number,
  name = "timeoutMs"
): number {
  if (
    requested !== undefined &&
    (!Number.isFinite(requested) || requested <= 0)
  ) {
    throw invalidTimeout(name, "must be a positive finite number");
  }
  if (!Number.isFinite(def) || def <= 0) {
    throw invalidTimeout(`default ${name}`, "must be a positive finite number");
  }
  if (!Number.isFinite(max) || max <= 0) {
    throw invalidTimeout(`max ${name}`, "must be a positive finite number");
  }
  return Math.min(requested ?? def, max);
}

export interface Deadline {
  readonly signal: AbortSignal;
  dispose(): void;
}

export function deadline(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
  code: string
): Deadline {
  if (timeoutMs <= 0) {
    return {
      signal: upstream ?? new AbortController().signal,
      dispose() {
        return undefined;
      },
    };
  }

  assertTimerDelay(timeoutMs, "deadline timeoutMs");

  const timer = new AbortController();
  const id = setTimeout(() => {
    timer.abort(new TimeoutReason(code, timeoutMs));
  }, timeoutMs);
  return {
    signal:
      upstream !== undefined
        ? AbortSignal.any([upstream, timer.signal])
        : timer.signal,
    dispose() {
      clearTimeout(id);
    },
  };
}

export function timeoutOf(
  x: AbortSignal | { reason?: unknown },
  code?: string
): TimeoutReason | undefined {
  const reason: unknown = x.reason;
  if (!(reason instanceof TimeoutReason)) return undefined;
  return code === undefined || reason.code === code ? reason : undefined;
}
