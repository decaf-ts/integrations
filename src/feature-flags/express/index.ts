/**
 * @module integrations/feature-flags/express
 * @summary Express route-gate installation, evaluator, and status helpers.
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

export {
  createFeatureFlagRouteGateEvaluator,
  type FeatureFlagRouteGateClient,
  type FeatureFlagRouteGateClientSource,
};

const FOR_EXPRESS_SPECIFIER = "@decaf-ts/for-express";

/** Structural route-gate module surface exposed by `@decaf-ts/for-express`. */
export interface FeatureFlagExpressRouteGatesModule {
  /** Installs or clears the active route-gate evaluator. */
  setRouteGateEvaluator: (evaluator: RouteGateEvaluator | undefined) => void;
  /** Reads the active route-gate evaluator, when supported. */
  getRouteGateEvaluator?: () => RouteGateEvaluator | undefined;
}

/** Origin of the active Express route-gate evaluator. */
export type FeatureFlagRouteGateSource =
  | "default"
  | "explicit"
  | "external"
  | "none";

/** Kind of evaluator currently installed for Express route gates. */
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

/** Express route-gate installation status. */
export interface FeatureFlagExpressRouteGateStatus {
  /** Framework identifier. */
  framework: "express";
  /** Whether an evaluator is installed. */
  installed: boolean;
  /** Origin of the installed evaluator. */
  source: FeatureFlagRouteGateSource;
  /** Kind of the installed evaluator. */
  evaluator: FeatureFlagRouteGateEvaluatorKind;
}

/** Aggregate Express feature-flag readiness and installation status. */
export interface FeatureFlagExpressStatus {
  /** Whether the provider is ready and a route gate is installed. */
  ready: boolean;
  /** Provider status snapshot. */
  provider: FeatureFlagProviderStatusSnapshot;
  /** Route-gate status snapshot. */
  routeGate: FeatureFlagExpressRouteGateStatus;
  /** Epoch timestamp (ms) when the status was produced. */
  checkedAt: number;
}

/** Options for installing the Express route-gate evaluator. */
export interface FeatureFlagRouteGateInstallOptions {
  /** Client or client getter used by the evaluator. */
  client?: FeatureFlagRouteGateClientSource;
  /** Replace an evaluator that was installed explicitly. */
  force?: boolean;
  /** Pre-resolved `for-express` route-gate module to install into. */
  routeGates?: FeatureFlagExpressRouteGatesModule;
}

interface InstalledRouteGate {
  evaluator: RouteGateEvaluator;
  source: "default" | "explicit";
}

const installedByModule = new WeakMap<
  FeatureFlagExpressRouteGatesModule,
  InstalledRouteGate
>();
let activeModule: FeatureFlagExpressRouteGatesModule | undefined;
let forExpressModule: Promise<FeatureFlagExpressRouteGatesModule> | undefined;

async function loadForExpressRouteGates(): Promise<FeatureFlagExpressRouteGatesModule> {
  if (!forExpressModule) {
    forExpressModule = import(
      /* @vite-ignore */ FOR_EXPRESS_SPECIFIER
    )
      .then((module) => {
        const resolved = module as unknown as Partial<FeatureFlagExpressRouteGatesModule>;
        if (typeof resolved.setRouteGateEvaluator !== "function") {
          throw new UnsupportedError(
            `Express route-gate integration is not available: "${FOR_EXPRESS_SPECIFIER}" does not expose setRouteGateEvaluator.`
          );
        }
        return resolved as FeatureFlagExpressRouteGatesModule;
      })
      .catch((error: unknown) => {
        forExpressModule = undefined;
        if (error instanceof UnsupportedError) throw error;
        throw new UnsupportedError(
          `Express route-gate integration is not available: "${FOR_EXPRESS_SPECIFIER}" could not be resolved. ${sanitizeFeatureFlagError(
            error
          )}`
        );
      });
  }
  return forExpressModule;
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
 * Installs a feature-flag route-gate evaluator into `@decaf-ts/for-express`,
 * loading the optional peer lazily when no module is supplied. Existing
 * external evaluators and prior default installations are preserved unless
 * explicitly replaced.
 *
 * @param options - Client, module, and replacement options.
 * @returns The active route-gate evaluator.
 * @throws {UnsupportedError} When `@decaf-ts/for-express` cannot be loaded.
 */
export async function installFeatureFlagExpressRouteGateEvaluator(
  options: FeatureFlagRouteGateInstallOptions = {}
): Promise<RouteGateEvaluator> {
  const routeGates = options.routeGates ?? (await loadForExpressRouteGates());
  activeModule = routeGates;
  const record = installedByModule.get(routeGates);
  let current: RouteGateEvaluator | undefined;
  try {
    current = routeGates.getRouteGateEvaluator
      ? routeGates.getRouteGateEvaluator()
      : record?.evaluator;
  } catch {
    current = undefined;
  }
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
  const installed: InstalledRouteGate = {
    evaluator,
    source: options.client ? "explicit" : "default",
  };
  installedByModule.set(routeGates, installed);
  routeGates.setRouteGateEvaluator(evaluator);
  return evaluator;
}

/**
 * Reports Express feature-flag readiness, including whether the installed
 * route-gate evaluator is the default, explicit, external, or absent.
 *
 * @returns The Express feature-flag status snapshot.
 */
export function getFeatureFlagExpressStatus(): FeatureFlagExpressStatus {
  const provider = readProviderStatus();
  const record = activeModule
    ? installedByModule.get(activeModule)
    : undefined;
  let current: RouteGateEvaluator | undefined;
  try {
    current = activeModule?.getRouteGateEvaluator
      ? activeModule.getRouteGateEvaluator()
      : record?.evaluator;
  } catch {
    current = undefined;
  }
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
  const routeGate: FeatureFlagExpressRouteGateStatus = {
    framework: "express",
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
