// Provider-agnostic A2A binding service (P2-04). It owns the persisted agent
// binding lifecycle and delegates the wire protocol to a reusable
// {@link A2AClient}. Persistence is optional: without an adapter the service
// still resolves and drives an inline binding; with one it also stores the
// binding and the last resolved public agent card.

import { randomUUID } from "node:crypto";
import { OrderDirection } from "@decaf-ts/core";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { A2AClient } from "./client";
import {
  normalizeA2AAgentConfig,
  a2aAgentCardFromJson,
} from "./config";
import { A2AAccessError, A2AValidationError } from "./errors";
import {
  A2AAgentModel,
  a2aAgentCardFromModel,
  a2aAgentConfigFromModel,
  a2aAgentModelFromConfig,
} from "./models";
import {
  createA2AAgentRepository,
  type A2AAdapter,
  type A2AAgentRepository,
} from "./repository";
import type {
  A2AAgentCard,
  A2AAgentConfig,
  A2AClientOptions,
  A2AOperationOptions,
  A2AScope,
  A2ASendResult,
  A2ATask,
} from "./types";
import type { A2AMessage } from "./types";

export interface A2AServiceOptions {
  adapter?: A2AAdapter;
  agentRepository?: A2AAgentRepository;
  client?: A2AClient;
  clientOptions?: A2AClientOptions;
  allowPrivateHosts?: boolean;
}

function canReadRow(
  row: { owner?: string | null; namespace?: string | null } | null | undefined,
  scope?: A2AScope | null
): boolean {
  const owner = row?.owner ?? null;
  if (owner && owner !== (scope?.owner ?? null)) return false;
  const namespace = row?.namespace ?? null;
  if (namespace && namespace !== (scope?.namespace ?? null)) return false;
  return true;
}

function assertWriteRow(
  row: { owner?: string | null; namespace?: string | null },
  scope: A2AScope | null | undefined,
  kind: string,
  id: string
): void {
  const owner = row.owner ?? null;
  const namespace = row.namespace ?? null;
  if (owner !== (scope?.owner ?? null) || namespace !== (scope?.namespace ?? null)) {
    throw new A2AAccessError(
      `A2A ${kind} '${id}' is not writable in this scope`
    );
  }
}

export class A2AService {
  private readonly agentRepository?: A2AAgentRepository;
  private readonly client: A2AClient;
  private readonly allowPrivateHosts: boolean;

  constructor(options: A2AServiceOptions = {}) {
    this.agentRepository =
      options.agentRepository ??
      (options.adapter
        ? createA2AAgentRepository(options.adapter)
        : undefined);
    this.allowPrivateHosts =
      options.allowPrivateHosts === true ||
      options.clientOptions?.allowPrivateHosts === true;
    this.client =
      options.client ??
      new A2AClient({
        ...(options.clientOptions ?? {}),
        allowPrivateHosts: this.allowPrivateHosts,
      });
  }

  get hasPersistence(): boolean {
    return this.agentRepository !== undefined;
  }

  private requireRepository(): A2AAgentRepository {
    if (!this.agentRepository) {
      throw new A2AValidationError(
        "A2A persistence requires an agent repository or an adapter"
      );
    }
    return this.agentRepository;
  }

  private normalize(config: A2AAgentConfig): A2AAgentConfig {
    return normalizeA2AAgentConfig(config, {
      allowPrivateHosts: this.allowPrivateHosts,
    });
  }

