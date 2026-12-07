/**
 * @module integrations/namespaces/services/credential
 * @summary Namespaced credential management service backed by the model secret service.
 * @description Provides the `{@link CredentialService}`, which manages
 * `{@link Credential}` metadata rows and stores each credential's secret
 * value, encrypted, in the model-backed secret service (see
 * `{@link ModelSecretService}`). Secret names are generated internally
 * (`credential-<uuid>`) and never exposed; the credential row references the
 * secret by `secretName`. Also defines the {@link CredentialSecretStore}
 * contract and {@link CredentialServiceConfig} used to inject a custom
 * secret store or repository.
 */
import { randomUUID } from "node:crypto";
import {
  Context,
  ContextLock,
  Repository,
  resolveTransactionLock,
} from "@decaf-ts/core";
import { InternalError, ValidationError } from "@decaf-ts/db-decorators";
import { ModelSecretService } from "../../secrets/model";
import {
  DeleteSecretOptions,
  ExistsSecretOptions,
  RotateSecretOptions,
  SecretName,
  SecretPayload,
  SecretProvider,
  SecretReference,
  StoreSecretOptions,
  normalizeSecretName,
  type SecretServiceRegistry,
} from "../../secrets/core";
import {
  CreateCredentialInput,
  CredentialProvider,
  CredentialSummary,
  RotateCredentialInput,
} from "../types";
import { BaseModelService, relationId } from "../utils";
import { Credential } from "../models/credential.model";

/**
 * @description Minimal secret-store contract required by the credential service
 * @summary Structural subset of the secret service API used for credential
 * values; `rotate` is optional — when absent, rotation falls back to a
 * re-store under the same secret name.
 */
export interface CredentialSecretStore {
  /** @description Fixed provider discriminator of the backing implementation. */
  readonly provider: SecretProvider;
  /** @description Stores (or overwrites) a named secret payload. */
  store<T extends SecretPayload = SecretPayload>(
    name: SecretName,
    value: T,
    options?: StoreSecretOptions,
    ...args: any[]
  ): Promise<SecretReference>;
  /** @description Deletes a stored secret. */
  delete(
    nameOrRef: SecretName | SecretReference,
    options?: DeleteSecretOptions,
    ...args: any[]
  ): Promise<void>;
  /** @description Checks whether a secret exists. */
  exists(
    nameOrRef: SecretName | SecretReference,
    options?: ExistsSecretOptions,
    ...args: any[]
  ): Promise<boolean>;
  /** @description Optional in-place rotation of a stored secret value. */
  rotate?(
    nameOrRef: SecretName | SecretReference,
    value: SecretPayload,
    options?: RotateSecretOptions,
    ...args: any[]
  ): Promise<SecretReference>;
}

/**
 * @description Injection configuration for the credential service
 * @summary When `secretService` is omitted, the service lazily boots a
 * `{@link ModelSecretService}` on first use; when `repository` is omitted,
 * the base `BaseModelService` repository for `{@link Credential}` is used.
 */
export interface CredentialServiceConfig {
  /** @description Secret store for credential values (must have `provider: "model"`). */
  secretService?: CredentialSecretStore;
  /** @description Repository backing the `Credential` metadata rows. */
  repository?: Repository<Credential, any>;
  /** @description Model class persisted by the service (defaults to {@link Credential}). */
  model?: new () => Credential;
  /** @description Optional hot-swappable provider registry for non-model credential backends. */
  secretServices?: SecretServiceRegistry;
  /** @description Allow credentials to reference providers other than `model`. */
  allowExternalProviders?: boolean;
}

function credentialAad(input: {
  tenantId: string;
  credentialType: string;
  name: string;
}): string {
  return `credential:${input.tenantId}:${input.credentialType}:${input.name}`;
}

/**
 * @description Manages namespaced credentials and their encrypted secret values
 * @summary Extends `BaseModelService<Credential>` to create, rotate, read,
 * list, use-mark, and delete credentials. On create, the secret value is
 * stored under a generated name first and the metadata row second; if the
 * row insert fails, the stored secret is force-deleted so no orphaned secret
 * remains. Deletion mirrors that: the row is removed, then the secret value.
 * The secret store must resolve to `provider: "model"` — user/runtime
 * credentials always live in the model-backed secret service.
 * @category Namespaces
 * @example
 * ```ts
 * import { CredentialService } from "@decaf-ts/integrations/namespaces";
 *
 * const credentials = new CredentialService();
 * const credential = await credentials.createCredential({
 *   tenantId: "tenant-1",
 *   name: "deploy-token",
 *   credentialType: "token",
 *   secret: { value: "s3cr3t" },
 * });
 * await credentials.rotateCredential({
 *   credentialId: credential.id,
 *   secret: { value: "n3w-s3cr3t" },
 * });
 * ```
 */
