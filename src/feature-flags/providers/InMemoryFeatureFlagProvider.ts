import type {
  EvaluationContext,
  FeatureFlagProvider,
  JsonValue,
  ResolutionDetails,
} from "../openfeature/types";
import { featureFlagValueToBoolean, parseRuntimeValue } from "../utils";
import { providerFromLookup, type ResolvedRaw } from "./support";

/**
 * @summary Mutable in-memory provider used by demos, tests, and small apps.
 * @description Values may be booleans, config objects, strings, numbers, or
 * JSON objects. `setFlag` / `deleteFlag` / `clear` are synchronous so a demo
 * page can drive the provider directly.
 */
export class InMemoryFeatureFlagProvider implements FeatureFlagProvider {
  readonly metadata = { name: "decaf-in-memory" };
  private readonly flags = new Map<string, unknown>();

  constructor(initial: Record<string, unknown> = {}) {
    this.setFlags(initial);
  }

  setFlag(key: string, value: unknown): this {
    this.flags.set(key, value);
    return this;
  }

  setFlags(values: Record<string, unknown>): this {
    for (const [key, value] of Object.entries(values)) {
      this.flags.set(key, value);
    }
    return this;
  }

  deleteFlag(key: string): boolean {
    return this.flags.delete(key);
  }

  clear(): void {
    this.flags.clear();
  }

  has(key: string): boolean {
    return this.flags.has(key);
  }

  keys(): string[] {
    return [...this.flags.keys()];
  }

  value(key: string): unknown {
    return this.flags.get(key);
  }

  private lookup(key: string): ResolvedRaw {
    if (!this.flags.has(key)) return { found: false };
    return { found: true, value: this.flags.get(key) };
  }

  private readonly delegate = providerFromLookup(
    this.metadata.name,
    (key): ResolvedRaw => this.lookup(key)
  );

  resolveBooleanEvaluation(
    key: string,
    defaultValue: boolean,
    _context: EvaluationContext = {}
  ): Promise<ResolutionDetails<boolean>> {
    if (!this.flags.has(key)) {
      return Promise.resolve({
        value: defaultValue,
        reason: "ERROR",
        errorCode: "FLAG_NOT_FOUND",
      });
    }
    return Promise.resolve({
      value: featureFlagValueToBoolean(
        parseRuntimeValue(this.flags.get(key)) as never
      ),
      reason: "STATIC",
    });
  }

  resolveStringEvaluation(
    key: string,
    defaultValue: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<string>> {
    return this.delegate.resolveStringEvaluation(key, defaultValue, context);
  }

  resolveNumberEvaluation(
    key: string,
    defaultValue: number,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<number>> {
    return this.delegate.resolveNumberEvaluation(key, defaultValue, context);
  }

  resolveObjectEvaluation<T extends JsonValue>(
    key: string,
    defaultValue: T,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<T>> {
    return this.delegate.resolveObjectEvaluation(key, defaultValue, context);
  }

  resolveEvaluation(
    key: string,
    context: EvaluationContext = {}
  ): Promise<ResolutionDetails<unknown>> {
    return this.delegate.resolveEvaluation(key, context);
  }
}
