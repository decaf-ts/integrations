/**
 * @module integrations/tests/unit/browser/config
 * @summary Unit coverage for the P2-05 browser configuration normalization,
 * SSRF guard, parameter mapping and descriptor projection.
 */
import { describe, it, expect } from "@jest/globals";
import {
  assertBrowserUrl,
  assertCdpUrl,
  normalizeBrowserConfig,
  browserConfigFromParameters,
  browserResourceDescriptorOf,
  normalizeWaitState,
  normalizeWaitUntil,
  BROWSER_DEFAULT_TIMEOUT_MS,
  BROWSER_DEFAULT_VIEWPORT,
  BrowserValidationError,
} from "../../../src/browser";

describe("normalizeBrowserConfig (P2-05)", () => {
  it("applies the defaults: playwright, headless, 1280x800, 30s, thread scope", () => {
    const config = normalizeBrowserConfig({ name: "default-browser" });
    expect(config.provider).toBe("playwright");
    expect(config.headless).toBe(true);
    expect(config.viewport).toEqual({
      width: BROWSER_DEFAULT_VIEWPORT.width,
      height: BROWSER_DEFAULT_VIEWPORT.height,
    });
    expect(config.viewport).toEqual({ width: 1280, height: 800 });
    expect(config.timeout).toBe(BROWSER_DEFAULT_TIMEOUT_MS);
    expect(config.timeout).toBe(30_000);
    expect(config.scope).toBe("thread");
  });

  it("keeps explicit values and trims text fields", () => {
    const config = normalizeBrowserConfig({
      name: "  explicit  ",
      description: "  desc  ",
      provider: "playwright",
      headless: false,
      viewport: { width: 800, height: 600 },
      timeout: 1_500,
      scope: "shared",
      locale: " en-GB ",
      timezone: "Europe/Lisbon",
      userAgent: " agent/1 ",
      executablePath: " /usr/bin/chromium ",
      profilePath: " /tmp/profile ",
      deviceScaleFactor: 2,
      args: [" --no-sandbox ", "  ", "--disable-gpu"],
      metadata: { team: "qa" },
    });

    expect(config).toMatchObject({
      name: "explicit",
      description: "desc",
      provider: "playwright",
      headless: false,
      viewport: { width: 800, height: 600 },
      timeout: 1_500,
      scope: "shared",
      locale: "en-GB",
      timezone: "Europe/Lisbon",
      userAgent: "agent/1",
      executablePath: "/usr/bin/chromium",
      profilePath: "/tmp/profile",
      deviceScaleFactor: 2,
      args: ["--no-sandbox", "--disable-gpu"],
      metadata: { team: "qa" },
    });
  });

  it("accepts the 'window' viewport sentinel", () => {
    const config = normalizeBrowserConfig({
      name: "windowed",
      viewport: "window",
    });
    expect(config.viewport).toBe("window");
  });

  it("rejects invalid viewport dimensions", () => {
    expect(() =>
      normalizeBrowserConfig({
        name: "bad",
        viewport: { width: 0, height: 800 },
      })
    ).toThrow(BrowserValidationError);
    expect(() =>
      normalizeBrowserConfig({
        name: "bad",
        viewport: { width: 1280, height: 10_001 },
      })
    ).toThrow(BrowserValidationError);
    expect(() =>
      normalizeBrowserConfig({
        name: "bad",
        viewport: { width: 1.5, height: 800 },
      })
    ).toThrow(BrowserValidationError);
    expect(() =>
      normalizeBrowserConfig({ name: "bad", viewport: "fullscreen" as never })
    ).toThrow(BrowserValidationError);
  });

  it("rejects an invalid timeout", () => {
    for (const timeout of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        normalizeBrowserConfig({ name: "bad", timeout })
      ).toThrow(BrowserValidationError);
    }
  });

  it("rejects an unsupported provider", () => {
    expect(() =>
      normalizeBrowserConfig({ name: "bad", provider: "selenium" as never })
    ).toThrow(BrowserValidationError);
  });

  it("rejects an unsupported scope", () => {
    expect(() =>
      normalizeBrowserConfig({ name: "bad", scope: "global" as never })
    ).toThrow(BrowserValidationError);
  });

  it("rejects an invalid deviceScaleFactor", () => {
    expect(() =>
      normalizeBrowserConfig({ name: "bad", deviceScaleFactor: 0 })
    ).toThrow(BrowserValidationError);
    expect(() =>
      normalizeBrowserConfig({ name: "bad", deviceScaleFactor: -2 })
    ).toThrow(BrowserValidationError);
  });

  it("rejects a name longer than the maximum", () => {
    expect(() =>
      normalizeBrowserConfig({ name: "x".repeat(201) })
    ).toThrow(BrowserValidationError);
  });
});

