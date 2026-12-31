import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Decoration, Metadata } from "@decaf-ts/decoration";
import { OperationKeys } from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import {
  getUIAttributeKey,
  hideFor,
  hideOn,
  renderIf,
  showFor,
  uichild,
  uielement,
  UIDecoratorKeys,
  UIKeys,
  uiprop,
  visibleIf,
} from "@decaf-ts/ui-decorators";
import {
  FEATURE_FLAG_APPLICATIONS_KEY,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_EXTENSION_KEYS,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FeatureFlagRuntime,
  featureFlag,
  registerFeatureFlagDecoratorExtensions,
} from "../../src/feature-flags";

const FIELD = "value";
const UI_GATES = UIKeys.VISIBILITY_GATES;
const FEATURE_METADATA_PREFIX = "feature-flags:";
const FEATURE_FLAG_KEYS = [
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FEATURE_FLAG_BLOCK_KEY,
];
const FEATURE_GATE_ID = "featureFlag:show:alpha:any";
const UI_DECORATOR_KEYS = [
  UIDecoratorKeys.VISIBLE_IF,
  UIDecoratorKeys.HIDE_ON,
  UIDecoratorKeys.HIDE_FOR,
  UIDecoratorKeys.SHOW_FOR,
  UIDecoratorKeys.RENDER_IF,
  UIDecoratorKeys.UI_ELEMENT,
  UIDecoratorKeys.UI_PROP,
  UIDecoratorKeys.UI_CHILD,
] as const;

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

function propertyGateKey(field: string): string {
  return Metadata.key(UIKeys.REFLECT, "properties", field, "visibility-gates");
}

function classUiGates(owner: any): any[] | undefined {
  return Metadata.get(owner, UI_GATES) as any[] | undefined;
}

function propertyUiGates(owner: any, field: string = FIELD): any[] | undefined {
  return Metadata.get(owner, propertyGateKey(field)) as any[] | undefined;
}

function propertyOwnMetadata(
  owner: any,
  key: string,
  field: string = FIELD
): any {
  return Metadata.get(owner, getUIAttributeKey(field, key));
}

function featureMetadataKeys(owner: any): string[] {
  const metadata = Metadata.get(owner) as Record<string, any> | undefined;
  return Object.keys(metadata ?? {}).filter((key) =>
    key.startsWith(FEATURE_METADATA_PREFIX)
  );
}

function featureGates(owner: any, field: string = FIELD): any[] {
  return (propertyUiGates(owner, field) ?? []).filter((gate) =>
    String(gate.id).startsWith("featureFlag:")
  );
}

function nonFeatureGates(owner: any, field: string = FIELD): any[] {
  return (propertyUiGates(owner, field) ?? []).filter(
    (gate) => !String(gate.id).startsWith("featureFlag:")
  );
}

function expectNoFeatureMetadata(owner: any, field?: string): void {
  expect(featureMetadataKeys(owner)).toEqual([]);
  for (const key of [...FEATURE_FLAG_KEYS, FEATURE_FLAG_APPLICATIONS_KEY]) {
    expect(Metadata.get(owner, key)).toBeUndefined();
  }
  expect(
    (classUiGates(owner) ?? []).filter((gate) =>
      String(gate.id).startsWith("featureFlag:")
    )
  ).toEqual([]);
  if (field) {
    expect(featureGates(owner, field)).toEqual([]);
  }
}

function namedClass(name: string): any {
  return { [name]: class {} }[name];
}

function buildPropertyTargets(
  namePrefix: string,
  applyUi: (target: any, propertyKey: string) => void
): { Plain: any; FeatureFirst: any; UiFirst: any } {
  const Plain = namedClass(`${namePrefix}Plain`);
  applyUi(Plain.prototype, FIELD);

  const FeatureFirst = namedClass(`${namePrefix}FeatureFirst`);
  featureFlag("alpha")(FeatureFirst.prototype, FIELD);
  applyUi(FeatureFirst.prototype, FIELD);

  const UiFirst = namedClass(`${namePrefix}UiFirst`);
  applyUi(UiFirst.prototype, FIELD);
  featureFlag("alpha")(UiFirst.prototype, FIELD);

  return { Plain, FeatureFirst, UiFirst };
}

type PropertyUiCase = {
  name: string;
  apply: (target: any, propertyKey: string) => void;
  gateKinds: Array<{ id: string; kind: "show" | "hide" }>;
  ownKey?: string;
  ownValue?: unknown;
};

const BASE_VISIBLE_PREDICATE = (_context: any) => true;

