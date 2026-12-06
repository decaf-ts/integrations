// JSON-safe contracts for the reusable Agent-to-Agent (A2A) client (P2-04).
// Nothing here holds a live transport, socket, or secret value.

export type A2AProtocolVersion = "0.3" | "1.0";

export const A2A_PROTOCOL_VERSIONS: readonly A2AProtocolVersion[] = [
  "0.3",
  "1.0",
];

export type A2ARequestCredentialsMode = "omit" | "same-origin" | "include";

export const A2A_REQUEST_CREDENTIAL_MODES: readonly A2ARequestCredentialsMode[] =
  ["omit", "same-origin", "include"];

export const A2A_DEFAULT_CARD_PATH = ".well-known/agent-card.json";
export const A2A_DEFAULT_TIMEOUT_MS = 30_000;
export const A2A_DEFAULT_RETRIES = 2;
export const A2A_DEFAULT_BACKOFF_MS = 250;
export const A2A_DEFAULT_MAX_BACKOFF_MS = 4_000;
export const A2A_MAX_NAME_LENGTH = 200;

export type A2AMessageRole = "user" | "agent";

export interface A2ATextPart {
  kind: "text";
  text: string;
  metadata?: Record<string, unknown>;
}

export interface A2ADataPart {
  kind: "data";
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface A2AFilePart {
  kind: "file";
  file: {
    name?: string;
    mimeType?: string;
    uri?: string;
    bytes?: string;
  };
  metadata?: Record<string, unknown>;
}

export type A2APart = A2ATextPart | A2ADataPart | A2AFilePart;

export interface A2AMessage {
  role: A2AMessageRole;
  parts: A2APart[];
  messageId?: string;
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
}

export type A2ATaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "canceled"
  | "failed"
  | "unknown";

export const A2A_TASK_STATES: readonly A2ATaskState[] = [
  "submitted",
  "working",
  "input-required",
  "completed",
  "canceled",
  "failed",
  "unknown",
];

export interface A2ATaskStatus {
  state: A2ATaskState;
  message?: A2AMessage;
  timestamp?: string;
}

export interface A2AArtifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts: A2APart[];
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId?: string;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export interface A2ASendResult {
  task?: A2ATask;
  message?: A2AMessage;
}

export interface A2AAgentSkill {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2AAgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  stateTransitionHistory?: boolean;
}

export interface A2AAgentCard {
  name: string;
  description?: string;
  url?: string;
  version?: string;
  protocolVersion?: A2AProtocolVersion;
  capabilities?: A2AAgentCapabilities;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  skills?: A2AAgentSkill[];
  metadata?: Record<string, unknown>;
}

export interface A2AAgentConfig {
  id?: string;
  name: string;
  description?: string;
  url: string;
  protocolVersion?: A2AProtocolVersion;
  cardPath?: string;
  headers?: Record<string, string>;
  credentialRef?: Record<string, unknown>;
  retries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  credentials?: A2ARequestCredentialsMode;
  metadata?: Record<string, unknown>;
}

export interface A2AResourceDescriptor {
  type: "mastra.a2a";
  id?: string;
  name: string;
  description?: string;
  url: string;
  cardUrl: string;
  protocolVersion: A2AProtocolVersion;
  credentials?: A2ARequestCredentialsMode;
  capabilities?: A2AAgentCapabilities;
  skills?: A2AAgentSkill[];
  cardResolved: boolean;
  metadata?: Record<string, unknown>;
}

export interface A2AScope {
  owner?: string;
  namespace?: string;
}

export interface A2AJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface A2AJsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface A2AJsonRpcResponse<R = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: R;
  error?: A2AJsonRpcError | null;
}

export interface A2ASendMessageParams {
  message: A2AMessage;
  configuration?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface A2ATaskQueryParams {
  id: string;
  historyLength?: number;
}

export interface A2ATaskIdParams {
  id: string;
}

export interface A2AOperationOptions {
  signal?: AbortSignal;
}

export interface A2AClientOptions {
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  credentials?: A2ARequestCredentialsMode;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  allowPrivateHosts?: boolean;
  signal?: AbortSignal;
}
