import {
  collectPluginContributions,
  type PluginContribution,
  type PluginContributionKind,
  type PluginContributionOfKind,
} from "@decaf-ts/ui-decorators/plugin";

/**
 * @description A value the SDK can scan for decorator-authored contributions.
 * @summary Either a decorated class constructor, an instance of one, or a
 * module namespace object whose exported classes carry plugin decoration
 * metadata. The decorator metadata is always the source of truth; scanning
 * never creates a parallel definition path.
 * @typedef {object | Function} ContributionSource
 * @memberOf module:integrations.plugins.sdk.shared
 */
export type ContributionSource =
  | object
  | (new (...args: any[]) => object)
  | ((...args: any[]) => unknown);

/**
 * @description Stable identity of a contribution for de-duplication.
 * @summary Contributions are identified by the combination of their `kind` and
 * `id`, matching the host registry replace-on-conflict rule.
 * @param {{kind: string; id: string}} contribution Contribution to key.
 * @returns {string} `${kind}:${id}`.
 * @function contributionKey
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function contributionKey(contribution: {
  kind: string;
  id: string;
}): string {
  return `${contribution.kind}:${contribution.id}`;
}

/**
 * @description Removes duplicate contributions, keeping the last one seen.
 * @summary A later definition with the same `kind` and `id` replaces an earlier
 * one, mirroring how the host registry overwrites entries.
 * @template T Contribution type carrying `kind` and `id`.
 * @param {T[]} contributions Contributions to de-duplicate.
 * @returns {T[]} De-duplicated contributions in first-seen order.
 * @function dedupeContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function dedupeContributions<
  T extends { kind: string; id: string }
>(contributions: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const contribution of contributions) {
    byKey.set(contributionKey(contribution), contribution);
  }
  return [...byKey.values()];
}

function scanSource(source: ContributionSource): PluginContribution[] {
  if (typeof source === "function") {
    return collectPluginContributions(source as never);
  }
  if (!source || typeof source !== "object") return [];

  const direct = collectPluginContributions(source);
  if (direct.length) return direct;

  const collected: PluginContribution[] = [];
  for (const value of Object.values(source)) {
    if (typeof value === "function") {
      collected.push(...collectPluginContributions(value as never));
    }
  }
  return collected;
}

/**
 * @description Collects every decorator-authored contribution from sources.
 * @summary Flattens the decorator metadata recorded by `@panel`, `@page`,
 * `@flow`, `@theme`, and `@locale` across the provided classes, instances, or
 * module namespaces. The result is de-duplicated by `kind` and `id`, so the
 * decorator metadata remains the single authoritative definition path.
 * @param {ContributionSource | ContributionSource[]} [sources] Sources to scan.
 * @returns {PluginContribution[]} De-duplicated contributions, or `[]`.
 * @function collectContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function collectContributions(
  sources?: ContributionSource | ContributionSource[]
): PluginContribution[] {
  if (!sources) return [];
  const list = Array.isArray(sources) ? sources : [sources];
  const collected: PluginContribution[] = [];
  for (const source of list) {
    collected.push(...scanSource(source));
  }
  return dedupeContributions(collected);
}

/**
 * @description Filters decorator-authored contributions by kind.
 * @summary Scans the sources and narrows the result to one contribution kind.
 * @template K Contribution kind to keep.
 * @param {ContributionSource | ContributionSource[]} sources Sources to scan.
 * @param {K} kind Contribution kind to keep.
 * @returns {Array.<PluginContributionOfKind<K>>} Matching contributions.
 * @function collectContributionsOfKind
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function collectContributionsOfKind<K extends PluginContributionKind>(
  sources: ContributionSource | ContributionSource[],
  kind: K
): PluginContributionOfKind<K>[] {
  return collectContributions(sources).filter(
    (contribution): contribution is PluginContributionOfKind<K> =>
      contribution.kind === kind
  );
}

/**
 * @description Stamps the owning plugin id onto contributions that lack one.
 * @summary The host already knows the plugin being registered, but contribution
 * records are useful in catalogs and test assertions only when they carry the
 * plugin identity.
 * @template T Contribution type carrying an optional `pluginId`.
 * @param {T[]} contributions Contributions to annotate.
 * @param {string} pluginId Owner plugin id.
 * @returns {T[]} New contribution records carrying `pluginId`.
 * @function withPluginId
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function withPluginId<T extends { pluginId?: string }>(
  contributions: T[],
  pluginId: string
): T[] {
  return contributions.map((contribution) =>
    contribution.pluginId
      ? contribution
      : { ...contribution, pluginId }
  );
}

/**
 * @description Returns contributions in deterministic host order.
 * @summary Sorts by `order` (lower first, omitted last) and then by `id`, which
 * matches how panels and flow steps resolve within a slot or phase.
 * @template T Contribution type carrying `id` and an optional `order`.
 * @param {T[]} contributions Contributions to order.
 * @returns {T[]} A new ordered array.
 * @function orderContributions
 * @memberOf module:integrations.plugins.sdk.shared
 */
export function orderContributions<T extends { id: string; order?: number }>(
  contributions: T[]
): T[] {
  return [...contributions].sort((left, right) => {
    const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.id.localeCompare(right.id);
  });
}
