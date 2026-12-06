import { SandboxEscalationError } from "./errors";
import type { SandboxMode } from "./types";

export const WIDER_MODES: Record<string, readonly SandboxMode[]> = {
  "read-only": ["workspace-write", "danger-full-access"],
  "workspace-write": ["danger-full-access"],
};

export const ESCALATION_TARGETS: readonly SandboxMode[] = [
  "workspace-write",
  "danger-full-access",
];

export function validateEscalationArgs(
  sandboxPermissions: string | undefined,
  justification: string | undefined
): void {
  if (sandboxPermissions !== undefined && justification === undefined) {
    throw new SandboxEscalationError(
      "invalid escalation: sandbox_permissions requires a justification",
      "SANDBOX_ESCALATION_INVALID_ARGUMENT"
    );
  }
  if (justification !== undefined && sandboxPermissions === undefined) {
    throw new SandboxEscalationError(
      "invalid escalation: justification is only valid together with sandbox_permissions",
      "SANDBOX_ESCALATION_INVALID_ARGUMENT"
    );
  }
  if (justification !== undefined && justification.trim().length === 0) {
    throw new SandboxEscalationError(
      "invalid justification: expected a non-empty sentence",
      "SANDBOX_ESCALATION_INVALID_ARGUMENT"
    );
  }
}

export function sandboxDenialMarker(mode: SandboxMode): string {
  return `[sandbox: file access denied under ${mode} mode]`;
}

export function escalationHintMarker(subject: string): string {
  return `[sandbox: escalation available - retry this exact ${subject} once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`;
}

export function sandboxPermissionsDescription(subject: string): string {
  return `The narrowest wider sandbox mode for a one-shot retry of the exact ${subject} the sandbox just denied; the retry asks the user for approval.`;
}

export type EscalationOutcome =
  | "allowed-once"
  | "rejected"
  | "cancelled"
  | "unavailable";

export interface EscalationApprover<A = object, C = string> {
  request(req: {
    agent: A;
    toolName: string;
    callId: C;
    reason: string;
    displayReason?: { readonly en: string; readonly [locale: string]: string };
    signal?: AbortSignal;
  }): Promise<EscalationOutcome>;
}

export interface EscalationApproval<A = object, C = string> {
  approver: EscalationApprover<A, C> | undefined;
  agent: A | undefined;
  callId: C;
  toolName: string;
  signal?: AbortSignal;
}

export interface EscalationRequest {
  requestedMode: string;
  justification: string;
  effectiveMode: SandboxMode;
  subject: string;
}

function assertNever(value: never, label: string): never {
  throw new SandboxEscalationError(
    `unknown ${label}: ${String(value)}`,
    "SANDBOX_ESCALATION_INVALID_ARGUMENT"
  );
}

export async function approveEscalation<A, C>(
  request: EscalationRequest,
  approval: EscalationApproval<A, C>
): Promise<SandboxMode> {
  const { requestedMode: mode, effectiveMode, justification, subject } = request;
  if (
    mode === effectiveMode ||
    (WIDER_MODES[mode] ?? []).includes(effectiveMode)
  ) {
    return effectiveMode;
  }
  if (!(WIDER_MODES[effectiveMode] ?? []).includes(mode as SandboxMode)) {
    throw new SandboxEscalationError(
      `unsupported sandbox escalation from "${effectiveMode}" to "${mode}"`,
      "SANDBOX_ESCALATION_INVALID_ARGUMENT"
    );
  }
  if (approval.approver === undefined) {
    throw new SandboxEscalationError(
      `sandbox escalation to "${mode}" requires approval, but no approval service is composed`,
      "SANDBOX_ESCALATION_UNAVAILABLE"
    );
  }
  if (approval.agent === undefined) {
    throw new SandboxEscalationError(
      `sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`,
      "SANDBOX_ESCALATION_UNAVAILABLE"
    );
  }
  const outcome = await approval.approver.request({
    agent: approval.agent,
    toolName: approval.toolName,
    callId: approval.callId,
    reason: `escalate sandbox to ${mode}: ${justification}`,
    displayReason: {
      en: `Escalate sandbox to ${mode}: ${justification}`,
    },
    ...(approval.signal ? { signal: approval.signal } : {}),
  });
  switch (outcome) {
    case "allowed-once":
      return mode as SandboxMode;
    case "rejected":
      throw new SandboxEscalationError(
        `the user rejected escalating this ${subject} to "${mode}"; it stays denied, so stop and explain instead of working around it`,
        "SANDBOX_ESCALATION_REJECTED"
      );
    case "cancelled":
      approval.signal?.throwIfAborted();
      throw new SandboxEscalationError(
        `approval for escalating to "${mode}" was cancelled`,
        "SANDBOX_ESCALATION_CANCELLED"
      );
    case "unavailable":
      throw new SandboxEscalationError(
        `sandbox escalation to "${mode}" requires approval, but no approval channel is available`,
        "SANDBOX_ESCALATION_UNAVAILABLE"
      );
    default:
      return assertNever(outcome, "EscalationOutcome");
  }
}
