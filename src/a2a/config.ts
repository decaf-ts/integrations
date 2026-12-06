// Normalization and projection for A2A agent bindings (P2-04). Validation is
// fail-closed: a missing/invalid endpoint, an unsupported protocol version, or
// an unauthorized destination is rejected before any transport is bound.

import { isBlockedHostname } from "../web/allowlist";
import { A2AValidationError } from "./errors";
import {
  A2A_DEFAULT_BACKOFF_MS,
  A2A_DEFAULT_CARD_PATH,
  A2A_DEFAULT_MAX_BACKOFF_MS,
  A2A_DEFAULT_RETRIES,
  A2A_DEFAULT_TIMEOUT_MS,
  A2A_MAX_NAME_LENGTH,
  A2A_PROTOCOL_VERSIONS,
  A2A_REQUEST_CREDENTIAL_MODES,
  A2A_TASK_STATES,
  type A2AAgentCapabilities,
  type A2AAgentCard,
  type A2AAgentConfig,
  type A2AAgentSkill,
  type A2AArtifact,
  type A2AMessage,
  type A2AMessageRole,
  type A2APart,
  type A2AProtocolVersion,
  type A2ARequestCredentialsMode,
  type A2AResourceDescriptor,
  type A2ATask,
  type A2ATaskState,
} from "./types";

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveIntegerOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isFinite(numeric) &&
    Number.isInteger(numeric) &&
    numeric > 0
    ? numeric
    : undefined;
}

function nonNegativeIntegerOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isFinite(numeric) &&
    Number.isInteger(numeric) &&
    numeric >= 0
    ? numeric
    : undefined;
}

function stringRecordOf(value: unknown): Record<string, string> | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string" && key.trim() !== "") result[key] = entry;
  }
  return Object.keys(result).length ? result : undefined;
}

function stringListOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return list.length ? list : undefined;
}

export function assertA2AUrl(
  rawUrl: unknown,
  options: { allowPrivateHosts?: boolean } = {}
): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new A2AValidationError("A2A agent requires a non-empty url");
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new A2AValidationError(
      `A2A agent url '${rawUrl}' is not a valid URL`
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new A2AValidationError(
      `A2A agent url must use http(s), got '${url.protocol}'`
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new A2AValidationError(
      "A2A agent url must not embed credentials"
    );
  }
  if (
    options.allowPrivateHosts !== true &&
    isBlockedHostname(url.hostname)
  ) {
    throw new A2AValidationError(
      `A2A agent host '${url.hostname}' is a private, loopback, or link-local destination and is not explicitly allowed`
    );
  }
  return url;
}

export function a2aCardUrlFor(url: string, cardPath?: string): string {
  const path = cardPath === undefined ? A2A_DEFAULT_CARD_PATH : cardPath;
  return new URL(path, url).toString();
}