const PROPERTY_UI_CASES: PropertyUiCase[] = [
  {
    name: "visibleIf",
    apply: (target, propertyKey) =>
      visibleIf(BASE_VISIBLE_PREDICATE, { id: "base-visible" })(
        target,
        propertyKey
      ),
    gateKinds: [{ id: "base-visible", kind: "show" }],
  },
  {
    name: "hideOn",
    apply: (target, propertyKey) =>
      hideOn(OperationKeys.CREATE, OperationKeys.READ)(target, propertyKey),
    gateKinds: [{ id: "hideOn:create,read", kind: "hide" }],
    ownKey: UIKeys.HIDDEN,
    ownValue: [OperationKeys.CREATE, OperationKeys.READ],
  },
  {
    name: "hideFor",
    apply: (target, propertyKey) =>
      hideFor("admin", "internal")(target, propertyKey),
    gateKinds: [{ id: "hideFor:admin,internal", kind: "hide" }],
    ownKey: UIKeys.HIDE_FOR,
    ownValue: ["admin", "internal"],
  },
  {
    name: "showFor",
    apply: (target, propertyKey) => showFor("admin")(target, propertyKey),
    gateKinds: [{ id: "showFor:admin", kind: "show" }],
    ownKey: UIKeys.SHOW_FOR,
    ownValue: ["admin"],
  },
  {
    name: "renderIf",
    apply: (target, propertyKey) => renderIf("admin")(target, propertyKey),
    gateKinds: [{ id: "showFor:admin", kind: "show" }],
    ownKey: UIKeys.SHOW_FOR,
    ownValue: ["admin"],
  },
  {
    name: "uielement",
    apply: (target, propertyKey) =>
      uielement("input", { type: "text" }, true)(target, propertyKey),
    gateKinds: [],
    ownKey: UIKeys.ELEMENT,
    ownValue: {
      tag: "input",
      serialize: true,
      props: { type: "text", name: FIELD },
    },
  },
  {
    name: "uiprop",
    apply: (target, propertyKey) =>
      uiprop("mappedValue", true)(target, propertyKey),
    gateKinds: [],
    ownKey: UIKeys.PROP,
    ownValue: { name: "mappedValue", stringify: true },
  },
  {
    name: "uichild",
    apply: (target, propertyKey) =>
      uichild("Address", "address-child", {}, false, true)(
        target,
        propertyKey
      ),
    gateKinds: [],
    ownKey: UIKeys.CHILD,
    ownValue: {
      tag: "address-child",
      serialize: true,
      props: { name: "Address", multiple: false },
    },
  },
];

describe("feature-flags import-only registration for ui-decorators keys", () => {
  it("covers all eight exact UI decorator keys with one idempotent extension each", () => {
    expect(new Set(UI_DECORATOR_KEYS).size).toBe(8);
    expect([...UI_DECORATOR_KEYS]).toEqual([
      "visibleIf",
      "hideOn",
      "hideFor",
      "showFor",
      "renderIf",
      "uielement",
      "uiprop",
      "uichild",
    ]);
    expect(new Set(FEATURE_FLAG_EXTENSION_KEYS).size).toBe(
      FEATURE_FLAG_EXTENSION_KEYS.length
    );
    for (const key of UI_DECORATOR_KEYS) {
      expect(FEATURE_FLAG_EXTENSION_KEYS).toContain(key);
      const extras = (Decoration.decorators as any)[key]?.decaf?.extras;
      expect(extras).toBeInstanceOf(Set);
      expect((extras as Set<any>).size).toBe(1);
    }

    registerFeatureFlagDecoratorExtensions();
    registerFeatureFlagDecoratorExtensions();

    for (const key of UI_DECORATOR_KEYS) {
      const extras = (Decoration.decorators as any)[key]?.decaf?.extras;
      expect(extras).toBeInstanceOf(Set);
      expect((extras as Set<any>).size).toBe(1);
    }
  });

  it("keeps UI decorator keys local without Angular or ui-decorators imports in src/feature-flags", () => {
    const packageRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../.."
    );
    const root = path.join(packageRoot, "src", "feature-flags");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && full.endsWith(".ts")) files.push(full);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/@angular\//);
      expect(source).not.toMatch(/@decaf-ts\/for-angular/);
      expect(source).not.toMatch(/@decaf-ts\/ui-decorators/);
    }
  });
});

