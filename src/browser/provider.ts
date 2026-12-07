// Playwright-backed browser provider (P2-05). Playwright is loaded lazily so
// the package builds without it; a host that runs browser automation installs
// `playwright` (and its chromium), or injects its own {@link BrowserDriver}.
// An unbound provider fails closed — a page is never fabricated.

import { isBlockedHostname } from "../web/allowlist";
import { resolveEgressTarget } from "../web/egress";
import { BrowserBindingError } from "./errors";
import {
  BROWSER_DEFAULT_TIMEOUT_MS,
  BROWSER_DEFAULT_VIEWPORT,
  type BrowserActionOptions,
  type BrowserConfig,
  type BrowserCookie,
  type BrowserDriver,
  type BrowserNavigateOptions,
  type BrowserPageState,
  type BrowserPressOptions,
  type BrowserProviderId,
  type BrowserScreenshot,
  type BrowserScreenshotOptions,
  type BrowserSnapshot,
  type BrowserSnapshotOptions,
  type BrowserTabState,
  type BrowserWaitOptions,
} from "./types";

const DEFAULT_THREAD_ID = "__default__";

interface PlaywrightResponse {
  status(): number;
  url(): string;
}

interface PlaywrightKeyboard {
  press(key: string, options?: Record<string, unknown>): Promise<void>;
}

interface PlaywrightRequest {
  url(): string;
  isNavigationRequest?(): boolean;
}

interface PlaywrightRoute {
  request?(): PlaywrightRequest;
  continue(): Promise<void> | void;
  abort(errorCode?: string): Promise<void> | void;
}

interface PlaywrightPage {
  route?(
    url: string,
    handler: (route: PlaywrightRoute) => Promise<void> | void
  ): Promise<void>;
  goto(
    url: string,
    options?: Record<string, unknown>
  ): Promise<PlaywrightResponse | null>;
  click(selector: string, options?: Record<string, unknown>): Promise<void>;
  fill(
    selector: string,
    value: string,
    options?: Record<string, unknown>
  ): Promise<void>;
  press(
    selector: string,
    key: string,
    options?: Record<string, unknown>
  ): Promise<void>;
  selectOption(
    selector: string,
    values: readonly string[],
    options?: Record<string, unknown>
  ): Promise<string[]>;
  waitForSelector(
    selector: string,
    options?: Record<string, unknown>
  ): Promise<unknown>;
  screenshot(options?: Record<string, unknown>): Promise<Uint8Array>;
  content(): Promise<string>;
  title(): Promise<string>;
  url(): string;
  evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T>;
  isClosed(): boolean;
  close(): Promise<void>;
  setDefaultTimeout?(timeout: number): void;
  keyboard: PlaywrightKeyboard;
}

interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  pages(): PlaywrightPage[];
  cookies(): Promise<BrowserCookie[]>;
  addCookies(cookies: readonly BrowserCookie[]): Promise<void>;
  close(): Promise<void>;
  setDefaultTimeout?(timeout: number): void;
}

interface PlaywrightBrowser {
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
  contexts(): PlaywrightContext[];
  close(): Promise<void>;
  isConnected(): boolean;
}

interface PlaywrightChromium {
  launch(options?: Record<string, unknown>): Promise<PlaywrightBrowser>;
  connectOverCDP(
    endpoint: string,
    options?: Record<string, unknown>
  ): Promise<PlaywrightBrowser>;
}

interface PlaywrightModule {
  chromium: PlaywrightChromium;
}