export function normalizeA2AAgentConfig(
  input: A2AAgentConfig,
  options: { allowPrivateHosts?: boolean } = {}
): A2AAgentConfig {
  const url = assertA2AUrl(input.url, options).toString();
  const hostname = new URL(url).hostname;
  const name = textOf(input.name) ?? hostname;
  if (name.length > A2A_MAX_NAME_LENGTH) {
    throw new A2AValidationError(
      `A2A agent name exceeds ${A2A_MAX_NAME_LENGTH} characters`
    );
  }
  const protocolVersion = (input.protocolVersion ??
    "0.3") as A2AProtocolVersion;
  if (!A2A_PROTOCOL_VERSIONS.includes(protocolVersion)) {
    throw new A2AValidationError(
      `A2A protocol version '${String(protocolVersion)}' is not supported`
    );
  }
  const credentials = (input.credentials ??
    "same-origin") as A2ARequestCredentialsMode;
  if (!A2A_REQUEST_CREDENTIAL_MODES.includes(credentials)) {
    throw new A2AValidationError(
      `A2A credentials mode '${String(credentials)}' is not supported`
    );
  }
  const retries = nonNegativeIntegerOf(input.retries);
  if (input.retries !== undefined && retries === undefined) {
    throw new A2AValidationError("A2A retries must be a non-negative integer");
  }
  const timeoutMs = positiveIntegerOf(input.timeoutMs);
  if (input.timeoutMs !== undefined && timeoutMs === undefined) {
    throw new A2AValidationError("A2A timeoutMs must be a positive integer");
  }
  const backoffMs = nonNegativeIntegerOf(input.backoffMs);
  if (input.backoffMs !== undefined && backoffMs === undefined) {
    throw new A2AValidationError("A2A backoffMs must be a non-negative integer");
  }
  const maxBackoffMs = nonNegativeIntegerOf(input.maxBackoffMs);
  if (input.maxBackoffMs !== undefined && maxBackoffMs === undefined) {
    throw new A2AValidationError(
      "A2A maxBackoffMs must be a non-negative integer"
    );
  }
  const id = textOf(input.id);
  const description = textOf(input.description);
  const cardPath = input.cardPath === "" ? "" : textOf(input.cardPath);
  const headers = stringRecordOf(input.headers);
  const credentialRef = recordOf(input.credentialRef);
  const metadata = recordOf(input.metadata);
  return {
    ...(id ? { id } : {}),
    name,
    ...(description ? { description } : {}),
    url,
    protocolVersion,
    ...(cardPath !== undefined ? { cardPath } : {}),
    ...(headers ? { headers } : {}),
    ...(credentialRef ? { credentialRef: { ...credentialRef } } : {}),
    retries: retries ?? A2A_DEFAULT_RETRIES,
    backoffMs: backoffMs ?? A2A_DEFAULT_BACKOFF_MS,
    maxBackoffMs: maxBackoffMs ?? A2A_DEFAULT_MAX_BACKOFF_MS,
    timeoutMs: timeoutMs ?? A2A_DEFAULT_TIMEOUT_MS,
    credentials,
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

export function a2aAgentConfigFromParameters(
  parameters: Record<string, unknown> | undefined,
  nodeId: string
): A2AAgentConfig {
  const params = parameters ?? {};
  const url =
    textOf(params["url"]) ??
    textOf(params["agentUrl"]) ??
    textOf(params["endpoint"]);
  const name =
    textOf(params["name"]) ??
    textOf(params["agentName"]) ??
    nodeId;
  const id =
    textOf(params["agentId"]) ??
    textOf(params["a2aAgentId"]) ??
    textOf(params["id"]);
  const headers = stringRecordOf(params["headers"]);
  const metadata = recordOf(params["metadata"]);
  return {
    ...(id ? { id } : {}),
    name,
    ...(textOf(params["description"])
      ? { description: textOf(params["description"]) as string }
      : {}),
    url: url ?? "",
    ...(textOf(params["protocolVersion"])
      ? {
          protocolVersion: textOf(
            params["protocolVersion"]
          ) as A2AProtocolVersion,
        }
      : {}),
    ...(params["cardPath"] !== undefined
      ? { cardPath: String(params["cardPath"]) }
      : {}),
    ...(headers ? { headers } : {}),
    ...(recordOf(params["credentialRef"])
      ? { credentialRef: { ...recordOf(params["credentialRef"]) } }
      : {}),
    ...(nonNegativeIntegerOf(params["retries"]) !== undefined
      ? { retries: nonNegativeIntegerOf(params["retries"]) as number }
      : {}),
    ...(positiveIntegerOf(params["timeoutMs"]) !== undefined
      ? { timeoutMs: positiveIntegerOf(params["timeoutMs"]) as number }
      : {}),
    ...(nonNegativeIntegerOf(params["backoffMs"]) !== undefined
      ? { backoffMs: nonNegativeIntegerOf(params["backoffMs"]) as number }
      : {}),
    ...(nonNegativeIntegerOf(params["maxBackoffMs"]) !== undefined
      ? { maxBackoffMs: nonNegativeIntegerOf(params["maxBackoffMs"]) as number }
      : {}),
    ...(textOf(params["credentials"])
      ? { credentials: textOf(params["credentials"]) as A2ARequestCredentialsMode }
      : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

export function mergeA2AAgentConfig(
  base: A2AAgentConfig,
  overrides: Partial<A2AAgentConfig>
): A2AAgentConfig {
  return {
    ...base,
    ...overrides,
    headers: overrides.headers ?? base.headers,
    credentialRef: overrides.credentialRef ?? base.credentialRef,
    metadata: {
      ...(base.metadata ?? {}),
      ...(overrides.metadata ?? {}),
    },
  };
}

function skillOf(value: unknown): A2AAgentSkill | undefined {
  const record = recordOf(value);
  const id = record ? textOf(record["id"]) : undefined;
  if (!record || !id) return undefined;
  const name = textOf(record["name"]) ?? id;
  return {
    id,
    name,
    ...(textOf(record["description"])
      ? { description: textOf(record["description"]) as string }
      : {}),
    ...(stringListOf(record["tags"])
      ? { tags: stringListOf(record["tags"]) as string[] }
      : {}),
    ...(stringListOf(record["examples"])
      ? { examples: stringListOf(record["examples"]) as string[] }
      : {}),
    ...(stringListOf(record["inputModes"])
      ? { inputModes: stringListOf(record["inputModes"]) as string[] }
      : {}),
    ...(stringListOf(record["outputModes"])
      ? { outputModes: stringListOf(record["outputModes"]) as string[] }
      : {}),
  };
}

export function a2aAgentCardFromJson(value: unknown): A2AAgentCard {
  const record = recordOf(value);
  if (!record) {
    throw new A2AValidationError("A2A agent card must be a JSON object");
  }
  const name = textOf(record["name"]);
  if (!name) {
    throw new A2AValidationError("A2A agent card requires a non-empty name");
  }
  const capabilitiesRecord = recordOf(record["capabilities"]);
  const capabilities: A2AAgentCapabilities | undefined = capabilitiesRecord
    ? {
        ...(typeof capabilitiesRecord["streaming"] === "boolean"
          ? { streaming: capabilitiesRecord["streaming"] }
          : {}),
        ...(typeof capabilitiesRecord["pushNotifications"] === "boolean"
          ? { pushNotifications: capabilitiesRecord["pushNotifications"] }
          : {}),
        ...(typeof capabilitiesRecord["stateTransitionHistory"] === "boolean"
          ? {
              stateTransitionHistory:
                capabilitiesRecord["stateTransitionHistory"],
            }
          : {}),
      }
    : undefined;
  const skills = Array.isArray(record["skills"])
    ? (record["skills"]
        .map((entry) => skillOf(entry))
        .filter((entry): entry is A2AAgentSkill => entry !== undefined))
    : undefined;
  const skillsOut = skills && skills.length ? skills : undefined;
  const protocol = textOf(record["protocolVersion"]);
  const metadata = recordOf(record["metadata"]);
  return {
    name,
    ...(textOf(record["description"])
      ? { description: textOf(record["description"]) as string }
      : {}),
    ...(textOf(record["url"]) ? { url: textOf(record["url"]) as string } : {}),
    ...(textOf(record["version"])
      ? { version: textOf(record["version"]) as string }
      : {}),
    ...(protocol && A2A_PROTOCOL_VERSIONS.includes(protocol as A2AProtocolVersion)
      ? { protocolVersion: protocol as A2AProtocolVersion }
      : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(stringListOf(record["defaultInputModes"])
      ? {
          defaultInputModes: stringListOf(
            record["defaultInputModes"]
          ) as string[],
        }
      : {}),
    ...(stringListOf(record["defaultOutputModes"])
      ? {
          defaultOutputModes: stringListOf(
            record["defaultOutputModes"]
          ) as string[],
        }
      : {}),
    ...(skillsOut ? { skills: skillsOut } : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

export function a2aResourceDescriptorOf(
  config: A2AAgentConfig,
  card?: A2AAgentCard | null
): A2AResourceDescriptor {
  const protocolVersion = (config.protocolVersion ??
    "0.3") as A2AProtocolVersion;
  return {
    type: "mastra.a2a",
    ...(config.id ? { id: config.id } : {}),
    name: card?.name ?? config.name,
    ...(card?.description ?? config.description
      ? { description: (card?.description ?? config.description) as string }
      : {}),
    url: config.url,
    cardUrl: a2aCardUrlFor(config.url, config.cardPath),
    protocolVersion,
    ...(config.credentials ? { credentials: config.credentials } : {}),
    ...(card?.capabilities ? { capabilities: { ...card.capabilities } } : {}),
    ...(card?.skills
      ? { skills: card.skills.map((skill) => ({ ...skill })) }
      : {}),
    cardResolved: Boolean(card),
    ...(config.metadata ? { metadata: { ...config.metadata } } : {}),
  };
}

function partOf(value: unknown): A2APart | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const kind = textOf(record["kind"]);
  if (kind === "text") {
    const text = typeof record["text"] === "string" ? record["text"] : undefined;
    return text === undefined ? undefined : { kind: "text", text };
  }
  if (kind === "data") {
    const data = recordOf(record["data"]);
    return data ? { kind: "data", data: { ...data } } : undefined;
  }
  if (kind === "file") {
    const file = recordOf(record["file"]);
    if (!file) return undefined;
    return {
      kind: "file",
      file: {
        ...(textOf(file["name"]) ? { name: textOf(file["name"]) as string } : {}),
        ...(textOf(file["mimeType"])
          ? { mimeType: textOf(file["mimeType"]) as string }
          : {}),
        ...(textOf(file["uri"]) ? { uri: textOf(file["uri"]) as string } : {}),
        ...(typeof file["bytes"] === "string" ? { bytes: file["bytes"] } : {}),
      },
    };
  }
  return undefined;
}

export function a2aMessageOf(
  input: string | A2AMessage,
  role: A2AMessageRole = "user"
): A2AMessage {
  if (typeof input === "string") {
    if (input.trim() === "") {
      throw new A2AValidationError("A2A message requires non-empty text");
    }
    return { role, parts: [{ kind: "text", text: input }] };
  }
  const record = recordOf(input);
  if (!record) {
    throw new A2AValidationError("A2A message must be text or a message object");
  }
  const parts = Array.isArray(record["parts"])
    ? (record["parts"]
        .map((entry) => partOf(entry))
        .filter((entry): entry is A2APart => entry !== undefined))
    : [];
  if (parts.length === 0) {
    throw new A2AValidationError("A2A message requires at least one part");
  }
  const messageRole =
    textOf(record["role"]) === "agent" ? "agent" : role;
  const metadata = recordOf(record["metadata"]);
  return {
    role: messageRole,
    parts,
    ...(textOf(record["messageId"])
      ? { messageId: textOf(record["messageId"]) as string }
      : {}),
    ...(textOf(record["taskId"])
      ? { taskId: textOf(record["taskId"]) as string }
      : {}),
    ...(textOf(record["contextId"])
      ? { contextId: textOf(record["contextId"]) as string }
      : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

function taskStateOf(value: unknown): A2ATaskState {
  const state = textOf(value);
  return state && (A2A_TASK_STATES as readonly string[]).includes(state)
    ? (state as A2ATaskState)
    : "unknown";
}

function artifactOf(value: unknown): A2AArtifact | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const parts = Array.isArray(record["parts"])
    ? (record["parts"]
        .map((entry) => partOf(entry))
        .filter((entry): entry is A2APart => entry !== undefined))
    : [];
  if (parts.length === 0) return undefined;
  return {
    parts,
    ...(textOf(record["artifactId"])
      ? { artifactId: textOf(record["artifactId"]) as string }
      : {}),
    ...(textOf(record["name"])
      ? { name: textOf(record["name"]) as string }
      : {}),
    ...(textOf(record["description"])
      ? { description: textOf(record["description"]) as string }
      : {}),
  };
}

export function a2aTaskFromJson(value: unknown): A2ATask {
  const record = recordOf(value);
  const id = record ? textOf(record["id"]) : undefined;
  if (!record || !id) {
    throw new A2AValidationError("A2A task requires a non-empty id");
  }
  const statusRecord = recordOf(record["status"]);
  const artifacts = Array.isArray(record["artifacts"])
    ? (record["artifacts"]
        .map((entry) => artifactOf(entry))
        .filter((entry): entry is A2AArtifact => entry !== undefined))
    : [];
  const history = Array.isArray(record["history"])
    ? record["history"]
        .map((entry) => {
          try {
            return a2aMessageOf(entry as A2AMessage, "agent");
          } catch {
            return undefined;
          }
        })
        .filter((entry): entry is A2AMessage => entry !== undefined)
    : [];
  const metadata = recordOf(record["metadata"]);
  return {
    id,
    ...(textOf(record["contextId"])
      ? { contextId: textOf(record["contextId"]) as string }
      : {}),
    status: {
      state: taskStateOf(statusRecord?.["state"]),
      ...(statusRecord && recordOf(statusRecord["message"])
        ? { message: a2aMessageOf(statusRecord["message"] as A2AMessage, "agent") }
        : {}),
      ...(statusRecord && textOf(statusRecord["timestamp"])
        ? { timestamp: textOf(statusRecord["timestamp"]) as string }
        : {}),
    },
    ...(artifacts.length ? { artifacts } : {}),
    ...(history.length ? { history } : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}
