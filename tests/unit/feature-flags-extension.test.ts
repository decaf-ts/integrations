import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Decoration, Metadata } from "@decaf-ts/decoration";
import {
  auth,
  column,
  PersistenceKeys,
  query,
  route as coreRoute,
  service,
  table,
} from "@decaf-ts/core";
import { OperationKeys } from "@decaf-ts/db-decorators";
import {
  Model,
  required,
  ValidationKeys,
} from "@decaf-ts/decorator-validation";
import {
  GATE_EXTENSION_KEY,
  route as serverRoute,
  routeGateExtension,
  routeGatesFor,
  ServerKeys,
} from "@decaf-ts/for-http/server";
import {
  inject,
  injectable,
  InjectablesKeys,
} from "@decaf-ts/injectable-decorators";
import {
  FEATURE_FLAG_APPLICATIONS_KEY,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_EXTENSION_KEYS,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FEATURE_FLAG_UI_GUARD_KEY,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  featureFlag,
  featureFlagBootFilter,
  InMemoryFeatureFlagProvider,
  registerFeatureFlagDecoratorExtensions,
} from "../../src/feature-flags";

const UI_GATES = "ui.visibility-gates";
const BLOCK_METADATA_KEY = OperationKeys.REFLECT + OperationKeys.BLOCK;
const FEATURE_METADATA_PREFIX = "feature-flags:";
const FEATURE_FLAG_KEYS = [
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FEATURE_FLAG_BLOCK_KEY,
];

function plain(value: any): any {
  if (typeof value === "function") return "[function]";
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    const result: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = plain(value[key]);
    }
    return result;
  }
  return value;
}

function metadataSnapshot(target: any): any {
  return plain(Metadata.get(target));
}

function featureMetadataKeys(owner: any): string[] {
  const metadata = Metadata.get(owner) as Record<string, any> | undefined;
  return Object.keys(metadata ?? {}).filter((key) =>
    key.startsWith(FEATURE_METADATA_PREFIX)
  );
}

function classUiGates(owner: any): any[] | undefined {
  return Metadata.get(owner, UI_GATES) as any[] | undefined;
}

function propertyUiGates(owner: any, propertyKey: string): any[] | undefined {
  return Metadata.get(
    owner,
    Metadata.key("ui", "properties", propertyKey, "visibility-gates")
  ) as any[] | undefined;
}

function expectNoFeatureMetadata(owner: any, propertyKey?: string): void {
  expect(featureMetadataKeys(owner)).toEqual([]);
  for (const key of [...FEATURE_FLAG_KEYS, FEATURE_FLAG_APPLICATIONS_KEY]) {
    expect(Metadata.get(owner, key)).toBeUndefined();
  }
  expect(classUiGates(owner)).toBeUndefined();
  expect(routeGatesFor(owner)).toEqual([]);
  if (propertyKey) {
    expect(propertyUiGates(owner, propertyKey)).toBeUndefined();
    expect(routeGatesFor(owner, propertyKey)).toEqual([]);
  }
}

function classFeatureSnapshot(owner: any): any {
  return {
    keys: featureMetadataKeys(owner).sort(),
    applications: plain(Metadata.get(owner, FEATURE_FLAG_APPLICATIONS_KEY)),
    model: plain(Metadata.get(owner, FEATURE_FLAG_MODEL_KEY)),
    service: plain(Metadata.get(owner, FEATURE_FLAG_SERVICE_KEY)),
    block: plain(Metadata.get(owner, FEATURE_FLAG_BLOCK_KEY)),
    blockMetadata: plain(Metadata.get(owner, BLOCK_METADATA_KEY)),
    classUi: plain(classUiGates(owner)),
    routeGates: routeGatesFor(owner),
  };
}

async function activate(values: Record<string, unknown>): Promise<void> {
  const engine = new FeatureFlagEngine({
    provider: new InMemoryFeatureFlagProvider(values),
    keys: Object.keys(values),
  });
  await engine.initialize();
  FeatureFlagRuntime.useClient(engine);
}

let uiguardDecorator: any;
function uiguard(): any {
  if (!uiguardDecorator) {
    uiguardDecorator = Decoration.for(FEATURE_FLAG_UI_GUARD_KEY)
      .define(function applyUiguard(target: any, propertyKey?: any) {
        const owner =
          typeof target === "function" ? target : target.constructor;
        Metadata.set(owner, Metadata.key("uiguard", String(propertyKey)), {
          roles: ["admin"],
          property: String(propertyKey),
        });
      })
      .apply();
  }
  return uiguardDecorator;
}

const EXPECTED_EXTENSION_KEYS = [
  PersistenceKeys.TABLE,
  PersistenceKeys.COLUMN,
  PersistenceKeys.QUERY,
  PersistenceKeys.AUTH,
  PersistenceKeys.DECAF_ROUTE,
  ServerKeys.ROUTE,
  InjectablesKeys.INJECTABLE,
  InjectablesKeys.INJECT,
  PersistenceKeys.SERVICE,
  ...Object.values(ValidationKeys).filter(
    (key) => key !== ValidationKeys.REFLECT
  ),
  "visibleIf",
  "hideOn",
  "hideFor",
  "showFor",
  "renderIf",
  "uielement",
  "uiprop",
  "uichild",
  FEATURE_FLAG_UI_GUARD_KEY,
];

