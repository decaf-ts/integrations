import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { ErrorHandler } from "@angular/core";
import { Router } from "@angular/router";
import { Subject } from "rxjs";
import { resetSentryState } from "../../src/sentry";
import {
  DECAF_SENTRY_ANGULAR_CONFIG,
  DecafSentryErrorHandler,
  SentryNavigationInstrumentation,
  provideDecafSentryAngular,
  resetDecafSentryAngularState,
} from "../../src/sentry/angular";
import {
  createAngularRootInjector,
  runAngularAppInitializers,
} from "../helpers/sentry-angular";

let angularImports = 0;
let browserImports = 0;

jest.unstable_mockModule(
  "@sentry/angular",
  () => {
    angularImports += 1;
    return {};
  },
  { virtual: true }
);

jest.unstable_mockModule(
  "@sentry/browser",
  () => {
    browserImports += 1;
    return {};
  },
  { virtual: true }
);

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("Sentry Angular disabled mode import isolation", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("ErrorHandler enabled:false never attempts @sentry/* imports", async () => {
    const handler = new DecafSentryErrorHandler({ enabled: false });
    expect(() => handler.handleError(new Error("disabled"))).not.toThrow();
    await flushMicrotasks();
    expect(angularImports).toBe(0);
    expect(browserImports).toBe(0);
  });

  it("instrumentation enabled:false never subscribes or attempts @sentry/* imports", async () => {
    const subject = new Subject<any>();
    const subscribe = jest.fn((observer: any) => subject.subscribe(observer));
    const router = {
      events: { subscribe },
      routerState: { snapshot: { root: { data: {}, routeConfig: {} } } },
    };
    const instrumentation = new SentryNavigationInstrumentation(router, {
      enabled: false,
    });
    expect(instrumentation.start()).toBe(false);
    await flushMicrotasks();
    expect(subscribe).not.toHaveBeenCalled();
    expect(angularImports).toBe(0);
    expect(browserImports).toBe(0);
  });

  it("providers enabled:false make every surface a no-op and never attempt @sentry/* imports", async () => {
    const subject = new Subject<any>();
    const subscribe = jest.fn((observer: any) => subject.subscribe(observer));
    const router = {
      events: { subscribe },
      routerState: { snapshot: { root: { data: {}, routeConfig: {} } } },
    };
    const options = { enabled: false };
    const injector = createAngularRootInjector([
      { provide: Router, useValue: router },
      provideDecafSentryAngular(options),
    ]);
    expect(injector.get(DECAF_SENTRY_ANGULAR_CONFIG)).toEqual(options);

    await runAngularAppInitializers(injector);
    const instrumentation = injector.get(
      SentryNavigationInstrumentation
    ) as SentryNavigationInstrumentation;
    expect(instrumentation.start()).toBe(false);
    const handler = injector.get(ErrorHandler);
    expect(handler).toBeInstanceOf(DecafSentryErrorHandler);
    expect(() => handler.handleError(new Error("disabled"))).not.toThrow();
    await flushMicrotasks();

    expect(subscribe).not.toHaveBeenCalled();
    expect(angularImports).toBe(0);
    expect(browserImports).toBe(0);
  });
});
