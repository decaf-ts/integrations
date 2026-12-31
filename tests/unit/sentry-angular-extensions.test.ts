import "@angular/compiler";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  it,
} from "@jest/globals";
import { Decoration, Metadata } from "@decaf-ts/decoration";
import { getUIAttributeKey } from "@decaf-ts/ui-decorators";
import { isSentryExtensionsInstalled, resetSentryState } from "../../src/sentry";
import {
  installSentryAngularExtensions,
  isSentryAngularExtensionsInstalled,
  resetDecafSentryAngularState,
  setDecafSentryAngularEnabled,
} from "../../src/sentry/angular";
import {
  getSentryAngularRouteClasses,
  sentryClassMetadataKey,
  sentryPropertyMetadataKey,
} from "../../src/sentry/angular/route-metadata";
import {
  decorationExtrasCount,
  uicanactivateDecorator,
  uiguardDecorator,
  uipageDecorator,
  uiroutesDecorator,
} from "../helpers/sentry-angular";

const ROUTE_KEYS = ["uiroutes", "uipage", "uiguard"] as const;

function routeMetadataKey(key: string): string {
  return Metadata.key("ui", key);
}

function baseRoutePropsMetadata(cls: any): unknown {
  return Metadata.get(cls, routeMetadataKey("uiroutes"));
}

function basePageMetadata(cls: any, prop: string): unknown {
  return Metadata.get(cls, getUIAttributeKey(prop, "uipage"));
}

function baseGuardMetadata(cls: any, prop: string): unknown {
  return Metadata.get(cls, getUIAttributeKey(prop, "uiguard"));
}

function baseSlotMetadata(cls: any, prop: string, slotKey: string): unknown {
  return Metadata.get(cls, getUIAttributeKey(prop, slotKey));
}