describe("feature-flags import-time Decoration extensions", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("exposes all required extension keys and registers extras at import time", () => {
    for (const key of EXPECTED_EXTENSION_KEYS) {
      expect(FEATURE_FLAG_EXTENSION_KEYS).toContain(key);
    }
    expect(FEATURE_FLAG_EXTENSION_KEYS).not.toContain(ValidationKeys.REFLECT);
    expect(new Set(FEATURE_FLAG_EXTENSION_KEYS).size).toBe(
      FEATURE_FLAG_EXTENSION_KEYS.length
    );
    for (const key of new Set(EXPECTED_EXTENSION_KEYS)) {
      const extras = (Decoration.decorators as any)[key]?.decaf?.extras;
      expect(extras).toBeInstanceOf(Set);
      expect((extras as Set<any>).size).toBeGreaterThan(0);
    }
  });

  it("behaves as an import-only extension for @auth", () => {
    @featureFlag("authExtensionGate")
    @auth("AuthExtensionModel")
    class AuthExtensionTarget {}

    expect(Metadata.get(AuthExtensionTarget, PersistenceKeys.AUTH)).toBe(
      "AuthExtensionModel"
    );
    expect(
      Metadata.get(AuthExtensionTarget, FEATURE_FLAG_SERVICE_KEY)
    ).toMatchObject({ features: ["authExtensionGate"] });
    expect(routeGatesFor(AuthExtensionTarget)).toEqual([
      expect.objectContaining({
        keys: ["authExtensionGate"],
        phase: "request",
        source: "controller",
        hideAs: 404,
      }),
    ]);
  });

  it("behaves as an import-only extension for @route (core and for-http) and @query", () => {
    class CoreRouteTarget {
      @featureFlag("coreRouteExtensionGate")
      @coreRoute("GET", "/core-extension")
      list() {
        return "core";
      }
    }

    class ServerRouteTarget {
      @serverRoute("GET", "/server-extension")
      @featureFlag("serverRouteExtensionGate")
      list() {
        return "server";
      }
    }

    class QueryTarget {
      @featureFlag("queryExtensionGate")
      @query({})
      findByName() {
        return "query";
      }
    }

    expect(
      Metadata.get(
        CoreRouteTarget,
        Metadata.key(PersistenceKeys.DECAF_ROUTE, "list")
      )
    ).toMatchObject({ path: "/core-extension", httpMethod: "GET" });
    expect(
      Metadata.get(ServerRouteTarget, Metadata.key(ServerKeys.ROUTE, "list"))
    ).toMatchObject({ path: "/server-extension", httpMethod: "GET" });
    expect(
      Metadata.get(QueryTarget, Metadata.key(PersistenceKeys.QUERY, "findByName"))
    ).toEqual({ fields: ["name"] });

    for (const [target, member, key] of [
      [CoreRouteTarget, "list", "coreRouteExtensionGate"],
      [ServerRouteTarget, "list", "serverRouteExtensionGate"],
      [QueryTarget, "findByName", "queryExtensionGate"],
    ] as const) {
      expect(routeGatesFor(target, member)).toEqual([
        expect.objectContaining({
          keys: [key],
          phase: "request",
          source: "repository",
        }),
      ]);
      expect(propertyUiGates(target, member)).toBeUndefined();
    }
  });

  it("behaves as an import-only extension for @table and @column", () => {
    @featureFlag("tableExtensionGate")
    @table("extension_table")
    class TableTarget extends Model {}

    class ColumnTarget {
      @featureFlag("columnExtensionGate")
      @column("extension_column")
      public value!: string;
    }

    expect(Metadata.get(TableTarget, PersistenceKeys.TABLE)).toBe(
      "extension_table"
    );
    expect(Metadata.get(TableTarget, FEATURE_FLAG_MODEL_KEY)).toMatchObject({
      features: ["tableExtensionGate"],
    });
    expect(Metadata.get(TableTarget, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
      features: ["tableExtensionGate"],
    });
    expect(Metadata.get(TableTarget, FEATURE_FLAG_BLOCK_KEY)).toMatchObject({
      features: ["tableExtensionGate"],
    });
    expect(classUiGates(TableTarget)).toHaveLength(1);
    expect(classUiGates(TableTarget)?.[0]).toMatchObject({ kind: "show" });
    expect(typeof (Metadata.get(TableTarget, BLOCK_METADATA_KEY) as any)?.handler).toBe(
      "function"
    );

    expect(
      Metadata.get(
        ColumnTarget,
        Metadata.key(PersistenceKeys.COLUMN, "value")
      )
    ).toBe("extension_column");
    expect(propertyUiGates(ColumnTarget, "value")).toHaveLength(1);
    expect(propertyUiGates(ColumnTarget, "value")?.[0]).toMatchObject({
      kind: "show",
    });
    expect(
      Metadata.get(ColumnTarget, FEATURE_FLAG_APPLICATIONS_KEY)
    ).toMatchObject({
      members: {
        value: [{ rule: { features: ["columnExtensionGate"] } }],
      },
    });
  });

  it("behaves as an import-only extension for @uiguard without Angular", () => {
    class UiguardTarget {
      @featureFlag("uiguardExtensionGate")
      @uiguard()
      public secret!: string;
    }

    expect(Metadata.get(UiguardTarget, "uiguard.secret")).toEqual({
      roles: ["admin"],
      property: "secret",
    });
    expect(propertyUiGates(UiguardTarget, "secret")).toEqual([
      expect.objectContaining({
        id: "featureFlag:show:uiguardExtensionGate:any",
        kind: "show",
      }),
    ]);
    expect(routeGatesFor(UiguardTarget)).toEqual([]);
    expect(routeGatesFor(UiguardTarget, "secret")).toEqual([]);
  });

  it("behaves as an import-only extension for validation decorators (@required)", () => {
    class ValidationTarget {
      @featureFlag("validationExtensionGate")
      @required()
      public email!: string;
    }

    expect(
      Metadata.get(ValidationTarget, "validation.email.required")
    ).toEqual({
      message: "This field is required",
      description: "defines the attribute as required",
      async: false,
    });
    expect(propertyUiGates(ValidationTarget, "email")).toEqual([
      expect.objectContaining({
        id: "featureFlag:show:validationExtensionGate:any",
        kind: "show",
      }),
    ]);
    expect(routeGatesFor(ValidationTarget)).toEqual([]);
    expect(routeGatesFor(ValidationTarget, "email")).toEqual([]);
  });

  it("behaves as an import-only extension for @inject and @injectable", () => {
    class InjectTarget {
      @featureFlag("injectExtensionGate")
      @inject("extensionDependency")
      public dependency!: string;
    }

    const injectKey = `${InjectablesKeys.REFLECT}${InjectablesKeys.INJECT}`;
    expect(
      Reflect.getMetadata(injectKey, InjectTarget.prototype, "dependency")
    ).toEqual({ injectable: "extensionDependency" });
    expect(propertyUiGates(InjectTarget, "dependency")).toHaveLength(1);
    const descriptor = Object.getOwnPropertyDescriptor(
      InjectTarget.prototype,
      "dependency"
    );
    expect(typeof descriptor?.get).toBe("function");
    expect(typeof descriptor?.set).toBe("function");

    @featureFlag("injectableExtensionGate")
    @injectable()
    class InjectableTarget {}

    expect(
      Metadata.get(InjectableTarget, FEATURE_FLAG_APPLICATIONS_KEY)
    ).toBeDefined();
    expect(
      Metadata.get(InjectableTarget, FEATURE_FLAG_SERVICE_KEY)
    ).toMatchObject({ features: ["injectableExtensionGate"] });
  });
});

