// Adapter-backed repository for persisted browser profiles (P2-05). Callers
// provide the adapter; the repository never creates one implicitly.

import { Repository, repository } from "@decaf-ts/core";
import type { Adapter } from "@decaf-ts/core";
import { DefaultFlavour } from "@decaf-ts/decoration";
import { BrowserProfileModel } from "./models";

/** The adapter type accepted by the browser repository. */
export type BrowserAdapter = Adapter<any, any, any, any>;

@repository(BrowserProfileModel, DefaultFlavour)
export class BrowserProfileRepository extends Repository<
  BrowserProfileModel,
  BrowserAdapter
> {
  constructor(adapter?: BrowserAdapter) {
    super(adapter, BrowserProfileModel, true);
  }
}

export function createBrowserProfileRepository(
  adapter: BrowserAdapter
): BrowserProfileRepository {
  const Registered = Repository.forModel(
    BrowserProfileModel,
    adapter.alias
  ).constructor as new (adapter: BrowserAdapter) => BrowserProfileRepository;
  return new Registered(adapter);
}
