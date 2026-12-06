import { Metadata } from "@decaf-ts/decoration";
import { Model } from "@decaf-ts/decorator-validation";
import { OperationKeys } from "@decaf-ts/db-decorators";
import { routeGatesFor } from "@decaf-ts/for-http/server";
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

function activate(values: Record<string, unknown>) {
  const engine = new FeatureFlagEngine({
    provider: new InMemoryFeatureFlagProvider(values),
    keys: Object.keys(values),
  });
  return engine.initialize().then(() => FeatureFlagRuntime.useClient(engine));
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
