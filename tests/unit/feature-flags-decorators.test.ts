import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Metadata, metadata } from "@decaf-ts/decoration";
import { auth, Context, PersistenceKeys } from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import { OperationKeys } from "@decaf-ts/db-decorators";
import {
  route as serverRoute,
  routeGatesFor,
} from "@decaf-ts/for-http/server";
import {
  FEATURE_FLAG_AUTH_KEY,
  FEATURE_FLAG_BLOCK_KEY,
  FEATURE_FLAG_HIDE_KEY,
  FEATURE_FLAG_MODEL_KEY,
  FEATURE_FLAG_RENDER_KEY,
  FEATURE_FLAG_SERVICE_KEY,
  FeatureFlagEngine,
  FeatureFlagRuntime,
  featureAuth,
  featureFlag,
  featureFlagBootFilter,
  featureHide,
  featureRender,
  featureRoute,
  featureService,
  hideOnFeature,
  InMemoryFeatureFlagProvider,
  renderIfFeature,
  ruleMatches,
} from "../../src/feature-flags";

const UI_GATES = "ui.visibility-gates";
const blockMetadataKey = OperationKeys.REFLECT + OperationKeys.BLOCK;
const AUTH_NAMESPACE_KEY = "auth-namespace";

function namespace(namespaces: string[]) {
  return metadata(AUTH_NAMESPACE_KEY, namespaces);
}

class NamespaceAuthDouble {
  async validate(
    principal: { namespaces?: string[] },
    _request?: unknown,
    _response?: unknown,
    _isPublic?: boolean,
    target?: object
  ): Promise<void> {
    const required =
      (Metadata.get(target as any, AUTH_NAMESPACE_KEY) as string[] | undefined) ??
      [];
    const namespaces = principal?.namespaces ?? [];
    const missing = required.filter((namespace) => !namespaces.includes(namespace));
    if (missing.length > 0) {
      throw new Error(`Missing required namespaces: ${missing.join(", ")}`);
    }
  }
}

function activate(values: Record<string, unknown>) {
  const engine = new FeatureFlagEngine({
    provider: new InMemoryFeatureFlagProvider(values),
    keys: Object.keys(values),
  });
  return engine.initialize().then(() => FeatureFlagRuntime.useClient(engine));
}

function sortedRule(rule: any) {
  if (!rule) return undefined;
  return {
    features: Array.isArray(rule.features)
      ? [...rule.features].sort()
      : rule.features,
    match: rule.match,
  };
}

