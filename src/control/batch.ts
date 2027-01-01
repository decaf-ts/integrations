import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical";
import {
  DCP_VERSION,
  type ControlChannel,
  type ControlLimits,
} from "./constants";
import {
  controlError,
  toControlError,
  type ControlErrorInfo,
} from "./errors";
import { assertValidEnvelope, validateEnvelope } from "./envelope";
import { assertRevision } from "./handles";
import { executeIdempotent } from "./idempotency";
import { normalizeLimits } from "./manifest";
import {
  createPolicyEvaluator,
  isPolicyEvaluator,
  type ControlPolicyEvaluator,
} from "./policy";
import {
  checkSurfaceAvailability,
  ControlRegistry,
  type ControlAvailabilityContext,
} from "./registry";
import { projectResult } from "./result";
import { validateArgs } from "./schema";
import type {
  ControlApprovalBinding,
  ControlBatchEnvelope,
  ControlBatchStep,
  ControlExecutionContext,
  ControlHandler,
  ControlIdempotencyStore,
  ControlOpDescriptor,
  ControlPolicy,
  ControlPolicyDecision,
  ControlQueryDescriptor,
  ControlEventDescriptor,
} from "./types";

/**
 * @description Dependencies for batch preflight and execution.
 * @summary Registry, policy evaluator or policy, caller scope and channel,
 * limit overrides, atomic-span support, availability context, and optional
 * revision-resolution and idempotency dependencies.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ControlBatchPreflightDeps {
  registry: ControlRegistry;
  policy: ControlPolicy | ControlPolicyEvaluator;
  principal?: string;
  tenant?: string;
  workspace?: string;
  session?: string;
  channel?: ControlChannel;
  limits?: Partial<ControlLimits>;
  supportsAtomic?:
    | boolean
    | ((steps: ControlBatchStep[], request: ControlBatchEnvelope) => boolean);
  availability?: ControlAvailabilityContext;
  /**
   * @description Resolves the current revision for a batch step declaring `expect`.
   * @summary Called before invoking a step handler when `expect.rev` is set; the
   * resolved revision is compared with the expected revision and a mismatch
   * raises `STALE_REVISION`. Preflight reports `CAPABILITY_UNAVAILABLE` for
   * steps with `expect` when this resolver is omitted. The callback receives
   * the step surface, operation, kind, target, index, raw step, and shared
   * execution context.
   * @type {function(Object): (number | Promise<number>)}
   */
  resolveRevision?: (input: {
    surface: string;
    op: string;
    kind: "op" | "query";
    target?: string;
    stepIndex: number;
    step: ControlBatchStep;
    context: ControlExecutionContext;
  }) => number | Promise<number>;
  /**
   * @description Store used to enforce per-step `idem` keys during batch execution.
   * @summary Preflight reports `CAPABILITY_UNAVAILABLE` for steps with `idem`
   * when this store is omitted; execution wraps such steps in
   * {@link executeIdempotent}.
   */
  idempotencyStore?: ControlIdempotencyStore;
  /**
   * @description Clock source used for idempotency record timestamps in batch steps.
   * @summary Optional function returning epoch milliseconds; defaults to
   * `Date.now` when omitted. Applies only to steps declaring `idem`.
   */
  idempotencyNow?: () => number;
}

