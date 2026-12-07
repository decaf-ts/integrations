import type {
  FlowStepContribution,
  GeneratorContribution,
  LocaleNamespaceContribution,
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
  };
}

/**
 * @description Builds a revisioned catalog from a contribution list.
 * @summary Groups contributions by kind and sorts each group with
 * {@link orderContributions}, so catalogs are deterministic for assertions and
 * client reconciliation.
 * @param {PluginContribution[]} contributions Contributions to group.
 * @param {number} [catalogRevision=1] Catalog revision.
 * @returns {ContributionCatalog} A grouped, ordered catalog.
 * @function catalogFromContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogFromContributions(
  contributions: PluginContribution[],
  catalogRevision = 1
): ContributionCatalog {
  const ordered = orderContributions(contributions);
  return {
    catalogRevision,
    panels: ordered.filter(
      (entry): entry is PanelContribution => entry.kind === "panel"
    ),
    pages: ordered.filter(
      (entry): entry is PageContribution => entry.kind === "page"
    ),
    flow: ordered.filter(
      (entry): entry is FlowStepContribution => entry.kind === "flow"
    ),
    theme: ordered.filter(
      (entry): entry is ThemeContribution => entry.kind === "theme"
    ),
    locales: ordered.filter(
      (entry): entry is LocaleNamespaceContribution => entry.kind === "locale"
    ),
    generators: ordered.filter(
      (entry): entry is GeneratorContribution => entry.kind === "generator"
    ),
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
 * @param {PluginContributionKind} kind Contribution kind.
 * @param {string} id Contribution id.
 * @returns {boolean} `true` when present.
 * @function hasContribution
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function hasContribution(
  catalog: ContributionCatalog,
  kind: PluginContributionKind,
  id: string
): boolean {
  return Boolean(findContribution(catalog, kind, id));
}

/**
 * @description Counts every contribution in a catalog.
 * @param {ContributionCatalog} catalog Catalog to count.
 * @returns {number} Total contributions.
 * @function catalogSize
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogSize(catalog: ContributionCatalog): number {
  return (
    catalog.panels.length +
    catalog.pages.length +
    catalog.flow.length +
    catalog.theme.length +
    catalog.locales.length +
    catalog.generators.length
  );
}

/**
 * @description Flattens a catalog back into a contribution list.
 * @param {ContributionCatalog} catalog Catalog to flatten.
 * @returns {PluginContribution[]} All catalog contributions.
 * @function catalogContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function catalogContributions(
  catalog: ContributionCatalog
): PluginContribution[] {
  return [
    ...catalog.panels,
    ...catalog.pages,
    ...catalog.flow,
    ...catalog.theme,
    ...catalog.locales,
    ...catalog.generators,
  ];
}
