import {
  PluginError,
  type PluginContributionKind,
} from "@decaf-ts/ui-decorators/plugin";
import {
  contributionsOfKind,
  findContribution,
  hasContribution,
  type ContributionCatalog,
} from "../shared/catalog";

/**
 * @description Expected contribution identity for catalog assertions.
 * @interface
 * @memberOf module:integrations.plugins.sdk.testing
 */
export interface ExpectedContribution {
  /** Contribution kind. */
  kind: PluginContributionKind;
  /** Contribution id. */
  id: string;
}

function describe(expected: ExpectedContribution): string {
  return `${expected.kind}:${expected.id}`;
}

/**
 * @description Asserts that a catalog contains a contribution.
 * @summary Throws a {@link PluginError} listing the catalog contents when the
 * expected `kind`/`id` pair is absent.
 * @param {ContributionCatalog} catalog Catalog to inspect.
 * @param {ExpectedContribution} expected Contribution to require.
 * @returns {void}
 * @throws {PluginError} When the contribution is absent.
 * @function assertContribution
 * @memberOf module:integrations.plugins.sdk.testing
 *
 * @example
 * ```typescript
 * import {
 *   assertContribution,
 *   createMockPluginContext,
 *   runBundle,
 * } from "@decaf-ts/integrations/plugins/sdk/testing";
 *
 * const { catalog } = await runBundle(notesBundle);
 * assertContribution(catalog, { kind: "panel", id: "notes.sidebar" });
 * ```
 */
export function assertContribution(
  catalog: ContributionCatalog,
  expected: ExpectedContribution
): void {
  if (hasContribution(catalog, expected.kind, expected.id)) return;
  const seen = contributionsOfKind(catalog, expected.kind)
    .map((entry) => entry.id)
    .join(", ");
  throw new PluginError(
    `Expected catalog to contain ${describe(expected)}; found [${
      seen || "none"
    }] at revision ${catalog.catalogRevision}`
  );
}

/**
 * @description Asserts that a catalog does not contain a contribution.
 * @param {ContributionCatalog} catalog Catalog to inspect.
 * @param {ExpectedContribution} expected Contribution to forbid.
 * @returns {void}
 * @throws {PluginError} When the contribution is present.
 * @function assertNoContribution
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function assertNoContribution(
  catalog: ContributionCatalog,
  expected: ExpectedContribution
): void {
  if (!hasContribution(catalog, expected.kind, expected.id)) return;
  throw new PluginError(
    `Expected catalog not to contain ${describe(expected)} at revision ${
      catalog.catalogRevision
    }`
  );
}

/**
 * @description Asserts that every expected contribution is present.
 * @param {ContributionCatalog} catalog Catalog to inspect.
 * @param {ExpectedContribution[]} expected Contributions to require.
 * @returns {void}
 * @throws {PluginError} When any contribution is absent.
 * @function assertCatalogContains
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function assertCatalogContains(
  catalog: ContributionCatalog,
  expected: ExpectedContribution[]
): void {
  for (const entry of expected) assertContribution(catalog, entry);
}

/**
 * @description Asserts the exact ordered ids registered for one kind.
 * @summary Useful for order/weight assertions on panels and flow steps.
 * @param {ContributionCatalog} catalog Catalog to inspect.
 * @param {PluginContributionKind} kind Contribution kind.
 * @param {string[]} ids Expected id order.
 * @returns {void}
 * @throws {PluginError} When the ids or their order differ.
 * @function assertContributionOrder
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function assertContributionOrder(
  catalog: ContributionCatalog,
  kind: PluginContributionKind,
  ids: string[]
): void {
  const actual = contributionsOfKind(catalog, kind).map((entry) => entry.id);
  if (
    actual.length === ids.length &&
    actual.every((id, index) => id === ids[index])
  ) {
    return;
  }
  throw new PluginError(
    `Expected ${kind} order [${ids.join(", ")}]; found [${actual.join(", ")}]`
  );
}

/**
 * @description Returns the contribution or throws.
 * @summary A typed alternative to `assertContribution` when the test also needs
 * the contribution record (for example to assert slot or weight).
 * @template K Contribution kind.
 * @param {ContributionCatalog} catalog Catalog to inspect.
 * @param {K} kind Contribution kind.
 * @param {string} id Contribution id.
 * @returns {PluginContributionOfKind<K>} The contribution.
 * @throws {PluginError} When the contribution is absent.
 * @function requireContribution
 * @memberOf module:integrations.plugins.sdk.testing
 */
export function requireContribution<K extends PluginContributionKind>(
  catalog: ContributionCatalog,
  kind: K,
  id: string
) {
  const contribution = findContribution(catalog, kind, id);
  if (!contribution) {
    throw new PluginError(
      `Expected catalog to contain ${kind}:${id} at revision ${catalog.catalogRevision}`
    );
  }
  return contribution;
}
