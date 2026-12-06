// Normalization and projection for browser profiles (P2-05). Validation is
// fail-closed: an invalid viewport, timeout, provider, scope, or a private /
// loopback navigation destination (unless explicitly allowed) is rejected
// before any browser is launched.

import { isBlockedHostname } from "../web/allowlist";
import { BrowserValidationError } from "./errors";
import {
  BROWSER_DEFAULT_TIMEOUT_MS,
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_DIMENSION,
  BROWSER_MAX_NAME_LENGTH,
  BROWSER_PROVIDERS,
  BROWSER_SCOPES,
  BROWSER_WAIT_STATES,
  BROWSER_WAIT_UNTIL,
  type BrowserConfig,
  type BrowserProviderId,
  type BrowserResourceDescriptor,
  type BrowserScope,
  type BrowserViewport,
  type BrowserViewportSize,
  type BrowserWaitState,
  type BrowserWaitUntil,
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

function booleanOf(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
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

function positiveNumberOf(value: unknown): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) && numeric > 0
    ? numeric
    : undefined;
}

function stringListOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return list.length ? list : undefined;
}

function viewportDimensionOf(value: unknown, label: string): number {
  const dimension = positiveIntegerOf(value);
  if (dimension === undefined || dimension > BROWSER_MAX_DIMENSION) {
    throw new BrowserValidationError(
      `Browser viewport ${label} must be an integer between 1 and ${BROWSER_MAX_DIMENSION}`
    );
  }
  return dimension;
}

export function normalizeBrowserViewport(value: unknown): BrowserViewport {
  if (value === undefined || value === null) {
    return { ...BROWSER_DEFAULT_VIEWPORT };
  }
  if (value === "window") return "window";
  const record = recordOf(value);
  if (!record) {
    throw new BrowserValidationError(
      "Browser viewport must be 'window' or an object with numeric width and height"
    );
  }
  return {
    width: viewportDimensionOf(record["width"], "width"),
    height: viewportDimensionOf(record["height"], "height"),
  };
}