/**
 * @description Preflight outcome for one batch step.
 * @summary Records the step identity, resolved descriptor and handler,
 * validation and policy status, approval requirement, decision, and error.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface BatchStepPreflight {
  index: number;
  surface: string;
  op: string;
  kind: "op" | "query" | "unknown";
  descriptor?: ControlOpDescriptor | ControlQueryDescriptor;
  handler?: ControlHandler;
  valid: boolean;
  allowed: boolean;
  requiresApproval: boolean;
  decision?: ControlPolicyDecision;
  error?: ControlErrorInfo;
}

/**
 * @description Details of the first batch step requiring human approval.
 * @summary Step index, surface, operation, risk, and policy revision.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface BatchApprovalRequired {
  stepIndex: number;
  surface: string;
  op: string;
  risk?: string;
  policyRev?: string;
}

/**
 * @description Result of batch preflight validation.
 * @summary Reports overall success, per-step results, aggregate error and
 * approval details, the executable prefix length, and atomic support state.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface BatchPreflightResult {
  ok: boolean;
  steps: BatchStepPreflight[];
  error?: ControlErrorInfo;
  approvalRequired?: BatchApprovalRequired;
  stopAtIndex?: number;
  executablePrefix: number;
  atomic: boolean;
  atomicSupported: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function descriptorRiskTier(
  kind: "op" | "query",
  descriptor: ControlOpDescriptor | ControlQueryDescriptor,
  surfaceTier?: string
): { risk: string; tier: string; tags: string[] } {
  const risk = descriptor.risk ?? (kind === "op" ? "read" : "read");
  const tier =
    descriptor.tier ??
    surfaceTier ??
    "read";
  const tags = Array.isArray(descriptor.tags) ? [...descriptor.tags] : [];
  return { risk, tier, tags };
}

/**
 * @description Reports whether a capability descriptor requires human approval.
 * @summary Returns true when `requiresApproval` is explicitly true or the
 * descriptor risk is `guarded` or `os`.
 *
 * @param {ControlOpDescriptor | ControlQueryDescriptor | ControlEventDescriptor | undefined} descriptor Capability descriptor to inspect.
 * @returns {boolean} `true` when the capability requires approval.
 * @function requiresHumanApproval
 * @memberOf module:integrations.control
 */
export function requiresHumanApproval(
  descriptor: ControlOpDescriptor | ControlQueryDescriptor | ControlEventDescriptor | undefined
): boolean {
  if (!descriptor) return false;
  const approvalFlag = (descriptor as { requiresApproval?: unknown }).requiresApproval;
  if (approvalFlag === true) return true;
  const risk = descriptor.risk;
  return risk === "guarded" || risk === "os";
}

function stepHandler(
  kind: "op" | "query",
  surfaceId: string,
  name: string,
  registry: ControlRegistry
):
  | {
      descriptor: ControlOpDescriptor | ControlQueryDescriptor;
      handler: ControlHandler;
    }
  | undefined {
  if (kind === "op") {
    const registered = registry.getOp(surfaceId, name);
    return registered
      ? { descriptor: registered.descriptor, handler: registered.handler }
      : undefined;
  }
  const registered = registry.getQuery(surfaceId, name);
  return registered
    ? { descriptor: registered.descriptor, handler: registered.handler }
    : undefined;
}

/**
 * @description Loosely typed batch request accepted by preflight.
 * @summary Allows incremental validation of envelope fields before full schema
 * enforcement.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface PreflightBatchRequest {
  v?: string;
  kind?: string;
  steps?: unknown;
  atomic?: unknown;
  stopOnError?: unknown;
  session?: string;
  idem?: string;
}

/**
 * @description Validates a batch request without executing handlers.
 * @summary Checks request shape, protocol version, step limit, atomic support,
 * each step's surface availability, descriptor and handler existence, argument
 * schema, policy authorization, approval requirements, and presence of the
 * revision resolver or idempotency store required by `expect` and `idem` steps.
 *
 * @param {ControlBatchEnvelope | PreflightBatchRequest} request Batch request to validate.
 * @param {ControlBatchPreflightDeps} deps Registry, policy, and runtime context.
 * @returns {BatchPreflightResult} Detailed preflight result.
 * @throws {ControlError} With code `VALIDATION` when registry or policy is missing.
 * @function preflightBatch
 * @memberOf module:integrations.control
 */