describe("CDP configuration (P2-05)", () => {
  it("makes cdpUrl imply shared scope", () => {
    const config = normalizeBrowserConfig({
      name: "cdp",
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
    });
    expect(config.scope).toBe("shared");
    expect(config.cdpUrl).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
  });

  it("rejects an explicit thread scope combined with cdpUrl", () => {
    expect(() =>
      normalizeBrowserConfig({
        name: "cdp",
        scope: "thread",
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      })
    ).toThrow(BrowserValidationError);
  });

  it("accepts ws, wss, http and https CDP schemes", () => {
    for (const endpoint of [
      "ws://127.0.0.1:9222/devtools/browser/abc",
      "wss://host.example/devtools/browser/abc",
      "http://localhost:9222/json/version",
      "https://host.example/json/version",
    ]) {
      expect(assertCdpUrl(endpoint)).toBe(new URL(endpoint).toString());
    }
  });

  it("rejects unsupported CDP schemes and embedded credentials", () => {
    expect(() => assertCdpUrl("ftp://127.0.0.1:9222")).toThrow(
      BrowserValidationError
    );
    expect(() => assertCdpUrl("file:///etc/passwd")).toThrow(
      BrowserValidationError
    );
    expect(() => assertCdpUrl("ws://user:pass@127.0.0.1:9222")).toThrow(
      BrowserValidationError
    );
    expect(() => assertCdpUrl("")).toThrow(BrowserValidationError);
    expect(() => assertCdpUrl("not a url")).toThrow(BrowserValidationError);
  });
});

describe("assertBrowserUrl SSRF guard (P2-05)", () => {
  it("blocks loopback, private and link-local destinations by default", () => {
    for (const url of [
      "http://127.0.0.1:8080/",
      "http://localhost/",
      "http://10.0.0.5/",
      "http://172.16.4.4/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://metadata.google.internal/",
    ]) {
      expect(() => assertBrowserUrl(url)).toThrow(BrowserValidationError);
    }
  });

  it("allows private hosts only when explicitly allowed", () => {
    const url = assertBrowserUrl("http://127.0.0.1:8080/page", {
      allowPrivateHosts: true,
    });
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).toBe("8080");
  });

  it("allows public hosts by default", () => {
    const url = assertBrowserUrl("https://example.com/path?q=1");
    expect(url.hostname).toBe("example.com");
  });

  it("rejects embedded credentials", () => {
    expect(() =>
      assertBrowserUrl("https://user:pass@example.com/")
    ).toThrow(BrowserValidationError);
  });

  it("rejects non-http(s) schemes", () => {
    for (const url of ["ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)"]) {
      expect(() => assertBrowserUrl(url)).toThrow(BrowserValidationError);
    }
  });

  it("rejects empty and malformed urls", () => {
    expect(() => assertBrowserUrl("")).toThrow(BrowserValidationError);
    expect(() => assertBrowserUrl("not a url")).toThrow(
      BrowserValidationError
    );
  });
});