  private async readExisting(id: string): Promise<A2AAgentModel | null> {
    try {
      return (await this.requireRepository().read(id)) as A2AAgentModel;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async resolveBinding(
    input: A2AAgentConfig | string,
    scope?: A2AScope
  ): Promise<A2AAgentConfig> {
    if (typeof input === "string") {
      return this.getAgentConfig(input, scope);
    }
    const normalized = this.normalize(input);
    if (normalized.id && this.hasPersistence) {
      const stored = await this.readExisting(normalized.id);
      if (!stored) {
        throw new A2AValidationError(
          `A2A agent '${normalized.id}' does not exist`
        );
      }
      if (!canReadRow(stored, scope)) {
        throw new A2AAccessError(
          `A2A agent '${normalized.id}' is not accessible in this scope`
        );
      }
      return this.normalize(a2aAgentConfigFromModel(stored));
    }
    return normalized;
  }

  async registerAgent(
    input: A2AAgentConfig,
    scope?: A2AScope,
    card?: A2AAgentCard | null
  ): Promise<A2AAgentModel> {
    const repository = this.requireRepository();
    const normalized = this.normalize(input);
    const id = normalized.id ?? randomUUID();
    if (normalized.id) {
      const existing = await this.readExisting(normalized.id);
      if (existing) assertWriteRow(existing, scope, "agent", normalized.id);
    }
    const now = new Date();
    const model = a2aAgentModelFromConfig({ ...normalized, id }, card);
    if (scope?.owner) model.owner = scope.owner;
    if (scope?.namespace) model.namespace = scope.namespace;
    model.createdAt = now;
    model.updatedAt = now;
    return (await repository.create(model)) as A2AAgentModel;
  }

  async getAgent(id: string, scope?: A2AScope): Promise<A2AAgentModel> {
    const model = (await this.requireRepository().read(id)) as A2AAgentModel;
    if (!canReadRow(model, scope)) {
      throw new A2AAccessError(
        `A2A agent '${id}' is not accessible in this scope`
      );
    }
    return model;
  }

  async getAgentConfig(id: string, scope?: A2AScope): Promise<A2AAgentConfig> {
    return this.normalize(a2aAgentConfigFromModel(await this.getAgent(id, scope)));
  }

  async listAgents(scope?: A2AScope): Promise<A2AAgentModel[]> {
    const models = (await this.requireRepository()
      .select()
      .orderBy("name", OrderDirection.ASC)
      .execute()) as A2AAgentModel[];
    return models.filter((model) => canReadRow(model, scope));
  }

  async deleteAgent(id: string, scope?: A2AScope): Promise<void> {
    const repository = this.requireRepository();
    const existing = await this.getAgent(id, scope);
    assertWriteRow(existing, scope, "agent", id);
    await repository.delete(id);
  }

  async resolveAgentCard(
    input: A2AAgentConfig | string,
    scope?: A2AScope,
    options: A2AOperationOptions = {}
  ): Promise<A2AAgentCard> {
    const config = await this.resolveBinding(input, scope);
    const card = await this.client.resolveAgentCard(config, options);
    if (config.id && this.hasPersistence) {
      try {
        const existing = await this.readExisting(config.id);
        if (existing && canReadRow(existing, scope)) {
          existing.card = { ...card } as Record<string, unknown>;
          existing.updatedAt = new Date();
          await this.requireRepository().update(existing);
        }
      } catch (error: unknown) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    return a2aAgentCardFromJson(card);
  }

  async cachedAgentCard(
    id: string,
    scope?: A2AScope
  ): Promise<A2AAgentCard | undefined> {
    return a2aAgentCardFromModel(await this.getAgent(id, scope));
  }

  async sendMessage(
    input: A2AAgentConfig | string,
    message: string | A2AMessage,
    scope?: A2AScope,
    options: A2AOperationOptions = {}
  ): Promise<A2ASendResult> {
    const config = await this.resolveBinding(input, scope);
    return this.client.sendMessage(config, message, options);
  }

  async getTask(
    input: A2AAgentConfig | string,
    taskId: string,
    scope?: A2AScope,
    options: A2AOperationOptions = {}
  ): Promise<A2ATask> {
    const config = await this.resolveBinding(input, scope);
    return this.client.getTask(config, taskId, options);
  }

  async cancelTask(
    input: A2AAgentConfig | string,
    taskId: string,
    scope?: A2AScope,
    options: A2AOperationOptions = {}
  ): Promise<A2ATask> {
    const config = await this.resolveBinding(input, scope);
    return this.client.cancelTask(config, taskId, options);
  }
}
