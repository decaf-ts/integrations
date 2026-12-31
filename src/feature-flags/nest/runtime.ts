/**
 * @module integrations/feature-flags/nest/runtime
 * @summary NestJS route-gate installation, lazy peer loading, and status helpers.
 */
import { UnsupportedError } from "@decaf-ts/core";
import type { RouteGateEvaluator } from "@decaf-ts/for-http/server";
import { FeatureFlagRuntime } from "../engine/FeatureFlagRuntime";
import type { ProviderStatus } from "../openfeature/types";
import { sanitizeFeatureFlagError } from "../utils";
import {
  createFeatureFlagRouteGateEvaluator,
  type FeatureFlagRouteGateClient,
  type FeatureFlagRouteGateClientSource,
} from "./evaluator";

export type { FeatureFlagRouteGateClient, FeatureFlagRouteGateClientSource };

const FOR_NEST_SPECIFIER = "@decaf-ts/for-nest";

/** Structural route-gate module surface exposed by `@decaf-ts/for-nest`. */
export interface FeatureFlagNestRouteGatesModule {
  /** Reads the active route-gate evaluator, when supported. */
  getRouteGateEvaluator?: () => RouteGateEvaluator | undefined;
  /** Installs or clears the active route-gate evaluator. */
  setRouteGateEvaluator: (evaluator: RouteGateEvaluator | undefined) => void;
}

/** Origin of the active NestJS route-gate evaluator. */
export type FeatureFlagRouteGateSource =
  | "default"
  | "explicit"
  | "external"
  | "none";

/** Kind of evaluator currently installed for NestJS route gates. */
export type FeatureFlagRouteGateEvaluatorKind =
  | "feature-flag-runtime"
  | "custom"
  | "external"
  | "none";

/** Snapshot of the active feature-flag provider's status. */
export interface FeatureFlagProviderStatusSnapshot {
  /** Provider status code. */
  status: ProviderStatus;
  /** Provider evaluation domain. */
  domain?: string;
  /** Provider name. */
  provider?: string;
  /** Sanitized error message when status collection fails. */
  error?: string;
}

/** NestJS route-gate installation status. */
export interface FeatureFlagNestRouteGateStatus {
  /** Framework identifier. */
  framework: "nest";
  /** Whether an evaluator is installed. */
  installed: boolean;
  /** Origin of the installed evaluator. */
  source: FeatureFlagRouteGateSource;
  /** Kind of the installed evaluator. */
  evaluator: FeatureFlagRouteGateEvaluatorKind;
}

/** Aggregate NestJS feature-flag readiness and installation status. */
export interface FeatureFlagNestStatus {
  /** Whether the provider is ready and a route gate is installed. */
  ready: boolean;
  /** Provider status snapshot. */
  provider: FeatureFlagProviderStatusSnapshot;
  /** Route-gate status snapshot. */
  routeGate: FeatureFlagNestRouteGateStatus;
  /** Epoch timestamp (ms) when the status was produced. */
  checkedAt: number;
}

/** Options for installing the NestJS route-gate evaluator. */
export interface FeatureFlagRouteGateInstallOptions {
  /** Client or client getter used by the evaluator. */
  client?: FeatureFlagRouteGateClientSource;
  /** Replace an evaluator that was installed explicitly. */
  force?: boolean;
  /** Pre-resolved `for-nest` route-gate module to install into. */
  routeGates?: FeatureFlagNestRouteGatesModule;
}

interface InstalledRouteGate {
  evaluator: RouteGateEvaluator;
  source: "default" | "explicit";
}

const installedByModule = new WeakMap<
  FeatureFlagNestRouteGatesModule,
  InstalledRouteGate
>();
let activeModule: FeatureFlagNestRouteGatesModule | undefined;
let forNestModulePromise: Promise<FeatureFlagNestRouteGatesModule> | undefined;
let installSequence = 0;
let lastAppliedSequence = 0;

function assertRouteGatesModule(
  loaded: unknown
): FeatureFlagNestRouteGatesModule {
  const resolved = loaded as Partial<FeatureFlagNestRouteGatesModule>;
  if (!resolved || typeof resolved.setRouteGateEvaluator !== "function") {
    throw new UnsupportedError(
      `Nest route-gate integration is not available: "${FOR_NEST_SPECIFIER}" does not expose setRouteGateEvaluator.`
    );
  }
  return resolved as FeatureFlagNestRouteGatesModule;
}