describe("feature-flags extension idempotence", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("does not duplicate extras, gates, rules or block artifacts when re-registered", async () => {
    const keys = [...new Set(EXPECTED_EXTENSION_KEYS)];
    const extrasBefore = new Map(
      keys.map((key) => {
        const extras = (Decoration.decorators as any)[key]?.decaf
          ?.extras as Set<any>;
        return [key, [...(extras ?? [])]];
      })
    );

    @featureFlag("idem")
    @table("idem_table")
    class ModelBefore {}

    class MethodBefore {
      @featureFlag("idemMethod")
      @serverRoute("GET", "/idem")
      list() {
        return "idem";
      }
    }

    @featureFlag("a")
    @featureFlag("b")
    class StackedBefore extends Model {}

    const beforeModel = classFeatureSnapshot(ModelBefore);
    const beforeMethod = metadataSnapshot(MethodBefore);
    const beforeStacked = classFeatureSnapshot(StackedBefore);

    registerFeatureFlagDecoratorExtensions();
    registerFeatureFlagDecoratorExtensions();
    const extensionModule = await import("../../src/feature-flags/extensions");
    extensionModule.registerFeatureFlagDecoratorExtensions();

    for (const key of keys) {
      const extrasAfter = [
        ...(((Decoration.decorators as any)[key]?.decaf?.extras as
          | Set<any>
          | undefined) ?? []),
      ];
      expect(extrasAfter).toEqual(extrasBefore.get(key));
      expect(new Set(extrasAfter).size).toBe(extrasAfter.length);
    }

    expect(classFeatureSnapshot(ModelBefore)).toEqual(beforeModel);
    expect(metadataSnapshot(MethodBefore)).toEqual(beforeMethod);
    expect(classFeatureSnapshot(StackedBefore)).toEqual(beforeStacked);
    expect(classUiGates(ModelBefore)).toHaveLength(1);
    expect(classFeatureSnapshot(StackedBefore).classUi).toHaveLength(2);
    expect(
      (Metadata.get(ModelBefore, FEATURE_FLAG_MODEL_KEY) as any).features
    ).toEqual(["idem"]);
    expect(routeGatesFor(MethodBefore, "list")).toHaveLength(1);
    expect(
      (Metadata.get(StackedBefore, FEATURE_FLAG_MODEL_KEY) as any).features
        .slice()
        .sort()
    ).toEqual(["a", "b"]);

    @featureFlag("idem")
    @table("idem_table")
    class ModelAfter {}

    class MethodAfter {
      @featureFlag("idemMethod")
      @serverRoute("GET", "/idem")
      list() {
        return "idem";
      }
    }

    @featureFlag("a")
    @featureFlag("b")
    class StackedAfter extends Model {}

    expect(classFeatureSnapshot(ModelAfter)).toEqual(beforeModel);
    expect(metadataSnapshot(MethodAfter)).toEqual(beforeMethod);
    expect(classFeatureSnapshot(StackedAfter)).toEqual(beforeStacked);
  });
});