function uiGateSummary(target: any, propertyKey?: string) {
  const key = propertyKey
    ? Metadata.key("ui", "properties", propertyKey, "visibility-gates")
    : UI_GATES;
  const gates = (Metadata.get(target, key) as any[] | undefined) ?? [];
  return gates
    .map((gate) => ({
      id: gate.id,
      kind: gate.kind,
      hasPredicate: typeof gate.predicate === "function",
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function routeGateSummary(target: any, propertyKey?: string) {
  return routeGatesFor(target, propertyKey)
    .map((gate) => ({
      keys: [...gate.keys].sort(),
      match: gate.match ?? "any",
      phase: gate.phase,
      hideAs: gate.hideAs,
      source: gate.source,
      operations: gate.operations ? [...gate.operations].sort() : undefined,
    }))
    .sort((a, b) =>
      `${a.source}:${a.phase}:${a.keys.join(",")}:${a.match}`.localeCompare(
        `${b.source}:${b.phase}:${b.keys.join(",")}:${b.match}`
      )
    );
}

function featureMetadataSummary(target: any, propertyKey?: string) {
  const block = Metadata.get(target, blockMetadataKey) as
    | { handler?: unknown }
    | undefined;
  return {
    model: sortedRule(Metadata.get(target, FEATURE_FLAG_MODEL_KEY)),
    service: sortedRule(Metadata.get(target, FEATURE_FLAG_SERVICE_KEY)),
    block: sortedRule(Metadata.get(target, FEATURE_FLAG_BLOCK_KEY)),
    render: sortedRule(Metadata.get(target, FEATURE_FLAG_RENDER_KEY)),
    hide: sortedRule(Metadata.get(target, FEATURE_FLAG_HIDE_KEY)),
    ui: uiGateSummary(target, propertyKey),
    routeGates: routeGateSummary(target, propertyKey),
    hasBlockHandler: typeof block?.handler === "function",
  };
}

function legacyAuthRule(target: any, propertyKey?: string) {
  const key = propertyKey
    ? Metadata.key(FEATURE_FLAG_AUTH_KEY, propertyKey)
    : FEATURE_FLAG_AUTH_KEY;
  return sortedRule(Metadata.get(target, key));
}

function walkTs(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

describe("@featureFlag decorator metadata contract", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("writes the class UI gate, model key, service key and block handler", async () => {
    @featureFlag("alpha")
    class BillingModel extends Model {}

    const gates = Metadata.get(BillingModel, UI_GATES) as any[];
    expect(Array.isArray(gates)).toBe(true);
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ kind: "show" });
    expect(typeof gates[0].id).toBe("string");
    expect(typeof gates[0].predicate).toBe("function");

    expect(Metadata.get(BillingModel, FEATURE_FLAG_MODEL_KEY)).toMatchObject({
      features: ["alpha"],
      match: "any",
    });
    expect(Metadata.get(BillingModel, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
      features: ["alpha"],
    });
    expect(Metadata.get(BillingModel, FEATURE_FLAG_BLOCK_KEY)).toMatchObject({
      features: ["alpha"],
    });

    const block = Metadata.get(BillingModel, blockMetadataKey) as {
      handler: (...args: any[]) => boolean;
    };
    expect(typeof block.handler).toBe("function");

    // predicate + block handler read the runtime flags lazily
    await activate({ alpha: false });
    expect(gates[0].predicate({})).toBe(false);
    expect(block.handler([], "crud", OperationKeys.CREATE)).toBe(true);

    await activate({ alpha: true });
    expect(gates[0].predicate({})).toBe(true);
    expect(block.handler([], "crud", OperationKeys.CREATE)).toBe(false);
  });

  it("writes a request route gate and no bootstrap block when routes is request", () => {
    @featureFlag({ routes: "request" }, "alpha")
    class RequestModel extends Model {}

    const gates = routeGatesFor(RequestModel);
    expect(gates).toEqual([
      expect.objectContaining({ keys: ["alpha"], phase: "request", source: "model" }),
    ]);
    expect(Metadata.get(RequestModel, blockMetadataKey)).toBeUndefined();
  });

  it("writes request route gates for controller classes and methods", () => {
    @featureFlag("alpha")
    class BillingController {
      public list() {
        return "ok";
      }
    }

    expect(routeGatesFor(BillingController)).toEqual([
      expect.objectContaining({
        keys: ["alpha"],
        phase: "request",
        source: "controller",
        hideAs: 404,
      }),
    ]);

    class MethodController {
      @featureFlag("beta")
      public list() {
        return "ok";
      }
    }
    expect(routeGatesFor(MethodController, "list")).toEqual([
      expect.objectContaining({
        keys: ["beta"],
        phase: "request",
        source: "method",
      }),
    ]);
  });

  it("honours the hideAs override", () => {
    @featureFlag({ routes: "request", hideAs: 403 }, "alpha")
    class ForbiddenController {}
    expect(routeGatesFor(ForbiddenController)[0]).toMatchObject({ hideAs: 403 });
  });

  it("writes a per-field UI gate under ui.properties.<field>.visibility-gates", () => {
    @featureFlag("alpha")
    class FieldModel extends Model {
      @featureFlag("beta")
      public internalNote!: string;
    }

    const fieldGates = Metadata.get(
      FieldModel,
      "ui.properties.internalNote.visibility-gates"
    ) as any[];
    expect(fieldGates).toHaveLength(1);
    expect(fieldGates[0]).toMatchObject({ kind: "show" });
    expect(fieldGates[0].id).toContain("beta");
  });

  it("supports featureRoute, featureService, featureRender, featureHide and featureAuth", () => {
    @featureRoute("alpha")
    class Routed {}
    expect(routeGatesFor(Routed)[0]).toMatchObject({
      keys: ["alpha"],
      phase: "request",
      source: "controller",
    });

    @featureService("alpha")
    class Serviced extends Model {}
    expect(Metadata.get(Serviced, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
      features: ["alpha"],
    });

    @featureRender("alpha")
    class Rendered extends Model {}
    expect((Metadata.get(Rendered, UI_GATES) as any[])[0]).toMatchObject({
      kind: "show",
    });
    expect(Metadata.get(Rendered, FEATURE_FLAG_RENDER_KEY)).toMatchObject({
      features: ["alpha"],
    });

    class RenderedField extends Model {
      @featureRender("beta")
      public title!: string;
    }
    expect(
      Metadata.get(RenderedField, Metadata.key(FEATURE_FLAG_RENDER_KEY, "title"))
    ).toMatchObject({ features: ["beta"] });

    @featureHide("alpha")
    class Hidden extends Model {}
    expect((Metadata.get(Hidden, UI_GATES) as any[])[0]).toMatchObject({
      kind: "show",
    });
    expect(Metadata.get(Hidden, FEATURE_FLAG_HIDE_KEY)).toMatchObject({
      features: ["alpha"],
    });

    @featureAuth("alpha")
    class Authorized extends Model {}
    expect(Metadata.get(Authorized, FEATURE_FLAG_AUTH_KEY)).toMatchObject({
      features: ["alpha"],
    });

    class AuthorizedMethod extends Model {
      @featureAuth("beta")
      public read() {
        return "ok";
      }
    }
    expect(
      Metadata.get(AuthorizedMethod, Metadata.key(FEATURE_FLAG_AUTH_KEY, "read"))
    ).toMatchObject({ features: ["beta"] });
  });
});

describe("@featureFlag stacked decorator regression", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  @featureFlag("x")
  @featureFlag("y")
  class StackedXY extends Model {}

  @featureFlag("y")
  @featureFlag("x")
  class StackedYX extends Model {}

  it("keeps both keys instead of collapsing to the last one", () => {
    const xy = Metadata.get(StackedXY, FEATURE_FLAG_MODEL_KEY) as any;
    const yx = Metadata.get(StackedYX, FEATURE_FLAG_MODEL_KEY) as any;

    expect(xy.features.slice().sort()).toEqual(["x", "y"]);
    expect(yx.features.slice().sort()).toEqual(["x", "y"]);
    expect(xy.features).not.toEqual(["y", "y"]);
    expect(yx.features).not.toEqual(["y", "y"]);
  });

  it("evaluates the same AND result in either decorator order", async () => {
    const xy = Metadata.get(StackedXY, FEATURE_FLAG_MODEL_KEY) as any;
    const yx = Metadata.get(StackedYX, FEATURE_FLAG_MODEL_KEY) as any;

    await activate({ x: true, y: true });
    const client = FeatureFlagRuntime.client();
    expect(ruleMatches(client, xy, {})).toBe(true);
    expect(ruleMatches(client, yx, {})).toBe(true);

    await activate({ x: true, y: false });
    const partial = FeatureFlagRuntime.client();
    expect(ruleMatches(partial, xy, {})).toBe(false);
    expect(ruleMatches(partial, yx, {})).toBe(false);

    await activate({ x: false, y: true });
    const reversed = FeatureFlagRuntime.client();
    expect(ruleMatches(reversed, xy, {})).toBe(false);
    expect(ruleMatches(reversed, yx, {})).toBe(false);
  });

  it("ANDs the UI predicates and the boot filter sees both keys", async () => {
    const gates = Metadata.get(StackedXY, UI_GATES) as any[];
    // one show gate per applied decorator; all must pass (AND)
    expect(gates).toHaveLength(2);
    const allShow = () => gates.every((gate) => gate.predicate({}));

    await activate({ x: true, y: true });
    expect(allShow()).toBe(true);
    expect(featureFlagBootFilter()(StackedXY as any, "stacked")).toBe(true);

    await activate({ x: true, y: false });
    expect(allShow()).toBe(false);
    expect(featureFlagBootFilter()(StackedXY as any, "stacked")).toBe(false);

    // a class with both gates on but the other order boots the same way
    await activate({ x: true, y: false });
    expect(featureFlagBootFilter()(StackedYX as any, "stacked")).toBe(false);
  });

  it("keeps the composed block handler blocking when either key is off", async () => {
    const block = Metadata.get(StackedXY, blockMetadataKey) as {
      handler: (...args: any[]) => boolean;
    };
    await activate({ x: true, y: false });
    expect(block.handler([], "crud", OperationKeys.DELETE)).toBe(true);
    await activate({ x: true, y: true });
    expect(block.handler([], "crud", OperationKeys.DELETE)).toBe(false);
  });

  it("keeps auth metadata and route-hook gates when stacked with featureFlag", () => {
    @auth("StackedAuth")
    @featureFlag("x")
    @featureFlag("y")
    class StackedAuth {}

    expect(Metadata.get(StackedAuth, PersistenceKeys.AUTH)).toBe("StackedAuth");
    const serviceRule = Metadata.get(
      StackedAuth,
      FEATURE_FLAG_SERVICE_KEY
    ) as any;
    expect(serviceRule.features.slice().sort()).toEqual(["x", "y"]);
    expect(serviceRule.match).toBe("all");
    expect(routeGatesFor(StackedAuth)).toHaveLength(2);

    class StackedRouteHook {
      @featureFlag("x")
      @featureFlag("y")
      @serverRoute("GET", "/stacked-route-hook")
      list() {
        return "ok";
      }
    }

    const gates = routeGatesFor(StackedRouteHook, "list");
    expect(gates).toHaveLength(2);
    expect(gates.map((gate) => gate.keys.slice().sort())).toEqual(
      expect.arrayContaining([["x"], ["y"]])
    );
    for (const gate of gates) {
      expect(gate.source).toBe("repository");
      expect(gate.phase).toBe("request");
    }
  });
});

describe("ui.visibility-gates kind semantics (contract 6.5)", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  const classGates = (target: object) =>
    Metadata.get(target, UI_GATES) as any[];

  it('maps featureHide and hideOnFeature to kind "show" (render gate)', () => {
    @featureHide("alpha")
    class ByHide extends Model {}

    @hideOnFeature("alpha")
    class ByAlias extends Model {}

    expect(classGates(ByHide)).toHaveLength(1);
    expect(classGates(ByHide)[0]).toMatchObject({ kind: "show" });
    expect(classGates(ByAlias)).toHaveLength(1);
    expect(classGates(ByAlias)[0]).toMatchObject({ kind: "show" });
  });

  it('maps featureRender, renderIfFeature and default @featureFlag to kind "show" (render gate)', () => {
    @featureRender("alpha")
    class ByRender extends Model {}

    @renderIfFeature("alpha")
    class ByRenderAlias extends Model {}

    @featureFlag("alpha")
    class ByFlag extends Model {}

    expect(classGates(ByRender)[0]).toMatchObject({ kind: "show" });
    expect(classGates(ByRenderAlias)[0]).toMatchObject({ kind: "show" });
    expect(classGates(ByFlag)[0]).toMatchObject({ kind: "show" });
  });

  it('maps deprecated @featureFlag({ ui: "hide" }) on a model to kind "show" (render-only)', () => {
    @featureFlag({ ui: "hide" }, "alpha")
    class HideModeModel extends Model {}

    expect(classGates(HideModeModel)[0]).toMatchObject({ kind: "show" });
  });

  it("keeps the fixed { id, kind, predicate } gate shape", () => {
    @featureHide("alpha")
    class ShapeHide extends Model {}

    const gate = classGates(ShapeHide)[0];
    expect(Object.keys(gate).sort()).toEqual(["id", "kind", "predicate"]);
    expect(typeof gate.id).toBe("string");
    expect(gate.kind).toBe("show");
    expect(typeof gate.predicate).toBe("function");
  });

  it("keeps predicate semantics as true = visible for both render emitters", async () => {
    @featureRender("renderKey")
    class ShowModel extends Model {}

    @featureHide("hideKey")
    class HideModel extends Model {}

    const showGate = classGates(ShowModel)[0];
    const hideGate = classGates(HideModel)[0];

    await activate({ renderKey: true, hideKey: true });
    expect(showGate.predicate({})).toBe(true); // render + enabled => visible
    expect(hideGate.predicate({})).toBe(true); // render + enabled => visible

    await activate({ renderKey: false, hideKey: false });
    expect(showGate.predicate({})).toBe(false); // render + disabled => hidden
    expect(hideGate.predicate({})).toBe(false); // render + disabled => hidden
  });

  it("appends stacked show gates and ANDs them", async () => {
    @featureHide("beta")
    @featureFlag("alpha")
    class StackedShowHide extends Model {}

    const gates = classGates(StackedShowHide);
    expect(gates).toHaveLength(2);
    expect(gates.map((gate) => gate.kind)).toEqual(["show", "show"]);
    const visible = () => gates.every((gate) => gate.predicate({}));

    await activate({ alpha: true, beta: true });
    expect(visible()).toBe(true); // both render gates pass

    await activate({ alpha: true, beta: false });
    expect(visible()).toBe(false); // beta gate fails

    await activate({ alpha: false, beta: true });
    expect(visible()).toBe(false); // alpha gate fails

    await activate({ alpha: false, beta: false });
    expect(visible()).toBe(false); // both gates fail
  });
});

