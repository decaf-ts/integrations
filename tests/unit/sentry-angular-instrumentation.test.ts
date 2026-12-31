import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { NavigationEnd } from "@angular/router";
import { Subject } from "rxjs";
import { resetSentryState } from "../../src/sentry";
import {
  SentryAngularNavigationBreadcrumbCategory,
  SentryAngularRouteContext,
  SentryAngularRouteTags,
  SentryNavigationInstrumentation,
  resetDecafSentryAngularState,
} from "../../src/sentry/angular";
import {
  getSentryAngularRouteClasses,
  resetSentryAngularRouteRegistry,
} from "../../src/sentry/angular/route-metadata";
import {
  createMockSentryAngularRuntime,
  uiguardDecorator,
  uipageDecorator,
  uiroutesDecorator,
} from "../helpers/sentry-angular";

interface RouterHarness {
  router: any;
  subject: Subject<any>;
  eventsSubscribe: jest.Mock;
  unsubscribe: jest.Mock;
  setRoute: (
    data: Record<string, unknown>,
    routeConfig?: Record<string, unknown>,
    url?: string
  ) => void;
}

function createRouterHarness(): RouterHarness {
  const subject = new Subject<any>();
  const unsubscribe = jest.fn();
  const eventsSubscribe = jest.fn((observer: any) => {
    const sub = subject.subscribe(observer);
    return {
      unsubscribe: () => {
        unsubscribe();
        sub.unsubscribe();
      },
    };
  });
  const router: any = {
    events: { subscribe: eventsSubscribe },
    routerState: { snapshot: { root: { data: {}, routeConfig: {} } } },
  };
  return {
    router,
    subject,
    eventsSubscribe,
    unsubscribe,
    setRoute(data, routeConfig = {}, url = "/orders") {
      const leaf: any = { data, routeConfig, firstChild: null };
      router.routerState = { snapshot: { root: { firstChild: leaf } } };
      router.__url = url;
    },
  };
}

function emitNavigation(
  harness: RouterHarness,
  url = "/orders",
  urlAfterRedirects = url
) {
  harness.subject.next(new NavigationEnd(1, url, urlAfterRedirects));
}

