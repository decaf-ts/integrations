import {
  buildControlManifest,
  isManifestUnchanged,
  assertValidSurfaceDescriptor,
  normalizeLimits,
  projectManifest,
} from "./manifest";
import { controlError, type ControlErrorInfo } from "./errors";
import {
  createPolicyEvaluator,
  isPolicyEvaluator,
  type ControlPolicyEvaluator,
} from "./policy";
import {
  DEFAULT_CONTROL_LIMITS,
  type ControlChannel,
  type ControlErrorCode,
  type ControlLimits,
  type ManifestDetail,
} from "./constants";
import type {
  ControlDescribeResult,
  ControlEventHandler,
  ControlHandler,
  ControlManifest,
  ControlOpDescriptor,
  ControlPolicy,
  ControlQueryDescriptor,
  ControlServerDescriptor,
  ControlSurfaceDescriptor,
  ControlSurfaceHandlers,
  ControlEventDescriptor,
  RegisteredControlSurface,
} from "./types";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function cloneDescriptor<T>(value: T): T {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return value;
    }
    return JSON.parse(serialized) as T;
  } catch (error) {
    throw controlError("VALIDATION", "control descriptor is not JSON-serializable", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * @description Options for creating a {@link ControlRegistry}.
 * @summary Server descriptor, optional protocol limits, and clock source.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlRegistryOptions {
  server: ControlServerDescriptor;
  limits?: Partial<ControlLimits>;
  now?: () => Date | string;
}

/**
 * @description Registered operation lookup result.
 * @summary Surface descriptor, operation name and full name, descriptor, and handler.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface RegisteredOp {
  surface: ControlSurfaceDescriptor;
  name: string;
  fullName: string;
  descriptor: ControlOpDescriptor;
  handler: ControlHandler;
}

/**
 * @description Registered query lookup result.
 * @summary Surface descriptor, query name and full name, descriptor, and handler.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface RegisteredQuery {
  surface: ControlSurfaceDescriptor;
  name: string;
  fullName: string;
  descriptor: ControlQueryDescriptor;
  handler: ControlHandler;
}

/**
 * @description Registered event lookup result.
 * @summary Surface descriptor, event name and full name, descriptor, and handler.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface RegisteredEvent {
  surface: ControlSurfaceDescriptor;
  name: string;
  fullName: string;
  descriptor: ControlEventDescriptor;
  handler: ControlEventHandler;
}

/**
 * @description Options for {@link ControlRegistry.describe}.
 * @summary Policy, optional principal/tenant/workspace/session/channel context,
 * detail level, filters, cached revisions, and timestamp.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface DescribeManifestOptions {
  policy: ControlPolicy | ControlPolicyEvaluator;
  principal?: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel?: ControlChannel;
  detail?: ManifestDetail;
  surface?: string;
  prefix?: string;
  tags?: string[];
  manifestRev?: string;
  policyRev?: string;
  generatedAt?: string | Date;
}

/**
 * @description Deployment context used for availability checks.
 * @summary Deployment kind and whether a desktop session is live.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlAvailabilityContext {
  deployment?: string;
  desktopSession?: boolean;
}

function fullNameOf(surfaceId: string, name: string): string {
  return name.includes(".") ? name : `${surfaceId}.${name}`;
}

function validateServer(server: ControlServerDescriptor): void {
  if (!isPlainObject(server)) {
    throw controlError("VALIDATION", "registry requires a server descriptor");
  }
  for (const key of ["name", "plugin", "version", "deployment"] as const) {
    if (typeof server[key] !== "string" || server[key].trim().length === 0) {
      throw controlError("VALIDATION", `server.${key} must be a non-empty string`);
    }
  }
}

function validateHandlers(
  surface: ControlSurfaceDescriptor,
  handlers: ControlSurfaceHandlers
): void {
  if (!isPlainObject(handlers)) {
    throw controlError("VALIDATION", "surface handlers must be an object");
  }
  const ops = surface.ops ?? {};
  const queries = surface.queries ?? {};
  const events = surface.events ?? {};
  const opHandlers = handlers.ops ?? {};
  const queryHandlers = handlers.queries ?? {};
  const eventHandlers = handlers.events ?? {};
  if (!isPlainObject(opHandlers)) {
    throw controlError("VALIDATION", "ops handlers must be an object");
  }
  if (!isPlainObject(queryHandlers)) {
    throw controlError("VALIDATION", "queries handlers must be an object");
  }
  if (!isPlainObject(eventHandlers)) {
    throw controlError("VALIDATION", "events handlers must be an object");
  }
  for (const name of Object.keys(ops)) {
    if (!hasOwn(opHandlers, name) || typeof opHandlers[name] !== "function") {
      throw controlError("VALIDATION", `surface ${surface.id} is missing an op handler for ${name}`, {
        surface: surface.id,
        op: name,
      });
    }
  }
  for (const name of Object.keys(opHandlers)) {
    if (!hasOwn(ops, name)) {
      throw controlError("VALIDATION", `surface ${surface.id} has an op handler for unknown op ${name}`, {
        surface: surface.id,
        op: name,
      });
    }
  }
  for (const name of Object.keys(queries)) {
    if (!hasOwn(queryHandlers, name) || typeof queryHandlers[name] !== "function") {
      throw controlError(
        "VALIDATION",
        `surface ${surface.id} is missing a query handler for ${name}`,
        { surface: surface.id, query: name }
      );
    }
  }
  for (const name of Object.keys(queryHandlers)) {
    if (!hasOwn(queries, name)) {
      throw controlError(
        "VALIDATION",
        `surface ${surface.id} has a query handler for unknown query ${name}`,
        { surface: surface.id, query: name }
      );
    }
  }
  for (const name of Object.keys(events)) {
    if (!hasOwn(eventHandlers, name) || typeof eventHandlers[name] !== "function") {
      throw controlError(
        "VALIDATION",
        `surface ${surface.id} is missing an event handler for ${name}`,
        { surface: surface.id, event: name }
      );
    }
  }
  for (const name of Object.keys(eventHandlers)) {
    if (!hasOwn(events, name)) {
      throw controlError(
        "VALIDATION",
        `surface ${surface.id} has an event handler for unknown event ${name}`,
        { surface: surface.id, event: name }
      );
    }
  }
}

/**
 * @description Checks whether a surface is available in a deployment context.
 * @summary Requires a local deployment for local-only surfaces and a live
 * desktop session for desktop-restricted surfaces.
 *
 * @param {ControlSurfaceDescriptor} surface Surface descriptor to check.
 * @param {ControlAvailabilityContext} [context] Deployment and desktop-session context.
 * @returns {ControlErrorInfo | undefined} Availability error information, or undefined when available.
 * @function checkSurfaceAvailability
 * @memberOf module:integrations.control
 */
export function checkSurfaceAvailability(
  surface: ControlSurfaceDescriptor,
  context: ControlAvailabilityContext = {}
): ControlErrorInfo | undefined {
  if (surface.localDeploymentOnly === true && context.deployment !== "local") {
    return {
      code: "LOCAL_DEPLOYMENT_REQUIRED",
      message: `surface ${surface.id} requires a local deployment`,
      details: {
        surface: surface.id,
        deployment: context.deployment ?? null,
      },
    };
  }
  const needsDesktop =
    surface.requiresDesktopSession === true || surface.id === "desktop";
  if (needsDesktop && context.desktopSession !== true) {
    return {
      code: "DESKTOP_SESSION_REQUIRED",
      message: `surface ${surface.id} requires a live desktop session`,
      details: { surface: surface.id },
    };
  }
  return undefined;
}

/**
 * @description Asserts that a surface is available in a deployment context.
 * @summary Throws a control error carrying the availability code when unavailable.
 *
 * @param {ControlSurfaceDescriptor} surface Surface descriptor to check.
 * @param {ControlAvailabilityContext} [context] Deployment and desktop-session context.
 * @returns {void}
 * @throws {ControlError} With the availability code when the surface is unavailable.
 * @function assertSurfaceAvailable
 * @memberOf module:integrations.control
 */
export function assertSurfaceAvailable(
  surface: ControlSurfaceDescriptor,
  context: ControlAvailabilityContext = {}
): void {
  const issue = checkSurfaceAvailability(surface, context);
  if (issue) {
    throw controlError(issue.code as ControlErrorCode, issue.message, issue.details);
  }
}

/**
 * @description Registry of control surfaces and their handlers.
 * @summary Stores validated surface descriptors and handler maps, supports lookup
 * by surface/op/query/event, builds manifests, and projects describe results
 * through a policy evaluator.
 *
 * @class ControlRegistry
 * @memberOf module:integrations.control
 */
export class ControlRegistry {
  private readonly server: ControlServerDescriptor;
  private readonly limits: ControlLimits;
  private readonly now: () => Date | string;
  private readonly surfaces = new Map<string, RegisteredControlSurface>();

  /**
   * @description Creates a registry.
   * @param {ControlRegistryOptions} options Registry options.
   * @throws {ControlError} With code `VALIDATION` when the server descriptor or
   * limits are invalid.
   */
  constructor(options: ControlRegistryOptions) {
    validateServer(options?.server);
    this.server = cloneDescriptor(options.server);
    this.limits = normalizeLimits(options.limits);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * @description Number of registered surfaces.
   * @returns {number} Registered surface count.
   */
  get size(): number {
    return this.surfaces.size;
  }

  /**
   * @description Returns a copy of the active protocol limits.
   * @returns {ControlLimits} Current limits.
   */
  getLimits(): ControlLimits {
    return { ...this.limits };
  }

  /**
   * @description Registers a surface descriptor and handlers.
   * @param {ControlSurfaceDescriptor} descriptor Surface descriptor to validate and store.
   * @param {ControlSurfaceHandlers} [handlers] Handler maps matching the descriptor.
   * @returns {function(): void} Idempotent unregister callback.
   * @throws {ControlError} When the descriptor is invalid, the surface id already
   * exists, or handlers do not match declared capabilities.
   */
  registerSurface(
    descriptor: ControlSurfaceDescriptor,
    handlers: ControlSurfaceHandlers = {}
  ): () => void {
    assertValidSurfaceDescriptor(descriptor, "$", this.limits);
    if (this.surfaces.has(descriptor.id)) {
      throw controlError("CONFLICT", `surface ${descriptor.id} is already registered`, {
        surface: descriptor.id,
      });
    }
    validateHandlers(descriptor, handlers);
    const stored: RegisteredControlSurface = {
      descriptor: cloneDescriptor(descriptor),
      handlers,
    };
    this.surfaces.set(descriptor.id, stored);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.surfaces.get(descriptor.id) === stored) {
        this.surfaces.delete(descriptor.id);
      }
    };
  }

  /**
   * @description Removes a registered surface by id.
   * @param {string} id Surface identifier.
   * @returns {boolean} `true` when a surface was removed.
   */
  unregisterSurface(id: string): boolean {
    return this.surfaces.delete(id);
  }

  /**
   * @description Reports whether a surface id is registered.
   * @param {string} id Surface identifier.
   * @returns {boolean} `true` when registered.
   */
  hasSurface(id: string): boolean {
    return this.surfaces.has(id);
  }

  /**
   * @description Looks up a registered surface.
   * @param {string} id Surface identifier.
   * @returns {RegisteredControlSurface | undefined} Registered surface or undefined.
   */
  getSurface(id: string): RegisteredControlSurface | undefined {
    return this.surfaces.get(id);
  }

  /**
   * @description Lists registered surfaces sorted by id.
   * @returns {RegisteredControlSurface[]} Sorted surface registrations.
   */
  listSurfaces(): RegisteredControlSurface[] {
    return [...this.surfaces.values()].sort((a, b) =>
      a.descriptor.id.localeCompare(b.descriptor.id)
    );
  }

  /**
   * @description Looks up a registered operation and handler.
   * @param {string} surfaceId Surface identifier.
   * @param {string} opName Operation name.
   * @returns {RegisteredOp | undefined} Registered operation or undefined.
   */
  getOp(surfaceId: string, opName: string): RegisteredOp | undefined {
    const registered = this.surfaces.get(surfaceId);
    if (!registered) return undefined;
    const ops = registered.descriptor.ops;
    const handlers = registered.handlers.ops;
    if (
      !ops ||
      !handlers ||
      !hasOwn(ops, opName) ||
      !hasOwn(handlers, opName)
    ) {
      return undefined;
    }
    const descriptor = ops[opName];
    const handler = handlers[opName];
    if (!descriptor || !handler) return undefined;
    return {
      surface: registered.descriptor,
      name: opName,
      fullName: fullNameOf(surfaceId, opName),
      descriptor,
      handler,
    };
  }

  /**
   * @description Looks up a registered query and handler.
   * @param {string} surfaceId Surface identifier.
   * @param {string} queryName Query name.
   * @returns {RegisteredQuery | undefined} Registered query or undefined.
   */
  getQuery(surfaceId: string, queryName: string): RegisteredQuery | undefined {
    const registered = this.surfaces.get(surfaceId);
    if (!registered) return undefined;
    const queries = registered.descriptor.queries;
    const handlers = registered.handlers.queries;
    if (
      !queries ||
      !handlers ||
      !hasOwn(queries, queryName) ||
      !hasOwn(handlers, queryName)
    ) {
      return undefined;
    }
    const descriptor = queries[queryName];
    const handler = handlers[queryName];
    if (!descriptor || !handler) return undefined;
    return {
      surface: registered.descriptor,
      name: queryName,
      fullName: fullNameOf(surfaceId, queryName),
      descriptor,
      handler,
    };
  }

  /**
   * @description Looks up a registered event and handler.
   * @param {string} surfaceId Surface identifier.
   * @param {string} eventName Event name.
   * @returns {RegisteredEvent | undefined} Registered event or undefined.
   */
  getEvent(surfaceId: string, eventName: string): RegisteredEvent | undefined {
    const registered = this.surfaces.get(surfaceId);
    if (!registered) return undefined;
    const events = registered.descriptor.events;
    const handlers = registered.handlers.events;
    if (
      !events ||
      !handlers ||
      !hasOwn(events, eventName) ||
      !hasOwn(handlers, eventName)
    ) {
      return undefined;
    }
    const descriptor = events[eventName];
    const handler = handlers[eventName];
    if (!descriptor || !handler) return undefined;
    return {
      surface: registered.descriptor,
      name: eventName,
      fullName: fullNameOf(surfaceId, eventName),
      descriptor,
      handler,
    };
  }

  /**
   * @description Builds a control manifest for the current registrations.
   * @param {Object} [options] Manifest revision and timestamp overrides (`policyRev`, `generatedAt`).
   * @returns {ControlManifest} Built manifest.
   */
  buildManifest(
    options: { policyRev?: string; generatedAt?: string | Date } = {}
  ): ControlManifest {
    const nowValue = this.now();
    const generatedAt =
      options.generatedAt ??
      (nowValue instanceof Date ? nowValue.toISOString() : String(nowValue));
    return buildControlManifest({
      server: this.server,
      surfaces: [...this.surfaces.values()].map((entry) => entry.descriptor),
      policyRev: options.policyRev ?? "pv_0",
      generatedAt,
      limits: this.limits,
    });
  }

  /**
   * @description Computes the current manifest revision.
   * @summary Uses a fixed epoch timestamp and `pv_0` policy revision so the
   * digest is stable for the registered descriptors.
   * @returns {string} `sha256:<digest>` manifest revision.
   */
  currentManifestRev(): string {
    return buildControlManifest({
      server: this.server,
      surfaces: [...this.surfaces.values()].map((entry) => entry.descriptor),
      policyRev: "pv_0",
      generatedAt: new Date(0).toISOString(),
      limits: this.limits,
    }).manifestRev;
  }

  /**
   * @description Describes the registry manifest for a principal and policy.
   * @param {DescribeManifestOptions} options Policy and projection options.
   * @returns {ControlDescribeResult} Projected manifest or unchanged marker.
   * @throws {ControlError} With code `VALIDATION` when a policy is missing.
   */
  describe(options: DescribeManifestOptions): ControlDescribeResult {
    if (!options || !options.policy) {
      throw controlError("VALIDATION", "describe requires a policy");
    }
    const evaluator = isPolicyEvaluator(options.policy)
      ? options.policy
      : createPolicyEvaluator(options.policy);
    const manifest = this.buildManifest({
      policyRev: evaluator.policyRev,
      generatedAt: options.generatedAt,
    });
    if (
      isManifestUnchanged(
        { manifestRev: options.manifestRev, policyRev: options.policyRev },
        { manifestRev: manifest.manifestRev, policyRev: manifest.policyRev }
      )
    ) {
      return {
        unchanged: true,
        manifestRev: manifest.manifestRev,
        policyRev: manifest.policyRev,
      };
    }
    return projectManifest(manifest, {
      policy: evaluator,
      context: {
        principal: options.principal,
        tenant: options.tenant,
        workspace: options.workspace,
        session: options.session,
        channel: options.channel,
      },
      detail: options.detail,
      surface: options.surface,
      prefix: options.prefix,
      tags: options.tags,
    });
  }

  /**
   * @description Removes all registered surfaces.
   * @returns {void}
   */
  clear(): void {
    this.surfaces.clear();
  }
}

/**
 * @description Creates a {@link ControlRegistry}.
 * @summary Validates server options and returns a new registry.
 *
 * @param {ControlRegistryOptions} options Registry options.
 * @returns {ControlRegistry} New registry instance.
 * @function createControlRegistry
 * @memberOf module:integrations.control
 */
export function createControlRegistry(
  options: ControlRegistryOptions
): ControlRegistry {
  return new ControlRegistry(options);
}

/**
 * @description Creates a control server descriptor with defaults.
 * @summary Fills missing name, plugin, version, and deployment fields and
 * validates the result.
 *
 * @param {Partial<ControlServerDescriptor>} [input] Defaults for the server descriptor.
 * @returns {ControlServerDescriptor} Validated server descriptor with defaults applied.
 * @function createControlServerDescriptor
 * @memberOf module:integrations.control
 */
export function createControlServerDescriptor(
  input: Partial<ControlServerDescriptor> = {}
): ControlServerDescriptor {
  const server: ControlServerDescriptor = {
    name: input.name ?? "control",
    plugin: input.plugin ?? "control",
    version: input.version ?? "1.0.0",
    deployment: input.deployment ?? "local",
  };
  validateServer(server);
  return server;
}

/**
 * @description Default server limits alias.
 * @summary Re-exports {@link DEFAULT_CONTROL_LIMITS} as the default control server limits.
 *
 * @constant
 * @type {ControlLimits}
 * @memberOf module:integrations.control
 */
export const DEFAULT_CONTROL_SERVER_LIMITS = DEFAULT_CONTROL_LIMITS;