describe("feature-flags extension with ui-decorators on property targets", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  for (const uiCase of PROPERTY_UI_CASES) {
    it(`${uiCase.name}: keeps own metadata and adds the feature gate in both orders`, () => {
      const { Plain, FeatureFirst, UiFirst } = buildPropertyTargets(
        uiCase.name,
        uiCase.apply
      );

      const baselineGates = propertyUiGates(Plain, FIELD);
      expect(
        (baselineGates ?? []).map((gate) => ({
          id: gate.id,
          kind: gate.kind,
        }))
      ).toEqual(uiCase.gateKinds);
      expect(
        (baselineGates ?? []).every(
          (gate) => typeof gate.predicate === "function"
        )
      ).toBe(true);

      if (uiCase.ownKey) {
        expect(
          plain(propertyOwnMetadata(Plain, uiCase.ownKey, FIELD))
        ).toEqual(uiCase.ownValue);
      }

      const expectedOwnGates = plain(baselineGates ?? []);
      const expectedOwnMetadata = uiCase.ownKey
        ? plain(propertyOwnMetadata(Plain, uiCase.ownKey, FIELD))
        : undefined;

      for (const target of [FeatureFirst, UiFirst]) {
        const gates = propertyUiGates(target, FIELD) ?? [];
        expect(gates).toHaveLength(uiCase.gateKinds.length + 1);
        expect(featureGates(target, FIELD)).toEqual([
          expect.objectContaining({
            id: FEATURE_GATE_ID,
            kind: "show",
            predicate: expect.any(Function),
          }),
        ]);
        expect(plain(nonFeatureGates(target, FIELD))).toEqual(
          expectedOwnGates
        );
        if (uiCase.ownKey) {
          expect(
            plain(propertyOwnMetadata(target, uiCase.ownKey, FIELD))
          ).toEqual(expectedOwnMetadata);
        }
        expect(
          Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY)
        ).toMatchObject({
          members: { [FIELD]: [{ rule: { features: ["alpha"] } }] },
        });
      }
    });

    it(`${uiCase.name}: plain decorator emits no feature metadata or extra gates`, () => {
      const Plain = namedClass(`${uiCase.name}PlainOnly`);
      uiCase.apply(Plain.prototype, FIELD);

      const gates = propertyUiGates(Plain, FIELD);
      expect(
        (gates ?? []).map((gate) => ({ id: gate.id, kind: gate.kind }))
      ).toEqual(uiCase.gateKinds);
      if (uiCase.ownKey) {
        expect(plain(propertyOwnMetadata(Plain, uiCase.ownKey, FIELD))).toEqual(
          uiCase.ownValue
        );
      }
      expect(classUiGates(Plain)).toBeUndefined();
      expectNoFeatureMetadata(Plain, FIELD);
    });
  }
});

describe("feature-flags extension with ui-decorators on class targets", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  const CLASS_VISIBLE_PREDICATE = (_context: any) => true;

  it("visibleIf: keeps the base class gate and adds the feature class gate in both orders", () => {
    const PlainClass = namedClass("ClassVisibleIfPlain");
    visibleIf(CLASS_VISIBLE_PREDICATE, { id: "class-visible" })(PlainClass);

    const baselineGates = classUiGates(PlainClass);
    expect(baselineGates).toEqual([
      expect.objectContaining({
        id: "class-visible",
        kind: "show",
        predicate: expect.any(Function),
      }),
    ]);

    class FeatureFirstModel extends Model {}
    featureFlag("alpha")(FeatureFirstModel);
    visibleIf(CLASS_VISIBLE_PREDICATE, { id: "class-visible" })(
      FeatureFirstModel
    );

    class UiFirstModel extends Model {}
    visibleIf(CLASS_VISIBLE_PREDICATE, { id: "class-visible" })(UiFirstModel);
    featureFlag("alpha")(UiFirstModel);

    for (const target of [FeatureFirstModel, UiFirstModel]) {
      const gates = classUiGates(target) ?? [];
      expect(gates).toHaveLength(2);
      expect(gates.filter((gate) => gate.id === FEATURE_GATE_ID)).toEqual([
        expect.objectContaining({
          id: FEATURE_GATE_ID,
          kind: "show",
          predicate: expect.any(Function),
        }),
      ]);
      expect(
        plain(gates.filter((gate) => gate.id !== FEATURE_GATE_ID))
      ).toEqual(plain(baselineGates));
      expect(Metadata.get(target, FEATURE_FLAG_MODEL_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(Metadata.get(target, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(Metadata.get(target, FEATURE_FLAG_BLOCK_KEY)).toMatchObject({
        features: ["alpha"],
      });
      expect(
        (Metadata.get(target, FEATURE_FLAG_APPLICATIONS_KEY) as any).class
      ).toHaveLength(1);
    }
  });

  it("visibleIf: plain class decorator emits only its base class gate and no feature metadata", () => {
    const PlainClass = namedClass("ClassVisibleIfPlainOnly");
    visibleIf(CLASS_VISIBLE_PREDICATE, { id: "class-visible" })(PlainClass);

    expect(classUiGates(PlainClass)).toEqual([
      expect.objectContaining({
        id: "class-visible",
        kind: "show",
        predicate: expect.any(Function),
      }),
    ]);
    expectNoFeatureMetadata(PlainClass);
  });
});