describe("@featureFlag independent stacking with auth and namespace decorators", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("keeps @auth metadata and feature artifacts identical in both @auth/@featureFlag orders", () => {
    @auth("StackedAuthModel")
    @featureFlag("alpha")
    class AuthAboveFlag {}

    @featureFlag("alpha")
    @auth("StackedAuthModel")
    class FlagAboveAuth {}

    @auth("StackedAuthModel")
    class AuthOnly {}

    for (const target of [AuthAboveFlag, FlagAboveAuth]) {
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBe("StackedAuthModel");
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toEqual(
        Metadata.get(AuthOnly, PersistenceKeys.AUTH)
      );
      expect(Metadata.get(target, FEATURE_FLAG_AUTH_KEY)).toBeUndefined();
      expect(Metadata.get(target, AUTH_NAMESPACE_KEY)).toBeUndefined();
      expect(Metadata.get(target, PersistenceKeys.AUTH_ROLE)).toBeUndefined();
      expect(routeGatesFor(target)).toEqual([
        expect.objectContaining({
          keys: ["alpha"],
          match: "any",
          phase: "request",
          source: "controller",
        }),
      ]);
      expect(routeGatesFor(target)).toHaveLength(1);
    }

    expect(featureMetadataSummary(AuthAboveFlag)).toEqual(
      featureMetadataSummary(FlagAboveAuth)
    );
    expect(Metadata.get(AuthAboveFlag, FEATURE_FLAG_SERVICE_KEY)).toMatchObject({
      features: ["alpha"],
      match: "any",
    });
  });

  it("keeps class @auth metadata and member feature gates identical in both orders", () => {
    @auth("MemberStackAuth")
    @featureFlag("classFlag")
    class AuthAboveFlagWithMember {
      @featureFlag("memberFlag")
      read() {
        return "ok";
      }
    }

    @featureFlag("classFlag")
    @auth("MemberStackAuth")
    class FlagAboveAuthWithMember {
      @featureFlag("memberFlag")
      read() {
        return "ok";
      }
    }

    for (const target of [AuthAboveFlagWithMember, FlagAboveAuthWithMember]) {
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBe("MemberStackAuth");
      expect(Metadata.get(target, FEATURE_FLAG_AUTH_KEY)).toBeUndefined();
      expect(routeGatesFor(target)).toEqual([
        expect.objectContaining({
          keys: ["classFlag"],
          phase: "request",
          source: "controller",
        }),
      ]);
      expect(routeGatesFor(target, "read")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            keys: ["memberFlag"],
            phase: "request",
            source: "method",
          }),
        ])
      );
    }

    expect(featureMetadataSummary(AuthAboveFlagWithMember, "read")).toEqual(
      featureMetadataSummary(FlagAboveAuthWithMember, "read")
    );
  });

  it("keeps namespace metadata and feature artifacts identical in both @namespace/@featureFlag orders", () => {
    @namespace(["tenant:alpha", "tenant:shared"])
    @featureFlag("alpha")
    class NamespaceAboveFlag {}

    @featureFlag("alpha")
    @namespace(["tenant:alpha", "tenant:shared"])
    class FlagAboveNamespace {}

    @namespace(["tenant:alpha", "tenant:shared"])
    class NamespaceOnly {}

    @featureFlag("alpha")
    class NamespaceFeatureFlagOnly {}

    for (const target of [NamespaceAboveFlag, FlagAboveNamespace]) {
      const namespaces = Metadata.get(target, AUTH_NAMESPACE_KEY);
      expect(namespaces).toEqual(["tenant:alpha", "tenant:shared"]);
      expect(namespaces).toEqual(Metadata.get(NamespaceOnly, AUTH_NAMESPACE_KEY));
      expect(Array.isArray(namespaces)).toBe(true);
      expect((namespaces as any).features).toBeUndefined();
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBeUndefined();
      expect(Metadata.get(target, PersistenceKeys.AUTH_ROLE)).toBeUndefined();
      expect(Metadata.get(target, FEATURE_FLAG_AUTH_KEY)).toBeUndefined();
      expect(routeGatesFor(target)).toEqual([
        expect.objectContaining({
          keys: ["alpha"],
          phase: "request",
          source: "controller",
        }),
      ]);
      expect(routeGatesFor(target)).toHaveLength(1);
    }

    expect(featureMetadataSummary(NamespaceAboveFlag)).toEqual(
      featureMetadataSummary(FlagAboveNamespace)
    );
    expect(
      Metadata.get(NamespaceAboveFlag, FEATURE_FLAG_SERVICE_KEY)
    ).toMatchObject({
      features: ["alpha"],
      match: "any",
    });
    expect(Metadata.get(NamespaceOnly, FEATURE_FLAG_SERVICE_KEY)).toBeUndefined();
    expect(routeGatesFor(NamespaceOnly)).toEqual([]);
    expect(
      Metadata.get(NamespaceFeatureFlagOnly, AUTH_NAMESPACE_KEY)
    ).toBeUndefined();
    expect(
      Metadata.get(NamespaceFeatureFlagOnly, PersistenceKeys.AUTH)
    ).toBeUndefined();
  });
});