export function preflightBatch(
  request: ControlBatchEnvelope | PreflightBatchRequest,
  deps: ControlBatchPreflightDeps
): BatchPreflightResult {
  if (!deps || !deps.registry || !deps.policy) {
    throw controlError(
      "VALIDATION",
      "batch preflight requires registry and policy"
    );
  }
  const limits = normalizeLimits(deps.limits ?? deps.registry.getLimits());
  const evaluator = isPolicyEvaluator(deps.policy)
    ? deps.policy
    : createPolicyEvaluator(deps.policy);
  const channel: ControlChannel = deps.channel ?? "tool";
  const base: BatchPreflightResult = {
    ok: false,
    steps: [],
    executablePrefix: 0,
    atomic: request?.atomic === true,
    atomicSupported: false,
  };

  if (!isPlainObject(request)) {
    return {
      ...base,
      error: {
        code: "VALIDATION",
        message: "batch request must be an object",
      },
    };
  }
  const obj = request as PreflightBatchRequest;
  if (obj.v !== undefined && obj.v !== DCP_VERSION) {
    return {
      ...base,
      error: {
        code: "VERSION_UNSUPPORTED",
        message: `unsupported protocol version; expected ${DCP_VERSION}`,
      },
    };
  }
  if (obj.atomic !== undefined && typeof obj.atomic !== "boolean") {
    return {
      ...base,
      error: { code: "VALIDATION", message: "atomic must be a boolean" },
    };
  }
  if (obj.stopOnError !== undefined && typeof obj.stopOnError !== "boolean") {
    return {
      ...base,
      error: { code: "VALIDATION", message: "stopOnError must be a boolean" },
    };
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    return {
      ...base,
      error: {
        code: "VALIDATION",
        message: "batch steps must be a non-empty array",
      },
    };
  }
  if (obj.steps.length > limits.maxBatchSteps) {
    return {
      ...base,
      error: {
        code: "VALIDATION",
        message: `batch steps exceeds maxBatchSteps (${limits.maxBatchSteps})`,
        details: { steps: obj.steps.length, maxBatchSteps: limits.maxBatchSteps },
      },
    };
  }

  const steps = obj.steps as ControlBatchStep[];
  const atomicRequested = obj.atomic === true;
  let atomicSupported = true;
  if (atomicRequested && steps.length > 1) {
    if (deps.supportsAtomic === true) {
      atomicSupported = true;
    } else if (typeof deps.supportsAtomic === "function") {
      try {
        atomicSupported = Boolean(
          deps.supportsAtomic(steps, request as unknown as ControlBatchEnvelope)
        );
      } catch {
        atomicSupported = false;
      }
    } else {
      atomicSupported = false;
    }
  } else if (
    atomicRequested &&
    typeof deps.supportsAtomic === "function" &&
    steps.length > 0
  ) {
    try {
      atomicSupported = Boolean(
        deps.supportsAtomic(steps, request as unknown as ControlBatchEnvelope)
      );
    } catch {
      atomicSupported = false;
    }
  }
  if (atomicRequested && !atomicSupported) {
    return {
      ...base,
      atomicSupported: false,
      error: {
        code: "CAPABILITY_UNAVAILABLE",
        message: "atomic batch spans are not supported by registered providers",
        details: { reason: "UNSUPPORTED_ATOMIC_SPAN", steps: steps.length },
      },
    };
  }

  const preflighted: BatchStepPreflight[] = [];
  let firstApprovalIndex = -1;
  let firstApproval: BatchApprovalRequired | undefined;

  steps.forEach((rawStep, index) => {
    const step = isPlainObject(rawStep)
      ? (rawStep as Record<string, unknown>)
      : ({} as Record<string, unknown>);
    const surfaceId =
      typeof step.surface === "string" ? step.surface : "";
    const hasOp = step.op !== undefined;
    const hasQuery = step.query !== undefined;
    const prefix: BatchStepPreflight = {
      index,
      surface: surfaceId,
      op:
        typeof step.op === "string"
          ? step.op
          : typeof step.query === "string"
            ? step.query
            : "",
      kind: "unknown",
      valid: false,
      allowed: false,
      requiresApproval: false,
    };
    if (!isPlainObject(rawStep)) {
      prefix.error = {
        code: "VALIDATION",
        message: `batch step ${index} must be an object`,
      };
      preflighted.push(prefix);
      return;
    }
    if (hasOp === hasQuery) {
      prefix.error = {
        code: "VALIDATION",
        message: `batch step ${index} must specify exactly one of op or query`,
      };
      preflighted.push(prefix);
      return;
    }
    const kind: "op" | "query" = hasOp ? "op" : "query";
    prefix.kind = kind;
    const name = kind === "op" ? step.op : step.query;
    if (typeof surfaceId !== "string" || surfaceId.length === 0) {
      prefix.error = {
        code: "VALIDATION",
        message: `batch step ${index} requires a surface`,
      };
      preflighted.push(prefix);
      return;
    }
    if (typeof name !== "string" || name.trim().length === 0) {
      prefix.error = {
        code: "VALIDATION",
        message: `batch step ${index} requires a non-empty ${kind}`,
      };
      preflighted.push(prefix);
      return;
    }
    prefix.op = name;

    const stepValidation = validateEnvelope(
      { v: DCP_VERSION, kind: "batch", steps: [rawStep] },
      "batch",
      limits
    );
    if (!stepValidation.valid) {
      const first = stepValidation.issues[0];
      prefix.error = {
        code: first?.code ?? "VALIDATION",
        message: `batch step ${index} validation failed`,
        details: {
          stepIndex: index,
          issues: stepValidation.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
            code: issue.code,
          })),
        },
      };
      preflighted.push(prefix);
      return;
    }
    if (step.expect !== undefined && typeof deps.resolveRevision !== "function") {
      prefix.error = {
        code: "CAPABILITY_UNAVAILABLE",
        message: `batch step ${index} requires a revision resolver`,
        details: { stepIndex: index, reason: "REVISION_RESOLVER_UNAVAILABLE" },
      };
      preflighted.push(prefix);
      return;
    }
    if (step.idem !== undefined && !deps.idempotencyStore) {
      prefix.error = {
        code: "CAPABILITY_UNAVAILABLE",
        message: `batch step ${index} requires an idempotency store`,
        details: { stepIndex: index, reason: "IDEMPOTENCY_STORE_UNAVAILABLE" },
      };
      preflighted.push(prefix);
      return;
    }

    const registeredSurface = deps.registry.getSurface(surfaceId);
    if (!registeredSurface) {
      prefix.error = {
        code: "UNKNOWN_SURFACE",
        message: `unknown surface ${surfaceId}`,
        details: { stepIndex: index, surface: surfaceId },
      };
      preflighted.push(prefix);
      return;
    }
    const availability = checkSurfaceAvailability(
      registeredSurface.descriptor,
      deps.availability ?? {}
    );
    if (availability) {
      prefix.error = availability;
      preflighted.push(prefix);
      return;
    }

    const registered = stepHandler(kind, surfaceId, name, deps.registry);
    if (!registered) {
      prefix.error = {
        code: kind === "op" ? "UNKNOWN_OP" : "UNKNOWN_QUERY",
        message: `unknown ${kind} ${name} on surface ${surfaceId}`,
        details: { stepIndex: index, surface: surfaceId, [kind]: name },
      };
      preflighted.push(prefix);
      return;
    }
    prefix.descriptor = registered.descriptor;
    prefix.handler = registered.handler;

    const args = step.args === undefined ? {} : step.args;
    if (!isPlainObject(args)) {
      prefix.error = {
        code: "VALIDATION",
        message: `batch step ${index} args must be a JSON object`,
      };
      preflighted.push(prefix);
      return;
    }
    const argsSchema =
      kind === "op"
        ? (registered.descriptor as ControlOpDescriptor).args
        : (registered.descriptor as ControlQueryDescriptor).args;
    if (kind === "op" || argsSchema !== undefined) {
      const validation = validateArgs(argsSchema, args);
      if (!validation.valid) {
        prefix.error = {
          code: "VALIDATION",
          message: `batch step ${index} (${name}) args validation failed`,
          details: {
            stepIndex: index,
            issues: validation.errors.map((issue) => ({
              path: issue.path,
              message: issue.message,
            })),
          },
        };
        preflighted.push(prefix);
        return;
      }
    }

    const riskTier = descriptorRiskTier(
      kind,
      registered.descriptor,
      registeredSurface.descriptor.tier
    );
    const targetTags = [
      ...(registeredSurface.descriptor.tags ?? []),
      ...riskTier.tags,
    ];
    const decision = evaluator.decide({
      principal: deps.principal ?? "",
      tenant: deps.tenant,
      workspace: deps.workspace,
      session: deps.session,
      channel,
      op: {
        surface: surfaceId,
        name,
        kind,
        risk: riskTier.risk,
        tier: riskTier.tier as ControlOpDescriptor["tier"],
        tags: targetTags,
      },
      args,
      target: typeof step.target === "string" ? step.target : undefined,
    });
    prefix.decision = decision;
    prefix.allowed = decision.allow;
    if (!decision.allow) {
      prefix.error = {
        code: "POLICY_DENIED",
        message: decision.reason,
        details: {
          stepIndex: index,
          policyRev: decision.policyRev,
          reasonCode: decision.reasonCode,
          profileId: decision.profileId,
          entry: decision.entry,
        },
      };
      preflighted.push(prefix);
      return;
    }

    prefix.valid = true;
    prefix.requiresApproval = requiresHumanApproval(registered.descriptor);
    if (prefix.requiresApproval && firstApprovalIndex === -1) {
      firstApprovalIndex = index;
      firstApproval = {
        stepIndex: index,
        surface: surfaceId,
        op: name,
        risk: riskTier.risk,
        policyRev: decision.policyRev,
      };
    }
    preflighted.push(prefix);
  });

  const hardErrorStep = preflighted.find((step) => step.error !== undefined);
  if (hardErrorStep) {
    return {
      ok: false,
      steps: preflighted,
      error: hardErrorStep.error,
      approvalRequired: firstApproval,
      stopAtIndex: hardErrorStep.index,
      executablePrefix: 0,
      atomic: atomicRequested,
      atomicSupported,
    };
  }

  if (firstApprovalIndex !== -1 && firstApproval) {
    return {
      ok: false,
      steps: preflighted,
      error: {
        code: "APPROVAL_REQUIRED",
        message: `batch step ${firstApproval.stepIndex} (${firstApproval.op}) requires human approval`,
        details: {
          stepIndex: firstApproval.stepIndex,
          surface: firstApproval.surface,
          op: firstApproval.op,
          risk: firstApproval.risk,
          policyRev: firstApproval.policyRev,
        },
      },
      approvalRequired: firstApproval,
      stopAtIndex: firstApprovalIndex,
      executablePrefix: firstApprovalIndex,
      atomic: atomicRequested,
      atomicSupported,
    };
  }

  return {
    ok: true,
    steps: preflighted,
    executablePrefix: preflighted.length,
    atomic: atomicRequested,
    atomicSupported,
  };
}

