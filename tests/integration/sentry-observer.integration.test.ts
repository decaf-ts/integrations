import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { uses } from "@decaf-ts/decoration";
import {
  Model,
  model,
  required,
  type ModelArg,
} from "@decaf-ts/decorator-validation";
import { pk, Repository, table } from "@decaf-ts/core";
import { RamAdapter, RamFlavour } from "@decaf-ts/core/ram";
import {
  SentryAttributes,
  SentryPersistenceObserver,
  setSentryRuntime,
} from "../../src/sentry";
import {
  createMockSentryRuntime,
  resetSentryTestState,
} from "../helpers/sentry";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

@uses(RamFlavour)
@table("tst_sentry_observer_probe")
@model()
class SentryObserverProbe extends Model {
  @pk()
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<SentryObserverProbe>) {
    super(arg);
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

describe("SentryPersistenceObserver with core Repository.observe (integration)", () => {
  beforeEach(() => {
    resetSentryTestState();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    resetSentryTestState();
  });

  it("receives real repository create events and stops after unsubscribe", async () => {
    const mock = createMockSentryRuntime();
    setSentryRuntime(mock.runtime);
    const adapter = new RamAdapter(undefined, "sentry-observer-integration");
    try {
      const repo = new Repository<SentryObserverProbe, RamAdapter>(
        adapter,
        SentryObserverProbe,
        true
      );
      const observer = new SentryPersistenceObserver();
      const unsubscribe = observer.observe(repo);

      await repo.create(
        new SentryObserverProbe({ id: 1, name: "probe-one" })
      );
      await settle();

      expect(mock.addBreadcrumb).toHaveBeenCalledTimes(1);
      const [breadcrumb] = mock.addBreadcrumb.mock.calls[0];
      expect(breadcrumb.category).toBe("crud");
      expect(breadcrumb.level).toBe("info");
      expect(breadcrumb.message).toBe("create tst_sentry_observer_probe");
      expect(breadcrumb.data).toMatchObject({
        [SentryAttributes.model]: "tst_sentry_observer_probe",
        [SentryAttributes.operation]: "create",
      });
      expect(String(breadcrumb.data[SentryAttributes.id])).toBe("1");
      expect(mock.captureException).not.toHaveBeenCalled();

      unsubscribe();
      mock.addBreadcrumb.mockClear();
      await repo.create(
        new SentryObserverProbe({ id: 2, name: "probe-two" })
      );
      await settle();
      expect(mock.addBreadcrumb).not.toHaveBeenCalled();
    } finally {
      await adapter.shutdown();
    }
  });
});
