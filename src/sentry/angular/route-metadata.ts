import { DecorationKeys, Metadata } from "@decaf-ts/decoration";
import { getUIAttributeKey, UIKeys } from "@decaf-ts/ui-decorators";
import {
  SentryAngularNamespace,
  SentryAngularRouteKeys,
  SentryAngularSlotKeys,
} from "./constants";
import { resolveSentryOptions, sanitizerOptionsOf } from "../options";
import { sanitizeSentryString } from "../sanitizer";
import type { SentrySanitizerOptions } from "../types";
import type { SentryAngularRouteEnrichment } from "./types";

type AnyFunction = (...args: any[]) => unknown;

interface RouteField {
  prop: string;
  path?: string;
  model?: string;
  operation?: string;
  guardKeys: string[];
  guardSlots: string[];
  optOut: boolean;
}

interface RouteClassInfo {
  routeName?: string;
  classOptOut: boolean;
  fields: RouteField[];
}

interface NavigationContext {
  urlPath?: string;
  localPath?: string;
  dataRoute?: string;
  modelName?: string;
  operation?: string;
  optOut: boolean;
}

const routeClasses = new Set<AnyFunction>();
const optOutRouteClasses = new Set<AnyFunction>();

/**
 * @description Registers a route class for navigation metadata resolution.
 * @summary Non-function owners are ignored.
 * @param {unknown} owner - Decorated route class or constructor.
 * @returns {void}
 * @function registerSentryAngularRouteClass
 */
export function registerSentryAngularRouteClass(owner: unknown): void {
  if (typeof owner === "function") routeClasses.add(owner as AnyFunction);
}

/**
 * @description Registers a route class that opted out of Sentry enrichment.
 * @summary Opt-out classes are still inspected so their matched routes can
 * suppress enrichment when other classes also match. Non-function owners are ignored.
 * @param {unknown} owner - Opted-out route class or constructor.
 * @returns {void}
 * @function registerSentryAngularOptOutRouteClass
 */
export function registerSentryAngularOptOutRouteClass(owner: unknown): void {
  if (typeof owner === "function") optOutRouteClasses.add(owner as AnyFunction);
}

/**
 * @description Clears the registered route and opt-out class sets.
 * @summary Used by {@link resetDecafSentryAngularState} and tests.
 * @returns {void}
 * @function resetSentryAngularRouteRegistry
 */
export function resetSentryAngularRouteRegistry(): void {
  routeClasses.clear();
  optOutRouteClasses.clear();
}

/**
 * @description Returns the registered route classes.
 * @summary Returns a fresh array copy of the classes registered by the route
 * decorator extensions.
 * @returns {Array<Function>} Registered route class constructors.
 * @function getSentryAngularRouteClasses
 */
export function getSentryAngularRouteClasses(): AnyFunction[] {
  return [...routeClasses];
}

/**
 * @description Builds the Sentry class-level route metadata key.
 * @summary Composes `Metadata.key` from the UI reflect key, the Sentry
 * namespace, and the `uiroutes` key.
 * @returns {string} The metadata key for class-level Sentry route data.
 * @function sentryClassMetadataKey
 */
export function sentryClassMetadataKey(): string {
  return Metadata.key(
    UIKeys.REFLECT,
    SentryAngularNamespace,
    SentryAngularRouteKeys.ROUTES
  );
}

/**
 * @description Builds the Sentry property-level route metadata key.
 * @summary Composes `Metadata.key` from the UI reflect key, the Sentry
 * namespace, the properties key, the property name, and the route key.
 * @param {string} prop - Property name on the route class.
 * @param {string} key - Route decorator key (`uipage` or `uiguard`).
 * @returns {string} The metadata key for property-level Sentry route data.
 * @function sentryPropertyMetadataKey
 */
export function sentryPropertyMetadataKey(prop: string, key: string): string {
  return Metadata.key(
    UIKeys.REFLECT,
    SentryAngularNamespace,
    DecorationKeys.PROPERTIES,
    prop,
    key
  );
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "function") {
    const name = (value as { name?: string }).name;
    return name || undefined;
  }
  return undefined;
}