function assertHttpUrl(rawUrl: unknown, label: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new BrowserValidationError(`${label} must be a non-empty url`);
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new BrowserValidationError(`${label} '${rawUrl}' is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BrowserValidationError(
      `${label} must use http(s), got '${url.protocol}'`
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new BrowserValidationError(`${label} must not embed credentials`);
  }
  return url;
}

/**
 * Validates a navigation destination and blocks private, loopback, and
 * link-local hosts unless the caller explicitly opts in (SSRF guard).
 */
export function assertBrowserUrl(
  rawUrl: unknown,
  options: { allowPrivateHosts?: boolean } = {}
): URL {
  const url = assertHttpUrl(rawUrl, "Browser url");
  if (
    options.allowPrivateHosts !== true &&
    isBlockedHostname(url.hostname)
  ) {
    throw new BrowserValidationError(
      `Browser url host '${url.hostname}' is a private, loopback, or link-local destination and is not explicitly allowed`
    );
  }
  return url;
}

/**
 * Validates a CDP endpoint. Private hosts are intentionally allowed here
 * because local Chrome debugging endpoints are loopback by design; the URL is
 * still required to use a supported WebSocket/HTTP scheme and carry no
 * credentials.
 */
export function assertCdpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    throw new BrowserValidationError("Browser cdpUrl must be a non-empty url");
  }
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new BrowserValidationError(
      `Browser cdpUrl '${rawUrl}' is not a valid URL`
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new BrowserValidationError("Browser cdpUrl must not embed credentials");
  }
  if (
    url.protocol !== "ws:" &&
    url.protocol !== "wss:" &&
    url.protocol !== "http:" &&
    url.protocol !== "https:"
  ) {
    throw new BrowserValidationError(
      `Browser cdpUrl must use ws(s) or http(s), got '${url.protocol}'`
    );
  }
  return url.toString();
}

export function normalizeBrowserConfig(
  input: BrowserConfig,
  options: { allowPrivateHosts?: boolean } = {}
): BrowserConfig {
  const provider = (input.provider ?? "playwright") as BrowserProviderId;
  if (!BROWSER_PROVIDERS.includes(provider)) {
    throw new BrowserValidationError(
      `Browser provider '${String(provider)}' is not supported`
    );
  }
  const name = textOf(input.name) ?? "browser";
  if (name.length > BROWSER_MAX_NAME_LENGTH) {
    throw new BrowserValidationError(
      `Browser name exceeds ${BROWSER_MAX_NAME_LENGTH} characters`
    );
  }
  const headless = input.headless === undefined ? true : input.headless === true;
  const viewport = normalizeBrowserViewport(input.viewport);
  const timeout = input.timeout ?? BROWSER_DEFAULT_TIMEOUT_MS;
  if (positiveIntegerOf(timeout) === undefined) {
    throw new BrowserValidationError(
      "Browser timeout must be a positive integer"
    );
  }
  const cdpUrl =
    input.cdpUrl === undefined ? undefined : assertCdpUrl(input.cdpUrl);
  const requestedScope = (input.scope ??
    (cdpUrl !== undefined ? "shared" : "thread")) as BrowserScope;
  if (!BROWSER_SCOPES.includes(requestedScope)) {
    throw new BrowserValidationError(
      `Browser scope '${String(requestedScope)}' is not supported`
    );
  }
  if (cdpUrl !== undefined && requestedScope === "thread") {
    throw new BrowserValidationError(
      "Browser scope 'thread' cannot be combined with a cdpUrl; use scope 'shared'"
    );
  }
  const scope: BrowserScope = cdpUrl !== undefined ? "shared" : requestedScope;
  const deviceScaleFactor = positiveNumberOf(input.deviceScaleFactor);
  if (
    input.deviceScaleFactor !== undefined &&
    deviceScaleFactor === undefined
  ) {
    throw new BrowserValidationError(
      "Browser deviceScaleFactor must be a positive number"
    );
  }
  const executionPath = textOf(input.executablePath);
  const profilePath = textOf(input.profilePath);
  const locale = textOf(input.locale);
  const timezone = textOf(input.timezone);
  const userAgent = textOf(input.userAgent);
  const args = stringListOf(input.args);
  const id = textOf(input.id);
  const description = textOf(input.description);
  const metadata = recordOf(input.metadata);
  const allowPrivateHosts =
    options.allowPrivateHosts === true || input.allowPrivateHosts === true;
  return {
    ...(id ? { id } : {}),
    name,
    ...(description ? { description } : {}),
    provider,
    headless,
    viewport,
    timeout,
    scope,
    ...(cdpUrl ? { cdpUrl } : {}),
    ...(executionPath ? { executablePath: executionPath } : {}),
    ...(profilePath ? { profilePath } : {}),
    ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
    ...(locale ? { locale } : {}),
    ...(timezone ? { timezone } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(args ? { args } : {}),
    ...(allowPrivateHosts ? { allowPrivateHosts: true } : {}),
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

export function mergeBrowserConfig(
  base: BrowserConfig,
  overrides: Partial<BrowserConfig>
): BrowserConfig {
  return {
    ...base,
    ...overrides,
    viewport: overrides.viewport ?? base.viewport,
    args: overrides.args ?? base.args,
    metadata: {
      ...(base.metadata ?? {}),
      ...(overrides.metadata ?? {}),
    },
  };
}

export function browserConfigFromParameters(
  parameters: Record<string, unknown> | undefined,
  nodeId: string
): BrowserConfig {
  const params = parameters ?? {};
  const id =
    textOf(params["browserId"]) ??
    textOf(params["browserProfileId"]) ??
    textOf(params["id"]);
  const name =
    textOf(params["name"]) ?? textOf(params["browserName"]) ?? nodeId;
  const provider = textOf(params["provider"]);
  const viewportWindow =
    params["viewportWindow"] === true || params["viewport"] === "window";
  const viewportRecord = recordOf(params["viewport"]);
  const width = params["viewportWidth"] ?? params["width"];
  const height = params["viewportHeight"] ?? params["height"];
  const viewport: unknown = viewportWindow
    ? "window"
    : viewportRecord ??
      (width !== undefined || height !== undefined
        ? { width, height }
        : undefined);
  const cdpUrl =
    textOf(params["cdpUrl"]) ??
    textOf(params["wsEndpoint"]) ??
    textOf(params["endpoint"]);
  const scope = textOf(params["scope"]);
  const timeout = params["timeout"] ?? params["timeoutMs"];
  const profilePath =
    textOf(params["profilePath"]) ?? textOf(params["profile"]);
  const executablePath =
    textOf(params["executablePath"]) ?? textOf(params["chromePath"]);
  return {
    ...(id ? { id } : {}),
    name,
    ...(textOf(params["description"])
      ? { description: textOf(params["description"]) as string }
      : {}),
    ...(provider ? { provider: provider as BrowserProviderId } : {}),
    ...(booleanOf(params["headless"]) !== undefined
      ? { headless: booleanOf(params["headless"]) as boolean }
      : {}),
    ...(viewport !== undefined ? { viewport: viewport as BrowserViewport } : {}),
    ...(positiveIntegerOf(timeout) !== undefined
      ? { timeout: positiveIntegerOf(timeout) as number }
      : {}),
    ...(scope ? { scope: scope as BrowserScope } : {}),
    ...(cdpUrl ? { cdpUrl } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(profilePath ? { profilePath } : {}),
    ...(positiveNumberOf(params["deviceScaleFactor"]) !== undefined
      ? {
          deviceScaleFactor: positiveNumberOf(
            params["deviceScaleFactor"]
          ) as number,
        }
      : {}),
    ...(textOf(params["locale"])
      ? { locale: textOf(params["locale"]) as string }
      : {}),
    ...(textOf(params["timezone"])
      ? { timezone: textOf(params["timezone"]) as string }
      : {}),
    ...(textOf(params["userAgent"])
      ? { userAgent: textOf(params["userAgent"]) as string }
      : {}),
    ...(stringListOf(params["args"])
      ? { args: stringListOf(params["args"]) as string[] }
      : {}),
    ...(booleanOf(params["allowPrivateHosts"]) !== undefined
      ? {
          allowPrivateHosts: booleanOf(
            params["allowPrivateHosts"]
          ) as boolean,
        }
      : {}),
    ...(recordOf(params["metadata"])
      ? { metadata: { ...recordOf(params["metadata"]) } }
      : {}),
  };
}

export function browserResourceDescriptorOf(
  config: BrowserConfig
): BrowserResourceDescriptor {
  return {
    type: "mastra.browser",
    ...(config.id ? { id: config.id } : {}),
    name: config.name,
    ...(config.description ? { description: config.description } : {}),
    provider: (config.provider ?? "playwright") as BrowserProviderId,
    headless: config.headless !== false,
    viewport: config.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT },
    timeout: config.timeout ?? BROWSER_DEFAULT_TIMEOUT_MS,
    scope: (config.scope ?? "thread") as BrowserScope,
    ...(config.cdpUrl ? { cdpUrl: config.cdpUrl } : {}),
    ...(config.executablePath ? { executablePath: config.executablePath } : {}),
    ...(config.profilePath ? { profilePath: config.profilePath } : {}),
    ...(config.metadata ? { metadata: { ...config.metadata } } : {}),
  };
}

/** Validates a `waitFor` state. */
export function normalizeWaitState(
  value: unknown
): BrowserWaitState | undefined {
  const state = textOf(value);
  if (state === undefined) return undefined;
  if (!(BROWSER_WAIT_STATES as readonly string[]).includes(state)) {
    throw new BrowserValidationError(
      `Browser wait state '${state}' is not supported`
    );
  }
  return state as BrowserWaitState;
}

/** Validates a navigation `waitUntil` strategy. */
export function normalizeWaitUntil(
  value: unknown
): BrowserWaitUntil | undefined {
  const waitUntil = textOf(value);
  if (waitUntil === undefined) return undefined;
  if (!(BROWSER_WAIT_UNTIL as readonly string[]).includes(waitUntil)) {
    throw new BrowserValidationError(
      `Browser waitUntil '${waitUntil}' is not supported`
    );
  }
  return waitUntil as BrowserWaitUntil;
}

/** Row viewport dimension accessor used by the model projection. */
export function viewportSizeOf(
  viewport: BrowserViewport | undefined
): BrowserViewportSize | "window" | undefined {
  if (viewport === undefined) return undefined;
  if (viewport === "window") return "window";
  return { width: viewport.width, height: viewport.height };
}
