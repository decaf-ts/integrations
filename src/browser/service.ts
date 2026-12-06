// Provider-agnostic browser service (P2-05). It owns the persisted browser
// profile lifecycle and boot sequences, and delegates the wire actions to a
// reusable {@link BrowserDriver}. Persistence is optional: without an adapter
// the service still drives an inline profile; with one it also stores the
// profile. An unbound driver fails closed.

import { randomUUID } from "node:crypto";
import { OrderDirection } from "@decaf-ts/core";
import { NotFoundError } from "@decaf-ts/db-decorators";
import {
  assertBrowserUrl,
  normalizeWaitState,
  normalizeWaitUntil,
  normalizeBrowserConfig,
} from "./config";
import {
  BrowserAccessError,
  BrowserActionError,
  BrowserBindingError,
  BrowserError,
  BrowserValidationError,
} from "./errors";
import {
  BrowserProfileModel,
  browserConfigFromModel,
  browserProfileModelFromConfig,
} from "./models";
import { PlaywrightBrowserProvider } from "./provider";
import {
  createBrowserProfileRepository,
  type BrowserAdapter,
  type BrowserProfileRepository,
} from "./repository";
import {
  BROWSER_DEFAULT_TIMEOUT_MS,
  BROWSER_DEFAULT_VIEWPORT,
  type BrowserAction,
  type BrowserActionOptions,
  type BrowserConfig,
  type BrowserCookie,
  type BrowserDriver,
  type BrowserNavigateOptions,
  type BrowserPressOptions,
  type BrowserProviderId,
  type BrowserResourceDescriptor,
  type BrowserScope,
  type BrowserScopeSpec,
  type BrowserScreenshot,
  type BrowserScreenshotOptions,
  type BrowserSessionInfo,
  type BrowserSnapshot,
  type BrowserSnapshotOptions,
  type BrowserTabState,
  type BrowserWaitOptions,
  type BrowserWaitState,
} from "./types";

/** Options accepted by {@link BrowserService}. */
export interface BrowserServiceOptions {
  adapter?: BrowserAdapter;
  profileRepository?: BrowserProfileRepository;
  driver?: BrowserDriver;
  driverFactory?: () => BrowserDriver | Promise<BrowserDriver>;
  provider?: BrowserProviderId;
  allowPrivateHosts?: boolean;
}

/** The uniform result every browser action returns. */
export interface BrowserActionResult {
  resource: BrowserResourceDescriptor;
  status: string;
  url?: string;
  title?: string;
  session?: BrowserSessionInfo;
  tabs?: BrowserTabState[];
  snapshot?: BrowserSnapshot;
  screenshot?: BrowserScreenshot;
  result?: unknown;
  cookies?: BrowserCookie[];
}

function canReadRow(
  row:
    | { owner?: string | null; namespace?: string | null }
    | null
    | undefined,
  scope?: BrowserScopeSpec | null
): boolean {
  const owner = row?.owner ?? null;
  if (owner && owner !== (scope?.owner ?? null)) return false;
  const namespace = row?.namespace ?? null;
  if (namespace && namespace !== (scope?.namespace ?? null)) return false;
  return true;
}

