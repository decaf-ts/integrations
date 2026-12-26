import { PersistenceKeys, columnName as modelColumnName } from "@decaf-ts/core";
import type { PrimaryKeyType } from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import type { Constructor } from "@decaf-ts/decoration";
import type { Logger } from "@decaf-ts/logging";

/**
 * Hydrate a batch with one logging context and one column lookup per property.
 * The cache lives only for this query, so schema changes between queries remain
 * visible. Constructors, property setters, NULL clearing and non-enumerable
 * persistence metadata retain the core adapter semantics. Query rows have no
 * transient argument; direct revert() still handles transients through core.
 */
export function redisHydrator<M extends Model>(
  clazz: Constructor<M>,
  primary: keyof M,
  log: Logger
) {
  const columns = new Map<string, string>();
  return (record: Record<string, any>, id: PrimaryKeyType): M => {
    const model = new clazz();
    model[primary] = id as M[keyof M];
    log.silly(`Rebuilding model ${model.constructor.name} id ${id}`);
    for (const key of Object.keys(model)) {
      if (key === primary) continue;
      let column = columns.get(key);
      if (column === undefined) {
        column = modelColumnName(clazz, key as keyof M);
        columns.set(key, column);
      }
      const value = record[column];
      model[key as keyof M] = (
        value === null ? undefined : value
      ) as M[keyof M];
    }
    const metadata = record[PersistenceKeys.METADATA];
    if (metadata) {
      log.silly(
        `Passing along persistence metadata for ${model.constructor.name} id ${id}: ${metadata}`
      );
      Object.defineProperty(model, PersistenceKeys.METADATA, {
        enumerable: false,
        configurable: true,
        writable: true,
        value: metadata,
      });
    }
    return model;
  };
}
