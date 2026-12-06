// JSON-safe contracts for the reusable browser service (P2-05). Nothing here
// holds a live browser, page, context, socket, or secret value: the document
// carries configuration only and live Playwright objects are built at
// execution time by the provider.

/** Provider identifiers the browser service can boot. */
export const BROWSER_PROVIDERS = ["playwright"] as const;

/** A concrete browser provider id. */
export type BrowserProviderId = (typeof BROWSER_PROVIDERS)[number];

/** Browser instance scope across threads. */
export const BROWSER_SCOPES = ["shared", "thread"] as const;

/** Shared vs per-thread browser instances. */
export type BrowserScope = (typeof BROWSER_SCOPES)[number];

/** The actions a browser node can drive. */
export const BROWSER_ACTIONS = [
  "launch",
  "close",
  "navigate",
  "snapshot",
  "screenshot",
  "click",
  "fill",
  "press",
  "select",
  "waitFor",
  "evaluate",
  "tabs",
  "cookies",
  "setCookies",
] as const;

/** A browser action discriminator. */
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

/** Explicit viewport dimensions in CSS pixels. */
export interface BrowserViewportSize {
  width: number;
  height: number;
}

/**
 * Viewport configuration: explicit dimensions, or `"window"` to render at the
 * real browser window size (no viewport emulation).
 */
export type BrowserViewport = BrowserViewportSize | "window";

/** Fallback viewport used when none is configured. */
export const BROWSER_DEFAULT_VIEWPORT: BrowserViewportSize = Object.freeze({
  width: 1280,
  height: 800,
});

/** Default per-action timeout in milliseconds. */
export const BROWSER_DEFAULT_TIMEOUT_MS = 30_000;

/** Maximum accepted viewport dimension. */
export const BROWSER_MAX_DIMENSION = 10_000;

/** Maximum accepted browser profile name length. */
export const BROWSER_MAX_NAME_LENGTH = 200;

/** Wait semantics accepted by navigation. */
export const BROWSER_WAIT_UNTIL = [
  "load",
  "domcontentloaded",
  "networkidle",
  "commit",
] as const;

/** Navigation wait-until strategy. */
export type BrowserWaitUntil = (typeof BROWSER_WAIT_UNTIL)[number];

/** Element states accepted by `waitFor`. */
export const BROWSER_WAIT_STATES = [
  "attached",
  "detached",
  "visible",
  "hidden",
] as const;

/** Element state accepted by `waitFor`. */
export type BrowserWaitState = (typeof BROWSER_WAIT_STATES)[number];

/** Screenshot encodings. */
export type BrowserScreenshotFormat = "png" | "jpeg";

/** Same-site cookie policy. */
export type BrowserCookieSameSite = "Strict" | "Lax" | "None";

/** A cookie for {@link BrowserDriver.setCookies}. */
export interface BrowserCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  /** Unix time in seconds. Omit for a session cookie. */
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: BrowserCookieSameSite;
}

/** Normalized, JSON-safe browser configuration. */
export interface BrowserConfig {
  id?: string;
  name: string;
  description?: string;
  provider?: BrowserProviderId;
  headless?: boolean;
  viewport?: BrowserViewport;
  timeout?: number;
  scope?: BrowserScope;
  cdpUrl?: string;
  executablePath?: string;
  profilePath?: string;
  deviceScaleFactor?: number;
  locale?: string;
  timezone?: string;
  userAgent?: string;
  args?: string[];
  allowPrivateHosts?: boolean;
  metadata?: Record<string, unknown>;
}

/** JSON-safe resource descriptor projected from a browser config. */
export interface BrowserResourceDescriptor {
  type: "mastra.browser";
  id?: string;
  name: string;
  description?: string;
  provider: BrowserProviderId;
  headless: boolean;
  viewport: BrowserViewport;
  timeout: number;
  scope: BrowserScope;
  cdpUrl?: string;
  executablePath?: string;
  profilePath?: string;
  metadata?: Record<string, unknown>;
}

/** A live browser session summary. */
export interface BrowserSessionInfo {
  id: string;
  threadId: string;
  scope: BrowserScope;
  url?: string;
  title?: string;
  launchedAt?: string;
  closedAt?: string;
}

/** One open tab. */
export interface BrowserTabState {
  index: number;
  url: string;
  title?: string;
  active: boolean;
}