/**
 * @description Tests whether a route configuration opted out of Sentry.
 * @summary Returns `true` when the config, its `data`, or its `props` object
 * sets `sentry: false` or `instrument: false`.
 * @param {unknown} config - Route decorator configuration or route data.
 * @returns {boolean} `true` when enrichment is opted out.
 * @function isSentryRouteOptedOut
 */
export function isSentryRouteOptedOut(config: unknown): boolean {
  if (!config || typeof config !== "object") return false;
  const source = config as Record<string, unknown>;
  if (source["sentry"] === false || source["instrument"] === false) {
    return true;
  }
  const data = source["data"];
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (record["sentry"] === false || record["instrument"] === false) {
      return true;
    }
  }
  const props = source["props"];
  if (props && typeof props === "object") {
    const record = props as Record<string, unknown>;
    if (record["sentry"] === false || record["instrument"] === false) {
      return true;
    }
  }
  return false;
}

function normalizePath(value?: string): string | undefined {
  if (value === undefined) return undefined;
  return value
    .split("?")[0]
    .split("#")[0]
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * @description Tests whether a concrete route path segment should be masked.
 * @summary Empty segments and already-templated `:param` segments return
 * `false`. Concrete dynamic values, meaning segments that are not lowercase
 * kebab-case identifiers without digits (for example ids, UUIDs, or numeric
 * keys), return `true`, so route enrichment can replace them with `:param`.
 * @param {string} segment - Single path segment to inspect.
 * @returns {boolean} `true` when the segment is a concrete dynamic value.
 * @function isDynamicRouteSegment
 */
function isDynamicRouteSegment(segment: string): boolean {
  if (!segment) return false;
  if (segment.startsWith(":")) return false;
  if (!/^[a-z][a-z0-9-]*$/.test(segment)) return true;
  return /\d/.test(segment);
}

/**
 * @description Converts a route path into a `:param`-masked template.
 * @summary Normalizes the path (dropping query/hash and edge slashes), masks
 * every dynamic concrete segment via {@link isDynamicRouteSegment} with
 * `:param`, and preserves static and already-`:param` segments joined by `/`.
 * @param {string} value - Concrete or templated route path.
 * @returns {string} Normalized path with concrete dynamic segments masked.
 * @function templateRoutePath
 */
function templateRoutePath(value: string): string {
  const normalized = normalizePath(value) ?? value;
  return normalized
    .split("/")
    .map((segment) =>
      isDynamicRouteSegment(segment) ? ":param" : segment
    )
    .join("/");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesPath(
  fieldPath: string | undefined,
  context: NavigationContext
): number {
  if (fieldPath === undefined) return 0;
  const normalizedField = normalizePath(fieldPath) ?? "";
  const candidates = [
    normalizePath(context.urlPath),
    normalizePath(context.dataRoute),
    normalizePath(context.localPath),
  ].filter((candidate): candidate is string => candidate !== undefined);
  if (normalizedField === "") {
    return candidates.some((candidate) => candidate === "") ? 3 : 0;
  }
  const pattern = normalizedField
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? "[^/]+"
        : escapeRegExp(segment)
    )
    .join("/");
  let matcher: RegExp | undefined;
  try {
    matcher = new RegExp(`(^|/)${pattern}$`);
  } catch {
    matcher = undefined;
  }
  let best = 0;
  for (const candidate of candidates) {
    if (candidate === "") continue;
    if (candidate === normalizedField) {
      best = Math.max(best, 3);
      continue;
    }
    if (candidate.endsWith(`/${normalizedField}`)) {
      best = Math.max(best, 2);
      continue;
    }
    if (matcher && matcher.test(candidate)) {
      best = Math.max(best, 2);
    }
  }
  return best;
}

function readRouteClassInfo(cls: AnyFunction): RouteClassInfo {
  try {
    const routesMeta = Metadata.get(
      cls as never,
      Metadata.key(UIKeys.REFLECT, SentryAngularRouteKeys.ROUTES)
    ) as Record<string, unknown> | undefined;
    const classOptOut = isSentryRouteOptedOut(routesMeta);
    const properties = Metadata.get(
      cls as never,
      Metadata.key(UIKeys.REFLECT, DecorationKeys.PROPERTIES)
    ) as Record<string, unknown> | undefined;
    const names =
      properties && typeof properties === "object"
        ? Object.keys(properties)
        : [];
    const fields: RouteField[] = [];
    for (const prop of names) {
      const page = Metadata.get(
        cls as never,
        getUIAttributeKey(prop, SentryAngularRouteKeys.PAGE)
      ) as Record<string, unknown> | undefined;
      const guard = Metadata.get(
        cls as never,
        getUIAttributeKey(prop, SentryAngularRouteKeys.GUARD)
      ) as Record<string, unknown> | undefined;
      const slots: string[] = [];
      for (const [slot, key] of Object.entries(SentryAngularSlotKeys)) {
        const slotMeta = Metadata.get(
          cls as never,
          getUIAttributeKey(prop, key)
        );
        if (slotMeta !== undefined) slots.push(slot);
      }
      if (!page && !guard && !slots.length) continue;
      const optOut =
        isSentryRouteOptedOut(page) || isSentryRouteOptedOut(guard);
      const pageProps =
        page && typeof page["page"] === "object"
          ? (page["page"] as Record<string, unknown>)
          : undefined;
      const model = scalarString(page?.["model"] ?? pageProps?.["model"]);
      const operation = scalarString(page?.["operation"]);
      const declaredPath = scalarString(page?.["path"]);
      const path = declaredPath === undefined ? prop : declaredPath;
      const guardProps =
        guard && typeof guard["props"] === "object"
          ? (guard["props"] as Record<string, unknown>)
          : undefined;
      const guardKeys = guardProps ? Object.keys(guardProps) : [];
      fields.push({
        prop,
        path,
        model,
        operation,
        guardKeys,
        guardSlots: slots,
        optOut,
      });
    }
    const name =
      routesMeta && typeof routesMeta["name"] === "string"
        ? (routesMeta["name"] as string)
        : undefined;
    return { routeName: name, classOptOut, fields };
  } catch {
    return { routeName: undefined, classOptOut: false, fields: [] };
  }
}

/**
 * @description Builds sanitized Sentry route enrichment metadata.
 * @summary Prefers declared paths in order (`field.path`, `context.localPath`,
 * `context.dataRoute`) by choosing the first candidate with a non-empty
 * normalized path, then falls back to the concrete URL path (`urlPath`, then
 * `localPath`) masked through {@link templateRoutePath}. Route name, path,
 * model, operation, guard keys, and guard slots are strings sanitized with
 * {@link sanitizeSentryString} using the optional sanitizer options before
 * being placed on the enrichment metadata.
 * @param {RouteClassInfo} info - Resolved route class metadata.
 * @param {RouteField | undefined} field - Matched route field, if any.
 * @param {NavigationContext} context - Extracted navigation context.
 * @param {SentrySanitizerOptions} [sanitizer] - Sanitizer options for string egress redaction.
 * @returns {SentryAngularRouteEnrichment} Sanitized route enrichment metadata.
 * @function toEnrichment
 */
function toEnrichment(
  info: RouteClassInfo,
  field: RouteField | undefined,
  context: NavigationContext,
  sanitizer?: SentrySanitizerOptions
): SentryAngularRouteEnrichment {
  const safe = (value: string) => sanitizeSentryString(value, sanitizer);
  const metadata: SentryAngularRouteEnrichment = {};
  if (info.routeName) metadata.routeName = safe(info.routeName);
  let path: string | undefined;
  const declared = [field?.path, context.localPath, context.dataRoute];
  for (const candidate of declared) {
    if (candidate === undefined) continue;
    if ((normalizePath(candidate) ?? "") !== "") {
      path = candidate;
      break;
    }
  }
  if (path === undefined) path = context.urlPath ?? context.localPath;
  if (path !== undefined) metadata.path = safe(templateRoutePath(path));
  const model = field?.model ?? context.modelName;
  if (model !== undefined) metadata.model = safe(model);
  const operation = field?.operation ?? context.operation;
  if (operation !== undefined) metadata.operation = safe(operation);
  if (field?.guardKeys?.length) {
    metadata.guardKeys = field.guardKeys.map(safe);
  }
  if (field?.guardSlots?.length) {
    metadata.guardSlots = field.guardSlots.map(safe);
  }
  return metadata;
}

/**
 * @description Resolves Sentry route enrichment metadata for a navigation.
 * @summary Matches the navigation snapshot's data, local route config, and
 * `urlAfterRedirects` against registered route classes, scoring exact paths
 * highest, then suffix/pattern matches, then model/operation fallbacks. Returns
 * `{ optOut: true }` for explicit opt-out data/config or matched opted-out
 * routes, `undefined` when there is nothing to enrich, and otherwise route
 * metadata assembled via {@link toEnrichment}: declared route patterns are
 * preferred, a concrete URL path fallback is masked with `:param` segments via
 * {@link templateRoutePath}, and route name/model/operation/guard metadata
 * strings are sanitized through {@link sanitizeSentryString} with the resolved
 * sanitizer options. When `sanitizerOptions` is omitted, options are resolved
 * from {@link resolveSentryOptions}.
 * @param {object} snapshot - Deepest Angular router snapshot.
 * @param {object} routeConfig - Angular route configuration for the snapshot.
 * @param {string} [urlAfterRedirects] - Final navigation URL after redirects.
 * @param {SentrySanitizerOptions} [sanitizerOptions] - Optional sanitizer options; defaults to the resolved Sentry options.
 * @returns {SentryAngularRouteEnrichment | undefined} Route enrichment metadata, opt-out marker, or `undefined`.
 * @function resolveNavigationRouteMetadata
 */
export function resolveNavigationRouteMetadata(
  snapshot: any,
  routeConfig: any,
  urlAfterRedirects?: string,
  sanitizerOptions?: SentrySanitizerOptions
): SentryAngularRouteEnrichment | undefined {
  const sanitizer =
    sanitizerOptions ?? sanitizerOptionsOf(resolveSentryOptions());
  const data =
    snapshot && typeof snapshot.data === "object" ? snapshot.data : {};
  const routeData = data as Record<string, unknown>;
  const urlPath = normalizePath(urlAfterRedirects);
  const localPath = scalarString(routeConfig?.path);
  const dataRoute = scalarString(routeData["route"]);
  const modelName =
    scalarString(routeData["modelName"]) ?? scalarString(routeData["model"]);
  const operation = scalarString(routeData["operation"]);
  const optOut =
    routeData["sentry"] === false ||
    routeData["instrument"] === false ||
    routeConfig?.sentry === false ||
    routeConfig?.instrument === false;
  const context: NavigationContext = {
    urlPath,
    localPath,
    dataRoute,
    modelName,
    operation,
    optOut,
  };
  if (optOut) return { optOut: true };

  let best: { score: number; info: RouteClassInfo; field: RouteField } | undefined;
  let bestOptOut = false;
  const knownClasses = new Set<AnyFunction>([
    ...routeClasses,
    ...optOutRouteClasses,
  ]);
  for (const cls of knownClasses) {
    const info = readRouteClassInfo(cls);
    for (const field of info.fields) {
      let score = matchesPath(field.path, context);
      if (score === 0 && modelName && field.model === modelName) score = 1;
      if (score === 0 && operation && field.operation === operation) score = 1;
      if (score === 0) continue;
      const fieldOptOut = info.classOptOut || field.optOut;
      if (!best || score > best.score) {
        best = { score, info, field };
        bestOptOut = fieldOptOut;
      } else if (score === best.score && fieldOptOut) {
        bestOptOut = true;
      }
    }
  }
  if (best) {
    if (bestOptOut) return { optOut: true };
    return toEnrichment(best.info, best.field, context, sanitizer);
  }
  const hasRouteData =
    dataRoute !== undefined ||
    modelName !== undefined ||
    operation !== undefined;
  if (knownClasses.size > 0 && !hasRouteData) {
    return undefined;
  }
  if (
    dataRoute === undefined &&
    modelName === undefined &&
    operation === undefined &&
    urlPath === undefined &&
    localPath === undefined
  ) {
    return undefined;
  }
  return toEnrichment(
    { routeName: undefined, classOptOut: false, fields: [] },
    undefined,
    context,
    sanitizer
  );
}