describe("browserConfigFromParameters aliases (P2-05)", () => {
  it("maps every documented alias onto the browser config", () => {
    const config = browserConfigFromParameters(
      {
        browserProfileId: "profile-1",
        browserName: "aliased",
        description: "from parameters",
        provider: "playwright",
        headless: "false",
        viewportWidth: 1024,
        viewportHeight: 768,
        timeoutMs: 12_000,
        scope: "shared",
        wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
        chromePath: "/opt/chrome",
        profile: "/tmp/profile",
        deviceScaleFactor: "2",
        locale: "pt-PT",
        timezone: "Europe/Lisbon",
        userAgent: "agent/2",
        args: ["--no-sandbox"],
        allowPrivateHosts: "true",
        metadata: { key: "value" },
      },
      "node-1"
    );

    expect(config).toMatchObject({
      id: "profile-1",
      name: "aliased",
      description: "from parameters",
      provider: "playwright",
      headless: false,
      viewport: { width: 1024, height: 768 },
      timeout: 12_000,
      scope: "shared",
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      executablePath: "/opt/chrome",
      profilePath: "/tmp/profile",
      deviceScaleFactor: 2,
      locale: "pt-PT",
      timezone: "Europe/Lisbon",
      userAgent: "agent/2",
      args: ["--no-sandbox"],
      allowPrivateHosts: true,
      metadata: { key: "value" },
    });
  });

  it("maps the viewport aliases and the window sentinel", () => {
    expect(
      browserConfigFromParameters({ viewportWidth: 640, viewportHeight: 480 }, "n")
        .viewport
    ).toEqual({ width: 640, height: 480 });
    expect(
      browserConfigFromParameters({ viewport: "window" }, "n").viewport
    ).toBe("window");
    expect(
      browserConfigFromParameters({ viewportWindow: true }, "n").viewport
    ).toBe("window");
  });

  it("falls back to the node id for the name and accepts the id/browserId aliases", () => {
    expect(browserConfigFromParameters({}, "node-xyz").name).toBe("node-xyz");
    expect(browserConfigFromParameters({ id: "raw-id" }, "n").id).toBe("raw-id");
    expect(
      browserConfigFromParameters({ browserId: "browser-1" }, "n").id
    ).toBe("browser-1");
  });

  it("round-trips through normalizeBrowserConfig", () => {
    const normalized = normalizeBrowserConfig(
      browserConfigFromParameters(
        { browserName: "round", viewportWidth: 800, viewportHeight: 600 },
        "n"
      )
    );
    expect(normalized).toMatchObject({
      name: "round",
      viewport: { width: 800, height: 600 },
      headless: true,
      scope: "thread",
      timeout: BROWSER_DEFAULT_TIMEOUT_MS,
    });
  });
});

describe("browserResourceDescriptorOf (P2-05)", () => {
  it("projects a JSON-safe descriptor without secrets or private-host flags", () => {
    const descriptor = browserResourceDescriptorOf(
      normalizeBrowserConfig({
        id: "desc-1",
        name: "descriptor",
        description: "shape",
        provider: "playwright",
        headless: false,
        viewport: "window",
        timeout: 5_000,
        scope: "shared",
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
        executablePath: "/opt/chrome",
        profilePath: "/tmp/profile",
        allowPrivateHosts: true,
        userAgent: "agent/3",
        locale: "en-US",
        metadata: { team: "qa" },
      })
    );

    expect(descriptor).toMatchObject({
      type: "mastra.browser",
      id: "desc-1",
      name: "descriptor",
      description: "shape",
      provider: "playwright",
      headless: false,
      viewport: "window",
      timeout: 5_000,
      scope: "shared",
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      executablePath: "/opt/chrome",
      profilePath: "/tmp/profile",
      metadata: { team: "qa" },
    });

    expect(
      Object.prototype.hasOwnProperty.call(descriptor, "allowPrivateHosts")
    ).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(descriptor, "userAgent")).toBe(
      false
    );
    expect(Object.prototype.hasOwnProperty.call(descriptor, "locale")).toBe(
      false
    );

    // JSON-safe: no functions, cycles, or live objects.
    expect(JSON.parse(JSON.stringify(descriptor))).toEqual(descriptor);
  });
});

describe("wait validators (P2-05)", () => {
  it("accepts supported wait states and strategies", () => {
    expect(normalizeWaitState("visible")).toBe("visible");
    expect(normalizeWaitState(undefined)).toBeUndefined();
    expect(normalizeWaitUntil("networkidle")).toBe("networkidle");
    expect(normalizeWaitUntil(undefined)).toBeUndefined();
  });

  it("rejects unsupported wait states and strategies", () => {
    expect(() => normalizeWaitState("ready" as never)).toThrow(
      BrowserValidationError
    );
    expect(() => normalizeWaitUntil("complete" as never)).toThrow(
      BrowserValidationError
    );
  });
});