describe("feature-flags extension no-op without feature metadata", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("keeps plain @table, @column and validation metadata untouched", () => {
    @table("noop_table")
    class NoopTable {
      @column("noop_column")
      @required()
      public value!: string;
    }

    expect(Metadata.get(NoopTable, PersistenceKeys.TABLE)).toBe("noop_table");
    expect(
      Metadata.get(NoopTable, Metadata.key(PersistenceKeys.COLUMN, "value"))
    ).toBe("noop_column");
    expect(Metadata.get(NoopTable, "validation.value.required")).toEqual({
      message: "This field is required",
      description: "defines the attribute as required",
      async: false,
    });
    expectNoFeatureMetadata(NoopTable);
    expectNoFeatureMetadata(NoopTable, "value");
    const instance = new NoopTable();
    expect(instance).toBeInstanceOf(NoopTable);
  });

  it("keeps plain @auth and @injectable metadata untouched and classes usable", () => {
    @auth("NoopAuthModel")
    class NoopAuth {}

    @injectable("NoopInjectable")
    class NoopInjectable {
      public ping() {
        return "pong";
      }
    }

    expect(Metadata.get(NoopAuth, PersistenceKeys.AUTH)).toBe("NoopAuthModel");
    expectNoFeatureMetadata(NoopAuth);

    const instance = new NoopInjectable();
    expect(instance.ping()).toBe("pong");
    expectNoFeatureMetadata(NoopInjectable);
  });

  it("keeps plain @route, @query, @uiguard and @inject metadata and descriptors untouched", () => {
    class PlainMethods {
      @coreRoute("GET", "/noop-core")
      list() {
        return "core-list";
      }

      @serverRoute("GET", "/noop-server")
      get() {
        return "server-get";
      }

      @query({})
      findByName() {
        return "query";
      }

      @inject("noopDependency")
      public dependency!: string;

      @uiguard()
      public secret!: string;
    }

    const listDescriptor = Object.getOwnPropertyDescriptor(
      PlainMethods.prototype,
      "list"
    );
    const serverDescriptor = Object.getOwnPropertyDescriptor(
      PlainMethods.prototype,
      "get"
    );
    const queryDescriptor = Object.getOwnPropertyDescriptor(
      PlainMethods.prototype,
      "findByName"
    );

    expect(
      Metadata.get(PlainMethods, Metadata.key(PersistenceKeys.DECAF_ROUTE, "list"))
    ).toMatchObject({ path: "/noop-core", httpMethod: "GET" });
    expect(
      Metadata.get(PlainMethods, Metadata.key(ServerKeys.ROUTE, "get"))
    ).toMatchObject({ path: "/noop-server", httpMethod: "GET" });
    expect(
      Metadata.get(
        PlainMethods,
        Metadata.key(PersistenceKeys.QUERY, "findByName")
      )
    ).toEqual({ fields: ["name"] });
    expect(
      Reflect.getMetadata(
        `${InjectablesKeys.REFLECT}${InjectablesKeys.INJECT}`,
        PlainMethods.prototype,
        "dependency"
      )
    ).toEqual({ injectable: "noopDependency" });
    expect(Metadata.get(PlainMethods, "uiguard.secret")).toEqual({
      roles: ["admin"],
      property: "secret",
    });
    expect(typeof listDescriptor?.value).toBe("function");
    expect(typeof serverDescriptor?.value).toBe("function");
    expect(typeof queryDescriptor?.value).toBe("function");
    expect(new PlainMethods().list()).toBe("core-list");
    expect(new PlainMethods().get()).toBe("server-get");
    expectNoFeatureMetadata(PlainMethods);
    expectNoFeatureMetadata(PlainMethods, "list");
    expectNoFeatureMetadata(PlainMethods, "get");
    expectNoFeatureMetadata(PlainMethods, "findByName");
    expectNoFeatureMetadata(PlainMethods, "dependency");
    expectNoFeatureMetadata(PlainMethods, "secret");
  });

  it("leaves unrelated classes and properties free of feature metadata after decorating another target", () => {
    @featureFlag("targetOnly")
    class FeatureTarget {
      @featureFlag("targetOnlyProperty")
      public name!: string;
    }

    class Unrelated {
      public value!: string;
    }

    expect(
      Metadata.get(FeatureTarget, FEATURE_FLAG_APPLICATIONS_KEY)
    ).toBeDefined();
    expectNoFeatureMetadata(Unrelated);
    expectNoFeatureMetadata(Unrelated, "value");
    expect(propertyUiGates(FeatureTarget, "name")).toHaveLength(1);
  });
});

