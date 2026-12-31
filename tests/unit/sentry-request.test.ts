import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import type {
  DecafModuleOptions,
  DecafRequestHandler,
} from "@decaf-ts/for-nest";
import {
  SentryAttributes,
  setSentryRuntime,
  resetSentryRuntime,
} from "../../src/sentry";
import {
  SentryNestRequestHandler,
  SentryRequestHandler,
  SentryRequestInstrumentation,
  createSentryRequestHandler,
} from "../../src/sentry/nest";
import {
  createSentryExpressMiddleware,
  createSentryHttpMiddleware,
  sentryExpressMiddleware,
  sentryHttpMiddleware,
} from "../../src/sentry/http";
import {
  createFakeSentryContext,
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";

const ALLOWED_CONTEXT_KEYS = new Set([
  "user",
  "organization",
  "tenant",
  "roles",
  "namespaces",
  "verified",
  "operation",
  "correlationId",
]);

function createResponse(summary: {
  once: jest.Mock;
  on: jest.Mock;
  listeners: Array<(...args: any[]) => void>;
}) {
  const res: Record<string, any> = {
    statusCode: 200,
    once: summary.once.mockImplementation((event: string, listener: any) => {
      if (event === "finish") summary.listeners.push(listener);
      return res;
    }),
    on: summary.on.mockImplementation((event: string, listener: any) => {
      if (event === "finish") summary.listeners.push(listener);
      return res;
    }),
    removeListener: jest.fn(() => res),
  };
  return res;
}

describe("Sentry Nest request instrumentation", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("is type-compatible with DecafRequestHandler and DecafCoreModule handlers options", () => {
    const handler: DecafRequestHandler = new SentryRequestInstrumentation();
    expect(handler).toBeInstanceOf(SentryRequestInstrumentation);

    const handlers: NonNullable<DecafModuleOptions["handlers"]> = [
      SentryRequestInstrumentation,
    ];
    const options: Pick<DecafModuleOptions, "handlers"> = { handlers };
    expect(options.handlers?.[0]).toBe(SentryRequestInstrumentation);

    expect(SentryRequestHandler).toBe(SentryRequestInstrumentation);
    expect(SentryNestRequestHandler).toBe(SentryRequestInstrumentation);
    expect(createSentryRequestHandler()).toBeInstanceOf(
      SentryRequestInstrumentation
    );
  });

  it("adds breadcrumb and tags only, reading only named auth keys and never raw request secrets", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const ctx = createFakeSentryContext({
      uuid: "req-1",
      user: { id: "u-1", username: "alice" },
      organization: { id: "org-1" },
      roles: ["admin", "user"],
      namespaces: ["tenant:alpha"],
      verified: true,
      correlationId: "cid-1",
      operation: "listUsers",
      authorization: "Bearer JWT.SECRET.VALUE",
      cookie: "session=COOKIE_SECRET",
      jwt: "JWT.SECRET.VALUE",
      rawContext: "RAW_CONTEXT_SECRET",
    });
    const req = {
      method: "get",
      url: "/users?page=2&sort=name",
      headers: {
        authorization: "Bearer JWT.SECRET.VALUE",
        cookie: "session=COOKIE_SECRET",
      },
    };
    const handler = new SentryRequestInstrumentation();

    await handler.handle(ctx, req, { statusCode: 200 });

    expect(mock.setTags).toHaveBeenCalledTimes(1);
    const tags = mock.setTags.mock.calls[0][0];
    expect(tags).toMatchObject({
      [SentryAttributes.requestMethod]: "GET",
      [SentryAttributes.requestPath]: "/users",
      [SentryAttributes.requestOperation]: "listUsers",
      [SentryAttributes.requestUuid]: "req-1",
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.organization]: "org-1",
      [SentryAttributes.tenant]: "org-1",
      [SentryAttributes.roles]: "admin,user",
      [SentryAttributes.namespaces]: "tenant:alpha",
      [SentryAttributes.verified]: true,
      [SentryAttributes.correlationId]: "cid-1",
      [SentryAttributes.operation]: "listUsers",
    });
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
    expect(breadcrumb).toMatchObject({
      category: "http",
      type: "http",
      level: "info",
      message: "GET /users",
    });
    expect(breadcrumb.data).toMatchObject({
      [SentryAttributes.requestMethod]: "GET",
      [SentryAttributes.requestPath]: "/users",
      [SentryAttributes.requestOperation]: "listUsers",
      [SentryAttributes.roles]: ["admin", "user"],
      [SentryAttributes.namespaces]: ["tenant:alpha"],
    });
    const serialized = JSON.stringify({ tags, breadcrumb });
    for (const secret of [
      "JWT.SECRET.VALUE",
      "COOKIE_SECRET",
      "RAW_CONTEXT_SECRET",
      "page=2",
      "sort=name",
      "authorization",
      "cookie",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(ctx.reads.toOverridesCalls).toBe(0);
    for (const key of ctx.reads.keys) {
      expect(ALLOWED_CONTEXT_KEYS.has(key)).toBe(true);
    }
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("strips query and fragment strings from named context operation attributes", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const ctx = createFakeSentryContext({
      operation: "getUsers?page=2&sort=name#frag",
      user: "u-1",
    });
    const req = {
      method: "get",
      url: "/users?page=2&sort=name#frag",
      headers: { authorization: "Bearer JWT.SECRET.VALUE" },
    };

    await new SentryRequestInstrumentation().handle(ctx, req);

    const tags = mock.setTags.mock.calls[0]?.[0];
    expect(tags).toMatchObject({
      [SentryAttributes.requestOperation]: "getUsers",
      [SentryAttributes.operation]: "getUsers",
    });
    const serialized = JSON.stringify({
      tags,
      breadcrumbs: mock.addBreadcrumb.mock.calls,
    });
    for (const secret of [
      "page=2",
      "sort=name",
      "frag",
      "JWT.SECRET.VALUE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("caps recursive scalar reduction for self-referential context values", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const recursive: Record<string, unknown> = {};
    recursive.id = recursive;
    const ctx = createFakeSentryContext({
      operation: "getUsers?page=2",
      user: recursive,
    });
    const req = {
      method: "get",
      url: "/users?page=2",
      headers: { authorization: "Bearer JWT.SECRET.VALUE" },
    };

    await new SentryRequestInstrumentation().handle(ctx, req);

    const tags = mock.setTags.mock.calls[0]?.[0];
    expect(tags).toMatchObject({
      [SentryAttributes.requestOperation]: "getUsers",
      [SentryAttributes.operation]: "getUsers",
    });
    expect(tags[SentryAttributes.user]).toBeUndefined();
    expect(JSON.stringify(mock.setTags.mock.calls)).not.toContain("page=2");
  });

  it("is a no-op when disabled and swallows failing context reads", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    await new SentryRequestInstrumentation({ enabled: false }).handle(
      createFakeSentryContext({ user: "u-1" }),
      { method: "get", url: "/users" }
    );
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    expect(mock.captureException).not.toHaveBeenCalled();

    const throwingContext = {
      uuid: "req-err",
      getOrUndefined() {
        throw new Error("context read failed");
      },
      get() {
        throw new Error("context read failed");
      },
    };
    await expect(
      new SentryRequestInstrumentation().handle(throwingContext, {
        method: "get",
        url: "/users",
      })
    ).resolves.toBeUndefined();
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb.mock.calls[0][0].message).toBe("GET /users");
    expect(mock.captureException).not.toHaveBeenCalled();
  });
});

describe("Sentry HTTP request middleware", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("exposes the middleware and factory aliases", () => {
    expect(createSentryHttpMiddleware()).toBeInstanceOf(Function);
    expect(createSentryExpressMiddleware()).toBeInstanceOf(Function);
    expect(sentryExpressMiddleware).toBe(sentryHttpMiddleware);
  });

  it("adds request and response breadcrumbs/tags, attaches one finish listener and always calls next", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const summary = {
      once: jest.fn(),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const req = {
      method: "post",
      url: "/items?page=2&token=QUERY_SECRET",
      headers: {
        authorization: "Bearer JWT.SECRET.VALUE",
        cookie: "session=COOKIE_SECRET",
      },
    };
    const ctx = createFakeSentryContext({
      user: { id: "u-1" },
      organization: "org-1",
      correlationId: "cid-1",
      operation: "createItem",
      authorization: "Bearer JWT.SECRET.VALUE",
    });
    const res = createResponse(summary);
    res.statusCode = 503;
    const next = jest.fn();

    sentryHttpMiddleware({ getContext: () => ctx })(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(summary.once).toHaveBeenCalledTimes(1);
    expect(summary.once).toHaveBeenCalledWith(
      "finish",
      expect.any(Function)
    );
    expect(summary.on).not.toHaveBeenCalled();
    expect(summary.listeners).toHaveLength(1);
    expect(mock.setTags).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb.mock.calls[0][0]).toMatchObject({
      category: "http",
      type: "http",
      level: "info",
      message: "POST /items",
    });
    expect(mock.setTags.mock.calls[0][0]).toMatchObject({
      [SentryAttributes.requestMethod]: "POST",
      [SentryAttributes.requestPath]: "/items",
      [SentryAttributes.requestOperation]: "createItem",
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.organization]: "org-1",
      [SentryAttributes.correlationId]: "cid-1",
    });

    summary.listeners[0]();
    expect(mock.setTags).toHaveBeenCalledTimes(2);
    expect(mock.setTags.mock.calls[1][0]).toMatchObject({
      [SentryAttributes.responseStatus]: 503,
    });
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(2);
    const statusBreadcrumb = mock.addBreadcrumb.mock.calls[1][0];
    expect(statusBreadcrumb).toMatchObject({
      category: "http",
      type: "http",
      level: "error",
      message: "HTTP 503",
      data: expect.objectContaining({
        [SentryAttributes.responseStatus]: 503,
      }),
    });
    const serialized = JSON.stringify({
      tags: mock.setTags.mock.calls,
      breadcrumbs: mock.addBreadcrumb.mock.calls,
    });
    for (const secret of [
      "JWT.SECRET.VALUE",
      "COOKIE_SECRET",
      "QUERY_SECRET",
      "page=2",
      "authorization",
      "cookie",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("strips query and fragment strings from context operation attributes on HTTP middleware", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const summary = {
      once: jest.fn(),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const ctx = createFakeSentryContext({
      operation: "createItem?page=2&sort=name#frag",
      user: "u-1",
    });
    const res = createResponse(summary);
    const next = jest.fn();

    sentryHttpMiddleware({ getContext: () => ctx })(
      {
        method: "post",
        url: "/items?page=2&sort=name#frag",
        headers: { authorization: "Bearer JWT.SECRET.VALUE" },
      },
      res,
      next
    );

    expect(next).toHaveBeenCalledTimes(1);
    const tags = mock.setTags.mock.calls[0]?.[0];
    expect(tags).toMatchObject({
      [SentryAttributes.requestOperation]: "createItem",
      [SentryAttributes.operation]: "createItem",
    });
    const serialized = JSON.stringify({
      tags: mock.setTags.mock.calls,
      breadcrumbs: mock.addBreadcrumb.mock.calls,
    });
    for (const secret of [
      "page=2",
      "sort=name",
      "frag",
      "JWT.SECRET.VALUE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("does not duplicate instrumentation when applied twice to the same response", () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const summary = {
      once: jest.fn(),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const req = { method: "get", url: "/items" };
    const res = createResponse(summary);
    const nextOne = jest.fn();
    const nextTwo = jest.fn();

    sentryHttpMiddleware()(req, res, nextOne);
    sentryHttpMiddleware()(req, res, nextTwo);

    expect(nextOne).toHaveBeenCalledTimes(1);
    expect(nextTwo).toHaveBeenCalledTimes(1);
    expect(summary.once).toHaveBeenCalledTimes(1);
    expect(summary.listeners).toHaveLength(1);
    expect(mock.setTags).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);

    res.statusCode = 204;
    summary.listeners[0]();
    expect(mock.setTags).toHaveBeenCalledTimes(2);
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(2);
    expect(mock.addBreadcrumb.mock.calls[1][0].level).toBe("info");
    expect(mock.addBreadcrumb.mock.calls[1][0].message).toBe("HTTP 204");
  });

  it("always calls next on disabled, missing-runtime and throwing paths", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const disabledSummary = {
      once: jest.fn(),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const disabledNext = jest.fn();
    sentryHttpMiddleware({ enabled: false })(
      { method: "get", url: "/disabled" },
      createResponse(disabledSummary),
      disabledNext
    );
    expect(disabledNext).toHaveBeenCalledTimes(1);
    expect(disabledSummary.once).not.toHaveBeenCalled();
    expect(mock.setTags).not.toHaveBeenCalled();
    expect(mock.addBreadcrumb).not.toHaveBeenCalled();

    resetSentryRuntime();
    const missingRuntimeSummary = {
      once: jest.fn(),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const missingRuntimeNext = jest.fn();
    expect(() =>
      sentryHttpMiddleware()(
        { method: "get", url: "/missing-runtime" },
        createResponse(missingRuntimeSummary),
        missingRuntimeNext
      )
    ).not.toThrow();
    expect(missingRuntimeNext).toHaveBeenCalledTimes(1);
    expect(missingRuntimeSummary.once).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 10));

    setSentryRuntime(mock.runtime);
    const errorSummary = {
      once: jest.fn(() => {
        throw new Error("once failed");
      }),
      on: jest.fn(),
      listeners: [] as Array<(...args: any[]) => void>,
    };
    const errorNext = jest.fn();
    const errorMiddleware = sentryHttpMiddleware({
      getContext: () => {
        throw new Error("getContext failed");
      },
    });
    expect(() =>
      errorMiddleware(
        { method: "get", url: "/error" },
        createResponse(errorSummary),
        errorNext
      )
    ).not.toThrow();
    expect(errorNext).toHaveBeenCalledTimes(1);
    expect(mock.captureException).not.toHaveBeenCalled();
  });
});
