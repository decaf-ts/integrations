import type { AxiosInstance, AxiosStatic } from "axios";

/**
 * @description The Axios static module surface used by integration HTTP clients.
 * @summary Alias for Axios's `AxiosStatic` type, imported type-only so services
 * can expose Axios-typed APIs without statically loading the `axios` runtime.
 * @typedef {AxiosStatic} AxiosLike
 * @memberOf module:integrations
 */
export type AxiosLike = AxiosStatic;

let cached: Promise<AxiosLike> | undefined;

/**
 * @description Lazily loads and memoizes the Axios module.
 * @summary Imports `axios` on first call and caches the resulting promise,
 * resolving to the module's default export when present (otherwise the module
 * namespace). A rejected import clears the cached promise so a later call
 * retries the load, allowing transient module-load failures to recover. This is
 * an internal shared helper used by the integration HTTP services' lazy-loading
 * path.
 * @returns {Promise<AxiosLike>} The loaded Axios static instance.
 * @throws {unknown} Propagates the underlying import error; the next call retries the import.
 * @function loadAxios
 * @memberOf module:integrations
 *
 * @example
 * ```typescript
 * import { loadAxios } from "./axios";
 *
 * const Axios = await loadAxios();
 * const client = Axios.create({ timeout: 5000 });
 * ```
 */
export function loadAxios(): Promise<AxiosLike> {
  if (!cached) {
    cached = import("axios")
      .then((mod) => {
        const candidate = (mod as unknown as { default?: AxiosLike }).default;
        return (candidate ?? (mod as unknown as AxiosLike)) as AxiosLike;
      })
      .catch((error) => {
        cached = undefined;
        throw error;
      });
  }
  return cached;
}

export type { AxiosInstance };
