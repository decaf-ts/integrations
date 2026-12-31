import { jest } from "@jest/globals";
import {
  ApplicationInitStatus,
  createEnvironmentInjector,
  EnvironmentInjector,
  ɵINJECTOR_SCOPE,
} from "@angular/core";
import {
  Decoration,
  Metadata,
  metadata,
  propMetadata,
} from "@decaf-ts/decoration";
import { getUIAttributeKey, UIKeys } from "@decaf-ts/ui-decorators";
import {
  SentryAngularRouteKeys,
  SentryAngularSlotKeys,
} from "../../src/sentry/angular/constants";
import type { SentryAngularRuntimeLike } from "../../src/sentry/angular/types";

export interface SimulatedGuardSlots {
  canActivate?: unknown;
  canActivateChild?: unknown;
  canMatch?: unknown;
  canDeactivate?: unknown;
}

export function simulatedUiroutesBase(props?: Record<string, unknown>) {
  return (original: any) => {
    const meta = { name: original.name, props };
    return metadata(
      Metadata.key(UIKeys.REFLECT, SentryAngularRouteKeys.ROUTES),
      meta
    )(original);
  };
}

export function simulatedUipageBase<P = Record<string, unknown>>(config: P) {
  return (original: any, propertyKey?: any) =>
    propMetadata(
      getUIAttributeKey(String(propertyKey), SentryAngularRouteKeys.PAGE),
      config
    )(original, propertyKey);
}

export function simulatedUiguardBase(
  config?: Record<string, unknown>,
  inheritKeys: unknown = true,
  handler: any = {}
) {
  const handlerSlots: SimulatedGuardSlots =
    typeof handler === "function" ? { canActivate: handler } : handler;
  return (original: any, propertyKey?: any) => {
    if (config)
      propMetadata(
        getUIAttributeKey(String(propertyKey), SentryAngularRouteKeys.GUARD),
        { props: config, inheritKeys }
      )(original, propertyKey);
    for (const slot of Object.keys(handlerSlots) as (keyof SimulatedGuardSlots)[]) {
      const key = SentryAngularSlotKeys[slot];
      propMetadata(
        getUIAttributeKey(String(propertyKey), key),
        handlerSlots[slot]
      )(original, propertyKey);
    }
  };
}

export function uiroutesDecorator(props?: Record<string, unknown>) {
  return Decoration.for(SentryAngularRouteKeys.ROUTES)
    .define({ decorator: simulatedUiroutesBase, args: [props] } as any)
    .apply();
}

export function uipageDecorator<P = Record<string, unknown>>(config: P) {
  return Decoration.for(SentryAngularRouteKeys.PAGE)
    .define({ decorator: simulatedUipageBase, args: [config] } as any)
    .apply();
}

export function uiguardDecorator(
  config?: Record<string, unknown>,
  inheritKeys: unknown = true,
  handler: any = {}
) {
  const handlerSlots: SimulatedGuardSlots =
    typeof handler === "function" ? { canActivate: handler } : handler;
  return Decoration.for(SentryAngularRouteKeys.GUARD)
    .define({
      decorator: simulatedUiguardBase,
      args: [config, inheritKeys, handlerSlots],
    } as any)
    .apply();
}

export function uicanactivateDecorator(fn: unknown) {
  return uiguardDecorator(undefined, true, { canActivate: fn });
}

export function createAngularRootInjector(
  providers: any[] = []
): EnvironmentInjector {
  return createEnvironmentInjector(
    [{ provide: ɵINJECTOR_SCOPE, useValue: "root" }, ...providers] as any,
    null
  );
}

export function runAngularAppInitializers(
  injector: EnvironmentInjector
): Promise<void> {
  const status = injector.get(ApplicationInitStatus) as any;
  status.runInitializers();
  return status.donePromise ?? Promise.resolve();
}

export interface MockSentryAngularSpan {
  setAttributes: jest.Mock;
  setAttribute: jest.Mock;
}

export interface MockSentryAngularRuntime {
  runtime: SentryAngularRuntimeLike;
  span: MockSentryAngularSpan;
  captureException: jest.Mock;
  captureMessage: jest.Mock;
  addBreadcrumb: jest.Mock;
  setTags: jest.Mock;
  setTag: jest.Mock;
  setContext: jest.Mock;
  getActiveSpan: jest.Mock;
  startSpan: jest.Mock;
  startInactiveSpan: jest.Mock;
  startSpanManual: jest.Mock;
  init: jest.Mock;
  browserTracingIntegration: jest.Mock;
}

export function createMockSentryAngularRuntime(
  overrides: Record<string, unknown> = {}
): MockSentryAngularRuntime {
  const span: MockSentryAngularSpan = {
    setAttributes: jest.fn(),
    setAttribute: jest.fn(),
  };
  const captureException = jest.fn();
  const captureMessage = jest.fn();
  const addBreadcrumb = jest.fn();
  const setTags = jest.fn();
  const setTag = jest.fn();
  const setContext = jest.fn();
  const getActiveSpan = jest.fn(() => span);
  const startSpan = jest.fn();
  const startInactiveSpan = jest.fn();
  const startSpanManual = jest.fn();
  const init = jest.fn();
  const browserTracingIntegration = jest.fn();
  const scope = {
    setTags: jest.fn(),
    setTag: jest.fn(),
    setContext: jest.fn(),
    addBreadcrumb: jest.fn(),
  };
  const runtime = {
    captureException,
    captureMessage,
    addBreadcrumb,
    setTags,
    setTag,
    setContext,
    getActiveSpan,
    getCurrentScope: jest.fn(() => scope),
    startSpan,
    startInactiveSpan,
    startSpanManual,
    init,
    browserTracingIntegration,
    ...overrides,
  } as unknown as SentryAngularRuntimeLike;
  return {
    runtime,
    span,
    captureException,
    captureMessage,
    addBreadcrumb,
    setTags,
    setTag,
    setContext,
    getActiveSpan,
    startSpan,
    startInactiveSpan,
    startSpanManual,
    init,
    browserTracingIntegration,
  };
}

export function decorationExtrasCount(key: string): number {
  const decorators = (Decoration as any).decorators;
  const flavour = decorators?.[key]?.[Decoration.defaultFlavour];
  return flavour?.extras?.size ?? 0;
}