export class CredentialService extends BaseModelService<Credential> {
  private secretServiceInstance?: CredentialSecretStore;
  private readonly secretServiceRegistry?: SecretServiceRegistry;
  private readonly allowExternalProviders: boolean;

  /**
   * @description Creates the credential service
   * @param {CredentialServiceConfig} [config] - Optional secret store and repository overrides.
   */
  constructor(config: CredentialServiceConfig = {}) {
    super(config.model ?? Credential);
    this.secretServiceInstance = config.secretService;
    this.secretServiceRegistry = config.secretServices;
    this.allowExternalProviders = config.allowExternalProviders === true;
    if (config.repository) {
      this._repository = config.repository as any;
    }
  }

  /**
   * @description Resolves the model-backed secret store, booting one lazily
   * @summary Returns the injected secret service or lazily boots a fresh
   * `{@link ModelSecretService}`; rejects with a {@link ValidationError} when
   * the resolved store's provider is not `"model"`.
   * @returns {Promise<CredentialSecretStore>} The model-backed secret store.
   * @throws {ValidationError} When the injected store is not model-backed.
   */
  protected async secretService(
    provider: CredentialProvider = CredentialProvider.Model
  ): Promise<CredentialSecretStore> {
    if (provider !== CredentialProvider.Model) {
      if (!this.allowExternalProviders) {
        throw new ValidationError(
          "CredentialService stores user/runtime credentials in the model-backed secret service"
        );
      }
      if (!this.secretServiceRegistry?.has(provider)) {
        throw new ValidationError(
          `No secret service is registered for credential provider '${provider}'`
        );
      }
      const resolved = await this.secretServiceRegistry.resolve(provider);
      if (resolved.provider !== provider) {
        throw new ValidationError(
          `Credential provider '${provider}' resolved to secret service '${resolved.provider}'`
        );
      }
      return resolved as CredentialSecretStore;
    }
    let service = this.secretServiceInstance;
    if (!service) {
      const created = new ModelSecretService();
      await created.boot();
      this.secretServiceInstance = created;
      service = created;
    }
    if (service.provider !== "model") {
      throw new ValidationError(
        "CredentialService stores user/runtime credentials in the model-backed secret service"
      );
    }
    return service;
  }