/** A page snapshot: url/title plus optional text, HTML, and screenshot. */
export interface BrowserSnapshot {
  url: string;
  title: string;
  text?: string;
  html?: string;
  screenshot?: string;
}

/** A captured screenshot. */
export interface BrowserScreenshot {
  url: string;
  format: BrowserScreenshotFormat;
  data: string;
  fullPage: boolean;
}

/** Current page url + title. */
export interface BrowserPageState {
  url: string;
  title: string;
}

/** Owner/namespace scope used to bound persisted browser profiles. */
export interface BrowserScopeSpec {
  owner?: string;
  namespace?: string;
}

/** Options shared by every browser action. */
export interface BrowserActionOptions {
  threadId?: string;
  timeout?: number;
  signal?: AbortSignal;
}

/** Navigation options. */
export interface BrowserNavigateOptions extends BrowserActionOptions {
  waitUntil?: BrowserWaitUntil;
}

/** Snapshot options. */
export interface BrowserSnapshotOptions extends BrowserActionOptions {
  includeText?: boolean;
  includeHtml?: boolean;
  screenshot?: boolean;
  fullPage?: boolean;
}

/** Screenshot options. */
export interface BrowserScreenshotOptions extends BrowserActionOptions {
  fullPage?: boolean;
  format?: BrowserScreenshotFormat;
  quality?: number;
}

/** Press options; `selector` focuses an input first when provided. */
export interface BrowserPressOptions extends BrowserActionOptions {
  selector?: string;
}

/** Wait options. */
export interface BrowserWaitOptions extends BrowserActionOptions {
  state?: BrowserWaitState;
}

/** Configuration accepted by `BrowserService` and the providers. */
export type BrowserDriverConfig = BrowserConfig;

/**
 * Provider contract. A driver owns a browser process (or a CDP connection) and
 * exposes the deterministic actions the node drives. Implementations must fail
 * closed — never fabricate a page or result.
 */
export interface BrowserDriver {
  /** Provider identifier. */
  readonly provider: BrowserProviderId;
  /** Launch the underlying browser (idempotent). */
  launch(config: BrowserConfig, threadId?: string): Promise<void>;
  /** Close the browser and every page/context it owns. */
  close(): Promise<void>;
  /** Whether a browser is currently connected. */
  isRunning(): boolean;
  /** Navigate the active page. */
  navigate(
    config: BrowserConfig,
    url: string,
    options?: BrowserNavigateOptions
  ): Promise<BrowserPageState>;
  /** Capture a page snapshot. */
  snapshot(
    config: BrowserConfig,
    options?: BrowserSnapshotOptions
  ): Promise<BrowserSnapshot>;
  /** Capture a screenshot. */
  screenshot(
    config: BrowserConfig,
    options?: BrowserScreenshotOptions
  ): Promise<BrowserScreenshot>;
  /** Click an element. */
  click(
    config: BrowserConfig,
    selector: string,
    options?: BrowserActionOptions
  ): Promise<void>;
  /** Fill an input. */
  fill(
    config: BrowserConfig,
    selector: string,
    value: string,
    options?: BrowserActionOptions
  ): Promise<void>;
  /** Press a key, optionally focusing an input first. */
  press(
    config: BrowserConfig,
    key: string,
    options?: BrowserPressOptions
  ): Promise<void>;
  /** Select one or more option values. */
  selectOption(
    config: BrowserConfig,
    selector: string,
    values: readonly string[],
    options?: BrowserActionOptions
  ): Promise<string[]>;
  /** Wait for an element state. */
  waitFor(
    config: BrowserConfig,
    selector: string,
    options?: BrowserWaitOptions
  ): Promise<boolean>;
  /** Evaluate an expression in the page. */
  evaluate(
    config: BrowserConfig,
    expression: string,
    options?: BrowserActionOptions
  ): Promise<unknown>;
  /** List the open tabs. */
  tabs(config: BrowserConfig, threadId?: string): Promise<BrowserTabState[]>;
  /** Read the browser cookies. */
  cookies(config: BrowserConfig, threadId?: string): Promise<BrowserCookie[]>;
  /** Add cookies to the browser. */
  setCookies(
    config: BrowserConfig,
    cookies: readonly BrowserCookie[],
    threadId?: string
  ): Promise<void>;
}