describe("SentryNavigationInstrumentation", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("enriches tags, context, active span and one breadcrumb per NavigationEnd from route metadata", () => {
    const guard = jest.fn();

    @uiroutesDecorator({ label: "orders" })
    class OrdersRoute {
      @uipageDecorator({
        path: "orders",
        model: "Order",
        operation: "list",
      })
      @uiguardDecorator(
        { roles: ["admin"], namespaces: ["company"] },
        false,
        { canActivate: guard }
      )
      orders!: unknown;
    }

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({}, { path: "orders" }, "/orders");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );

    expect(instrumentation.start()).toBe(true);
    emitNavigation(harness, "/orders");
    emitNavigation(harness, "/orders");

    expect(mock.captureException).not.toHaveBeenCalled();
    expect(mock.captureMessage).not.toHaveBeenCalled();
    expect(mock.startSpan).not.toHaveBeenCalled();
    expect(mock.startInactiveSpan).not.toHaveBeenCalled();
    expect(mock.startSpanManual).not.toHaveBeenCalled();

    expect(mock.setTags).toHaveBeenCalledTimes(2);
    expect(mock.setTags).toHaveBeenNthCalledWith(1, {
      [SentryAngularRouteTags.name]: "OrdersRoute",
      [SentryAngularRouteTags.path]: "orders",
      [SentryAngularRouteTags.model]: "Order",
      [SentryAngularRouteTags.operation]: "list",
      [SentryAngularRouteTags.guard]:
        "roles,namespaces,canActivate",
    });
    expect(mock.setContext).toHaveBeenCalledTimes(2);
    expect(mock.setContext).toHaveBeenNthCalledWith(
      1,
      SentryAngularRouteContext,
      {
        routeName: "OrdersRoute",
        path: "orders",
        model: "Order",
        operation: "list",
        guardKeys: ["roles", "namespaces"],
        guardSlots: ["canActivate"],
      }
    );
    expect(mock.span.setAttributes).toHaveBeenCalledTimes(2);
    expect(mock.span.setAttributes).toHaveBeenNthCalledWith(1, {
      [SentryAngularRouteTags.name]: "OrdersRoute",
      [SentryAngularRouteTags.path]: "orders",
      [SentryAngularRouteTags.model]: "Order",
      [SentryAngularRouteTags.operation]: "list",
      [SentryAngularRouteTags.guard]:
        "roles,namespaces,canActivate",
    });
    expect(mock.span.setAttribute).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(2);
    expect(mock.addBreadcrumb).toHaveBeenNthCalledWith(1, {
      category: SentryAngularNavigationBreadcrumbCategory,
      level: "info",
      message: "decaf.route orders",
      data: {
        routeName: "OrdersRoute",
        path: "orders",
        model: "Order",
        operation: "list",
        guardKeys: ["roles", "namespaces"],
        guardSlots: ["canActivate"],
        [SentryAngularRouteTags.name]: "OrdersRoute",
        [SentryAngularRouteTags.path]: "orders",
        [SentryAngularRouteTags.model]: "Order",
        [SentryAngularRouteTags.operation]: "list",
        [SentryAngularRouteTags.guard]:
          "roles,namespaces,canActivate",
      },
    });
    expect(OrdersRoute).toBeDefined();
  });

  it("falls back to setAttribute when the active span has no setAttributes", () => {
    const guard = jest.fn();
    @uiroutesDecorator({ label: "orders" })
    class OrdersRoute {
      @uipageDecorator({ path: "orders" })
      orders!: unknown;
    }
    expect(OrdersRoute).toBeDefined();
    expect(guard).not.toHaveBeenCalled();

    const mock = createMockSentryAngularRuntime();
    (mock.span as any).setAttributes = undefined;
    const harness = createRouterHarness();
    harness.setRoute({}, { path: "orders" }, "/orders");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, "/orders");

    expect(mock.span.setAttribute).toHaveBeenCalledWith(
      SentryAngularRouteTags.name,
      "OrdersRoute"
    );
    expect(mock.span.setAttribute).toHaveBeenCalledWith(
      SentryAngularRouteTags.path,
      "orders"
    );
  });

  it("subscribes once for repeated start calls and unsubscribes on stop", () => {
    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({ route: "late/path" }, { path: "late/path" }, "/late/path");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );

    expect(instrumentation.isStarted).toBe(false);
    expect(instrumentation.start()).toBe(true);
    expect(instrumentation.isStarted).toBe(true);
    expect(instrumentation.start()).toBe(false);
    expect(instrumentation.start()).toBe(false);
    expect(harness.eventsSubscribe).toHaveBeenCalledTimes(1);
    expect(harness.unsubscribe).not.toHaveBeenCalled();

    instrumentation.stop();
    expect(instrumentation.isStarted).toBe(false);
    expect(harness.unsubscribe).toHaveBeenCalledTimes(1);
    instrumentation.stop();
    expect(harness.unsubscribe).toHaveBeenCalledTimes(1);

    expect(instrumentation.start()).toBe(true);
    expect(harness.eventsSubscribe).toHaveBeenCalledTimes(2);
  });

  it("unsubscribes on ngOnDestroy and on DestroyRef cleanup", () => {
    const mock = createMockSentryAngularRuntime();
    const destroyed: Array<() => void> = [];
    const destroyRef = {
      onDestroy: jest.fn((callback: () => void) => {
        destroyed.push(callback);
        return { unsubscribe: jest.fn() };
      }),
    } as any;

    const firstHarness = createRouterHarness();
    firstHarness.setRoute({ route: "first" }, { path: "first" }, "/first");
    const first = new SentryNavigationInstrumentation(
      firstHarness.router,
      { runtime: mock.runtime },
      destroyRef
    );
    first.start();
    expect(destroyRef.onDestroy).toHaveBeenCalledTimes(1);
    first.ngOnDestroy();
    expect(firstHarness.unsubscribe).toHaveBeenCalledTimes(1);
    expect(first.start()).toBe(false);
    expect(firstHarness.eventsSubscribe).toHaveBeenCalledTimes(1);

    const secondHarness = createRouterHarness();
    secondHarness.setRoute({ route: "second" }, { path: "second" }, "/second");
    const second = new SentryNavigationInstrumentation(
      secondHarness.router,
      { runtime: mock.runtime },
      destroyRef
    );
    second.start();
    expect(destroyed).toHaveLength(2);
    destroyed[1]();
    expect(secondHarness.unsubscribe).toHaveBeenCalledTimes(1);
    expect(second.isStarted).toBe(false);
    expect(second.start()).toBe(false);
  });

  it("skips enrichment when Angular Sentry is disabled", () => {
    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({ route: "disabled" }, { path: "disabled" }, "/disabled");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime, enabled: false }
    );

    expect(instrumentation.start()).toBe(false);
    expect(harness.eventsSubscribe).not.toHaveBeenCalled();
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
  });

  for (const [name, data, routeConfig] of [
    ["snapshot data sentry:false", { sentry: false }, { path: "orders" }],
    ["snapshot data instrument:false", { instrument: false }, { path: "orders" }],
    ["routeConfig sentry:false", {}, { path: "orders", sentry: false }],
    ["routeConfig instrument:false", {}, { path: "orders", instrument: false }],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
    it(`skips enrichment for route opt-out via ${name}`, () => {
      const mock = createMockSentryAngularRuntime();
      const harness = createRouterHarness();
      harness.setRoute(data, routeConfig, "/orders");
      const instrumentation = new SentryNavigationInstrumentation(
        harness.router,
        { runtime: mock.runtime }
      );
      instrumentation.start();
      emitNavigation(harness, "/orders");

      expect(mock.setTags).not.toHaveBeenCalled();
      expect(mock.setTag).not.toHaveBeenCalled();
      expect(mock.setContext).not.toHaveBeenCalled();
      expect(mock.span.setAttributes).not.toHaveBeenCalled();
      expect(mock.span.setAttribute).not.toHaveBeenCalled();
      expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    });
  }

  it("skips enrichment for a field opted out via uipage metadata while enriching sibling routes", () => {
    @uiroutesDecorator({ label: "mixed" })
    class MixedRoute {
      @uipageDecorator({ path: "secret", sentry: false })
      secret!: unknown;

      @uipageDecorator({ path: "public", model: "Public", operation: "view" })
      open!: unknown;
    }

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({}, { path: "secret" }, "/secret");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, "/secret");
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    expect(mock.setTags).not.toHaveBeenCalled();

    harness.setRoute({}, { path: "public" }, "/public");
    emitNavigation(harness, "/public");
    expect(mock.setTags).toHaveBeenCalledTimes(1);
    expect(mock.setTags).toHaveBeenCalledWith({
      [SentryAngularRouteTags.name]: "MixedRoute",
      [SentryAngularRouteTags.path]: "public",
      [SentryAngularRouteTags.model]: "Public",
      [SentryAngularRouteTags.operation]: "view",
    });
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(MixedRoute).toBeDefined();
  });

  it("skips enrichment when uiroutes metadata opts out the class", () => {
    @uiroutesDecorator({ instrument: false })
    class OptOutClass {
      @uipageDecorator({ path: "opt-out-class", model: "OptOut" })
      page!: unknown;
    }

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({}, { path: "opt-out-class" }, "/opt-out-class");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, "/opt-out-class");

    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    expect(OptOutClass).toBeDefined();
  });

  it("skips enrichment for a route field whose stacked uiguard is opted out", () => {
    const guard = jest.fn();

    @uiroutesDecorator({ label: "guarded-opt-out" })
    class GuardOptOutRoute {
      @uipageDecorator({ path: "guarded", model: "Guarded" })
      @uiguardDecorator({ sentry: false }, true, { canActivate: guard })
      guarded!: unknown;
    }

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute({}, { path: "guarded" }, "/guarded");
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, "/guarded");

    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
    expect(GuardOptOutRoute).toBeDefined();
  });

  it("skips enrichment for opt-out-only route classes via uiroutes, uipage and uiguard", () => {
    const guard = jest.fn();

    @uiroutesDecorator({ sentry: false })
    class OnlyOptOutRoutes {}

    class OnlyOptOutPage {
      @uipageDecorator({ path: "only-opt-out-page", sentry: false })
      page!: unknown;
    }

    class OnlyOptOutGuard {
      @uiguardDecorator({ sentry: false }, true, {
        canActivate: guard,
      })
      guard!: unknown;
    }

    expect(OnlyOptOutRoutes).toBeDefined();
    expect(OnlyOptOutPage).toBeDefined();
    expect(OnlyOptOutGuard).toBeDefined();
    const registered = getSentryAngularRouteClasses();
    expect(registered).not.toContain(OnlyOptOutRoutes);
    expect(registered).not.toContain(OnlyOptOutPage);
    expect(registered).not.toContain(OnlyOptOutGuard);

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();

    harness.setRoute({}, { path: "only-opt-out" }, "/only-opt-out");
    emitNavigation(harness, "/only-opt-out");
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.setTag).not.toHaveBeenCalled();
    expect(mock.setContext).not.toHaveBeenCalled();
    expect(mock.span.setAttributes).not.toHaveBeenCalled();
    expect(mock.span.setAttribute).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();

    harness.setRoute({}, { path: "only-opt-out-page" }, "/only-opt-out-page");
    emitNavigation(harness, "/only-opt-out-page");
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.setTag).not.toHaveBeenCalled();
    expect(mock.setContext).not.toHaveBeenCalled();
    expect(mock.span.setAttributes).not.toHaveBeenCalled();
    expect(mock.span.setAttribute).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();

    harness.setRoute({}, { path: "guard" }, "/guard");
    emitNavigation(harness, "/guard");
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.setTag).not.toHaveBeenCalled();
    expect(mock.setContext).not.toHaveBeenCalled();
    expect(mock.span.setAttributes).not.toHaveBeenCalled();
    expect(mock.span.setAttribute).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
  });

  it("enriches late-import route data from snapshot.data without a route registry entry", () => {
    resetSentryAngularRouteRegistry();
    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    harness.setRoute(
      {
        route: "legacy/items",
        modelName: "LegacyModel",
        operation: "view",
      },
      { path: "legacy/items" },
      "/legacy/items"
    );
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, "/legacy/items");

    expect(mock.setTags).toHaveBeenCalledWith({
      [SentryAngularRouteTags.path]: "legacy/items",
      [SentryAngularRouteTags.model]: "LegacyModel",
      [SentryAngularRouteTags.operation]: "view",
    });
    expect(mock.setContext).toHaveBeenCalledWith(SentryAngularRouteContext, {
      path: "legacy/items",
      model: "LegacyModel",
      operation: "view",
    });
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb.mock.calls[0][0].message).toBe(
      "decaf.route legacy/items"
    );
    expect(mock.captureException).not.toHaveBeenCalled();
    expect(mock.captureMessage).not.toHaveBeenCalled();
    expect(mock.startInactiveSpan).not.toHaveBeenCalled();
  });

  it("masks dynamic secret/PII path segments when no declared route pattern matches", () => {
    resetSentryAngularRouteRegistry();
    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    const email = "jane.doe@example.com";
    const inviteToken = "INV9f8e7d6c5b4a";
    const rawPath = `reset/${email}/invite/${inviteToken}`;
    harness.setRoute(
      { operation: "reset password=S3cr3t!" },
      { path: rawPath },
      `/${rawPath}?password=S3cr3t!`
    );
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, `/${rawPath}`, `/${rawPath}?password=S3cr3t!`);

    const expectedPath = "reset/:param/invite/:param";
    const expectedTags = {
      [SentryAngularRouteTags.path]: expectedPath,
      [SentryAngularRouteTags.operation]: "reset [REDACTED]",
    };
    const expectedContext = {
      path: expectedPath,
      operation: "reset [REDACTED]",
    };
    expect(mock.setTags).toHaveBeenCalledTimes(1);
    expect(mock.setTags).toHaveBeenCalledWith(expectedTags);
    expect(mock.setContext).toHaveBeenCalledTimes(1);
    expect(mock.setContext).toHaveBeenCalledWith(
      SentryAngularRouteContext,
      expectedContext
    );
    expect(mock.span.setAttributes).toHaveBeenCalledTimes(1);
    expect(mock.span.setAttributes).toHaveBeenCalledWith(expectedTags);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb).toHaveBeenCalledWith({
      category: SentryAngularNavigationBreadcrumbCategory,
      level: "info",
      message: `decaf.route ${expectedPath}`,
      data: { ...expectedContext, ...expectedTags },
    });
    for (const payload of [
      mock.setTags.mock.calls,
      mock.setContext.mock.calls,
      mock.span.setAttributes.mock.calls,
      mock.addBreadcrumb.mock.calls,
    ]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(email);
      expect(serialized).not.toContain(inviteToken);
      expect(serialized).not.toContain("S3cr3t!");
    }
  });

  it("prefers a declared route pattern over the concrete URL path in enrichment", () => {
    @uiroutesDecorator({ label: "users" })
    class UsersRoute {
      @uipageDecorator({
        path: "users/:id",
        model: "User",
        operation: "view",
      })
      user!: unknown;
    }

    const mock = createMockSentryAngularRuntime();
    const harness = createRouterHarness();
    const email = "jane.doe@example.com";
    const rawPath = `users/${email}`;
    harness.setRoute(
      { route: rawPath },
      { path: rawPath },
      `/${rawPath}?password=S3cr3t!`
    );
    const instrumentation = new SentryNavigationInstrumentation(
      harness.router,
      { runtime: mock.runtime }
    );
    instrumentation.start();
    emitNavigation(harness, `/${rawPath}`, `/${rawPath}?password=S3cr3t!`);

    const expectedTags = {
      [SentryAngularRouteTags.name]: "UsersRoute",
      [SentryAngularRouteTags.path]: "users/:id",
      [SentryAngularRouteTags.model]: "User",
      [SentryAngularRouteTags.operation]: "view",
    };
    const expectedContext = {
      routeName: "UsersRoute",
      path: "users/:id",
      model: "User",
      operation: "view",
    };
    expect(mock.setTags).toHaveBeenCalledTimes(1);
    expect(mock.setTags).toHaveBeenCalledWith(expectedTags);
    expect(mock.setContext).toHaveBeenCalledTimes(1);
    expect(mock.setContext).toHaveBeenCalledWith(
      SentryAngularRouteContext,
      expectedContext
    );
    expect(mock.span.setAttributes).toHaveBeenCalledTimes(1);
    expect(mock.span.setAttributes).toHaveBeenCalledWith(expectedTags);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb).toHaveBeenCalledWith({
      category: SentryAngularNavigationBreadcrumbCategory,
      level: "info",
      message: "decaf.route users/:id",
      data: { ...expectedContext, ...expectedTags },
    });
    for (const payload of [
      mock.setTags.mock.calls,
      mock.setContext.mock.calls,
      mock.span.setAttributes.mock.calls,
      mock.addBreadcrumb.mock.calls,
    ]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(email);
      expect(serialized).not.toContain("S3cr3t!");
    }
    expect(UsersRoute).toBeDefined();
  });
});