/**
 * @description Result of executing a batch request.
 * @summary Reports overall success, collected results, completed count, partial
 * execution flag, step preflight records, error and approval details, and
 * runtime errors.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface BatchExecutionResult {
  ok: boolean;
  results: unknown[];
  completed: number;
  partial: boolean;
  steps: BatchStepPreflight[];
  error?: ControlErrorInfo;
  approvalRequired?: BatchApprovalRequired;
  runtimeErrors?: ControlErrorInfo[];
}

/**
 * @description Executes the executable prefix of a batch request.
 * @summary Runs preflight first, then invokes each authorized step handler
 * sequentially with a shared execution context. Honors `stopOnError` (default
 * true), enforces each step's `timeoutMs` by aborting and raising `TIMEOUT`,
 * checks `expect.rev` through `resolveRevision` before invoking the handler, and
 * wraps `idem` steps with `executeIdempotent` using `idempotencyStore` and
 * `idempotencyNow`. Records runtime errors as control error information and
 * reports partial execution and approval requirements.
 *
 * @param {ControlBatchEnvelope} request Batch request to execute.
 * @param {ControlBatchPreflightDeps} deps Registry, policy, and runtime context.
 * @returns {Promise<BatchExecutionResult>} Batch execution result.
 * @function executeBatch
 * @memberOf module:integrations.control
 */
