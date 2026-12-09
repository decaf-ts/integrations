import type {
  AnyPluginContribution,
  FlowStepContribution,
  GeneratorContribution,
  LocaleNamespaceContribution,
  OpenContribution,
  PageContribution,
  PanelContribution,
  PluginContribution,
  PluginContributionKind,
  PluginContributionOfKind,
  ThemeContribution,
} from "@decaf-ts/ui-decorators/plugin";
import { orderContributions } from "./contributions";

/**
 * @description Revisioned contribution catalog.
 * @summary Mirrors the catalog a host serves to clients: one revision plus the
 * contribution lists for every contribution kind, including build-time
 * `generator` contributions. Revisions are monotonic; clients ignore a catalog
 * whose revision is not newer than the last one they applied.
 * @interface
 * @memberOf module:integrations.plugins.sdk.shared
 */
export interface ContributionCatalog {
  /** Monotonic catalog revision. */
  catalogRevision: number;
  /** Panel contributions. */
  panels: PanelContribution[];
  /** Page contributions. */
  pages: PageContribution[];
  /** Flow-step contributions. */
  flow: FlowStepContribution[];
  /** Theme contributions. */
  theme: ThemeContribution[];
  /** Locale namespace contributions. */
  locales: LocaleNamespaceContribution[];
  /** Build-time generator contributions. */
  generators: GeneratorContribution[];
  /** Open contributions keyed by their (downstream-registered) kind. */
  byKind: Record<string, OpenContribution[]>;
}