function assertWriteRow(
  row: { owner?: string | null; namespace?: string | null },
  scope: BrowserScopeSpec | null | undefined,
  id: string
): void {
  const owner = row.owner ?? null;
  const namespace = row.namespace ?? null;
  if (
    owner !== (scope?.owner ?? null) ||
    namespace !== (scope?.namespace ?? null)
  ) {
    throw new BrowserAccessError(
      `Browser profile '${id}' is not writable in this scope`
    );
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BrowserValidationError(`Browser action requires a non-empty ${label}`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function stringListOf(value: unknown, label: string): string[] {
  if (typeof value === "string" && value.trim() !== "") return [value.trim()];
  if (!Array.isArray(value)) {
    throw new BrowserValidationError(`Browser action requires ${label}`);
  }
  const list = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (!list.length) {
    throw new BrowserValidationError(`Browser action requires ${label}`);
  }
  return list;
}

function cookieListOf(value: unknown): BrowserCookie[] {
  if (!Array.isArray(value)) {
    throw new BrowserValidationError("Browser setCookies requires a cookies array");
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new BrowserValidationError(
        `Browser cookie at index ${index} must be an object`
      );
    }
    const cookie = entry as Record<string, unknown>;
    const name = requiredString(cookie["name"], "cookie name");
    const value = requiredString(cookie["value"], "cookie value");
    const url = optionalString(cookie["url"]);
    const domain = optionalString(cookie["domain"]);
    if (!url && !domain) {
      throw new BrowserValidationError(
        `Browser cookie '${name}' requires a url or domain`
      );
    }
    return { ...(cookie as unknown as BrowserCookie), name, value };
  });
}

/**
 * Reusable browser automation service. Every action resolves a normalized
 * profile, validates its destination URL, then delegates to the bound driver.
 */
export class BrowserService {
  private readonly profileRepository?: BrowserProfileRepository;
  private readonly driver: BrowserDriver;
  private readonly allowPrivateHosts: boolean;

  constructor(options: BrowserServiceOptions = {}) {
    this.profileRepository =
      options.profileRepository ??
      (options.adapter
        ? createBrowserProfileRepository(options.adapter)
        : undefined);
    this.allowPrivateHosts = options.allowPrivateHosts === true;
    if (options.driverFactory) {
      let created: BrowserDriver | undefined;
      const factory = options.driverFactory;
      this.driver = {
        get provider(): BrowserProviderId {
          return created?.provider ?? "playwright";
        },
        launch: async (config, threadId) => {
          created = created ?? (await factory());
          return created.launch(config, threadId);
        },
        close: async () => {
          if (created) await created.close();
        },
        isRunning: () => created?.isRunning() === true,
        navigate: async (config, url, opts) => {
          created = created ?? (await factory());
          return created.navigate(config, url, opts);
        },
        snapshot: async (config, opts) => {
          created = created ?? (await factory());
          return created.snapshot(config, opts);
        },
        screenshot: async (config, opts) => {
          created = created ?? (await factory());
          return created.screenshot(config, opts);
        },
        click: async (config, selector, opts) => {
          created = created ?? (await factory());
          return created.click(config, selector, opts);
        },
        fill: async (config, selector, value, opts) => {
          created = created ?? (await factory());
          return created.fill(config, selector, value, opts);
        },
        press: async (config, key, opts) => {
          created = created ?? (await factory());
          return created.press(config, key, opts);
        },
        selectOption: async (config, selector, values, opts) => {
          created = created ?? (await factory());
          return created.selectOption(config, selector, values, opts);
        },
        waitFor: async (config, selector, opts) => {
          created = created ?? (await factory());
          return created.waitFor(config, selector, opts);
        },
        evaluate: async (config, expression, opts) => {
          created = created ?? (await factory());
          return created.evaluate(config, expression, opts);
        },
        tabs: async (config, threadId) => {
          created = created ?? (await factory());
          return created.tabs(config, threadId);
        },
        cookies: async (config, threadId) => {
          created = created ?? (await factory());
          return created.cookies(config, threadId);
        },
        setCookies: async (config, cookies, threadId) => {
          created = created ?? (await factory());
          return created.setCookies(config, cookies, threadId);
        },
      };
    } else {
      this.driver = options.driver ?? new PlaywrightBrowserProvider();
    }
  }

  /** Whether profile persistence is configured. */
  get hasPersistence(): boolean {
    return this.profileRepository !== undefined;
  }

  /** The bound driver's provider id. */
  get provider(): BrowserProviderId {
    return this.driver.provider;
  }

  private requireRepository(): BrowserProfileRepository {
    if (!this.profileRepository) {
      throw new BrowserValidationError(
        "Browser persistence requires a profile repository or an adapter"
      );
    }
    return this.profileRepository;
  }

  private normalize(config: BrowserConfig): BrowserConfig {
    return normalizeBrowserConfig(config, {
      allowPrivateHosts: this.allowPrivateHosts,
    });
  }

  private async readExisting(id: string): Promise<BrowserProfileModel | null> {
    try {
      return (await this.requireRepository().read(id)) as BrowserProfileModel;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  private async run<T>(action: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error: unknown) {
      if (error instanceof BrowserError) throw error;
      throw new BrowserActionError(
        `Browser action '${action}' failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        action
      );
    }
  }

  private assertSelector(selector: unknown, action: string): string {
    if (typeof selector !== "string" || selector.trim() === "") {
      throw new BrowserValidationError(
        `Browser action '${action}' requires a non-empty selector`
      );
    }
    return selector.trim();
  }

  private assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new BrowserActionError("Browser action aborted");
    }
  }

  async resolveProfile(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec
  ): Promise<BrowserConfig> {
    if (typeof input === "string") {
      return this.getProfileConfig(input, scope);
    }
    const normalized = this.normalize(input);
    if (normalized.id && this.hasPersistence) {
      const stored = await this.readExisting(normalized.id);
      if (!stored) {
        throw new BrowserValidationError(
          `Browser profile '${normalized.id}' does not exist`
        );
      }
      if (!canReadRow(stored, scope)) {
        throw new BrowserAccessError(
          `Browser profile '${normalized.id}' is not accessible in this scope`
        );
      }
      return this.normalize(browserConfigFromModel(stored));
    }
    return normalized;
  }

  async registerProfile(
    input: BrowserConfig,
    scope?: BrowserScopeSpec
  ): Promise<BrowserProfileModel> {
    const repository = this.requireRepository();
    const normalized = this.normalize(input);
    const id = normalized.id ?? randomUUID();
    if (normalized.id) {
      const existing = await this.readExisting(normalized.id);
      if (existing) assertWriteRow(existing, scope, normalized.id);
    }
    const now = new Date();
    const model = browserProfileModelFromConfig({ ...normalized, id });
    if (scope?.owner) model.owner = scope.owner;
    if (scope?.namespace) model.namespace = scope.namespace;
    model.createdAt = now;
    model.updatedAt = now;
    return (await repository.create(model)) as BrowserProfileModel;
  }

  async getProfile(id: string, scope?: BrowserScopeSpec): Promise<BrowserProfileModel> {
    const model = (await this.requireRepository().read(
      id
    )) as BrowserProfileModel;
    if (!canReadRow(model, scope)) {
      throw new BrowserAccessError(
        `Browser profile '${id}' is not accessible in this scope`
      );
    }
    return model;
  }

  async getProfileConfig(
    id: string,
    scope?: BrowserScopeSpec
  ): Promise<BrowserConfig> {
    return this.normalize(
      browserConfigFromModel(await this.getProfile(id, scope))
    );
  }

  async listProfiles(scope?: BrowserScopeSpec): Promise<BrowserProfileModel[]> {
    const models = (await this.requireRepository()
      .select()
      .orderBy("name", OrderDirection.ASC)
      .execute()) as BrowserProfileModel[];
    return models.filter((model) => canReadRow(model, scope));
  }

  async deleteProfile(id: string, scope?: BrowserScopeSpec): Promise<void> {
    const repository = this.requireRepository();
    const existing = await this.getProfile(id, scope);
    assertWriteRow(existing, scope, id);
    await repository.delete(id);
  }

  private resourceOf(config: BrowserConfig): BrowserResourceDescriptor {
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

  async launch(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec,
    threadId?: string
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    return this.run("launch", async () => {
      await this.driver.launch(config, threadId);
      const resource = this.resourceOf(config);
      const session: BrowserSessionInfo = {
        id: config.id ?? config.name,
        threadId: threadId ?? "__default__",
        scope: (config.scope ?? "thread") as BrowserScope,
        launchedAt: new Date().toISOString(),
        ...(await this.sessionState(config)),
      };
      return { resource, status: "launched", session };
    });
  }

  private async sessionState(
    config: BrowserConfig
  ): Promise<{ url?: string; title?: string }> {
    try {
      const snapshot = await this.driver.snapshot(config, {
        includeText: false,
        includeHtml: false,
      });
      return { url: snapshot.url, title: snapshot.title };
    } catch {
      return {};
    }
  }

  async close(): Promise<BrowserActionResult> {
    return this.run("close", async () => {
      await this.driver.close();
      return {
        resource: this.baselineResource(),
        status: "closed",
      };
    });
  }

  private baselineResource(): BrowserResourceDescriptor {
    return {
      type: "mastra.browser",
      name: "browser",
      provider: this.driver.provider,
      headless: true,
      viewport: { ...BROWSER_DEFAULT_VIEWPORT },
      timeout: BROWSER_DEFAULT_TIMEOUT_MS,
      scope: "thread",
    };
  }

  async navigate(
    input: BrowserConfig | string,
    url: string,
    scope?: BrowserScopeSpec,
    options: BrowserNavigateOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const destination = assertBrowserUrl(url, {
      allowPrivateHosts: this.allowPrivateHosts,
    }).toString();
    const waitUntil = normalizeWaitUntil(options.waitUntil);
    this.assertNotAborted(options.signal);
    return this.run("navigate", async () => {
      const state = await this.driver.navigate(config, destination, {
        ...options,
        ...(waitUntil ? { waitUntil } : {}),
      });
      return {
        resource: this.resourceOf(config),
        status: "navigated",
        url: state.url,
        title: state.title,
      };
    });
  }

  async snapshot(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec,
    options: BrowserSnapshotOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    this.assertNotAborted(options.signal);
    return this.run("snapshot", async () => {
      const snapshot = await this.driver.snapshot(config, options);
      return {
        resource: this.resourceOf(config),
        status: "snapshot",
        url: snapshot.url,
        title: snapshot.title,
        snapshot,
      };
    });
  }

  async screenshot(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec,
    options: BrowserScreenshotOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    this.assertNotAborted(options.signal);
    return this.run("screenshot", async () => {
      const screenshot = await this.driver.screenshot(config, options);
      return {
        resource: this.resourceOf(config),
        status: "screenshot",
        url: screenshot.url,
        screenshot,
      };
    });
  }

  async click(
    input: BrowserConfig | string,
    selector: string,
    scope?: BrowserScopeSpec,
    options: BrowserActionOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const target = this.assertSelector(selector, "click");
    this.assertNotAborted(options.signal);
    return this.run("click", async () => {
      await this.driver.click(config, target, options);
      return { resource: this.resourceOf(config), status: "clicked" };
    });
  }

  async fill(
    input: BrowserConfig | string,
    selector: string,
    value: string,
    scope?: BrowserScopeSpec,
    options: BrowserActionOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const target = this.assertSelector(selector, "fill");
    if (typeof value !== "string") {
      throw new BrowserValidationError(
        "Browser action 'fill' requires a string value"
      );
    }
    this.assertNotAborted(options.signal);
    return this.run("fill", async () => {
      await this.driver.fill(config, target, value, options);
      return { resource: this.resourceOf(config), status: "filled" };
    });
  }

  async press(
    input: BrowserConfig | string,
    key: string,
    scope?: BrowserScopeSpec,
    options: BrowserPressOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const pressed = requiredString(key, "key");
    const selector = optionalString(options.selector);
    this.assertNotAborted(options.signal);
    return this.run("press", async () => {
      await this.driver.press(config, pressed, {
        ...options,
        ...(selector ? { selector } : {}),
      });
      return { resource: this.resourceOf(config), status: "pressed" };
    });
  }

  async selectOption(
    input: BrowserConfig | string,
    selector: string,
    values: unknown,
    scope?: BrowserScopeSpec,
    options: BrowserActionOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const target = this.assertSelector(selector, "select");
    const selected = stringListOf(values, "option values");
    this.assertNotAborted(options.signal);
    return this.run("select", async () => {
      const result = await this.driver.selectOption(
        config,
        target,
        selected,
        options
      );
      return {
        resource: this.resourceOf(config),
        status: "selected",
        result,
      };
    });
  }

  async waitFor(
    input: BrowserConfig | string,
    selector: string,
    scope?: BrowserScopeSpec,
    options: BrowserWaitOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const target = this.assertSelector(selector, "waitFor");
    const state = normalizeWaitState(options.state);
    this.assertNotAborted(options.signal);
    return this.run("waitFor", async () => {
      const found = await this.driver.waitFor(config, target, {
        ...options,
        ...(state ? { state } : {}),
      });
      return {
        resource: this.resourceOf(config),
        status: "waited",
        result: found,
      };
    });
  }

  async evaluate(
    input: BrowserConfig | string,
    expression: string,
    scope?: BrowserScopeSpec,
    options: BrowserActionOptions = {}
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    const code = requiredString(expression, "expression");
    this.assertNotAborted(options.signal);
    return this.run("evaluate", async () => {
      const result = await this.driver.evaluate(config, code, options);
      return {
        resource: this.resourceOf(config),
        status: "evaluated",
        result,
      };
    });
  }

  async tabs(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec,
    threadId?: string
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    return this.run("tabs", async () => ({
      resource: this.resourceOf(config),
      status: "tabs",
      tabs: await this.driver.tabs(config, threadId),
    }));
  }

  async cookies(
    input: BrowserConfig | string,
    scope?: BrowserScopeSpec,
    threadId?: string
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    return this.run("cookies", async () => ({
      resource: this.resourceOf(config),
      status: "cookies",
      cookies: await this.driver.cookies(config, threadId),
    }));
  }

  async setCookies(
    input: BrowserConfig | string,
    cookies: readonly BrowserCookie[],
    scope?: BrowserScopeSpec,
    threadId?: string
  ): Promise<BrowserActionResult> {
    const config = await this.resolveProfile(input, scope);
    return this.run("setCookies", async () => {
      await this.driver.setCookies(config, cookies, threadId);
      return { resource: this.resourceOf(config), status: "setCookies" };
    });
  }

  /** Dispatches a named action against a normalized profile. */
  async execute(
    input: BrowserConfig | string,
    action: BrowserAction,
    parameters: Record<string, unknown> = {},
    scope?: BrowserScopeSpec
  ): Promise<BrowserActionResult> {
    const options = parameterOptions(parameters);
    switch (action) {
      case "launch":
        return this.launch(input, scope, optionalString(parameters["threadId"]));
      case "close":
        return this.close();
      case "navigate":
        return this.navigate(
          input,
          requiredString(parameters["url"], "url"),
          scope,
          {
            ...options,
            ...(parameters["waitUntil"] !== undefined
              ? { waitUntil: parameters["waitUntil"] as never }
              : {}),
          }
        );
      case "snapshot":
        return this.snapshot(input, scope, {
          ...options,
          includeText: parameters["includeText"] === true,
          includeHtml: parameters["includeHtml"] === true,
          screenshot: parameters["screenshot"] === true,
          fullPage: parameters["fullPage"] === true,
        });
      case "screenshot":
        return this.screenshot(input, scope, {
          ...options,
          fullPage: parameters["fullPage"] === true,
          ...(parameters["format"] !== undefined
            ? { format: parameters["format"] as never }
            : {}),
          ...(parameters["quality"] !== undefined
            ? { quality: Number(parameters["quality"]) }
            : {}),
        });
      case "click":
        return this.click(
          input,
          requiredString(parameters["selector"], "selector"),
          scope,
          options
        );
      case "fill":
        return this.fill(
          input,
          requiredString(parameters["selector"], "selector"),
          requiredString(parameters["value"], "value"),
          scope,
          options
        );
      case "press":
        return this.press(
          input,
          requiredString(parameters["key"], "key"),
          scope,
          {
            ...options,
            ...(optionalString(parameters["selector"])
              ? { selector: optionalString(parameters["selector"]) as string }
              : {}),
          }
        );
      case "select":
        return this.selectOption(
          input,
          requiredString(parameters["selector"], "selector"),
          parameters["values"],
          scope,
          options
        );
      case "waitFor":
        return this.waitFor(
          input,
          requiredString(parameters["selector"], "selector"),
          scope,
          {
            ...options,
            ...(parameters["state"] !== undefined
              ? { state: parameters["state"] as BrowserWaitState }
              : {}),
          }
        );
      case "evaluate":
        return this.evaluate(
          input,
          requiredString(parameters["expression"], "expression"),
          scope,
          options
        );
      case "tabs":
        return this.tabs(input, scope, optionalString(parameters["threadId"]));
      case "cookies":
        return this.cookies(
          input,
          scope,
          optionalString(parameters["threadId"])
        );
      case "setCookies":
        return this.setCookies(
          input,
          cookieListOf(parameters["cookies"]),
          scope,
          optionalString(parameters["threadId"])
        );
      default:
        throw new BrowserValidationError(
          `Browser action '${String(action)}' is not supported`
        );
    }
  }
}

function parameterOptions(
  parameters: Record<string, unknown>
): BrowserActionOptions {
  const threadId = optionalString(parameters["threadId"]);
  const timeout = parameters["timeout"] ?? parameters["timeoutMs"];
  const numericTimeout =
    typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : undefined;
  return {
    ...(threadId ? { threadId } : {}),
    ...(numericTimeout !== undefined ? { timeout: numericTimeout } : {}),
    ...(parameters["signal"] instanceof AbortSignal
      ? { signal: parameters["signal"] as AbortSignal }
      : {}),
  };
}

/** Fails closed when no driver can be resolved. */
export function assertBrowserDriver(
  driver: BrowserDriver | undefined
): BrowserDriver {
  if (!driver) {
    throw new BrowserBindingError(
      "Browser service requires a driver; none is bound"
    );
  }
  return driver;
}