  /**
   * @description Creates a credential row and stores its secret value
   * @summary Validates the name (trimmed, ≤255 chars, `[A-Za-z0-9][A-Za-z0-9._-]*`),
   * stores the secret under a generated `credential-<uuid>` name scoped to the
   * supplied tenant/org-unit/owner, then inserts the metadata row. If the row
   * insert fails, the just-stored secret is force-deleted before rethrowing.
   * @param {CreateCredentialInput} input - Credential definition (name, type, secret value, scoping, metadata).
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the store and repository.
   * @returns {Promise<Credential>} The persisted credential row.
   * @throws {ValidationError} When the name is invalid.
   */
  async createCredential(
    input: CreateCredentialInput,
    ...args: any[]
  ): Promise<Credential> {
    const { log, ctxArgs } = (
      await this.logCtx(args, "createCredential", true)
    ).for(this.createCredential);
    const name = input.name?.trim();
    if (!name || name.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      throw new ValidationError(
        `Invalid credential name: ${JSON.stringify(input.name)}`
      );
    }
    log.verbose(`Creating credential ${name}`);
    const provider = input.provider ?? CredentialProvider.Model;
    const service = await this.secretService(provider);
    const secretName = normalizeSecretName(`credential-${randomUUID()}`);
    const aad = credentialAad({
      tenantId: input.tenantId,
      credentialType: input.credentialType,
      name,
    });
    const reference = await service.store(
      secretName,
      input.secret,
      {
        tenantId: input.tenantId,
        orgUnitId: input.orgUnitId,
        ownerPrincipalId: input.ownerPrincipalId,
        aad,
      },
      ...ctxArgs
    );
    try {
      return await this.create(
        {
          tenant: input.tenantId,
          orgUnit: input.orgUnitId,
          owner: input.ownerPrincipalId,
          name,
          credentialType: input.credentialType,
          secretName: reference.name,
          provider,
          description: input.description,
          metadata: input.metadata,
          expiresAt: input.expiresAt,
          enabled: true,
        } as Partial<Credential>,
        ...ctxArgs
      );
    } catch (error) {
      await service
        .delete(secretName, { force: true, tenantId: input.tenantId }, ...ctxArgs)
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * @description Replaces a credential's secret value
   * @summary Uses the backing store's `rotate` when available; otherwise
   * re-stores the value under the existing secret name with the supplied
   * version and the credential's tenant/org-unit/owner scoping. The
   * credential row's `updatedAt` is refreshed afterwards.
   * @param {RotateCredentialInput} input - Credential id, new secret value, and optional version.
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the store and repository.
   * @returns {Promise<Credential>} The updated credential row.
   */
  async rotateCredential(
    input: RotateCredentialInput,
    ...args: any[]
  ): Promise<Credential> {
    const { log, ctxArgs } = (
      await this.logCtx(args, "rotateCredential", true)
    ).for(this.rotateCredential);
    log.verbose(`Rotating credential ${input.credentialId}`);
    const existing = await this.repo.read(input.credentialId, ...ctxArgs);
    const aad = credentialAad({
      tenantId: relationId(existing.tenant),
      credentialType: existing.credentialType,
      name: existing.name,
    });
    const service = await this.secretService(existing.provider);
    if (service.rotate) {
      await service.rotate(
        existing.secretName,
        input.secret,
        {
          newVersion: input.version,
          aad,
          tenantId: relationId(existing.tenant),
        },
        ...ctxArgs
      );
    } else {
      await service.store(
        existing.secretName,
        input.secret,
        {
          version: input.version,
          tenantId: relationId(existing.tenant),
          orgUnitId: existing.orgUnit
            ? relationId(existing.orgUnit)
            : undefined,
          ownerPrincipalId: existing.owner
            ? relationId(existing.owner)
            : undefined,
          aad,
        },
        ...ctxArgs
      );
    }
    existing.updatedAt = new Date();
    return this.repo.update(existing, ...ctxArgs);
  }

  /**
   * @description Reads a credential row by id
   * @summary Runs the read inside the explicit `withinTransaction` boundary
   * instead of `@transactional()`: a missing trailing `Context` is synthesized
   * via `logCtx(args, ..., true)`, then the helper reuses an in-flight
   * `ContextLock` or opens a new one (`resolveTransactionLock` + `begin`),
   * rolling back on error and committing when this is the outermost frame. On
   * a TypeORM-backed repository this binds the context's principal to
   * `app.principal_id` for the duration of the transaction so namespace RLS
   * applies to the read.
   * @param {string} credentialId - The credential id.
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the repository.
   * @returns {Promise<Credential>} The credential row.
   */
  async getCredential(
    credentialId: string,
    ...args: any[]
  ): Promise<Credential> {
    const { log, ctx, ctxArgs } = (
      await this.logCtx(args, "getCredential", true)
    ).for(this.getCredential);
    log.verbose(`Reading credential ${credentialId}`);
    return this.withinTransaction(ctx, () =>
      this.repo.read(credentialId, ...ctxArgs)
    );
  }

  /**
   * @description Lists a tenant's credentials as summaries (no secret material)
   * @summary The tenant scope is mandatory: the credentials are filtered to
   * rows whose resolved `tenant` relation matches `tenantId`, so the call
   * cannot enumerate another tenant's credentials even on an adapter without
   * Postgres RLS. The literal `tenant` relation predicate is applied in code
   * (the model stores the tenant as a relation, not a scalar column) following
   * the same pattern as the other namespace services; RLS remains as
   * defense-in-depth on RLS-capable adapters.
   * @param {string} tenantId - The tenant whose credentials are listed.
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the repository.
   * @returns {Promise<CredentialSummary[]>} Summary records for the tenant's credentials.
   * @throws {ValidationError} When `tenantId` is missing or blank.
   */
  async listCredentials(
    tenantId: string,
    ...args: any[]
  ): Promise<CredentialSummary[]> {
    const { log, ctxArgs } = (
      await this.logCtx(args, "listCredentials", true)
    ).for(this.listCredentials);
    const scopedTenant =
      typeof tenantId === "string" ? tenantId.trim() : "";
    if (!scopedTenant) {
      throw new ValidationError(
        "listCredentials requires a tenantId so credentials cannot be enumerated across tenants"
      );
    }
    log.verbose(`Listing credentials for tenant ${scopedTenant}`);
    const credentials: Credential[] = await this.repo
      .select()
      .execute(...ctxArgs);
    return credentials
      .filter(
        (credential) => relationId(credential.tenant) === scopedTenant
      )
      .map((credential) => this.toSummary(credential));
  }

  /**
   * @description Stamps a credential's `lastUsedAt` timestamp
   * @summary Runs the read and the update inside one explicit
   * `withinTransaction` boundary instead of `@transactional()`: a missing
   * trailing `Context` is synthesized via `logCtx(args, ..., true)`, then the
   * helper reuses an in-flight `ContextLock` or opens a new one
   * (`resolveTransactionLock` + `begin`), rolling back on error and committing
   * when this is the outermost frame. On a TypeORM-backed repository this
   * binds the context's principal to `app.principal_id` for the duration of
   * the transaction so namespace RLS applies to both statements.
   * @param {string} credentialId - The credential id.
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the repository.
   * @returns {Promise<Credential>} The updated credential row.
   */
  async markCredentialUsed(
    credentialId: string,
    ...args: any[]
  ): Promise<Credential> {
    const { log, ctx, ctxArgs } = (
      await this.logCtx(args, "markCredentialUsed", true)
    ).for(this.markCredentialUsed);
    log.verbose(`Marking credential ${credentialId} as used`);
    return this.withinTransaction(ctx, async () => {
      const existing = await this.repo.read(credentialId, ...ctxArgs);
      existing.lastUsedAt = new Date();
      return this.repo.update(existing, ...ctxArgs);
    });
  }

  /**
   * @description Deletes a credential row and its stored secret value
   * @summary Removes the metadata row first, then force-deletes the
   * referenced secret from the backing store.
   * @param {string} credentialId - The credential id.
   * @param {any[]} args - Optional trailing decaf `Context` forwarded to the repository and store.
   * @returns {Promise<void>} Resolves once the row and secret are removed.
   */
  async deleteCredential(
    credentialId: string,
    ...args: any[]
  ): Promise<void> {
    const { log, ctxArgs } = (
      await this.logCtx(args, "deleteCredential", true)
    ).for(this.deleteCredential);
    log.verbose(`Deleting credential ${credentialId}`);
    const existing = await this.repo.read(credentialId, ...ctxArgs);
    await this.repo.delete(credentialId, ...ctxArgs);
    const service = await this.secretService(existing.provider);
    await service.delete(
      existing.secretName,
      { force: true, tenantId: relationId(existing.tenant) },
      ...ctxArgs
    );
  }

  /**
   * @description Runs an operation inside an explicit adapter transaction boundary
   * @summary Mirrors core's `@transactional()` proxy without the decorator:
   * reuses the `ContextLock` already cached on the context (`transactionLock`)
   * when a transaction is in flight, otherwise resolves a fresh lock via
   * `resolveTransactionLock` and `begin`s it, caching it on the context so
   * nested frames share it. Depth is tracked so nested calls only decrement;
   * the outermost frame commits. On error the frame rolls back — unless an
   * inner frame already ended the transaction — and rethrows the original
   * error. When the repository exposes no adapter `transactionLock` (e.g.
   * non-transactional adapters or repository doubles), the operation runs
   * directly with no transaction. If `ctx` is `undefined`, a standalone
   * context is synthesized via `this.context`.
   * @template R - The operation's result type.
   * @param {Context<any> | undefined} ctx - The caller's decaf `Context`, if one was resolved or synthesized.
   * @param {() => Promise<R>} operation - The repository work to run inside the transaction.
   * @returns {Promise<R>} The operation's result, committed when outermost.
   * @throws {InternalError} When the outermost commit fails.
   */
  private async withinTransaction<R>(
    ctx: Context<any> | undefined,
    operation: () => Promise<R>
  ): Promise<R> {
    const adapter = (this.repo as any)?.adapter;
    if (!adapter || typeof adapter.transactionLock !== "function") {
      return operation();
    }
    const context = ctx ?? (await this.context("credentialTransaction", {}));
    const existing = context.getOrUndefined("transactionLock") as
      | ContextLock
      | undefined;
    const lock = existing ?? resolveTransactionLock(this.repo);
    lock.depth++;
    if (!existing) {
      await lock.begin(context);
      context.cache.put("transactionLock", lock);
    }
    let result: R;
    try {
      result = await operation();
    } catch (error: unknown) {
      const alreadyEnded = lock.depth === 0;
      lock.depth = 0;
      if (!alreadyEnded) {
        try {
          await lock.rollback(error as Error, context);
        } catch (rollbackError: unknown) {
          void rollbackError;
        }
      }
      throw error;
    }
    lock.depth--;
    if (lock.depth === 0) {
      try {
        await lock.commit(context);
      } catch (error: unknown) {
        throw new InternalError(`Failed to commit transaction: ${error}`);
      }
    }
    return result;
  }

  /**
   * @description Maps a credential row to its API summary shape
   * @summary Resolves tenant/org-unit/owner relations to their ids and strips
   * all secret material (the secret value is never exposed).
   * @param {Credential} credential - The credential row.
   * @returns {CredentialSummary} The summary record.
   */
  private toSummary(credential: Credential): CredentialSummary {
    return {
      id: credential.id,
      tenantId: relationId(credential.tenant),
      orgUnitId: credential.orgUnit
        ? relationId(credential.orgUnit)
        : undefined,
      ownerPrincipalId: credential.owner
        ? relationId(credential.owner)
        : undefined,
      name: credential.name,
      credentialType: credential.credentialType,
      provider: credential.provider,
      description: credential.description,
      enabled: credential.enabled,
      metadata: credential.metadata,
      expiresAt: credential.expiresAt,
      lastUsedAt: credential.lastUsedAt,
      createdAt: credential.createdAt,
      updatedAt: credential.updatedAt,
    };
  }
}