export async function executeBatch(
  request: ControlBatchEnvelope,
  deps: ControlBatchPreflightDeps
): Promise<BatchExecutionResult> {
  const limits = normalizeLimits(deps.limits ?? deps.registry.getLimits());
  try {
    assertValidEnvelope(request, "batch", limits);
  } catch (error) {
    return {
      ok: false,
      results: [],
      completed: 0,
      partial: false,
      steps: [],
      error: toControlError(error).toInfo(),
    };
  }
  const preflight = preflightBatch(request, deps);
  if (!preflight.ok && preflight.executablePrefix === 0) {
    return {
      ok: false,
      results: [],
      completed: 0,
      partial: false,
      steps: preflight.steps,
      error: preflight.error,
      approvalRequired: preflight.approvalRequired,
    };
  }
  const channel: ControlChannel = deps.channel ?? "tool";
  const stopOnError = request.stopOnError !== false;
  const results: unknown[] = [];
  const runtimeErrors: ControlErrorInfo[] = [];
  const steps = request.steps;

  for (let index = 0; index < preflight.executablePrefix; index += 1) {
    const pre = preflight.steps[index];
    const step = steps[index];
    if (!pre || !pre.handler) {
      const error: ControlErrorInfo = {
        code: "CAPABILITY_UNAVAILABLE",
        message: `batch step ${index} handler is unavailable`,
      };
      if (stopOnError) {
        return {
          ok: false,
          results,
          completed: results.length,
          partial: results.length > 0,
          steps: preflight.steps,
          error,
          approvalRequired: preflight.approvalRequired,
        };
      }
      runtimeErrors.push(error);
      continue;
    }
    const ctx: ControlExecutionContext = {
      principal: deps.principal,
      tenant: deps.tenant,
      workspace: deps.workspace,
      session: deps.session,
      channel,
      policyRev: pre.decision?.policyRev,
      requestId: request.id,
      target: step.target,
      stepIndex: index,
      expectedRev: step.expect?.rev,
    };
    const runStep = async (): Promise<unknown> => {
      const controller = new AbortController();
      ctx.signal = controller.signal;
      const invoke = async (): Promise<unknown> => {
        if (step.expect?.rev !== undefined) {
          if (typeof deps.resolveRevision !== "function") {
            throw controlError(
              "CAPABILITY_UNAVAILABLE",
              `batch step ${index} requires a revision resolver`,
              { stepIndex: index, reason: "REVISION_RESOLVER_UNAVAILABLE" }
            );
          }
          const current = await deps.resolveRevision({
            surface: pre.surface,
            op: pre.op,
            kind: pre.kind === "query" ? "query" : "op",
            target: step.target,
            stepIndex: index,
            step,
            context: ctx,
          });
          assertRevision(step.expect.rev, current);
        }
        return await pre.handler!(
          (step.args ?? {}) as Record<string, unknown>,
          ctx
        );
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const execution = invoke();
        if (step.timeoutMs === undefined) {
          return await execution;
        }
        const timeoutMs = step.timeoutMs;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              controlError("TIMEOUT", `batch step ${index} timed out`, {
                stepIndex: index,
                timeoutMs,
              })
            );
          }, timeoutMs);
        });
        return await Promise.race([execution, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    try {
      let rawResult: unknown;
      if (step.idem !== undefined) {
        if (!deps.idempotencyStore) {
          throw controlError(
            "CAPABILITY_UNAVAILABLE",
            `batch step ${index} requires an idempotency store`,
            { stepIndex: index, reason: "IDEMPOTENCY_STORE_UNAVAILABLE" }
          );
        }
        const idempotent = await executeIdempotent({
          key: step.idem,
          store: deps.idempotencyStore,
          request: {
            session: deps.session ?? request.session,
            surface: pre.surface,
            op: pre.op,
            target: step.target,
            args: step.args ?? {},
          },
          now: deps.idempotencyNow,
          execute: runStep,
        });
        rawResult = idempotent.result;
      } else {
        rawResult = await runStep();
      }
      const projected = projectResult(rawResult, {
        view: step.return?.view,
        fields: step.return?.fields,
        limits,
      });
      results.push(projected);
    } catch (error) {
      const info = toControlError(error).toInfo();
      runtimeErrors.push(info);
      if (stopOnError) {
        return {
          ok: false,
          results,
          completed: results.length,
          partial: results.length > 0,
          steps: preflight.steps,
          error: info,
          approvalRequired: preflight.approvalRequired,
          runtimeErrors,
        };
      }
    }
  }

  if (preflight.approvalRequired) {
    return {
      ok: false,
      results,
      completed: results.length,
      partial: results.length > 0,
      steps: preflight.steps,
      error: preflight.error,
      approvalRequired: preflight.approvalRequired,
      runtimeErrors: runtimeErrors.length > 0 ? runtimeErrors : undefined,
    };
  }
  if (runtimeErrors.length > 0) {
    return {
      ok: false,
      results,
      completed: results.length,
      partial: results.length > 0,
      steps: preflight.steps,
      error: runtimeErrors[0],
      runtimeErrors,
    };
  }
  return {
    ok: true,
    results,
    completed: results.length,
    partial: false,
    steps: preflight.steps,
  };
}

