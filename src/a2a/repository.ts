// Adapter-backed repository for persisted A2A agent bindings (P2-04). Callers
// provide the adapter; the repository never creates one implicitly.

import { Repository, repository } from "@decaf-ts/core";
import type { Adapter } from "@decaf-ts/core";
import { DefaultFlavour } from "@decaf-ts/decoration";
import { A2AAgentModel } from "./models";

export type A2AAdapter = Adapter<any, any, any, any>;

@repository(A2AAgentModel, DefaultFlavour)
export class A2AAgentRepository extends Repository<
  A2AAgentModel,
  A2AAdapter
> {
  constructor(adapter?: A2AAdapter) {
    super(adapter, A2AAgentModel, true);
  }
}

export function createA2AAgentRepository(
  adapter: A2AAdapter
): A2AAgentRepository {
  const Registered = Repository.forModel(
    A2AAgentModel,
    adapter.alias
  ).constructor as new (adapter: A2AAdapter) => A2AAgentRepository;
  return new Registered(adapter);
}
