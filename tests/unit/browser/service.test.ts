/**
 * @module integrations/tests/unit/browser/service
 * @summary Unit coverage for the P2-05 browser service provider contract using a
 * fake {@link BrowserDriver}: every action delegates with the normalized config,
 * invalid inputs fail closed before the driver, driver failures are wrapped as
 * BrowserActionError, an unbound provider fails closed with BrowserBindingError,
 * and `execute()` dispatches every action.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import {
  BrowserActionError,
  BrowserBindingError,
  BrowserService,
  BrowserValidationError,
  assertBrowserDriver,
  type BrowserAction,
  type BrowserActionOptions,
  type BrowserConfig,
  type BrowserCookie,
  type BrowserDriver,
  type BrowserNavigateOptions,
  type BrowserPressOptions,
  type BrowserScreenshot,
  type BrowserScreenshotOptions,
  type BrowserSnapshot,
  type BrowserSnapshotOptions,
  type BrowserTabState,
  type BrowserWaitOptions,
} from "../../../src/browser";

interface DriverCall {
  method: string;
  args: unknown[];
}

class FakeDriver implements BrowserDriver {
  readonly provider = "playwright" as const;
  readonly calls: DriverCall[] = [];
  readonly throwOn = new Set<string>();
  running = false;
  lastConfig?: BrowserConfig;

  private record(method: string, args: unknown[]): void {
    this.lastConfig = args[0] as BrowserConfig;
    this.calls.push({ method, args });
    if (this.throwOn.has(method)) {
      throw new Error(`fake ${method} exploded`);
    }
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  reset(): void {
    this.calls.length = 0;
    this.lastConfig = undefined;
  }

  async launch(config: BrowserConfig, threadId?: string): Promise<void> {
    this.record("launch", [config, threadId]);
    this.running = true;
  }

  async close(): Promise<void> {
    this.record("close", []);
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  async navigate(
    config: BrowserConfig,
    url: string,
    options?: BrowserNavigateOptions
  ) {
    this.record("navigate", [config, url, options]);
    return { url, title: "Fake Page" };
  }

  async snapshot(
    config: BrowserConfig,
    options?: BrowserSnapshotOptions
  ): Promise<BrowserSnapshot> {
    this.record("snapshot", [config, options]);
    return {
      url: "https://example.com/",
      title: "Fake Page",
      ...(options?.includeText ? { text: "fake text" } : {}),
      ...(options?.includeHtml ? { html: "<html></html>" } : {}),
    };
  }

  async screenshot(
    config: BrowserConfig,
    options?: BrowserScreenshotOptions
  ): Promise<BrowserScreenshot> {
    this.record("screenshot", [config, options]);
    return {
      url: "https://example.com/",
      format: options?.format ?? "png",
      data: "aGVsbG8=",
      fullPage: options?.fullPage === true,
    };
  }

  async click(
    config: BrowserConfig,
    selector: string,
    options?: BrowserActionOptions
  ): Promise<void> {
    this.record("click", [config, selector, options]);
  }

  async fill(
    config: BrowserConfig,
    selector: string,
    value: string,
    options?: BrowserActionOptions
  ): Promise<void> {
    this.record("fill", [config, selector, value, options]);
  }

  async press(
    config: BrowserConfig,
    key: string,
    options?: BrowserPressOptions
  ): Promise<void> {
    this.record("press", [config, key, options]);
  }

  async selectOption(
    config: BrowserConfig,
    selector: string,
    values: readonly string[],
    options?: BrowserActionOptions
  ): Promise<string[]> {
    this.record("selectOption", [config, selector, values, options]);
    return [...values];
  }

  async waitFor(
    config: BrowserConfig,
    selector: string,
    options?: BrowserWaitOptions
  ): Promise<boolean> {
    this.record("waitFor", [config, selector, options]);
    return true;
  }

  async evaluate(
    config: BrowserConfig,
    expression: string,
    options?: BrowserActionOptions
  ): Promise<unknown> {
    this.record("evaluate", [config, expression, options]);
    return { ok: true };
  }

  async tabs(config: BrowserConfig, threadId?: string): Promise<BrowserTabState[]> {
    this.record("tabs", [config, threadId]);
    return [{ index: 0, url: "https://example.com/", title: "Fake Page", active: true }];
  }

  async cookies(config: BrowserConfig, threadId?: string): Promise<BrowserCookie[]> {
    this.record("cookies", [config, threadId]);
    return [{ name: "session", value: "abc" }];
  }

  async setCookies(
    config: BrowserConfig,
    cookies: readonly BrowserCookie[],
    threadId?: string
  ): Promise<void> {
    this.record("setCookies", [config, cookies, threadId]);
  }
}

const CONFIG: BrowserConfig = { name: "unit-browser" };

function expectNormalized(config: BrowserConfig | undefined): void {
  expect(config).toMatchObject({
    name: "unit-browser",
    provider: "playwright",
    headless: true,
    viewport: { width: 1280, height: 800 },
    timeout: 30_000,
    scope: "thread",
  });
}

describe("BrowserService provider contract (P2-05)", () => {
  let driver: FakeDriver;
  let service: BrowserService;

  beforeEach(() => {
    driver = new FakeDriver();
    service = new BrowserService({ driver });
  });

  it("delegates launch and close with the normalized config", async () => {
    const launched = await service.launch(CONFIG, undefined, "thread-1");
    expect(launched.status).toBe("launched");
    expect(launched.resource.type).toBe("mastra.browser");
    expect(driver.methods()).toContain("launch");
    expectNormalized(driver.calls.find((c) => c.method === "launch")!.args[0] as BrowserConfig);
    expect(driver.calls.find((c) => c.method === "launch")!.args[1]).toBe("thread-1");

    const closed = await service.close();
    expect(closed.status).toBe("closed");
    expect(driver.methods()).toContain("close");
  });

  it("delegates navigation, snapshot, screenshot and evaluate", async () => {
    const nav = await service.navigate(CONFIG, "https://example.com/page");
    expect(nav.status).toBe("navigated");
    expect(nav.url).toBe("https://example.com/page");
    expectNormalized(driver.lastConfig);

    const snapshot = await service.snapshot(CONFIG, undefined, {
      includeText: true,
      includeHtml: true,
    });
    expect(snapshot.status).toBe("snapshot");
    expect(snapshot.snapshot?.text).toBe("fake text");
    expect(snapshot.snapshot?.html).toBe("<html></html>");

    const screenshot = await service.screenshot(CONFIG, undefined, {
      format: "jpeg",
      fullPage: true,
    });
    expect(screenshot.status).toBe("screenshot");
    expect(screenshot.screenshot?.format).toBe("jpeg");
    expect(screenshot.screenshot?.fullPage).toBe(true);

    const evaluated = await service.evaluate(CONFIG, "1 + 1");
    expect(evaluated.status).toBe("evaluated");
    expect(evaluated.result).toEqual({ ok: true });
  });

  it("delegates interaction actions", async () => {
    await service.click(CONFIG, "#go");
    await service.fill(CONFIG, "#name", "Ada");
    await service.press(CONFIG, "Enter");
    const selected = await service.selectOption(CONFIG, "#color", ["green"]);
    const waited = await service.waitFor(CONFIG, "#result", undefined, {
      state: "visible",
    });

    expect(driver.methods()).toEqual([
      "click",
      "fill",
      "press",
      "selectOption",
      "waitFor",
    ]);
    expect(selected.result).toEqual(["green"]);
    expect(waited.result).toBe(true);
    expect(driver.calls.find((c) => c.method === "selectOption")!.args[2]).toEqual([
      "green",
    ]);
  });

  it("delegates tabs, cookies and setCookies", async () => {
    const tabs = await service.tabs(CONFIG);
    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.tabs?.[0].active).toBe(true);

    const cookies = await service.cookies(CONFIG);
    expect(cookies.cookies).toEqual([{ name: "session", value: "abc" }]);

    const set = await service.setCookies(CONFIG, [
      { name: "a", value: "b", domain: "example.com" },
    ]);
    expect(set.status).toBe("setCookies");
  });
});

describe("BrowserService fail-closed input validation (P2-05)", () => {
  let driver: FakeDriver;
  let service: BrowserService;

  beforeEach(() => {
    driver = new FakeDriver();
    service = new BrowserService({ driver });
  });

  it("blocks a private navigation destination before the driver", async () => {
    await expect(
      service.navigate(CONFIG, "http://127.0.0.1:8080/")
    ).rejects.toBeInstanceOf(BrowserValidationError);
    expect(driver.methods()).not.toContain("navigate");
  });

  it("blocks a malformed navigation destination before the driver", async () => {
    await expect(service.navigate(CONFIG, "not a url")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    expect(driver.methods()).not.toContain("navigate");
  });

  it("rejects an empty selector before the driver", async () => {
    await expect(service.click(CONFIG, "")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    await expect(service.waitFor(CONFIG, "   ")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    expect(driver.methods()).toEqual([]);
  });

  it("rejects invalid fill/evaluate/press inputs before the driver", async () => {
    await expect(
      service.fill(CONFIG, "#x", 5 as never)
    ).rejects.toBeInstanceOf(BrowserValidationError);
    await expect(service.evaluate(CONFIG, "")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    await expect(service.press(CONFIG, "")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    expect(driver.methods()).toEqual([]);
  });

  it("rejects empty option values before the driver", async () => {
    await expect(
      service.selectOption(CONFIG, "#color", [])
    ).rejects.toBeInstanceOf(BrowserValidationError);
    await expect(
      service.selectOption(CONFIG, "#color", undefined)
    ).rejects.toBeInstanceOf(BrowserValidationError);
    expect(driver.methods()).toEqual([]);
  });

  it("rejects an aborted action before the driver", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.click(CONFIG, "#go", undefined, { signal: controller.signal })
    ).rejects.toBeInstanceOf(BrowserActionError);
    expect(driver.methods()).toEqual([]);
  });
});

describe("BrowserService driver failures (P2-05)", () => {
  it("wraps a raw driver error as BrowserActionError with the action name", async () => {
    const driver = new FakeDriver();
    driver.throwOn.add("click");
    const service = new BrowserService({ driver });

    const error = await service
      .click(CONFIG, "#go")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserActionError);
    expect((error as BrowserActionError).action).toBe("click");
    expect((error as BrowserActionError).message).toContain("fake click exploded");
  });

  it("passes a typed BrowserError through unchanged", async () => {
    const driver = new FakeDriver();
    const typed = new BrowserValidationError("typed failure");
    driver.navigate = async () => {
      throw typed;
    };
    const service = new BrowserService({ driver });

    await expect(
      service.navigate(CONFIG, "https://example.com/")
    ).rejects.toBe(typed);
  });
});

describe("BrowserService binding (P2-05)", () => {
  it("assertBrowserDriver fails closed with BrowserBindingError when unbound", () => {
    expect(() => assertBrowserDriver(undefined)).toThrow(BrowserBindingError);
  });

  it("defaults to the built-in playwright provider when no driver is passed", () => {
    const service = new BrowserService({ driver: undefined });
    expect(service.provider).toBe("playwright");
    expect(service.hasPersistence).toBe(false);
  });

  it("lazily binds a driver from a factory on first use and propagates a binding failure", async () => {
    const driver = new FakeDriver();
    let created = 0;
    const service = new BrowserService({
      driverFactory: async () => {
        created += 1;
        return driver;
      },
    });

    expect(created).toBe(0);
    await service.navigate(CONFIG, "https://example.com/");
    expect(created).toBe(1);
    expect(driver.methods()).toContain("navigate");

    const failing = new BrowserService({
      driverFactory: async () => {
        throw new BrowserBindingError("playwright is not installed");
      },
    });
    await expect(
      failing.navigate(CONFIG, "https://example.com/")
    ).rejects.toBeInstanceOf(BrowserBindingError);
  });
});

describe("BrowserService.execute dispatch (P2-05)", () => {
  const dispatch: Array<{
    action: BrowserAction;
    parameters: Record<string, unknown>;
    method: string;
  }> = [
    { action: "launch", parameters: {}, method: "launch" },
    { action: "close", parameters: {}, method: "close" },
    {
      action: "navigate",
      parameters: { url: "https://example.com/" },
      method: "navigate",
    },
    { action: "snapshot", parameters: { includeText: true }, method: "snapshot" },
    { action: "screenshot", parameters: { fullPage: true }, method: "screenshot" },
    { action: "click", parameters: { selector: "#go" }, method: "click" },
    {
      action: "fill",
      parameters: { selector: "#name", value: "Ada" },
      method: "fill",
    },
    { action: "press", parameters: { key: "Enter" }, method: "press" },
    {
      action: "select",
      parameters: { selector: "#color", values: ["green"] },
      method: "selectOption",
    },
    {
      action: "waitFor",
      parameters: { selector: "#result", state: "visible" },
      method: "waitFor",
    },
    {
      action: "evaluate",
      parameters: { expression: "1 + 1" },
      method: "evaluate",
    },
    { action: "tabs", parameters: {}, method: "tabs" },
    { action: "cookies", parameters: {}, method: "cookies" },
    {
      action: "setCookies",
      parameters: { cookies: [{ name: "a", value: "b", domain: "example.com" }] },
      method: "setCookies",
    },
  ];

  for (const entry of dispatch) {
    it(`dispatches '${entry.action}' to ${entry.method}`, async () => {
      const driver = new FakeDriver();
      const service = new BrowserService({ driver });

      const result = await service.execute(
        CONFIG,
        entry.action,
        entry.parameters
      );

      expect(driver.methods()).toContain(entry.method);
      expect(result.resource.type).toBe("mastra.browser");
      expect(result.status).toBeDefined();
    });
  }

  it("rejects an unsupported action", async () => {
    const driver = new FakeDriver();
    const service = new BrowserService({ driver });
    await expect(
      service.execute(CONFIG, "teleport" as never)
    ).rejects.toBeInstanceOf(BrowserValidationError);
  });
});
