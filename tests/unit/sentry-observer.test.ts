import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import {
  SentryAttributes,
  SentryPersistenceObserver,
  createSentryPersistenceObserver,
  registerSentryPersistenceObserver,
  setSentryRuntime,
} from "../../src/sentry";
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

describe("Sentry persistence observer", () => {
  beforeEach(() => resetSentryTestState());
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("registers through existing repository.observe and modelService.observe seams and returns unsubscribe", () => {
    const unsubscribe = jest.fn();
    const observe = jest.fn(() => unsubscribe);
    const repositoryLike = { observe };
    const filter = (table: any, event: any) => event === "create";
    const observer = new SentryPersistenceObserver();

    const returned = registerSentryPersistenceObserver(
      repositoryLike,
      observer,
      filter
    );
    expect(observe).toHaveBeenCalledWith(observer, filter);
    expect(returned).toBe(unsubscribe);
    returned();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(observer.toString()).toBe("decaf-sentry");

    const serviceUnsubscribe = jest.fn();
    const serviceObserve = jest.fn(() => serviceUnsubscribe);
    const modelServiceLike = { observe: serviceObserve };
    const fromRegister = observer.register(modelServiceLike, filter);
    expect(serviceObserve).toHaveBeenCalledWith(observer, filter);
    expect(fromRegister).toBe(serviceUnsubscribe);

    const directUnsubscribe = jest.fn();
    const directObserve = jest.fn(() => directUnsubscribe);
    const fromObserve = observer.observe({ observe: directObserve }, filter);
    expect(directObserve).toHaveBeenCalledWith(observer, filter);
    expect(fromObserve).toBe(directUnsubscribe);
  });

  it("emits a crud breadcrumb with table, event operation, id and only named context attributes", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const observer = new SentryPersistenceObserver();
    const ctx = createFakeSentryContext({
      user: { id: "u-1", username: "alice" },
      organization: { id: "org-1" },
      roles: ["admin", "reader"],
      namespaces: ["tenant:alpha"],
      verified: true,
      correlationId: "cid-1",
      operation: "context-operation",
      authorization: "Bearer SHOULD.NOT.LEAK",
      jwt: "SHOULD.NOT.LEAK",
      password: "SHOULD.NOT.LEAK",
    });

    await observer.refresh("users", "create", "id-1", ctx);

    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
    expect(breadcrumb.category).toBe("crud");
    expect(breadcrumb.level).toBe("info");
    expect(breadcrumb.message).toBe("create users");
    expect(breadcrumb.data).toEqual({
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.organization]: "org-1",
      [SentryAttributes.tenant]: "org-1",
      [SentryAttributes.roles]: ["admin", "reader"],
      [SentryAttributes.namespaces]: ["tenant:alpha"],
      [SentryAttributes.verified]: true,
      [SentryAttributes.correlationId]: "cid-1",
      [SentryAttributes.model]: "users",
      [SentryAttributes.operation]: "create",
      [SentryAttributes.id]: "id-1",
    });
    expect(
      breadcrumb.data[SentryAttributes.operation]
    ).toBe("create");
    expect(Object.keys(breadcrumb.data).sort()).toEqual(
      [
        SentryAttributes.user,
        SentryAttributes.organization,
        SentryAttributes.tenant,
        SentryAttributes.roles,
        SentryAttributes.namespaces,
        SentryAttributes.verified,
        SentryAttributes.correlationId,
        SentryAttributes.model,
        SentryAttributes.operation,
        SentryAttributes.id,
      ].sort()
    );
    expect(ctx.reads.toOverridesCalls).toBe(0);
    for (const key of ctx.reads.keys) {
      expect(ALLOWED_CONTEXT_KEYS.has(key)).toBe(true);
    }
    const serialized = JSON.stringify(breadcrumb);
    expect(serialized).not.toContain("SHOULD.NOT.LEAK");
    expect(serialized).not.toContain("rawContextDump");
    expect(serialized).not.toContain("context-operation");
    expect(mock.captureException).not.toHaveBeenCalled();
    expect(mock.setTags).not.toHaveBeenCalled();
  });

  it("strips query and fragment from event operation and sanitizes string id secrets", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const observer = new SentryPersistenceObserver();

    await observer.refresh(
      "users",
      "create?page=2&token=QUERY_SECRET#frag",
      "Bearer JWT.SECRET.VALUE",
      createFakeSentryContext()
    );

    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
    expect(breadcrumb.message).toBe("create users");
    expect(breadcrumb.data[SentryAttributes.operation]).toBe("create");
    expect(breadcrumb.data[SentryAttributes.id]).toBe("[REDACTED]");
    const serialized = JSON.stringify(breadcrumb);
    for (const secret of [
      "page=2",
      "QUERY_SECRET",
      "frag",
      "JWT.SECRET.VALUE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("caps recursive scalar reduction for self-referential context values", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const observer = new SentryPersistenceObserver();
    const recursive: Record<string, unknown> = {};
    recursive.id = recursive;

    await observer.refresh(
      "users",
      "create",
      7,
      createFakeSentryContext({ user: recursive, operation: "create" })
    );

    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
    expect(breadcrumb.data[SentryAttributes.user]).toBeUndefined();
    expect(breadcrumb.data[SentryAttributes.id]).toBe(7);
  });

  it("supports per-observer category and disabled options", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const custom = createSentryPersistenceObserver({ category: "crud.custom" });
    await custom.refresh("orders", "update", 42, createFakeSentryContext());
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(mock.addBreadcrumb.mock.calls[0][0].category).toBe("crud.custom");
    expect(mock.addBreadcrumb.mock.calls[0][0].message).toBe("update orders");
    expect(mock.addBreadcrumb.mock.calls[0][0].data).toMatchObject({
      [SentryAttributes.model]: "orders",
      [SentryAttributes.operation]: "update",
      [SentryAttributes.id]: 42,
    });

    const disabled = new SentryPersistenceObserver({ breadcrumbs: false });
    await disabled.refresh("orders", "delete", 7, createFakeSentryContext());
    expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
  });
});