describe("feature-flags extension order independence", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("keeps auth metadata and feature gates identical for both @auth + @featureFlag orders", () => {
    @featureFlag("alpha")
    @auth("OrderAuthModel")
    class AuthOrderA {}

    @auth("OrderAuthModel")
    @featureFlag("alpha")
    class AuthOrderB {}

    for (const target of [AuthOrderA, AuthOrderB]) {
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBe("OrderAuthModel");
      expect(metadataSnapshot(target)).toEqual(metadataSnapshot(AuthOrderA));
      expect(
        Metadata.get(target, FEATURE_FLAG_SERVICE_KEY)
      ).toMatchObject({ features: ["alpha"] });
      expect(routeGatesFor(target)).toEqual([
        expect.objectContaining({
          keys: ["alpha"],
          source: "controller",
          phase: "request",
        }),
      ]);
      expect(
        Object.keys(Metadata.get(target) as any).filter((key) =>
          /namespace/i.test(key)
        )
      ).toEqual([]);
    }
  });

  it("converges @table + @featureFlag in both orders for Model subclasses and plain table classes", () => {
    @featureFlag("alpha")
    @table("model_order_table")
    class ModelOrderA extends Model {}

    @table("model_order_table")
    @featureFlag("alpha")
    class ModelOrderB extends Model {}

    @featureFlag("alpha")
    @table("plain_order_table")
    class PlainOrderA {}

    @table("plain_order_table")
    @featureFlag("alpha")
    class PlainOrderB {}

    for (const [target, tableName] of [
      [ModelOrderA, "model_order_table"],
      [ModelOrderB, "model_order_table"],
      [PlainOrderA, "plain_order_table"],
      [PlainOrderB, "plain_order_table"],
    ] as const) {
      expect(Metadata.get(target, PersistenceKeys.TABLE)).toBe(tableName);
      expect(Metadata.get(target, FEATURE_FLAG_MODEL_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(Metadata.get(target, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(Metadata.get(target, FEATURE_FLAG_BLOCK_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(classUiGates(target)).toHaveLength(1);
      expect(typeof (Metadata.get(target, BLOCK_METADATA_KEY) as any)?.handler).toBe(
        "function"
      );
      expect(routeGatesFor(target)).toEqual([]);
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).class
      ).toHaveLength(1);
    }

    expect(classFeatureSnapshot(ModelOrderB)).toEqual(
      classFeatureSnapshot(ModelOrderA)
    );
    expect(classFeatureSnapshot(PlainOrderB)).toEqual(
      classFeatureSnapshot(PlainOrderA)
    );
  });

  it("converges @column + @featureFlag in both orders", () => {
    class ColumnOrderA {
      @featureFlag("alpha")
      @column("order_column")
      public value!: string;
    }

    class ColumnOrderB {
      @column("order_column")
      @featureFlag("alpha")
      public value!: string;
    }

    for (const target of [ColumnOrderA, ColumnOrderB]) {
      expect(
        Metadata.get(target, Metadata.key(PersistenceKeys.COLUMN, "value"))
      ).toBe("order_column");
      expect(propertyUiGates(target, "value")).toEqual([
        expect.objectContaining({
          id: "featureFlag:show:alpha:any",
          kind: "show",
        }),
      ]);
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members
          .value
      ).toHaveLength(1);
      expect(routeGatesFor(target)).toEqual([]);
      expect(routeGatesFor(target, "value")).toEqual([]);
    }
    expect(metadataSnapshot(ColumnOrderB)).toEqual(
      metadataSnapshot(ColumnOrderA)
    );
  });

  it("converges @route (core and for-http) and @query + @featureFlag in both orders to one repository gate", () => {
    class CoreRouteOrderA {
      @featureFlag("alpha")
      @coreRoute("GET", "/order-core")
      list() {
        return "ok";
      }
    }

    class CoreRouteOrderB {
      @coreRoute("GET", "/order-core")
      @featureFlag("alpha")
      list() {
        return "ok";
      }
    }

    class ServerRouteOrderA {
      @featureFlag("alpha")
      @serverRoute("GET", "/order-server")
      list() {
        return "ok";
      }
    }

    class ServerRouteOrderB {
      @serverRoute("GET", "/order-server")
      @featureFlag("alpha")
      list() {
        return "ok";
      }
    }

    class QueryOrderA {
      @featureFlag("alpha")
      @query({})
      findByName() {
        return "ok";
      }
    }

    class QueryOrderB {
      @query({})
      @featureFlag("alpha")
      findByName() {
        return "ok";
      }
    }

    const pairs: Array<[any, any, string]> = [
      [CoreRouteOrderA, CoreRouteOrderB, "list"],
      [ServerRouteOrderA, ServerRouteOrderB, "list"],
      [QueryOrderA, QueryOrderB, "findByName"],
    ];

    for (const [first, second, member] of pairs) {
      for (const target of [first, second]) {
        expect(routeGatesFor(target, member)).toEqual([
          expect.objectContaining({
            keys: ["alpha"],
            source: "repository",
            phase: "request",
          }),
        ]);
        expect(propertyUiGates(target, member)).toBeUndefined();
        expect(
          (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members[
            member
          ]
        ).toHaveLength(1);
      }
      expect(metadataSnapshot(second)).toEqual(metadataSnapshot(first));
    }

    expect(
      Metadata.get(
        CoreRouteOrderA,
        Metadata.key(PersistenceKeys.DECAF_ROUTE, "list")
      )
    ).toMatchObject({ path: "/order-core", httpMethod: "GET" });
    expect(
      Metadata.get(
        ServerRouteOrderB,
        Metadata.key(ServerKeys.ROUTE, "list")
      )
    ).toMatchObject({ path: "/order-server", httpMethod: "GET" });
    expect(
      Metadata.get(QueryOrderA, Metadata.key(PersistenceKeys.QUERY, "findByName"))
    ).toEqual({ fields: ["name"] });
  });

  it("removes an obsolete feature UI gate when @query adds route metadata later", () => {
    class ObsoleteUiGate {
      action() {
        return "ok";
      }
    }
    const proto = ObsoleteUiGate.prototype;
    featureFlag("alpha")(proto, "action");
    expect(propertyUiGates(ObsoleteUiGate, "action")).toHaveLength(1);
    expect(routeGatesFor(ObsoleteUiGate, "action")).toEqual([]);

    query({})(
      proto,
      "action",
      Object.getOwnPropertyDescriptor(proto, "action")!
    );

    expect(propertyUiGates(ObsoleteUiGate, "action")).toBeUndefined();
    expect(routeGatesFor(ObsoleteUiGate, "action")).toEqual([
      expect.objectContaining({
        keys: ["alpha"],
        source: "repository",
        phase: "request",
      }),
    ]);
  });

  it("keeps @uiguard metadata and property UI gate identical in both orders", () => {
    class UiguardOrderA {
      @featureFlag("alpha")
      @uiguard()
      public secret!: string;
    }

    class UiguardOrderB {
      @uiguard()
      @featureFlag("alpha")
      public secret!: string;
    }

    for (const target of [UiguardOrderA, UiguardOrderB]) {
      expect(Metadata.get(target, "uiguard.secret")).toEqual({
        roles: ["admin"],
        property: "secret",
      });
      expect(propertyUiGates(target, "secret")).toEqual([
        expect.objectContaining({
          id: "featureFlag:show:alpha:any",
          kind: "show",
        }),
      ]);
      expect(routeGatesFor(target)).toEqual([]);
      expect(routeGatesFor(target, "secret")).toEqual([]);
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members
          .secret
      ).toHaveLength(1);
    }
    expect(metadataSnapshot(UiguardOrderB)).toEqual(
      metadataSnapshot(UiguardOrderA)
    );
  });

  it("keeps @inject property metadata and descriptors identical in both orders", () => {
    class InjectOrderA {
      @featureFlag("alpha")
      @inject("orderDependency")
      public dependency!: string;
    }

    class InjectOrderB {
      @inject("orderDependency")
      @featureFlag("alpha")
      public dependency!: string;
    }

    const injectKey = `${InjectablesKeys.REFLECT}${InjectablesKeys.INJECT}`;
    for (const target of [InjectOrderA, InjectOrderB]) {
      expect(
        Reflect.getMetadata(injectKey, target.prototype, "dependency")
      ).toEqual({ injectable: "orderDependency" });
      const descriptor = Object.getOwnPropertyDescriptor(
        target.prototype,
        "dependency"
      );
      expect(typeof descriptor?.get).toBe("function");
      expect(typeof descriptor?.set).toBe("function");
      expect(propertyUiGates(target, "dependency")).toEqual([
        expect.objectContaining({
          id: "featureFlag:show:alpha:any",
          kind: "show",
        }),
      ]);
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members
          .dependency
      ).toHaveLength(1);
      expect(routeGatesFor(target, "dependency")).toEqual([]);
    }
    expect(metadataSnapshot(InjectOrderB)).toEqual(
      metadataSnapshot(InjectOrderA)
    );
  });

  it("converges @injectable + @featureFlag to SERVICE+MODEL rules without a controller route gate", () => {
    @featureFlag("alpha")
    @injectable("InjectableOrderA")
    class InjectableOrderA {}

    @injectable("InjectableOrderB")
    @featureFlag("alpha")
    class InjectableOrderB {}

    for (const target of [InjectableOrderA, InjectableOrderB]) {
      expect({
        service: Metadata.get(target, FEATURE_FLAG_SERVICE_KEY),
        model: Metadata.get(target, FEATURE_FLAG_MODEL_KEY),
        routeGates: routeGatesFor(target),
      }).toEqual({
        service: expect.objectContaining({ features: ["alpha"] }),
        model: expect.objectContaining({ features: ["alpha"] }),
        routeGates: [],
      });
    }
    expect(classFeatureSnapshot(InjectableOrderB)).toEqual(
      classFeatureSnapshot(InjectableOrderA)
    );
  });

  it("converges @service + @featureFlag to SERVICE+MODEL rules without a controller route gate", () => {
    @featureFlag("alpha")
    @service("ServiceOrderA")
    class ServiceOrderA {}

    @service("ServiceOrderB")
    @featureFlag("alpha")
    class ServiceOrderB {}

    for (const target of [ServiceOrderA, ServiceOrderB]) {
      expect({
        serviceRule: Metadata.get(target, FEATURE_FLAG_SERVICE_KEY),
        modelRule: Metadata.get(target, FEATURE_FLAG_MODEL_KEY),
        routeGates: routeGatesFor(target),
      }).toEqual({
        serviceRule: expect.objectContaining({ features: ["alpha"] }),
        modelRule: expect.objectContaining({ features: ["alpha"] }),
        routeGates: [],
      });
    }
    expect(classFeatureSnapshot(ServiceOrderB)).toEqual(
      classFeatureSnapshot(ServiceOrderA)
    );
  });

  it("keeps validation metadata and property UI gate identical in both orders", () => {
    class ValidationOrderA {
      @featureFlag("alpha")
      @required()
      public email!: string;
    }

    class ValidationOrderB {
      @required()
      @featureFlag("alpha")
      public email!: string;
    }

    const expectedValidation = {
      message: "This field is required",
      description: "defines the attribute as required",
      async: false,
    };
    for (const target of [ValidationOrderA, ValidationOrderB]) {
      expect(Metadata.get(target, "validation.email.required")).toEqual(
        expectedValidation
      );
      expect(propertyUiGates(target, "email")).toEqual([
        expect.objectContaining({
          id: "featureFlag:show:alpha:any",
          kind: "show",
        }),
      ]);
      expect(routeGatesFor(target, "email")).toEqual([]);
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members
          .email
      ).toHaveLength(1);
    }
    expect(metadataSnapshot(ValidationOrderB)).toEqual(
      metadataSnapshot(ValidationOrderA)
    );
  });
});