describe("@featureAuth deprecation compatibility (legacy marker only)", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  const AUTH_MODEL = "LegacyAuthModel";
  const NAMESPACES = ["tenant:alpha"];

  it("leaves @auth and @namespace metadata identical with or without @featureAuth in both orders", () => {
    @auth(AUTH_MODEL)
    @namespace(NAMESPACES)
    class AuthNamespaceBaseline {}

    @auth(AUTH_MODEL)
    @namespace(NAMESPACES)
    @featureAuth("legacyAuthFlag")
    class FeatureAuthAppliedFirst {}

    @featureAuth("legacyAuthFlag")
    @auth(AUTH_MODEL)
    @namespace(NAMESPACES)
    class FeatureAuthAppliedLast {}

    for (const target of [
      AuthNamespaceBaseline,
      FeatureAuthAppliedFirst,
      FeatureAuthAppliedLast,
    ]) {
      expect(Metadata.get(target, PersistenceKeys.AUTH)).toBe(AUTH_MODEL);
      expect(Metadata.get(target, AUTH_NAMESPACE_KEY)).toEqual(NAMESPACES);
      expect(routeGatesFor(target)).toEqual([]);
      expect(uiGateSummary(target)).toEqual([]);
      expect(Metadata.get(target, FEATURE_FLAG_MODEL_KEY)).toBeUndefined();
      expect(Metadata.get(target, FEATURE_FLAG_SERVICE_KEY)).toBeUndefined();
      expect(Metadata.get(target, FEATURE_FLAG_BLOCK_KEY)).toBeUndefined();
    }
    expect(
      Metadata.get(AuthNamespaceBaseline, FEATURE_FLAG_AUTH_KEY)
    ).toBeUndefined();

    for (const target of [FeatureAuthAppliedFirst, FeatureAuthAppliedLast]) {
      expect(legacyAuthRule(target)).toEqual({
        features: ["legacyAuthFlag"],
        match: "any",
      });
      expect(routeGatesFor(target)).toEqual([]);
    }

    expect(featureMetadataSummary(FeatureAuthAppliedFirst)).toEqual(
      featureMetadataSummary(AuthNamespaceBaseline)
    );
    expect(featureMetadataSummary(FeatureAuthAppliedLast)).toEqual(
      featureMetadataSummary(AuthNamespaceBaseline)
    );
  });

  it("writes legacy FEATURE_FLAG_AUTH_KEY metadata for classes and members without adding route gates", () => {
    @auth("LegacyClassAuth")
    @namespace(["tenant:legacy"])
    @featureAuth("legacyClassFlag")
    class LegacyClassTarget {}

    @auth("LegacyMemberAuth")
    @namespace(["tenant:legacy"])
    class LegacyMemberTarget {
      @featureAuth("legacyMemberFlag")
      read() {
        return "ok";
      }
    }

    class LegacyFeatureAuthRoute {
      @featureAuth("legacyRouteFlag")
      @serverRoute("GET", "/legacy-feature-auth")
      list() {
        return "ok";
      }
    }

    expect(Metadata.get(LegacyClassTarget, PersistenceKeys.AUTH)).toBe(
      "LegacyClassAuth"
    );
    expect(Metadata.get(LegacyClassTarget, AUTH_NAMESPACE_KEY)).toEqual([
      "tenant:legacy",
    ]);
    expect(legacyAuthRule(LegacyClassTarget)).toEqual({
      features: ["legacyClassFlag"],
      match: "any",
    });
    expect(routeGatesFor(LegacyClassTarget)).toEqual([]);
    expect(uiGateSummary(LegacyClassTarget)).toEqual([]);
    expect(Metadata.get(LegacyClassTarget, FEATURE_FLAG_SERVICE_KEY)).toBeUndefined();

    expect(Metadata.get(LegacyMemberTarget, PersistenceKeys.AUTH)).toBe(
      "LegacyMemberAuth"
    );
    expect(Metadata.get(LegacyMemberTarget, AUTH_NAMESPACE_KEY)).toEqual([
      "tenant:legacy",
    ]);
    expect(
      (Metadata.get(LegacyMemberTarget, FEATURE_FLAG_AUTH_KEY) as any).features
    ).toBeUndefined();
    expect(legacyAuthRule(LegacyMemberTarget, "read")).toEqual({
      features: ["legacyMemberFlag"],
      match: "any",
    });
    expect(routeGatesFor(LegacyMemberTarget)).toEqual([]);
    expect(routeGatesFor(LegacyMemberTarget, "read")).toEqual([]);
    expect(uiGateSummary(LegacyMemberTarget, "read")).toEqual([]);

    expect(legacyAuthRule(LegacyFeatureAuthRoute, "list")).toEqual({
      features: ["legacyRouteFlag"],
      match: "any",
    });
    expect(routeGatesFor(LegacyFeatureAuthRoute)).toEqual([]);
    expect(routeGatesFor(LegacyFeatureAuthRoute, "list")).toEqual([]);
    expect(uiGateSummary(LegacyFeatureAuthRoute, "list")).toEqual([]);
  });

  it("registers the @featureAuth rule key with the runtime", () => {
    FeatureFlagRuntime.reset();

    @featureAuth("legacyRegisteredClassKey")
    class RegisteredLegacy {}

    class RegisteredLegacyMember {
      @featureAuth("legacyRegisteredMemberKey")
      read() {
        return "ok";
      }
    }

    const engine = FeatureFlagRuntime.withEnvironment();
    expect(engine.registeredKeys()).toEqual(
      expect.arrayContaining([
        "legacyRegisteredClassKey",
        "legacyRegisteredMemberKey",
      ])
    );
    expect(Metadata.get(RegisteredLegacy, FEATURE_FLAG_AUTH_KEY)).toBeDefined();
    expect(routeGatesFor(RegisteredLegacy)).toEqual([]);
    expect(routeGatesFor(RegisteredLegacyMember, "read")).toEqual([]);
  });

  it("keeps @auth metadata and @namespace enforcement when the legacy FEATURE_FLAG_AUTH_KEY metadata is removed", async () => {
    @auth("LegacyBehaviorAuth")
    @namespace(["tenant:alpha"])
    @featureAuth("legacyBehaviorFlag")
    class LegacyBehaviorTarget {}

    const authBefore = Metadata.get(LegacyBehaviorTarget, PersistenceKeys.AUTH);
    const namespaceBefore = Metadata.get(
      LegacyBehaviorTarget,
      AUTH_NAMESPACE_KEY
    );
    expect(authBefore).toBe("LegacyBehaviorAuth");
    expect(namespaceBefore).toEqual(["tenant:alpha"]);
    expect(legacyAuthRule(LegacyBehaviorTarget)).toEqual({
      features: ["legacyBehaviorFlag"],
      match: "any",
    });

    Metadata.set(LegacyBehaviorTarget, FEATURE_FLAG_AUTH_KEY, undefined);
    expect(
      Metadata.get(LegacyBehaviorTarget, FEATURE_FLAG_AUTH_KEY)
    ).toBeUndefined();
    expect(Metadata.get(LegacyBehaviorTarget, PersistenceKeys.AUTH)).toBe(
      authBefore
    );
    expect(Metadata.get(LegacyBehaviorTarget, AUTH_NAMESPACE_KEY)).toEqual(
      namespaceBefore
    );

    const handler = new NamespaceAuthDouble();
    const principal = {
      user: "user@example.com",
      organization: "tenant:alpha",
      roles: ["reader"],
      namespaces: ["tenant:alpha"],
      token: "",
      isPublic: false,
    };

    await expect(
      (handler as any).validate(
        principal,
        undefined,
        undefined,
        false,
        LegacyBehaviorTarget,
        new Context()
      )
    ).resolves.toBeUndefined();

    await expect(
      (handler as any).validate(
        { ...principal, namespaces: ["tenant:beta"] },
        undefined,
        undefined,
        false,
        LegacyBehaviorTarget,
        new Context()
      )
    ).rejects.toThrow(/Missing required namespaces: tenant:alpha/);
  });
});