async function loadPlaywright(): Promise<PlaywrightModule> {
  const specifier = "playwright";
  let loaded: unknown;
  try {
    loaded = await import(specifier);
  } catch (error: unknown) {
    throw new BrowserBindingError(
      `Browser provider 'playwright' is not installed or failed to load: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  const module = ((loaded as { default?: unknown }).default ??
    loaded) as { chromium?: unknown };
  const chromium = module.chromium as PlaywrightChromium | undefined;
  if (!chromium || typeof chromium.launch !== "function") {
    throw new BrowserBindingError(
      "Browser provider 'playwright' does not expose chromium.launch"
    );
  }
  return module as PlaywrightModule;
}

function timeoutOf(
  config: BrowserConfig,
  options?: BrowserActionOptions
): number {
  return options?.timeout ?? config.timeout ?? BROWSER_DEFAULT_TIMEOUT_MS;
}

function threadKey(threadId?: string): string {
  return threadId && threadId.trim() !== "" ? threadId : DEFAULT_THREAD_ID;
}

function contextOptions(config: BrowserConfig): Record<string, unknown> {
  const viewport =
    config.viewport === "window"
      ? null
      : config.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT };
  return {
    viewport,
    ...(config.locale ? { locale: config.locale } : {}),
    ...(config.timezone ? { timezoneId: config.timezone } : {}),
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: config.deviceScaleFactor }
      : {}),
  };
}

/**
 * A deterministic Playwright browser provider. It owns a browser (launched
 * locally or connected over CDP) and one page per thread, and never reports a
 * page it did not create.
 */
export class PlaywrightBrowserProvider implements BrowserDriver {
  readonly provider: BrowserProviderId = "playwright";

  private module?: PlaywrightModule;
  private browser?: PlaywrightBrowser;
  private sharedContext?: PlaywrightContext;
  private sharedPage?: PlaywrightPage;
  private readonly threadContexts = new Map<string, PlaywrightContext>();
  private readonly threadPages = new Map<string, PlaywrightPage>();
  private readonly pagePolicies = new WeakMap<
    PlaywrightPage,
    { allowPrivateHosts: boolean }
  >();
  private readonly guardedPages = new WeakSet<PlaywrightPage>();

  private async moduleFor(): Promise<PlaywrightModule> {
    this.module = this.module ?? (await loadPlaywright());
    return this.module;
  }

  private scopeOf(config: BrowserConfig): "shared" | "thread" {
    return config.scope === "shared" ? "shared" : "thread";
  }

  private async ensureBrowser(config: BrowserConfig): Promise<PlaywrightBrowser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    const module = await this.moduleFor();
    this.resetState();
    this.browser = config.cdpUrl
      ? await module.chromium.connectOverCDP(config.cdpUrl, {
          timeout: timeoutOf(config),
        })
      : await module.chromium.launch({
          headless: config.headless !== false,
          timeout: timeoutOf(config),
          ...(config.executablePath
            ? { executablePath: config.executablePath }
            : {}),
          ...(config.args && config.args.length ? { args: [...config.args] } : {}),
        });
    return this.browser;
  }

  private async ensureContext(
    config: BrowserConfig,
    threadId?: string
  ): Promise<PlaywrightContext> {
    const browser = await this.ensureBrowser(config);
    if (this.scopeOf(config) === "shared") {
      if (this.sharedContext) return this.sharedContext;
      const existing = browser.contexts();
      this.sharedContext =
        existing[0] ?? (await browser.newContext(contextOptions(config)));
      this.sharedContext.setDefaultTimeout?.(timeoutOf(config));
      return this.sharedContext;
    }
    const key = threadKey(threadId);
    const existing = this.threadContexts.get(key);
    if (existing) return existing;
    const context = await browser.newContext(contextOptions(config));
    context.setDefaultTimeout?.(timeoutOf(config));
    this.threadContexts.set(key, context);
    return context;
  }

  private async ensurePage(
    config: BrowserConfig,
    threadId?: string
  ): Promise<PlaywrightPage> {
    const context = await this.ensureContext(config, threadId);
    if (this.scopeOf(config) === "shared") {
      if (this.sharedPage && !this.sharedPage.isClosed()) {
        await this.guardPage(this.sharedPage, config);
        return this.sharedPage;
      }
      const existing = context.pages();
      const page = existing[0] ?? (await context.newPage());
      page.setDefaultTimeout?.(timeoutOf(config));
      this.sharedPage = page;
      await this.guardPage(page, config);
      return page;
    }
    const key = threadKey(threadId);
    const existing = this.threadPages.get(key);
    if (existing && !existing.isClosed()) {
      await this.guardPage(existing, config);
      return existing;
    }
    const page = await context.newPage();
    page.setDefaultTimeout?.(timeoutOf(config));
    this.threadPages.set(key, page);
    await this.guardPage(page, config);
    return page;
  }

  /**
   * Installs a request guard that re-checks every navigation (including
   * redirect hops) and every literal-blocked subresource against the egress
   * policy. The guard never widens a policy with a private host unless the
   * trusted caller opted in.
   */
  private async guardPage(
    page: PlaywrightPage,
    config: BrowserConfig
  ): Promise<void> {
    this.pagePolicies.set(page, {
      allowPrivateHosts: config.allowPrivateHosts === true,
    });
    if (this.guardedPages.has(page) || typeof page.route !== "function") {
      return;
    }
    this.guardedPages.add(page);
    try {
      await page.route("**/*", async (route: PlaywrightRoute) => {
        try {
          const policy = this.pagePolicies.get(page);
          if (policy?.allowPrivateHosts === true) {
            await route.continue();
            return;
          }
          const request = route.request?.();
          const raw = request?.url?.();
          if (typeof raw !== "string") {
            await route.continue();
            return;
          }
          let url: URL;
          try {
            url = new URL(raw);
          } catch {
            await route.abort();
            return;
          }
          if (url.protocol !== "http:" && url.protocol !== "https:") {
            await route.continue();
            return;
          }
          if (isBlockedHostname(url.hostname)) {
            await route.abort();
            return;
          }
          if (request?.isNavigationRequest?.() === true) {
            await resolveEgressTarget(url, { allowPrivateHosts: false });
          }
          await route.continue();
        } catch {
          try {
            await route.abort();
          } catch {
            // a route that cannot be aborted is not a page failure
          }
        }
      });
    } catch {
      // route interception is best-effort; BrowserService still statically
      // validates the navigation destination before every action.
    }
  }

  private resetState(): void {
    this.sharedContext = undefined;
    this.sharedPage = undefined;
    this.threadContexts.clear();
    this.threadPages.clear();
  }

  async launch(config: BrowserConfig, threadId?: string): Promise<void> {
    await this.ensurePage(config, threadId);
  }

  async close(): Promise<void> {
    const browser = this.browser;
    const contexts = [
      ...(this.sharedContext ? [this.sharedContext] : []),
      ...this.threadContexts.values(),
    ];
    this.resetState();
    this.browser = undefined;
    for (const context of contexts) {
      try {
        await context.close();
      } catch {
        // Already closed or owned by an external CDP browser.
      }
    }
    if (browser) {
      try {
        await browser.close();
      } catch {
        // Already closed or a CDP connection we only owned weakly.
      }
    }
  }

  isRunning(): boolean {
    return this.browser?.isConnected() === true;
  }

  async navigate(
    config: BrowserConfig,
    url: string,
    options: BrowserNavigateOptions = {}
  ): Promise<BrowserPageState> {
    const page = await this.ensurePage(config, options.threadId);
    await page.goto(url, {
      waitUntil: options.waitUntil ?? "load",
      timeout: timeoutOf(config, options),
    });
    return { url: page.url(), title: await page.title() };
  }

  async snapshot(
    config: BrowserConfig,
    options: BrowserSnapshotOptions = {}
  ): Promise<BrowserSnapshot> {
    const page = await this.ensurePage(config, options.threadId);
    const snapshot: BrowserSnapshot = {
      url: page.url(),
      title: await page.title(),
    };
    if (options.includeText === true) {
      snapshot.text = await page.evaluate<string>(
        "document.body ? document.body.innerText : ''"
      );
    }
    if (options.includeHtml === true) {
      snapshot.html = await page.content();
    }
    if (options.screenshot === true) {
      const bytes = await page.screenshot({
        fullPage: options.fullPage === true,
        type: "png",
      });
      snapshot.screenshot = Buffer.from(bytes).toString("base64");
    }
    return snapshot;
  }

  async screenshot(
    config: BrowserConfig,
    options: BrowserScreenshotOptions = {}
  ): Promise<BrowserScreenshot> {
    const page = await this.ensurePage(config, options.threadId);
    const format = options.format ?? "png";
    const bytes = await page.screenshot({
      fullPage: options.fullPage === true,
      type: format,
      ...(format === "jpeg" && options.quality !== undefined
        ? { quality: options.quality }
        : {}),
    });
    return {
      url: page.url(),
      format,
      data: Buffer.from(bytes).toString("base64"),
      fullPage: options.fullPage === true,
    };
  }

  async click(
    config: BrowserConfig,
    selector: string,
    options: BrowserActionOptions = {}
  ): Promise<void> {
    const page = await this.ensurePage(config, options.threadId);
    await page.click(selector, { timeout: timeoutOf(config, options) });
  }

  async fill(
    config: BrowserConfig,
    selector: string,
    value: string,
    options: BrowserActionOptions = {}
  ): Promise<void> {
    const page = await this.ensurePage(config, options.threadId);
    await page.fill(selector, value, {
      timeout: timeoutOf(config, options),
    });
  }

  async press(
    config: BrowserConfig,
    key: string,
    options: BrowserPressOptions = {}
  ): Promise<void> {
    const page = await this.ensurePage(config, options.threadId);
    if (options.selector) {
      await page.press(options.selector, key, {
        timeout: timeoutOf(config, options),
      });
      return;
    }
    await page.keyboard.press(key);
  }

  async selectOption(
    config: BrowserConfig,
    selector: string,
    values: readonly string[],
    options: BrowserActionOptions = {}
  ): Promise<string[]> {
    const page = await this.ensurePage(config, options.threadId);
    return page.selectOption(selector, values, {
      timeout: timeoutOf(config, options),
    });
  }

  async waitFor(
    config: BrowserConfig,
    selector: string,
    options: BrowserWaitOptions = {}
  ): Promise<boolean> {
    const page = await this.ensurePage(config, options.threadId);
    await page.waitForSelector(selector, {
      state: options.state ?? "visible",
      timeout: timeoutOf(config, options),
    });
    return true;
  }

  async evaluate(
    config: BrowserConfig,
    expression: string,
    options: BrowserActionOptions = {}
  ): Promise<unknown> {
    const page = await this.ensurePage(config, options.threadId);
    return page.evaluate(expression);
  }

  async tabs(
    config: BrowserConfig,
    threadId?: string
  ): Promise<BrowserTabState[]> {
    const context = await this.ensureContext(config, threadId);
    const active =
      this.scopeOf(config) === "shared"
        ? this.sharedPage
        : this.threadPages.get(threadKey(threadId));
    const pages = context.pages();
    return Promise.all(
      pages.map(async (page, index) => ({
        index,
        url: page.url(),
        title: await page.title(),
        active: page === active,
      }))
    );
  }

  async cookies(
    config: BrowserConfig,
    threadId?: string
  ): Promise<BrowserCookie[]> {
    const context = await this.ensureContext(config, threadId);
    return context.cookies();
  }

  async setCookies(
    config: BrowserConfig,
    cookies: readonly BrowserCookie[],
    threadId?: string
  ): Promise<void> {
    const context = await this.ensureContext(config, threadId);
    await context.addCookies(cookies);
  }
}

/** Creates the built-in Playwright provider. */
export function createPlaywrightBrowserProvider(): PlaywrightBrowserProvider {
  return new PlaywrightBrowserProvider();
}