/**
 * @description Creates an empty catalog at a revision.
 * @param {number} [catalogRevision=0] Catalog revision.
 * @returns {ContributionCatalog} An empty catalog.
 * @function emptyCatalog
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function emptyCatalog(catalogRevision = 0): ContributionCatalog {
  return {
    catalogRevision,
    panels: [],
    pages: [],
    flow: [],
    theme: [],
    locales: [],
    generators: [],
    byKind: {},
  };
}

/**
 * @description Builds a revisioned catalog from a contribution list.
 * @summary Groups contributions by kind and sorts each group with
 * {@link orderContributions}, so catalogs are deterministic for assertions and
 * client reconciliation.
 * @param {AnyPluginContribution[]} contributions Contributions to group.
 * @param {number} [catalogRevision=1] Catalog revision.
 * @returns {ContributionCatalog} A grouped, ordered catalog.
 * @function catalogFromContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogFromContributions(
  contributions: AnyPluginContribution[],
  catalogRevision = 1
): ContributionCatalog {
  const ordered = orderContributions(contributions);
  const base = ordered.filter(
    (entry): entry is PluginContribution => entry.kind in CATALOG_KEYS
  );
  const byKind: Record<string, OpenContribution[]> = {};
  for (const entry of ordered) {
    if (entry.kind in CATALOG_KEYS) continue;
    const bucket = (byKind[entry.kind] ??= []);
    bucket.push(entry as OpenContribution);
  }
  return {
    catalogRevision,
    panels: base.filter(
      (entry): entry is PanelContribution => entry.kind === "panel"
    ),
    pages: base.filter(
      (entry): entry is PageContribution => entry.kind === "page"
    ),
    flow: base.filter(
      (entry): entry is FlowStepContribution => entry.kind === "flow"
    ),
    theme: base.filter(
      (entry): entry is ThemeContribution => entry.kind === "theme"
    ),
    locales: base.filter(
      (entry): entry is LocaleNamespaceContribution => entry.kind === "locale"
    ),
    generators: base.filter(
      (entry): entry is GeneratorContribution => entry.kind === "generator"
    ),
    byKind,
  };
}

const CATALOG_KEYS: Record<PluginContributionKind, keyof ContributionCatalog> = {
  panel: "panels",
  page: "pages",
  flow: "flow",
  theme: "theme",
  locale: "locales",
  generator: "generators",
};

/**
 * @description Returns the catalog list for a contribution kind.
 * @template K Contribution kind.
 * @param {ContributionCatalog} catalog Catalog to read.
 * @param {K} kind Contribution kind.
 * @returns {Array.<PluginContributionOfKind<K>>} Contributions of that kind.
 * @function contributionsOfKind
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function contributionsOfKind<K extends PluginContributionKind>(
  catalog: ContributionCatalog,
  kind: K
): PluginContributionOfKind<K>[] {
  return catalog[CATALOG_KEYS[kind]] as PluginContributionOfKind<K>[];
}

/**
 * @description Narrows a kind string to one of the six base UI kinds.
 * @summary Base kinds are the ones the host catalog groups into typed arrays;
 * every other string is treated as an open, downstream-registered kind.
 * @param {string} kind Kind to test.
 * @returns {boolean} `true` when `kind` is a base contribution kind.
 * @function isBaseContributionKind
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function isBaseContributionKind(
  kind: string
): kind is PluginContributionKind {
  return Object.prototype.hasOwnProperty.call(CATALOG_KEYS, kind);
}

/**
 * @description Lists the catalog entries for a base or open kind.
 * @summary Base kinds resolve to their typed array; open kinds read from
 * {@link ContributionCatalog.byKind}. Unknown kinds yield an empty array.
 * @param {ContributionCatalog} catalog Catalog to read.
 * @param {string} kind Contribution kind, base or open.
 * @returns {OpenContribution[]} Contributions of that kind, or `[]`.
 * @function openContributionsOfKind
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function openContributionsOfKind(
  catalog: ContributionCatalog,
  kind: string
): OpenContribution[] {
  if (isBaseContributionKind(kind)) {
    return catalog[CATALOG_KEYS[kind]] as unknown as OpenContribution[];
  }
  return catalog.byKind[kind] ?? [];
}

/**
 * @description Looks up one base or open contribution by kind and id.
 * @param {ContributionCatalog} catalog Catalog to search.
 * @param {string} kind Contribution kind, base or open.
 * @param {string} id Contribution id.
 * @returns {OpenContribution | undefined} The contribution if present.
 * @function findOpenContribution
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function findOpenContribution(
  catalog: ContributionCatalog,
  kind: string,
  id: string
): OpenContribution | undefined {
  return openContributionsOfKind(catalog, kind).find(
    (entry) => entry.id === id
  );
}

/**
 * @description Looks up one contribution by kind and id.
 * @template K Contribution kind.
 * @param {ContributionCatalog} catalog Catalog to search.
 * @param {K} kind Contribution kind.
 * @param {string} id Contribution id.
 * @returns {PluginContributionOfKind<K> | undefined} The contribution if present.
 * @function findContribution
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function findContribution<K extends PluginContributionKind>(
  catalog: ContributionCatalog,
  kind: K,
  id: string
): PluginContributionOfKind<K> | undefined {
  return contributionsOfKind(catalog, kind).find((entry) => entry.id === id);
}

/**
 * @description Reports whether a catalog contains a contribution.
 * @param {ContributionCatalog} catalog Catalog to search.
 * @param {string} kind Contribution kind, base or open.
 * @param {string} id Contribution id.
 * @returns {boolean} `true` when present.
 * @function hasContribution
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function hasContribution(
  catalog: ContributionCatalog,
  kind: string,
  id: string
): boolean {
  return Boolean(findOpenContribution(catalog, kind, id));
}

/**
 * @description Counts every contribution in a catalog.
 * @param {ContributionCatalog} catalog Catalog to count.
 * @returns {number} Total contributions.
 * @function catalogSize
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogSize(catalog: ContributionCatalog): number {
  const open = Object.values(catalog.byKind ?? {}).reduce(
    (total, list) => total + list.length,
    0
  );
  return (
    catalog.panels.length +
    catalog.pages.length +
    catalog.flow.length +
    catalog.theme.length +
    catalog.locales.length +
    catalog.generators.length +
    open
  );
}

/**
 * @description Flattens a catalog back into a contribution list.
 * @param {ContributionCatalog} catalog Catalog to flatten.
 * @returns {AnyPluginContribution[]} All catalog contributions.
 * @function catalogContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogContributions(
  catalog: ContributionCatalog
): AnyPluginContribution[] {
  return [
    ...catalog.panels,
    ...catalog.pages,
    ...catalog.flow,
    ...catalog.theme,
    ...catalog.locales,
    ...catalog.generators,
    ...Object.values(catalog.byKind ?? {}).flat(),
  ];
}