describe("@featureAuth guardrail regression", () => {
  afterEach(() => FeatureFlagRuntime.reset());

  it("keeps @featureFlag as the sole feature rule carrier", () => {
    @featureAuth("legacyOnlyFlag")
    class GuardrailFeatureAuthOnly {}

    @featureFlag("flagOnly")
    class GuardrailFeatureFlagOnly {}

    expect(FEATURE_FLAG_AUTH_KEY).toBe("feature-flags:auth");
    expect(legacyAuthRule(GuardrailFeatureAuthOnly)).toEqual({
      features: ["legacyOnlyFlag"],
      match: "any",
    });
    for (const key of [
      FEATURE_FLAG_MODEL_KEY,
      FEATURE_FLAG_SERVICE_KEY,
      FEATURE_FLAG_BLOCK_KEY,
      FEATURE_FLAG_RENDER_KEY,
      FEATURE_FLAG_HIDE_KEY,
    ]) {
      expect(Metadata.get(GuardrailFeatureAuthOnly, key)).toBeUndefined();
    }
    expect(uiGateSummary(GuardrailFeatureAuthOnly)).toEqual([]);
    expect(routeGatesFor(GuardrailFeatureAuthOnly)).toEqual([]);
    expect(
      Metadata.get(GuardrailFeatureAuthOnly, PersistenceKeys.AUTH)
    ).toBeUndefined();
    expect(
      Metadata.get(GuardrailFeatureAuthOnly, AUTH_NAMESPACE_KEY)
    ).toBeUndefined();

    expect(
      Metadata.get(GuardrailFeatureFlagOnly, FEATURE_FLAG_SERVICE_KEY)
    ).toMatchObject({
      features: ["flagOnly"],
      match: "any",
    });
    expect(
      Metadata.get(GuardrailFeatureFlagOnly, FEATURE_FLAG_AUTH_KEY)
    ).toBeUndefined();
    expect(routeGatesFor(GuardrailFeatureFlagOnly)).toEqual([
      expect.objectContaining({
        keys: ["flagOnly"],
        phase: "request",
        source: "controller",
      }),
    ]);
  });

  it("adds no FEATURE_FLAG_AUTH_KEY consumer or enforcement outside constants and decorators", () => {
    const srcRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../src"
    );
    const consumers = walkTs(srcRoot)
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return (
          source.includes("FEATURE_FLAG_AUTH_KEY") ||
          source.includes("feature-flags:auth")
        );
      })
      .map((file) => path.relative(srcRoot, file).split(path.sep).join("/"))
      .sort();
    expect(consumers).toEqual([
      "feature-flags/constants.ts",
      "feature-flags/decorators.ts",
    ]);
  });
});
