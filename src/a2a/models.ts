// Persistable A2A agent bindings (P2-04). A row records the JSON-safe endpoint
// configuration and the last resolved public agent card. Secrets (headers,
// credential references) are never stored on the row.

import { BaseModel } from "@decaf-ts/core";
import {
  column,
  createdAt,
  index,
  pk,
  table,
  updatedAt,
} from "@decaf-ts/core";
import { model } from "@decaf-ts/decorator-validation";
import type {
  A2AAgentCard,
  A2AAgentConfig,
  A2AProtocolVersion,
  A2ARequestCredentialsMode,
} from "./types";

@table("graph_a2a_agent")
@model()
export class A2AAgentModel extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @column()
  @index()
  name!: string;

  @column()
  description?: string;

  @column()
  @index()
  url!: string;

  @column()
  protocolVersion?: string;

  @column()
  cardPath?: string;

  @column()
  credentials?: string;

  @column()
  card?: Record<string, unknown>;

  @column()
  metadata?: Record<string, unknown>;

  @column()
  @index()
  owner?: string;

  @column()
  @index()
  namespace?: string;

  @createdAt()
  createdAt!: Date;

  @updatedAt()
  updatedAt!: Date;

  constructor(arg?: Partial<A2AAgentModel>) {
    super(arg);
  }
}

export function a2aAgentModelFromConfig(
  config: A2AAgentConfig,
  card?: A2AAgentCard | null
): A2AAgentModel {
  return new A2AAgentModel({
    ...(config.id ? { id: config.id } : {}),
    name: config.name,
    ...(config.description ? { description: config.description } : {}),
    url: config.url,
    ...(config.protocolVersion
      ? { protocolVersion: config.protocolVersion }
      : {}),
    ...(config.cardPath !== undefined ? { cardPath: config.cardPath } : {}),
    ...(config.credentials ? { credentials: config.credentials } : {}),
    ...(card ? { card: { ...card } as Record<string, unknown> } : {}),
    ...(config.metadata
      ? { metadata: { ...config.metadata } as Record<string, unknown> }
      : {}),
  });
}

export function a2aAgentConfigFromModel(
  model: A2AAgentModel
): A2AAgentConfig {
  return {
    id: model.id,
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
    url: model.url,
    ...(model.protocolVersion
      ? { protocolVersion: model.protocolVersion as A2AProtocolVersion }
      : {}),
    ...(model.cardPath !== undefined ? { cardPath: model.cardPath } : {}),
    ...(model.credentials
      ? { credentials: model.credentials as A2ARequestCredentialsMode }
      : {}),
    ...(model.metadata
      ? { metadata: { ...model.metadata } as Record<string, unknown> }
      : {}),
  };
}

export function a2aAgentCardFromModel(
  model: A2AAgentModel
): A2AAgentCard | undefined {
  return model.card
    ? ({ ...model.card } as unknown as A2AAgentCard)
    : undefined;
}