/**
 * @description Input used to create an approval binding.
 * @summary Policy revision, surface, operation, optional target, revision, and
 * arguments.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface ApprovalBindingInput {
  policyRev: string;
  surface: string;
  op: string;
  target?: string;
  rev?: number;
  args?: unknown;
}

/**
 * @description Creates a single-use approval binding for an operation.
 * @summary Validates required identifiers and revision, and computes a SHA-256
 * digest of canonicalized arguments when args are provided.
 *
 * @param {ApprovalBindingInput} input Approval binding inputs.
 * @returns {ControlApprovalBinding} Immutable single-use approval binding.
 * @throws {ControlError} With code `VALIDATION` for missing or invalid inputs.
 * @function createApprovalBinding
 * @memberOf module:integrations.control
 */
export function createApprovalBinding(
  input: ApprovalBindingInput
): ControlApprovalBinding {
  if (!input || typeof input.policyRev !== "string" || input.policyRev.trim().length === 0) {
    throw controlError("VALIDATION", "approval binding requires policyRev");
  }
  if (typeof input.surface !== "string" || input.surface.trim().length === 0) {
    throw controlError("VALIDATION", "approval binding requires surface");
  }
  if (typeof input.op !== "string" || input.op.trim().length === 0) {
    throw controlError("VALIDATION", "approval binding requires op");
  }
  if (
    input.rev !== undefined &&
    (!Number.isInteger(input.rev) || input.rev < 0)
  ) {
    throw controlError("VALIDATION", "approval binding rev must be a non-negative integer");
  }
  const binding: ControlApprovalBinding = {
    policyRev: input.policyRev,
    surface: input.surface,
    op: input.op,
    singleUse: true,
  };
  if (input.target !== undefined) binding.target = input.target;
  if (input.rev !== undefined) binding.rev = input.rev;
  if (input.args !== undefined) {
    binding.argsDigest = createHash("sha256")
      .update(canonicalJson(input.args))
      .digest("hex");
  }
  return binding;
}

