import { jest } from "@jest/globals";
import {
  DefaultLoggingConfig,
  LoggedEnvironment,
  Logging,
  LoggingMode,
  MiniLogger,
  type LoggerFactory,
  type LoggingConfig,
} from "@decaf-ts/logging";
import {
  resetSentryState,
  type SentryRuntimeLike,
  type SentrySpanLike,
} from "../../src/sentry";

export interface MockSentrySpan extends SentrySpanLike {
  options: Record<string, any>;
  attributes: Record<string, any>;
  status?: any;
  setAttribute: jest.Mock;
  setAttributes: jest.Mock;
  setStatus: jest.Mock;
  end: jest.Mock;
}

export interface MockSentryRuntime {
  runtime: SentryRuntimeLike;
  logger: Record<
    "trace" | "debug" | "info" | "warn" | "error" | "fatal",
    jest.Mock
  >;
  captureException: jest.Mock;
  addBreadcrumb: jest.Mock;
  setTags: jest.Mock;
  setTag: jest.Mock;
  setContext: jest.Mock;
  flush: jest.Mock;
  startInactiveSpan: jest.Mock;
  spans: MockSentrySpan[];
}

export function createMockSentryRuntime(): MockSentryRuntime {
  const logger = {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
  };
  const spans: MockSentrySpan[] = [];
  const captureException = jest.fn();
  const addBreadcrumb = jest.fn();
  const setTags = jest.fn();
  const setTag = jest.fn();
  const setContext = jest.fn();
  const flush = jest.fn(async (_timeout?: number) => true);
  const startInactiveSpan = jest.fn((options: Record<string, any>) => {
    const span = {
      options: options || {},
      attributes: { ...((options && options.attributes) || {}) },
      status: undefined,
      setAttribute: jest.fn((key: string, value: unknown) => {
        span.attributes[key] = value;
      }),
      setAttributes: jest.fn((attributes: Record<string, unknown>) => {
        Object.assign(span.attributes, attributes);
      }),
      setStatus: jest.fn((status: unknown) => {
        span.status = status;
      }),
      end: jest.fn(),
    } as unknown as MockSentrySpan;
    spans.push(span);
    return span;
  });

  const runtime = {
    logger,
    captureException,
    captureMessage: jest.fn(),
    addBreadcrumb,
    setTags,
    setTag,
    setContext,
    flush,
    startInactiveSpan,
  } as unknown as SentryRuntimeLike;

  return {
    runtime,
    logger,
    captureException,
    addBreadcrumb,
    setTags,
    setTag,
    setContext,
    flush,
    startInactiveSpan,
    spans,
  };
}

export const defaultMiniLoggerFactory: LoggerFactory = (
  object?: string,
  config?: Partial<LoggingConfig>
): any => new MiniLogger(object, config);

export function resetLoggingState(): void {
  (LoggedEnvironment as any).app = undefined;
  Logging.setFactory(defaultMiniLoggerFactory);
  Logging.setConfig({
    ...DefaultLoggingConfig,
    env: "test",
    level: "info",
    style: false,
    timestamp: false,
    format: LoggingMode.RAW,
    meta: true,
    context: true,
    logLevel: true,
    filters: undefined,
    transports: [],
    correlationId: undefined,
    redaction: { enabled: true, replacement: "[REDACTED]" },
  } as Partial<LoggingConfig>);
}

export function resetSentryTestState(): void {
  resetSentryState();
  resetLoggingState();
}

export interface FakeContextReads {
  keys: string[];
  toOverridesCalls: number;
}

export function createFakeSentryContext(
  values: Record<string, unknown> = {}
): Record<string, any> & { reads: FakeContextReads; cache: any } {
  const store: Record<string, unknown> = { ...values };
  const reads: FakeContextReads = { keys: [], toOverridesCalls: 0 };
  const ctx: Record<string, any> & { reads: FakeContextReads; cache: any } = {
    reads,
    ...(typeof values.uuid === "string" ? { uuid: values.uuid } : {}),
    get(key: string) {
      reads.keys.push(String(key));
      return store[key];
    },
    getOrUndefined(key: string) {
      reads.keys.push(String(key));
      return store[key];
    },
    accumulate(value: Record<string, unknown>) {
      Object.assign(store, value);
      return ctx;
    },
    override(value: Record<string, unknown>) {
      Object.assign(store, value);
      return ctx;
    },
    toOverrides() {
      reads.toOverridesCalls += 1;
      return { rawContextDump: true, jwt: "TOKEN.SHOULD.NOT.LEAK" };
    },
    cache: {
      put(key: string, value: unknown) {
        store[key] = value;
      },
      get(key: string) {
        return store[key];
      },
    },
  };
  return ctx;
}
