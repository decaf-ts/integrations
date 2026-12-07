/**
 * @module integrations/tests/unit/browser/provider-egress
 * @summary SAA-2972 F-2 regression coverage for the Playwright request guard.
 * @description Drives the provider's per-page request guard directly through a
 * fake page (no browser, no network): a navigation to a literal-blocked host
 * aborts, a public navigation continues, a blocked subresource aborts, and a
 * trusted `allowPrivateHosts` config continues private destinations. Playwright
 * fires this guard for every redirect hop, so an aborted navigation is the
 * redirect-pivot block.
 */
import { describe, it, expect, beforeAll } from "@jest/globals";

import {
  PlaywrightBrowserProvider,
  type BrowserConfig,
} from "../../../src/browser";

type RouteHandler = (route: FakeRoute) => Promise<void> | void;

interface FakeRequest {
  url(): string;
  isNavigationRequest(): boolean;
}

interface FakeRoute {
  request(): FakeRequest;
  continue(): Promise<void>;
  abort(): Promise<void>;
}

interface FakePage {
  route(pattern: string, handler: RouteHandler): Promise<void>;
  isClosed(): boolean;
  setDefaultTimeout(timeout: number): void;
}

async function installGuard(
  config: Partial<BrowserConfig>
): Promise<RouteHandler> {
  const provider = new PlaywrightBrowserProvider();
  const handlers: RouteHandler[] = [];
  const page: FakePage = {
    route: async (_pattern: string, handler: RouteHandler) => {
      handlers.push(handler);
    },
    isClosed: () => false,
    setDefaultTimeout: () => undefined,
  };
  const guardPage = (
    provider as unknown as {
      guardPage(page: FakePage, config: Partial<BrowserConfig>): Promise<void>;
    }
  ).guardPage.bind(provider);
  await guardPage(page, config);
  if (handlers.length === 0) {
    throw new Error("the guard did not install a route handler");
  }
  return handlers[0];
}

function routeFor(
  url: string,
  options: { navigation?: boolean } = {}
): { calls: { continue: number; abort: number }; route: FakeRoute } {
  const calls = { continue: 0, abort: 0 };
  const navigation = options.navigation !== false;
  const route: FakeRoute = {
    request: () => ({
      url: () => url,
      isNavigationRequest: () => navigation,
    }),
    continue: async () => {
      calls.continue += 1;
    },
    abort: async () => {
      calls.abort += 1;
    },
  };
  return { calls, route };
}

describe("Playwright request guard egress policy (SAA-2972 F-2)", () => {
  let strict: RouteHandler;

  beforeAll(async () => {
    strict = await installGuard({ allowPrivateHosts: false });
  });

  for (const url of [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:8080/private",
    "http://[::1]/internal",
    "http://10.0.0.1/",
    "http://metadata.google.internal/computeMetadata/v1/",
  ]) {
    it(`aborts a navigation to ${url} without allowPrivateHosts`, async () => {
      const { calls, route } = routeFor(url);
      await strict(route);
      expect(calls.abort).toBe(1);
      expect(calls.continue).toBe(0);
    });
  }

  it("continues a public navigation", async () => {
    const { calls, route } = routeFor("http://8.8.8.8/resource");
    await strict(route);
    expect(calls.continue).toBe(1);
    expect(calls.abort).toBe(0);
  });

  it("aborts a literal-blocked subresource even when it is not a navigation", async () => {
    const { calls, route } = routeFor("http://127.0.0.1/steal", {
      navigation: false,
    });
    await strict(route);
    expect(calls.abort).toBe(1);
    expect(calls.continue).toBe(0);
  });

  it("continues private destinations when the trusted caller opted in", async () => {
    const trusted = await installGuard({ allowPrivateHosts: true });
    const { calls, route } = routeFor("http://127.0.0.1:8080/private");
    await trusted(route);
    expect(calls.continue).toBe(1);
    expect(calls.abort).toBe(0);
  });
});