describe("stacked @featureFlag AND semantics and class-target arguments", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  @featureFlag("a")
  @featureFlag("b")
  class StackedAB extends Model {}

  @featureFlag("b")
  @featureFlag("a")
  class StackedBA extends Model {}

  @auth("StackedAuthModel")
  @featureFlag("a")
  @featureFlag("b")
  class AuthStackedAB {}

  @auth("StackedAuthModel")
  @featureFlag("b")
  @featureFlag("a")
  class AuthStackedBA {}

  it("composes rule fields and gates in both orders", () => {
    for (const target of [StackedAB, StackedBA]) {
      for (const key of FEATURE_FLAG_KEYS) {
        const rule = Metadata.get(target, key) as any;
        expect(rule.features.slice().sort()).toEqual(["a", "b"]);
        expect(rule.match).toBe("all");
      }
      expect(classUiGates(target)).toHaveLength(2);
      expect(routeGatesFor(target)).toEqual([]);
    }

    for (const target of [AuthStackedAB, AuthStackedBA]) {
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBe(
        "StackedAuthModel"
      );
      const serviceRule = Metadata.get(
        target,
        FEATURE_FLAG_SERVICE_KEY
      ) as any;
      expect(serviceRule.features.slice().sort()).toEqual(["a", "b"]);
      expect(serviceRule.match).toBe("all");
      expect(classUiGates(target)).toBeUndefined();
      expect(routeGatesFor(target)).toHaveLength(2);
      expect(routeGatesFor(target).map((gate) => gate.keys)).toEqual(
        expect.arrayContaining([["a"], ["b"]])
      );
      for (const gate of routeGatesFor(target)) {
        expect(gate.source).toBe("controller");
        expect(gate.phase).toBe("request");
      }
    }
  });

  it("ANDs UI predicates, block handlers and boot filter for both orders", async () => {
    const visibility = (target: any) =>
      (classUiGates(target) ?? []).every((gate) => gate.predicate({}));

    await activate({ a: true, b: true });
    for (const target of [StackedAB, StackedBA]) {
      expect(visibility(target)).toBe(true);
    }
    for (const target of [StackedAB, StackedBA, AuthStackedAB, AuthStackedBA]) {
      expect(featureFlagBootFilter()(target, "stacked")).toBe(true);
    }
    for (const target of [StackedAB, StackedBA]) {
      const block = Metadata.get(target, BLOCK_METADATA_KEY) as any;
      expect(block.handler([], "crud", OperationKeys.CREATE)).toBe(false);
    }

    await activate({ a: true, b: false });
    for (const target of [StackedAB, StackedBA]) {
      expect(visibility(target)).toBe(false);
    }
    for (const target of [StackedAB, StackedBA, AuthStackedAB, AuthStackedBA]) {
      expect(featureFlagBootFilter()(target, "stacked")).toBe(false);
    }
    for (const target of [StackedAB, StackedBA]) {
      const block = Metadata.get(target, BLOCK_METADATA_KEY) as any;
      expect(block.handler([], "crud", OperationKeys.CREATE)).toBe(true);
    }

    await activate({ a: false, b: true });
    for (const target of [StackedAB, StackedBA]) {
      expect(visibility(target)).toBe(false);
    }
    for (const target of [StackedAB, StackedBA, AuthStackedAB, AuthStackedBA]) {
      expect(featureFlagBootFilter()(target, "stacked")).toBe(false);
    }

    await activate({ a: false, b: false });
    for (const target of [StackedAB, StackedBA]) {
      expect(visibility(target)).toBe(false);
    }
    for (const target of [StackedAB, StackedBA, AuthStackedAB, AuthStackedBA]) {
      expect(featureFlagBootFilter()(target, "stacked")).toBe(false);
    }
  });

  it("produces two repository request gates for stacked @featureFlag + @route in either order", () => {
    class RouteStackedAB {
      @featureFlag("a")
      @featureFlag("b")
      @serverRoute("GET", "/stacked-route-ab")
      list() {
        return "ok";
      }
    }

    class RouteStackedBA {
      @serverRoute("GET", "/stacked-route-ba")
      @featureFlag("a")
      @featureFlag("b")
      list() {
        return "ok";
      }
    }

    for (const target of [RouteStackedAB, RouteStackedBA]) {
      const gates = routeGatesFor(target, "list");
      expect(gates).toHaveLength(2);
      expect(gates.map((gate) => gate.keys.slice().sort())).toEqual(
        expect.arrayContaining([["a"], ["b"]])
      );
      for (const gate of gates) {
        expect(gate.source).toBe("repository");
        expect(gate.phase).toBe("request");
      }
      expect(propertyUiGates(target, "list")).toBeUndefined();
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).members.list
      ).toHaveLength(2);
    }
  });

  it("ignores class-target call arguments and preserves explicit table metadata in both orders", () => {
    @featureFlag("x")
    @table("explicit_table")
    class ClassArgsOrderA {}

    @table("explicit_table")
    @featureFlag("x")
    class ClassArgsOrderB {}

    for (const target of [ClassArgsOrderA, ClassArgsOrderB]) {
      expect(Metadata.get(target, PersistenceKeys.TABLE)).toBe(
        "explicit_table"
      );
      for (const key of FEATURE_FLAG_KEYS) {
        expect(Metadata.get(target, key)).toMatchObject({
          features: ["x"],
          match: "any",
        });
      }
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).class
      ).toHaveLength(1);
      expect(classUiGates(target)).toHaveLength(1);
      expect(routeGatesFor(target)).toEqual([]);
      const instance = new target();
      expect(instance).toBeInstanceOf(target);
    }
    expect(ClassArgsOrderA.name).toBe("ClassArgsOrderA");
    expect(ClassArgsOrderB.name).toBe("ClassArgsOrderB");
    expect(classFeatureSnapshot(ClassArgsOrderB)).toEqual(
      classFeatureSnapshot(ClassArgsOrderA)
    );
  });
});

