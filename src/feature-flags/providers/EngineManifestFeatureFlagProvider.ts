import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import type { FeatureFlagRegistry } from "../types";
import {
  booleanDetails,
  missingDetails,
  numberDetails,
  objectDetails,
  rawDetails,
  stringDetails,
  type ResolvedRaw,
} from "./support";

export type EngineManifestInput =
  | string[]
  | Record<string, unknown>
  | { features?: string[]; flags?: Record<string, unknown> };

/**
 * @summary Fail-closed provider over an engine capability manifest.
 * @description Only keys the manifest declares are resolvable; an undeclared
 * key resolves `FLAG_NOT_FOUND` and therefore the caller default / `false`.
 */
export class EngineManifestFeatureFlagProvider implements FeatureFlagProvider {
  readonly metadata = { name: "decaf-engine-manifest" };
  private readonly registry: FeatureFlagRegistry = {};

  constructor(manifest: EngineManifestInput = []) {
    if (Array.isArray(manifest)) {
      for (const key of manifest) this.registry[key] = true;
      return;
    }
    const record = manifest as {
      features?: string[];
      flags?: Record<string, unknown>;
    };
    if (Array.isArray(record.features)) {
      for (const key of record.features) this.registry[key] = true;
    }
    const flags =
      record.flags ??
      (Object.values(record).some((entry) => typeof entry !== "object")
        ? (manifest as Record<string, unknown>)
        : {});
    for (const [key, value] of Object.entries(flags ?? {})) {
      if (key === "features" || key === "flags") continue;
      if (typeof value === "boolean") this.registry[key] = value;
      else if (value && typeof value === "object") {
        this.registry[key] = value as never;
      } else if (value !== undefined && value !== null) {
        this.registry[key] = true;
      }
    }
  }

  private lookup(key: string): ResolvedRaw {
    if (!Object.prototype.hasOwnProperty.call(this.registry, key)) {
      return { found: false };
    }
    return { found: true, value: this.registry[key] };
  }

  async resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean
  ): Promise<ResolutionDetails<boolean>> {
    const found = this.lookup(key);
    return found.found
      ? booleanDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  async resolveStringEvaluation(
    key: string,
    defaultValue: string
  ): Promise<ResolutionDetails<string>> {
    const found = this.lookup(key);
    return found.found
      ? stringDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  async resolveNumberEvaluation(
    key: string,
    defaultValue: number
  ): Promise<ResolutionDetails<number>> {
    const found = this.lookup(key);
    return found.found
      ? numberDetails(found.value, defaultValue)
      : missingDetails(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T
  ): Promise<ResolutionDetails<T>> {
    const found = this.lookup(key);
    return found.found
      ? objectDetails(found.value, defaultValue)
      : missingDetails<T>(defaultValue, "ERROR", "FLAG_NOT_FOUND");
  }

  async resolveEvaluation(
    key: string,
    _context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    const found = this.lookup(key);
    return found.found
      ? rawDetails(found.value)
      : {
          value: undefined,
          reason: "ERROR",
          errorCode: "FLAG_NOT_FOUND",
        };
  }
}