function loadForNestRouteGates(): Promise<FeatureFlagNestRouteGatesModule> {
  if (!forNestModulePromise) {
    forNestModulePromise = import(/* @vite-ignore */ FOR_NEST_SPECIFIER)
      .then((module) => assertRouteGatesModule(module))
      .catch((error: unknown) => {
        forNestModulePromise = undefined;
        if (error instanceof UnsupportedError) throw error;
        throw new UnsupportedError(
          `Nest route-gate integration is not available: "${FOR_NEST_SPECIFIER}" could not be resolved. ${sanitizeFeatureFlagError(
            error
          )}`
        );
      });
  }
  return forNestModulePromise;
}

async function resolveRouteGates(
  options: FeatureFlagRouteGateInstallOptions = {}
): Promise<FeatureFlagNestRouteGatesModule> {
  return options.routeGates
    ? assertRouteGatesModule(options.routeGates)
    : await loadForNestRouteGates();
}

function readInstalledEvaluator(
  routeGates: FeatureFlagNestRouteGatesModule | undefined
): RouteGateEvaluator | undefined {
  const record = routeGates ? installedByModule.get(routeGates) : undefined;
  try {
    return routeGates?.getRouteGateEvaluator
      ? routeGates.getRouteGateEvaluator()
      : record?.evaluator;
  } catch {
    return undefined;
  }
}

function readProviderStatus(): FeatureFlagProviderStatusSnapshot {
  try {
    const client = FeatureFlagRuntime.client();
    const metadata = (client.metadata ?? {}) as {
      domain?: string;
      name?: string;
    };
    return {
      status: client.providerStatus,
      domain: metadata.domain,
      provider: metadata.name,
    };
  } catch (error) {
    return {
      status: "ERROR",
      error: sanitizeFeatureFlagError(error),
    };
  }
}

/**
 * Installs a feature-flag route-gate evaluator into `@decaf-ts/for-nest`,
 * lazily loading the optional peer when no module is supplied. Concurrent
 * installations are sequenced so a stale asynchronous load never overwrites a
 * newer installation; existing external evaluators are preserved unless forced.
 *
 * @param options - Client, module, and replacement options.
 * @returns The active route-gate evaluator.
 * @throws {UnsupportedError} When `@decaf-ts/for-nest` cannot be loaded.
 */
export async function installFeatureFlagNestRouteGateEvaluator(
  options: FeatureFlagRouteGateInstallOptions = {}
): Promise<RouteGateEvaluator> {
  const requestSequence = ++installSequence;
  const routeGates = await resolveRouteGates(options);
  if (requestSequence < lastAppliedSequence) {
    const current = readInstalledEvaluator(activeModule ?? routeGates);
    if (current) return current;
  }
  activeModule = routeGates;
  lastAppliedSequence = requestSequence;
  const record = installedByModule.get(routeGates);
  const current = readInstalledEvaluator(routeGates);
  if (current && current !== record?.evaluator && !options.force) {
    return current;
  }
  if (
    current &&
    current === record?.evaluator &&
    !options.client &&
    !options.force
  ) {
    return current;
  }
  const evaluator = createFeatureFlagRouteGateEvaluator(options.client);
  installedByModule.set(routeGates, {
    evaluator,
    source: options.client ? "explicit" : "default",
  });
  routeGates.setRouteGateEvaluator(evaluator);
  return evaluator;
}

/**
 * Reports NestJS feature-flag readiness, including whether the installed
 * route-gate evaluator is the default, explicit, external, or absent.
 *
 * @returns The NestJS feature-flag status snapshot.
 */
export function getFeatureFlagNestStatus(): FeatureFlagNestStatus {
  const provider = readProviderStatus();
  const routeGates = activeModule;
  const record = routeGates ? installedByModule.get(routeGates) : undefined;
  const current = readInstalledEvaluator(routeGates);
  const ours = !!record && current === record.evaluator;
  const source: FeatureFlagRouteGateSource = ours
    ? record.source
    : current
      ? "external"
      : "none";
  const evaluator: FeatureFlagRouteGateEvaluatorKind = ours
    ? record.source === "explicit"
      ? "custom"
      : "feature-flag-runtime"
    : current
      ? "external"
      : "none";
  const routeGate: FeatureFlagNestRouteGateStatus = {
    framework: "nest",
    installed: typeof current === "function",
    source,
    evaluator,
  };
  return {
    ready: provider.status === "READY" && routeGate.installed,
    provider,
    routeGate,
    checkedAt: Date.now(),
  };
}
