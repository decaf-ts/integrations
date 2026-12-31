import { Decoration, Metadata } from "@decaf-ts/decoration";
import { getUIAttributeKey, UIKeys } from "@decaf-ts/ui-decorators";
import {
  SentryAngularRouteKeys,
  SentryAngularSlotKeys,
} from "./constants";
import { isDecafSentryAngularEnabled } from "./options";
import {
  isSentryRouteOptedOut,
  registerSentryAngularOptOutRouteClass,
  registerSentryAngularRouteClass,
  sentryClassMetadataKey,
  sentryPropertyMetadataKey,
} from "./route-metadata";

let installed = false;

function ownerOf(target: any): any {
  return typeof target === "function" ? target : target?.constructor ?? target;
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "function") {
    const name = (value as { name?: string }).name;
    return name || undefined;
  }
  return undefined;
}

function compact(record: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function sentryUiroutesExtension(props?: Record<string, unknown>) {
  return (target: any) => {
    if (!isDecafSentryAngularEnabled()) return undefined;
    const owner = ownerOf(target);
    if (typeof owner !== "function") return undefined;
    const base = Metadata.get(
      owner,
      Metadata.key(UIKeys.REFLECT, SentryAngularRouteKeys.ROUTES)
    ) as Record<string, unknown> | undefined;
    if (
      isSentryRouteOptedOut(base?.props) ||
      isSentryRouteOptedOut(base) ||
      isSentryRouteOptedOut(props)
    ) {
      registerSentryAngularOptOutRouteClass(owner);
      return undefined;
    }
    registerSentryAngularRouteClass(owner);
    const name = scalarString(base?.name) ?? scalarString(target?.name);
    Metadata.set(
      owner,
      sentryClassMetadataKey(),
      compact({
        key: SentryAngularRouteKeys.ROUTES,
        name,
        instrumented: true,
      })
    );
    return undefined;
  };
}

function sentryUipageExtension(config?: Record<string, unknown>) {
  return (target: any, propertyKey?: string | symbol) => {
    if (!isDecafSentryAngularEnabled()) return undefined;
    if (typeof propertyKey === "undefined") return undefined;
    const owner = ownerOf(target);
    if (typeof owner !== "function") return undefined;
    const prop = String(propertyKey);
    const base = Metadata.get(
      owner,
      getUIAttributeKey(prop, SentryAngularRouteKeys.PAGE)
    ) as Record<string, unknown> | undefined;
    const effective = base ?? config ?? {};
    if (
      isSentryRouteOptedOut(base) ||
      isSentryRouteOptedOut(config)
    ) {
      registerSentryAngularOptOutRouteClass(owner);
      return undefined;
    }
    registerSentryAngularRouteClass(owner);
    const pageProps =
      effective && typeof effective["page"] === "object"
        ? (effective["page"] as Record<string, unknown>)
        : undefined;
    const path = scalarString(effective["path"]);
    const model = scalarString(
      effective["model"] ?? pageProps?.["model"]
    );
    const operation = scalarString(effective["operation"]);
    Metadata.set(
      owner,
      sentryPropertyMetadataKey(prop, SentryAngularRouteKeys.PAGE),
      compact({
        key: SentryAngularRouteKeys.PAGE,
        prop,
        path: path === undefined ? prop : path,
        model,
        operation,
        instrumented: true,
      })
    );
    return undefined;
  };
}

function sentryUiguardExtension(
  config?: Record<string, unknown>,
  inheritKeys?: unknown,
  handler?: Record<string, unknown>
) {
  return (target: any, propertyKey?: string | symbol) => {
    if (!isDecafSentryAngularEnabled()) return undefined;
    if (typeof propertyKey === "undefined") return undefined;
    const owner = ownerOf(target);
    if (typeof owner !== "function") return undefined;
    const prop = String(propertyKey);
    const base = Metadata.get(
      owner,
      getUIAttributeKey(prop, SentryAngularRouteKeys.GUARD)
    ) as Record<string, unknown> | undefined;
    if (
      isSentryRouteOptedOut(base) ||
      isSentryRouteOptedOut(base?.props) ||
      isSentryRouteOptedOut(config)
    ) {
      registerSentryAngularOptOutRouteClass(owner);
      return undefined;
    }
    registerSentryAngularRouteClass(owner);
    const guardProps =
      base && typeof base["props"] === "object"
        ? (base["props"] as Record<string, unknown>)
        : config && typeof config === "object"
          ? config
          : undefined;
    const slots: string[] = [];
    for (const [slot, key] of Object.entries(SentryAngularSlotKeys)) {
      const slotMeta = Metadata.get(owner, getUIAttributeKey(prop, key));
      const handlerKey = handler && typeof handler === "object" ? handler[slot] : undefined;
      if (slotMeta !== undefined || handlerKey !== undefined) slots.push(slot);
    }
    Metadata.set(
      owner,
      sentryPropertyMetadataKey(prop, SentryAngularRouteKeys.GUARD),
      compact({
        key: SentryAngularRouteKeys.GUARD,
        prop,
        guardKeys: guardProps ? Object.keys(guardProps) : [],
        inheritKeys:
          base && "inheritKeys" in base
            ? base["inheritKeys"]
            : inheritKeys === undefined
              ? true
              : inheritKeys,
        slots,
        instrumented: true,
      })
    );
    return undefined;
  };
}

/**
 * @description Installs the Angular route-decorator Sentry extensions.
 * @summary Idempotently extends `@uiroutes`, `@uipage`, and `@uiguard` through
 * `Decoration.for(...).extend(...)` so route metadata is registered and enriched
 * when decorators are applied. Returns `true` only on the first installation
 * in the process and `false` on later calls.
 * @returns {boolean} `true` when the extensions were installed by this call.
 * @function installSentryAngularExtensions
 */
export function installSentryAngularExtensions(): boolean {
  if (installed) return false;
  installed = true;
  Decoration.for(SentryAngularRouteKeys.ROUTES)
    .extend({ decorator: sentryUiroutesExtension } as any)
    .apply();
  Decoration.for(SentryAngularRouteKeys.PAGE)
    .extend({ decorator: sentryUipageExtension } as any)
    .apply();
  Decoration.for(SentryAngularRouteKeys.GUARD)
    .extend({ decorator: sentryUiguardExtension } as any)
    .apply();
  return true;
}

/**
 * @description Reports whether the Angular extension hook has been installed.
 * @summary Reflects the module-level installation flag set by
 * {@link installSentryAngularExtensions}.
 * @returns {boolean} `true` after installation.
 * @function isSentryAngularExtensionsInstalled
 */
export function isSentryAngularExtensionsInstalled(): boolean {
  return installed;
}