describe("cross-package metadata isolation and source boundaries", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("preserves existing decorator metadata while feature gates contain only feature keys", () => {
    @featureFlag("isolatedClassGate")
    @auth("IsolatedAuthModel")
    @table("isolated_table")
    class IsolatedTarget {
      @featureFlag("isolatedColumnGate")
      @column("isolated_column")
      @required()
      @inject("isolatedDependency")
      public value!: string;

      @featureFlag("isolatedRouteGate")
      @serverRoute("GET", "/isolated")
      list() {
        return "ok";
      }

      @featureFlag("isolatedUiGate")
      @uiguard()
      public secret!: string;
    }

    expect(Metadata.get(IsolatedTarget, PersistenceKeys.TABLE)).toBe(
      "isolated_table"
    );
    expect(Metadata.get(IsolatedTarget, PersistenceKeys.AUTH)).toBe(
      "IsolatedAuthModel"
    );
    expect(
      Metadata.get(IsolatedTarget, Metadata.key(PersistenceKeys.COLUMN, "value"))
    ).toBe("isolated_column");
    expect(Metadata.get(IsolatedTarget, "validation.value.required")).toEqual({
      message: "This field is required",
      description: "defines the attribute as required",
      async: false,
    });
    expect(
      Reflect.getMetadata(
        `${InjectablesKeys.REFLECT}${InjectablesKeys.INJECT}`,
        IsolatedTarget.prototype,
        "value"
      )
    ).toEqual({ injectable: "isolatedDependency" });
    expect(Metadata.get(IsolatedTarget, "uiguard.secret")).toEqual({
      roles: ["admin"],
      property: "secret",
    });
    expect(
      Metadata.get(IsolatedTarget, Metadata.key(ServerKeys.ROUTE, "list"))
    ).toMatchObject({ path: "/isolated", httpMethod: "GET" });

    const featureKeys = [
      "isolatedClassGate",
      "isolatedColumnGate",
      "isolatedRouteGate",
      "isolatedUiGate",
    ];
    const gateText = (gate: any) => JSON.stringify({ id: gate.id, kind: gate.kind });
    const assertOnlyFeatureKeys = (gate: any) => {
      const text = gateText(gate);
      for (const key of featureKeys) {
        if (text.includes(key)) return;
      }
      throw new Error(`Gate does not reference a feature key: ${text}`);
    };

    const classGates = classUiGates(IsolatedTarget) ?? [];
    const valueGates = propertyUiGates(IsolatedTarget, "value") ?? [];
    const secretGates = propertyUiGates(IsolatedTarget, "secret") ?? [];
    expect(classGates).toHaveLength(1);
    expect(valueGates).toHaveLength(1);
    expect(secretGates).toHaveLength(1);
    for (const gate of [...classGates, ...valueGates, ...secretGates]) {
      assertOnlyFeatureKeys(gate);
      expect(JSON.stringify(gate)).not.toContain("IsolatedAuthModel");
      expect(JSON.stringify(gate)).not.toContain("isolatedDependency");
    }

    const methodGates = routeGatesFor(IsolatedTarget, "list");
    expect(methodGates).toEqual([
      expect.objectContaining({
        keys: ["isolatedRouteGate"],
        source: "repository",
        phase: "request",
      }),
    ]);
    for (const gate of methodGates) {
      for (const key of gate.keys) {
        expect(featureKeys).toContain(key);
      }
    }
    expect(classGates[0].id).toContain("isolatedClassGate");
    expect(valueGates[0].id).toContain("isolatedColumnGate");
    expect(secretGates[0].id).toContain("isolatedUiGate");
  });

  it("has no Angular, namespaces, Keycloak/JWT or auth-guard dependencies in src/feature-flags, feature-flags tests and packaging", () => {
    const packageRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../.."
    );
    const root = path.join(packageRoot, "src", "feature-flags");
    const testsRoot = path.join(packageRoot, "tests");
    const files: string[] = [];
    const walk = (dir: string, filter?: (file: string, relative: string) => boolean) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, filter);
        else if (
          entry.isFile() &&
          full.endsWith(".ts") &&
          (!filter ||
            filter(full, path.relative(testsRoot, full).split(path.sep).join("/")))
        ) {
          files.push(full);
        }
      }
    };
    walk(root);
    walk(testsRoot, (file, relative) =>
      /feature-flags|feature_flag|ofrep/i.test(relative)
    );
    expect(files.length).toBeGreaterThan(0);
    expect(
      files.some((file) => file.includes(`${path.sep}tests${path.sep}`))
    ).toBe(true);

    const forbiddenSpecifier =
      /(?:@angular\/|@decaf-ts\/for-angular|(?:^|\/)namespaces(?:\/|$)|keycloak|\bjwt\b|auth[-_]?guard|authorization[-_]?guard)/i;
    const specifierPattern =
      /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/@angular\//);
      expect(source).not.toMatch(/@decaf-ts\/for-angular/);
      for (const match of source.matchAll(specifierPattern)) {
        expect(match[1]).toBeTruthy();
        expect(match[1]).not.toMatch(forbiddenSpecifier);
      }
    }

    const packageJson = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8")
    ) as {
      exports?: Record<string, unknown>;
      sideEffects?: string[];
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    for (const subpath of [
      "./feature-flags",
      "./feature-flags/nest",
      "./feature-flags/express",
      "./feature-flags/readers",
      "./feature-flags/invalidation",
    ]) {
      expect(packageJson.exports?.[subpath]).toBeDefined();
    }
    for (const entry of [
      "./lib/esm/feature-flags/index.js",
      "./lib/cjs/feature-flags/index.cjs",
      "./lib/esm/feature-flags/extensions.js",
      "./lib/cjs/feature-flags/extensions.cjs",
      "./lib/esm/feature-flags/nest/index.js",
      "./lib/cjs/feature-flags/nest/index.cjs",
    ]) {
      expect(packageJson.sideEffects).toContain(entry);
    }
    for (const dependency of Object.keys(packageJson.dependencies ?? {})) {
      expect(dependency).not.toMatch(forbiddenSpecifier);
    }
    expect(
      Object.keys(packageJson.dependencies ?? {}).some((dependency) =>
        /@openfeature\/server-sdk/i.test(dependency)
      )
    ).toBe(false);
    expect(
      Object.keys(packageJson.peerDependencies ?? {}).some((dependency) =>
        /@openfeature\/server-sdk/i.test(dependency)
      )
    ).toBe(false);
  });

  it("keeps the route-gate extension hook wired through @featureFlag and routeGatesFor", () => {
    const cache = (Decoration.decorators as any)[GATE_EXTENSION_KEY]?.decaf;
    expect(cache).toBeDefined();
    expect(cache.decorators).toBeInstanceOf(Set);
    expect(cache.decorators.size).toBeGreaterThan(0);
    expect(typeof routeGateExtension).toBe("function");

    expect(routeGateExtension(class HookPlain {})).toBeInstanceOf(Function);

    const seen: Array<{ propertyKey: any }> = [];
    const entry = {
      decorator: () => (target: any, propertyKey: any, _descriptor: any) => {
        seen.push({ propertyKey });
        return undefined;
      },
    };
    const extras = new Set<any>([...(cache.extras ?? [])]);
    cache.extras = extras;
    extras.add(entry);
    try {
      class HookTarget {
        @featureFlag("hookGate")
        @serverRoute("GET", "/hook")
        list() {
          return "ok";
        }
      }
      expect(seen.some((hit) => hit.propertyKey === "list")).toBe(true);
      expect(routeGatesFor(HookTarget, "list")).toEqual([
        expect.objectContaining({
          keys: ["hookGate"],
          source: "repository",
          phase: "request",
        }),
      ]);
    } finally {
      extras.delete(entry);
      cache.extras = extras;
    }
  });
});
