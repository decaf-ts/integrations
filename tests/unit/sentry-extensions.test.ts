import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { transactional } from "@decaf-ts/core";
import {
  SentryAttributes,
  installSentryExtensions,
  isSentryExtensionsInstalled,
  setSentryRuntime,
} from "../../src/sentry";
import {
  createFakeSentryContext,
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";

class FakeModel {}

class FakeTransactionLock {
  depth = 0;

  async begin(_ctx?: unknown) {
    return this;
  }

  async commit(_ctx?: unknown) {
    return this;
  }

  async rollback(_error?: unknown, _ctx?: unknown) {
    return this;
  }
}

const thrownError = new Error("transaction boom");

class FakeRepository {
  model = FakeModel;
  adapter = { transactionLock: () => this.lock };
  lock = new FakeTransactionLock();
  ctx: any;
  log = { error: jest.fn() };

  constructor(ctx: any) {
    this.ctx = ctx;
  }

  logCtx(..._args: any[]) {
    return {
      for: (_obj: any) => ({
        log: this.log,
        ctx: this.ctx,
      }),
    };
  }

  @transactional()
  async createModel(input: { id?: string }, _ctx?: any): Promise<any> {
    return { ...input, persisted: true };
  }

  @transactional()
  async failModel(_ctx?: any): Promise<any> {
    throw thrownError;
  }
}

class ConfigurableFailureRepository extends FakeRepository {
  failure: Error = thrownError;

  @transactional()
  async failWithFailure(_ctx?: any): Promise<any> {
    throw this.failure;
  }
}

function secretTransactionalError(message = "tx failed password=S3cr3t!") {
  const error = new Error(message) as Error & Record<string, any>;
  error.name = "SecretTxError";
  error.code = 503;
  error.stack = `SecretTxError: ${message}\n    at tx (secret-transaction.ts:1:1)`;
  error.password = "S3cr3t!";
  error.note = "token=TOK123";
  error.jwt = "JWT.TOKEN.VALUE";
  error.nested = { authorization: "Bearer SECRET.TOKEN" };
  return error;
}

function serializeCapturedError(error: any): string {
  const payload: Record<string, unknown> = {
    name: error?.name,
    message: error?.message,
    stack: error?.stack,
    code: error?.code,
  };
  for (const key of Object.keys(error ?? {})) {
    if (!(key in payload)) payload[key] = error[key];
  }
  return JSON.stringify(payload);
}

function transactionalContext() {
  const lock = new FakeTransactionLock();
  const ctx = createFakeSentryContext({
    correlationId: "cid-1",
    user: { id: "u-1", username: "alice" },
    organization: { id: "org-1" },
    operation: "create",
    transactionLock: lock,
    authorization: "Bearer SHOULD.NOT.LEAK",
    jwt: "SHOULD.NOT.LEAK",
  });
  return { ctx, lock };
}

describe("Sentry @transactional Decoration extension", () => {
  beforeEach(() => {
    resetSentryTestState();
    installSentryExtensions({ captureExceptions: false });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
    installSentryExtensions({
      captureExceptions: false,
      redaction: {},
      sanitizer: {},
    });
  });

  it("installs the extension idempotently without double-wrapping decorated methods", async () => {
    expect(isSentryExtensionsInstalled()).toBe(true);
    expect(installSentryExtensions()).toBe(false);
    expect(installSentryExtensions()).toBe(false);

    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const repo = new FakeRepository(ctx);

    await repo.createModel({ id: "one" }, ctx);
    await repo.createModel({ id: "two" }, ctx);

    expect(mock.startInactiveSpan).toHaveBeenCalledTimes(2);
    expect(mock.spans).toHaveLength(2);
  });

  it("creates one db.transaction span with object, method, model and named context attributes on success", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx, lock } = transactionalContext();
    const repo = new FakeRepository(ctx);

    const result = await repo.createModel({ id: "one" }, ctx);

    expect(result).toEqual({ id: "one", persisted: true });
    expect(mock.startInactiveSpan).toHaveBeenCalledTimes(1);
    const span = mock.spans[0];
    expect(span.options.op).toBe("db.transaction");
    expect(span.options.name).toBe("FakeRepository.createModel");
    expect(span.attributes).toMatchObject({
      [SentryAttributes.object]: "FakeRepository",
      [SentryAttributes.method]: "createModel",
      [SentryAttributes.model]: "FakeModel",
      [SentryAttributes.correlationId]: "cid-1",
      [SentryAttributes.user]: "u-1",
      [SentryAttributes.organization]: "org-1",
      [SentryAttributes.operation]: "create",
      [SentryAttributes.transactionLock]: "FakeTransactionLock",
      [SentryAttributes.transactionOutcome]: "commit",
    });
    expect(span.status).toEqual({ code: 1 });
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(mock.captureException).not.toHaveBeenCalled();
    expect(lock.depth).toBe(0);
    expect(JSON.stringify(span.attributes)).not.toContain("SHOULD.NOT.LEAK");
    expect(ctx.reads.toOverridesCalls).toBe(0);
  });

  it("sets error status, ends once and does not capture when captureExceptions is false", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const repo = new FakeRepository(ctx);

    await expect(repo.failModel(ctx)).rejects.toBe(thrownError);

    expect(mock.spans).toHaveLength(1);
    const span = mock.spans[0];
    expect(span.options.op).toBe("db.transaction");
    expect(span.status).toEqual({ code: 2, message: "transaction boom" });
    expect(span.attributes[SentryAttributes.transactionOutcome]).toBe("error");
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(mock.captureException).not.toHaveBeenCalled();
  });

  it("strips query and fragment from context operation on transactional spans", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const ctx = createFakeSentryContext({
      operation: "create?page=2&sort=name#frag",
      user: "u-1",
      jwt: "JWT.SECRET.VALUE",
      transactionLock: new FakeTransactionLock(),
    });
    const repo = new FakeRepository(ctx);

    await repo.createModel({ id: "one" }, ctx);

    expect(mock.spans).toHaveLength(1);
    expect(mock.spans[0].attributes[SentryAttributes.operation]).toBe("create");
    const serialized = JSON.stringify(mock.spans[0].attributes);
    for (const secret of [
      "page=2",
      "sort=name",
      "frag",
      "JWT.SECRET.VALUE",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("caps recursive scalar reduction for self-referential transactional context values", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const recursive: Record<string, unknown> = {};
    recursive.id = recursive;
    const ctx = createFakeSentryContext({
      operation: "create",
      user: recursive,
      transactionLock: new FakeTransactionLock(),
    });
    const repo = new FakeRepository(ctx);

    const result = await repo.createModel({ id: "one" }, ctx);

    expect(result).toEqual({ id: "one", persisted: true });
    expect(mock.spans).toHaveLength(1);
    expect(mock.spans[0].attributes[SentryAttributes.user]).toBeUndefined();
    expect(mock.spans[0].attributes[SentryAttributes.operation]).toBe("create");
  });

  it("still runs the original method when a context getter throws", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const throwingCtx: Record<string, any> = {
      get(key: string) {
        return throwingCtx.getOrUndefined(key);
      },
      getOrUndefined(key: string) {
        if (key === "transactionLock") return throwingCtx.lock;
        if (key === "user") return throwingCtx.explosiveUser;
        if (key === "operation") return throwingCtx.explosiveOperation;
        return undefined;
      },
      accumulate() {
        return throwingCtx;
      },
      lock: new FakeTransactionLock(),
    };
    Object.defineProperty(throwingCtx, "explosiveUser", {
      get() {
        throw new Error("user getter boom");
      },
    });
    Object.defineProperty(throwingCtx, "explosiveOperation", {
      get() {
        throw new Error("operation getter boom");
      },
    });
    const repo = new FakeRepository(throwingCtx);

    const result = await repo.createModel({ id: "one" }, throwingCtx);

    expect(result).toEqual({ id: "one", persisted: true });
    expect(mock.spans).toHaveLength(1);
    expect(mock.spans[0].attributes[SentryAttributes.method]).toBe(
      "createModel"
    );
    expect(mock.spans[0].attributes[SentryAttributes.user]).toBeUndefined();
    expect(mock.spans[0].attributes[SentryAttributes.operation]).toBeUndefined();
    expect(mock.spans[0].status).toEqual({ code: 1 });
  });

  it("still runs the original method when span setup throws", async () => {
    const mock = createMockSentryRuntime();
    mock.startInactiveSpan.mockImplementation(() => {
      throw new Error("span setup failed");
    });
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const repo = new FakeRepository(ctx);

    const result = await repo.createModel({ id: "one" }, ctx);

    expect(result).toEqual({ id: "one", persisted: true });
    expect(mock.startInactiveSpan).toHaveBeenCalledTimes(1);
    expect(mock.spans).toHaveLength(0);
  });

  it("captures a sanitized Error clone once when captureExceptions is true", async () => {
    installSentryExtensions({ captureExceptions: true });
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const repo = new FakeRepository(ctx);

    await expect(repo.failModel(ctx)).rejects.toBe(thrownError);

    expect(mock.spans).toHaveLength(1);
    const span = mock.spans[0];
    expect(span.status).toEqual({ code: 2, message: "transaction boom" });
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(thrownError);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("Error");
    expect((captured as Error).message).toBe("transaction boom");
    expect((captured as Error).stack).toBe(thrownError.stack);
    expect(context.level).toBe("error");
    expect(context.tags).toMatchObject({
      [SentryAttributes.object]: "FakeRepository",
      [SentryAttributes.method]: "failModel",
      [SentryAttributes.model]: "FakeModel",
    });
    expect(context.attributes).toMatchObject({
      [SentryAttributes.object]: "FakeRepository",
      [SentryAttributes.method]: "failModel",
    });
  });

  it("sanitizes thrown transaction errors at egress while preserving safe name, message, stack and code", async () => {
    installSentryExtensions({ captureExceptions: true });
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const failure = secretTransactionalError();
    const repo = new ConfigurableFailureRepository(ctx);
    repo.failure = failure;

    await expect(repo.failWithFailure(ctx)).rejects.toBe(failure);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(failure);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("SecretTxError");
    expect((captured as Error).message).toBe("tx failed [REDACTED]");
    expect((captured as Error).stack).toBe(
      "SecretTxError: tx failed [REDACTED]\n    at tx (secret-transaction.ts:1:1)"
    );
    expect((captured as any).code).toBe(503);
    expect((captured as any).password).toBe("[REDACTED]");
    expect((captured as any).note).toBe("[REDACTED]");
    expect((captured as any).jwt).toBe("[REDACTED]");
    expect((captured as any).nested).toEqual({
      authorization: "[REDACTED]",
    });
    const serialized = serializeCapturedError(captured);
    for (const secret of [
      "S3cr3t!",
      "TOK123",
      "JWT.TOKEN.VALUE",
      "SECRET.TOKEN",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("respects configured replacement and preservedRedactions for captured transaction errors", async () => {
    const redactionMarker = "Bearer PRESERVED.REDACTION";
    const sanitizerMarker = "Bearer PRESERVED.SANITIZER";
    installSentryExtensions({
      captureExceptions: true,
      redaction: { replacement: "<R>", preservedRedactions: [redactionMarker] },
      sanitizer: { preservedRedactions: [sanitizerMarker] },
    });
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const { ctx } = transactionalContext();
    const failure = new Error(redactionMarker) as Error & Record<string, any>;
    failure.name = "PreservedError";
    failure.code = 503;
    failure.stack = `PreservedError: ${redactionMarker}\n    at tx (preserved.ts:1:1)`;
    failure.note = "Bearer SECRET.VALUE";
    failure.safe = sanitizerMarker;
    failure.nested = { authorization: "Bearer OTHER.SECRET" };
    failure.password = "secret";
    const repo = new ConfigurableFailureRepository(ctx);
    repo.failure = failure;

    await expect(repo.failWithFailure(ctx)).rejects.toBe(failure);

    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [captured] = mock.captureException.mock.calls[0];
    expect(captured).not.toBe(failure);
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe("PreservedError");
    expect((captured as Error).message).toBe(redactionMarker);
    expect((captured as Error).stack).toBe(
      "PreservedError: <R>\n    at tx (preserved.ts:1:1)"
    );
    expect((captured as any).code).toBe(503);
    expect((captured as any).note).toBe("<R>");
    expect((captured as any).safe).toBe(sanitizerMarker);
    expect((captured as any).nested).toEqual({
      authorization: "<R>",
    });
    expect((captured as any).password).toBe("<R>");
    const serialized = serializeCapturedError(captured);
    expect(serialized).not.toContain("SECRET.VALUE");
    expect(serialized).not.toContain("OTHER.SECRET");
  });

  it("sanitizes a planted transactionLock constructor name in span and capture attributes", async () => {
    installSentryExtensions({ captureExceptions: true });
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const plantedLock = { constructor: { name: "Bearer leakLockToken123" } };
    const ctx = createFakeSentryContext({
      operation: "create",
      transactionLock: plantedLock,
    });
    const repo = new FakeRepository(ctx);

    await expect(repo.failModel(ctx)).rejects.toBe(thrownError);

    expect(mock.spans).toHaveLength(1);
    const span = mock.spans[0];
    expect(span.attributes[SentryAttributes.transactionLock]).toBe("[REDACTED]");
    expect(JSON.stringify(span.attributes)).not.toContain("leakLockToken123");
    expect(mock.captureException).toHaveBeenCalledTimes(1);
    const [, context] = mock.captureException.mock.calls[0];
    expect(context.attributes[SentryAttributes.transactionLock]).toBe(
      "[REDACTED]"
    );
    expect(context.contexts.decaf[SentryAttributes.transactionLock]).toBe(
      "[REDACTED]"
    );
    expect(
      JSON.stringify({
        tags: context.tags,
        extra: context.extra,
        contexts: context.contexts,
        attributes: context.attributes,
      })
    ).not.toContain("leakLockToken123");
  });

  it("merges redaction and sanitizer preservedRedactions for transactional span attributes", async () => {
    const redactionMarker = "Bearer PRESERVED.REDACTION";
    const sanitizerMarker = "Bearer PRESERVED.SANITIZER";
    installSentryExtensions({
      captureExceptions: false,
      redaction: { replacement: "<R>", preservedRedactions: [redactionMarker] },
      sanitizer: { preservedRedactions: [sanitizerMarker] },
    });
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const ctx = createFakeSentryContext({
      operation: "Bearer OTHER.SECRET",
      correlationId: redactionMarker,
      user: sanitizerMarker,
      transactionLock: new FakeTransactionLock(),
    });
    const repo = new FakeRepository(ctx);

    await repo.createModel({ id: "one" }, ctx);

    expect(mock.spans).toHaveLength(1);
    const span = mock.spans[0];
    expect(span.attributes[SentryAttributes.correlationId]).toBe(
      redactionMarker
    );
    expect(span.attributes[SentryAttributes.user]).toBe(sanitizerMarker);
    expect(span.attributes[SentryAttributes.operation]).toBe("<R>");
    expect(span.attributes[SentryAttributes.transactionLock]).toBe(
      "FakeTransactionLock"
    );
  });
});
