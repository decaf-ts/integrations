import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { ErrorHandler, ɵisEnvironmentProviders } from "@angular/core";
import { Router } from "@angular/router";
import { Subject } from "rxjs";
import { resetSentryState } from "../../src/sentry";
import {
  DECAF_SENTRY_ANGULAR_CONFIG,
  DecafSentryAngularModule,
  DecafSentryErrorHandler,
  SentryNavigationInstrumentation,
  provideDecafSentryAngular,
  resetDecafSentryAngularState,
} from "../../src/sentry/angular";
import {
  createAngularRootInjector,
  createMockSentryAngularRuntime,
  runAngularAppInitializers,
} from "../helpers/sentry-angular";

function createRouterDouble() {
  const subject = new Subject<any>();
  const subscribe = jest.fn((observer: any) => subject.subscribe(observer));
  const router = {
    events: { subscribe },
    routerState: { snapshot: { root: { data: {}, routeConfig: {} } } },
  };
  return { router, subject, subscribe };
}

describe("Sentry Angular providers and module", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("returns EnvironmentProviders registering ErrorHandler, the config token and an app initializer", () => {
    const mock = createMockSentryAngularRuntime();
    const options = { runtime: mock.runtime };
    const providers = provideDecafSentryAngular(options) as any;

    expect(ɵisEnvironmentProviders(providers)).toBe(true);
    expect(Array.isArray(providers.ɵproviders)).toBe(true);
    expect(
      providers.ɵproviders.some(
        (entry: any) =>
          entry?.provide === DECAF_SENTRY_ANGULAR_CONFIG &&
          entry?.useValue === options
      )
    ).toBe(true);
    expect(
      providers.ɵproviders.some(
        (entry: any) =>
          entry?.provide === ErrorHandler &&
          entry?.useClass === DecafSentryErrorHandler
      )
    ).toBe(true);
    expect(
      providers.ɵproviders.some(
        (entry: any) => Array.isArray(entry?.ɵproviders)
      )
    ).toBe(true);

    const injector = createAngularRootInjector([providers]);
    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual(options);
    const handler = injector.get(ErrorHandler);
    expect(handler).toBeInstanceOf(DecafSentryErrorHandler);
    const error = new Error("provider handler");
    handler.handleError(error);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(error);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("provider handler");
  });

  it("lazily resolves and instantiates TraceService once across duplicate providers and injections", async () => {
    const instances: unknown[] = [];
    class FakeTraceService {
      constructor() {
        instances.push(this);
      }
    }
    const mock = createMockSentryAngularRuntime({
      TraceService: FakeTraceService,
    });
    const { router, subscribe } = createRouterDouble();
    const options = { runtime: mock.runtime } as const;

    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      { provide: FakeTraceService, useFactory: () => new FakeTraceService() },
      provideDecafSentryAngular(options),
      provideDecafSentryAngular(options),
    ]);

    expect(instances).toHaveLength(0);
    expect(subscribe).not.toHaveBeenCalled();

    await runAngularAppInitializers(injector);

    expect(instances).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(mock.init).not.toHaveBeenCalled();
    expect(mock.browserTracingIntegration).not.toHaveBeenCalled();
    expect(mock.captureException).not.toHaveBeenCalled();

    const instrumentation = injector.get(
      SentryNavigationInstrumentation
    ) as SentryNavigationInstrumentation;
    expect(instrumentation.isStarted).toBe(true);
    expect(instrumentation.start()).toBe(false);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(injector.get(SentryNavigationInstrumentation)).toBe(instrumentation);
    expect(instances).toHaveLength(1);
  });

  it("falls back to constructing TraceService when it is not provided in the injector", async () => {
    let constructed = 0;
    class FakeTraceService {
      constructor() {
        constructed += 1;
      }
    }
    const mock = createMockSentryAngularRuntime({
      TraceService: FakeTraceService,
    });
    const { router, subscribe } = createRouterDouble();
    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      provideDecafSentryAngular({ runtime: mock.runtime }),
    ]);

    await runAngularAppInitializers(injector);

    expect(constructed).toBe(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(mock.init).not.toHaveBeenCalled();
    expect(mock.browserTracingIntegration).not.toHaveBeenCalled();
  });


  it("makes ErrorHandler, instrumentation and initializer no-ops when enabled is false", async () => {
    let constructed = 0;
    class FakeTraceService {
      constructor() {
        constructed += 1;
      }
    }
    const mock = createMockSentryAngularRuntime({
      TraceService: FakeTraceService,
    });
    const { router, subscribe } = createRouterDouble();
    const options = { enabled: false, runtime: mock.runtime } as const;
    const provider = provideDecafSentryAngular(options);
    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      provider,
    ]);

    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual(options);
    await runAngularAppInitializers(injector);

    expect(constructed).toBe(0);
    expect(subscribe).not.toHaveBeenCalled();

    const instrumentation = injector.get(
      SentryNavigationInstrumentation
    ) as SentryNavigationInstrumentation;
    expect(instrumentation.start()).toBe(false);
    expect(subscribe).not.toHaveBeenCalled();

    const handler = injector.get(ErrorHandler);
    expect(handler).toBeInstanceOf(DecafSentryErrorHandler);
    expect(() => handler.handleError(new Error("disabled provider"))).not.toThrow();
    expect(mock.captureException).not.toHaveBeenCalled();
    expect(mock.init).not.toHaveBeenCalled();
    expect(mock.browserTracingIntegration).not.toHaveBeenCalled();
  });

  it("handles missing @sentry peers without throwing or constructing TraceService", async () => {
    const { router, subscribe } = createRouterDouble();
    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      provideDecafSentryAngular(),
    ]);

    await expect(runAngularAppInitializers(injector)).resolves.toBeUndefined();
    const handler = injector.get(ErrorHandler);
    expect(() => handler.handleError(new Error("missing peer"))).not.toThrow();
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it("wraps the same providers from DecafSentryAngularModule.forRoot", async () => {
    const mock = createMockSentryAngularRuntime();
    const { router, subscribe } = createRouterDouble();
    const options = { runtime: mock.runtime };
    const result = DecafSentryAngularModule.forRoot(options);

    expect(result.ngModule).toBe(DecafSentryAngularModule);
    expect(Array.isArray(result.providers)).toBe(true);
    expect(result.providers).toHaveLength(1);
    expect(
      ɵisEnvironmentProviders(result.providers![0] as any)
    ).toBe(true);

    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      ...(result.providers as any[]),
    ]);
    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual(options);
    expect(injector.get(ErrorHandler)).toBeInstanceOf(DecafSentryErrorHandler);
    await runAngularAppInitializers(injector);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(mock.init).not.toHaveBeenCalled();
    expect(mock.browserTracingIntegration).not.toHaveBeenCalled();
  });
});