describe("Sentry Angular import side effects and Decoration extensions", () => {
  beforeEach(() => {
    resetDecafSentryAngularState();
    resetSentryState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDecafSentryAngularState();
    resetSentryState();
  });

  it("installs core and Angular extensions once and idempotently on import", () => {
    expect(isSentryExtensionsInstalled()).toBe(true);
    expect(isSentryAngularExtensionsInstalled()).toBe(true);

    expect(installSentryAngularExtensions()).toBe(false);
    expect(installSentryAngularExtensions()).toBe(false);
    expect(installSentryAngularExtensions()).toBe(false);

    for (const key of ROUTE_KEYS) {
      expect(decorationExtrasCount(key)).toBe(1);
    }
  });

  it("enriches uiroutes, uipage and uiguard with additive metadata and registry while preserving base metadata", () => {
    const guard = jest.fn();
    const props = { defaultRoute: "orders" };
    const pageConfig = {
      path: "orders",
      model: "Order",
      operation: "list",
      page: { model: "Order" },
    };
    const guardConfig = { roles: ["admin"], namespaces: ["company"] };

    @uiroutesDecorator(props)
    class OrdersRoute {
      @uipageDecorator(pageConfig)
      page!: unknown;

      @uiguardDecorator(guardConfig, false, { canActivate: guard })
      guard!: unknown;
    }

    expect(baseRoutePropsMetadata(OrdersRoute)).toEqual({
      name: "OrdersRoute",
      props,
    });
    expect(basePageMetadata(OrdersRoute, "page")).toEqual(pageConfig);
    expect(baseGuardMetadata(OrdersRoute, "guard")).toEqual({
      props: guardConfig,
      inheritKeys: false,
    });
    expect(baseSlotMetadata(OrdersRoute, "guard", "uicanactivate")).toBe(guard);
    expect(guard).not.toHaveBeenCalled();

    expect(Metadata.get(OrdersRoute, sentryClassMetadataKey())).toEqual({
      key: "uiroutes",
      name: "OrdersRoute",
      instrumented: true,
    });
    expect(
      Metadata.get(
        OrdersRoute,
        sentryPropertyMetadataKey("page", "uipage")
      )
    ).toEqual({
      key: "uipage",
      prop: "page",
      path: "orders",
      model: "Order",
      operation: "list",
      instrumented: true,
    });
    expect(
      Metadata.get(
        OrdersRoute,
        sentryPropertyMetadataKey("guard", "uiguard")
      )
    ).toEqual({
      key: "uiguard",
      prop: "guard",
      guardKeys: ["roles", "namespaces"],
      inheritKeys: false,
      slots: ["canActivate"],
      instrumented: true,
    });
    expect(getSentryAngularRouteClasses()).toEqual([OrdersRoute]);
  });

  it("enriches standalone slot decorators through uiguard while keeping the guard reference untouched", () => {
    const guardFn = jest.fn();

    @uiroutesDecorator({ label: "secured" })
    class SecuredRoute {
      @uicanactivateDecorator(guardFn)
      secured!: unknown;
    }

    expect(baseSlotMetadata(SecuredRoute, "secured", "uicanactivate")).toBe(
      guardFn
    );
    expect(
      Metadata.get(
        SecuredRoute,
        sentryPropertyMetadataKey("secured", "uiguard")
      )
    ).toEqual({
      key: "uiguard",
      prop: "secured",
      guardKeys: [],
      inheritKeys: true,
      slots: ["canActivate"],
      instrumented: true,
    });
    expect(getSentryAngularRouteClasses()).toEqual([SecuredRoute]);
    const instance = new SecuredRoute();
    expect(instance).toBeInstanceOf(SecuredRoute);
    expect(guardFn).not.toHaveBeenCalled();
  });

  it("fills page path/model/operation defaults from page config and prop name", () => {
    @uiroutesDecorator()
    class DefaultsRoute {
      @uipageDecorator({ model: "Invoice" })
      invoice!: unknown;

      @uipageDecorator({ path: "custom", page: { model: "Nested" } })
      nested!: unknown;
    }

    expect(
      Metadata.get(
        DefaultsRoute,
        sentryPropertyMetadataKey("invoice", "uipage")
      )
    ).toEqual({
      key: "uipage",
      prop: "invoice",
      path: "invoice",
      model: "Invoice",
      instrumented: true,
    });
    expect(
      Metadata.get(DefaultsRoute, sentryPropertyMetadataKey("nested", "uipage"))
    ).toEqual({
      key: "uipage",
      prop: "nested",
      path: "custom",
      model: "Nested",
      instrumented: true,
    });
  });

  const optOutVariants: Array<{
    name: string;
    value: Record<string, unknown>;
  }> = [
    { name: "sentry:false", value: { sentry: false } },
    { name: "instrument:false", value: { instrument: false } },
    { name: "data.sentry:false", value: { data: { sentry: false } } },
    { name: "data.instrument:false", value: { data: { instrument: false } } },
  ];

  for (const variant of optOutVariants) {
    it(`opts out uiroutes/uipage/uiguard for ${variant.name} with no additive metadata or registry entries`, () => {
      const guard = jest.fn();
      const routeProps = { ...variant.value, label: "opt-out-routes" };
      const pageConfig = { path: "opt-out-page", ...variant.value };
      const guardConfig = { roles: ["r"], ...variant.value };

      @uiroutesDecorator(routeProps)
      class OptOutRoutes {}

      @uiroutesDecorator({ label: "opt-out-page-holder" })
      class OptOutPageRoute {
        @uipageDecorator(pageConfig)
        page!: unknown;
      }

      @uiroutesDecorator({ label: "opt-out-guard-holder" })
      class OptOutGuardRoute {
        @uiguardDecorator(guardConfig, true, { canActivate: guard })
        guard!: unknown;
      }

      expect(baseRoutePropsMetadata(OptOutRoutes)).toEqual({
        name: "OptOutRoutes",
        props: routeProps,
      });
      expect(Metadata.get(OptOutRoutes, sentryClassMetadataKey())).toBeUndefined();
      expect(getSentryAngularRouteClasses()).not.toContain(OptOutRoutes);

      expect(basePageMetadata(OptOutPageRoute, "page")).toEqual(pageConfig);
      expect(
        Metadata.get(
          OptOutPageRoute,
          sentryPropertyMetadataKey("page", "uipage")
        )
      ).toBeUndefined();

      expect(baseGuardMetadata(OptOutGuardRoute, "guard")).toEqual({
        props: guardConfig,
        inheritKeys: true,
      });
      expect(baseSlotMetadata(OptOutGuardRoute, "guard", "uicanactivate")).toBe(
        guard
      );
      expect(
        Metadata.get(
          OptOutGuardRoute,
          sentryPropertyMetadataKey("guard", "uiguard")
        )
      ).toBeUndefined();
      expect(guard).not.toHaveBeenCalled();
    });
  }

  it("keeps extensions installed across repeated base decoration and redefinition and is idempotent", () => {
    const firstGuard = jest.fn();
    const secondGuard = jest.fn();

    const firstRoutes = uiroutesDecorator({ label: "first" });
    @firstRoutes
    class FirstRoute {
      @uipageDecorator({ path: "first" })
      page!: unknown;

      @uiguardDecorator({ roles: ["first"] }, true, {
        canActivate: firstGuard,
      })
      guard!: unknown;
    }
    firstRoutes(FirstRoute);

    expect(getSentryAngularRouteClasses().filter((cls) => cls === FirstRoute)).toHaveLength(1);
    expect(Metadata.get(FirstRoute, sentryClassMetadataKey())).toEqual({
      key: "uiroutes",
      name: "FirstRoute",
      instrumented: true,
    });

    const secondPageConfig = { path: "second", model: "Second", operation: "view" };
    const secondRoutes = uiroutesDecorator({ label: "second" });
    @secondRoutes
    class SecondRoute {
      @uipageDecorator(secondPageConfig)
      page!: unknown;

      @uiguardDecorator({ roles: ["second"] }, false, {
        canActivate: secondGuard,
      })
      guard!: unknown;
    }

    for (const key of ROUTE_KEYS) {
      expect(decorationExtrasCount(key)).toBe(1);
    }
    expect(installSentryAngularExtensions()).toBe(false);
    for (const key of ROUTE_KEYS) {
      expect(decorationExtrasCount(key)).toBe(1);
    }

    expect(baseRoutePropsMetadata(FirstRoute)).toEqual({
      name: "FirstRoute",
      props: { label: "first" },
    });
    expect(
      Metadata.get(
        SecondRoute,
        sentryPropertyMetadataKey("page", "uipage")
      )
    ).toEqual({
      key: "uipage",
      prop: "page",
      path: "second",
      model: "Second",
      operation: "view",
      instrumented: true,
    });
    expect(
      Metadata.get(
        SecondRoute,
        sentryPropertyMetadataKey("guard", "uiguard")
      )
    ).toEqual({
      key: "uiguard",
      prop: "guard",
      guardKeys: ["roles"],
      inheritKeys: false,
      slots: ["canActivate"],
      instrumented: true,
    });
    expect(getSentryAngularRouteClasses().filter((cls) => cls === SecondRoute)).toHaveLength(1);
  });

  it("does not add duplicate registry entries when the same route class is decorated repeatedly", () => {
    const routeDecorator = uiroutesDecorator({ label: "repeat" });

    @routeDecorator
    class RepeatRoute {}

    routeDecorator(RepeatRoute);
    routeDecorator(RepeatRoute);

    expect(getSentryAngularRouteClasses()).toEqual([RepeatRoute]);
    expect(Metadata.get(RepeatRoute, sentryClassMetadataKey())).toEqual({
      key: "uiroutes",
      name: "RepeatRoute",
      instrumented: true,
    });
    expect(decorationExtrasCount("uiroutes")).toBe(1);
    expect(Decoration.defaultFlavour).toBe("decaf");
  });

  it("does not enrich when Angular Sentry is globally disabled", () => {
    setDecafSentryAngularEnabled(false);

    @uiroutesDecorator({ label: "disabled" })
    class DisabledRoute {
      @uipageDecorator({ path: "disabled" })
      page!: unknown;
    }

    expect(Metadata.get(DisabledRoute, sentryClassMetadataKey())).toBeUndefined();
    expect(
      Metadata.get(DisabledRoute, sentryPropertyMetadataKey("page", "uipage"))
    ).toBeUndefined();
    expect(getSentryAngularRouteClasses()).toEqual([]);
    expect(baseRoutePropsMetadata(DisabledRoute)).toEqual({
      name: "DisabledRoute",
      props: { label: "disabled" },
    });
  });
});
