import { LspError } from "./errors";

export function ignore(): void {
  return undefined;
}

export function abortError(signal: AbortSignal): LspError {
  const reason = signal.reason;
  if (reason instanceof LspError) return reason;
  return new LspError(
    "LSP_REQUEST_CANCELLED",
    reason instanceof Error ? reason.message : "LSP request cancelled",
    reason === undefined ? {} : { cause: reason }
  );
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

export function abortable<T>(
  work: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  message: string
): Promise<T> {
  if (timeoutMs === undefined || timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new LspError("LSP_TIMEOUT", message));
    }, timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export function delay(timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
}
