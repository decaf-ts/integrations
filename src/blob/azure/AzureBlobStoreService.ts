/**
 * @module integrations/blob/azure/service
 * @summary Azure Blob storage service.
 * @description Blob store backed by Azure Blob Storage via @azure/storage-blob.
 */
import type {
  BlobServiceClient,
  ContainerClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import {
  AuthorizationError,
  type ContextualArgs,
  ConnectionError,
  ForbiddenError,
  type MaybeContextualArg,
  UnsupportedError,
} from "@decaf-ts/core";
import {
  ConflictError,
  InternalError,
  NotFoundError,
  ValidationError,
} from "@decaf-ts/db-decorators";
import { BlobStoreService } from "../core/BlobStoreService";
import {
  collectToBuffer,
  computeSha256,
  toAsyncIterable,
} from "../core/BlobValue";
import { AzureBlobEnvironment } from "./AzureBlobEnvironment";
import { envString } from "../../shared/environmentValue";
import type {
  AzureBlobStoreServiceConfig,
  BlobGetOptions,
  BlobGetResult,
  BlobKey,
  BlobListOptions,
  BlobListResult,
  BlobMetadata,
  BlobPutOptions,
  BlobPutResult,
  BlobUrlOptions,
  BlobUrlResult,
  BlobValue,
} from "../core/BlobTypes";

/**
 * @description Undecorated Azure Blob storage service
 * @summary Stores blobs in an Azure Blob Storage container via
 * `@azure/storage-blob`, authenticating either with a connection string or
 * `DefaultAzureCredential`, and signing URLs with SAS tokens.
 * @class AzureBlobStoreService
 * @memberOf module:integrations/blob/azure/service
 */
export class AzureBlobStoreService extends BlobStoreService<
  ContainerClient,
  AzureBlobStoreServiceConfig
> {
  /**
   * @description The `BlobServiceClient` used to resolve the container client
   * @summary Built in `initialize()` from the connection string or endpoint;
   * kept separately so `url()` can inspect the credential for SAS signing.
   * @type {BlobServiceClient}
   * @private
   */
  private blobServiceClient!: BlobServiceClient;

  /**
   * @description Builds the Azure blob config from the environment
   * @summary Reads the `blobs.azure` environment slice; considered
   * unconfigured when no `container` is set, in which case this returns
   * `undefined` (see `getConfigFromArgs`).
   * @return {AzureBlobStoreServiceConfig | undefined} The environment-derived config, or `undefined` when unconfigured
   */
  protected configFromEnvironment(): AzureBlobStoreServiceConfig | undefined {
    const env = AzureBlobEnvironment.blobs.azure;
    const container = envString(env?.container);
    if (!container) return undefined;
    return {
      provider: "azure-blob",
      sourceId: envString(env.sourceId) as string,
      container,
      accountName: envString(env.accountName),
      connectionString: envString(env.connectionString),
      endpoint: envString(env.endpoint),
      prefix: envString(env.prefix),
    };
  }

  /**
   * @description Initializes the Azure Blob container client
   * @summary Resolves the config via `getConfigFromArgs` (explicit config,
   * then the `blobs.azure` environment slice). When no config resolves and
   * the arguments carry a decaf `Context`, returns
   * `skipInitialization()` so the context-bearing boot does not throw; an
   * explicit `initialize()` with no resolvable config still throws a
   * `ValidationError`. Requires a `container`, builds the
   * `BlobServiceClient` from the connection string when present or from the
   * endpoint (defaulting to `https://<accountName>.blob.core.windows.net`)
   * with `DefaultAzureCredential` otherwise, and stores the container client.
   * @param {...ContextualArgs<any>} args - An optional `AzureBlobStoreServiceConfig`, optionally followed by a decaf `Context`
   * @return {Promise<{config: AzureBlobStoreServiceConfig, client: ContainerClient}>} The resolved config and the container client
   * @throws {InternalError} When a resolved config has no `container`
   */
  override async initialize(...args: ContextualArgs<any>): Promise<{
    config: AzureBlobStoreServiceConfig;
    client: ContainerClient;
  }> {
    const { log } = (await this.logCtx(args, "initialize", true)).for(
      this.initialize
    );
    const config = this.getConfigFromArgs<AzureBlobStoreServiceConfig>(...args);
    if (!config) {
      return this.skipInitialization() as never;
    }
    if (!config.container) {
      throw new InternalError("AzureBlobStoreService requires a container");
    }

    const { BlobServiceClient } = await import("@azure/storage-blob");
    if (config.connectionString) {
      this.blobServiceClient = BlobServiceClient.fromConnectionString(
        config.connectionString
      );
    } else {
      const { DefaultAzureCredential } = await import("@azure/identity");
      const endpoint =
        config.endpoint ||
        `https://${config.accountName}.blob.core.windows.net`;
      this.blobServiceClient = new BlobServiceClient(
        endpoint,
        new DefaultAzureCredential()
      );
    }

    const client = this.blobServiceClient.getContainerClient(config.container);
    this._config = config;
    this._client = client;

    log.verbose(`Initialized Azure Blob store ${config.sourceId}`);
    return { config, client };
  }

  async put(
    key: BlobKey,
    value: BlobValue,
    options: BlobPutOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<BlobPutResult> {
    const { log } = (await this.logCtx(args, "put", true)).for(this.put);
    log.verbose(`Putting blob ${key}`);
    const blobName = this.physicalKey(key);

    if (options.ifNotExists) {
      // Use the service-side condition so simultaneous writers cannot both win.
    }

    const buffer = await collectToBuffer(value);

    if (options.expectedSha256) {
      const sha256 = await computeSha256(buffer);
      if (options.expectedSha256 !== sha256) {
        throw new ValidationError(`Checksum mismatch for ${key}`);
      }
    }

    try {
      const blockBlobClient = this.client.getBlockBlobClient(blobName);
      const response = await blockBlobClient.uploadData(buffer, {
        conditions: options.ifNotExists ? { ifNoneMatch: "*" } : undefined,
        blobHTTPHeaders: options.contentType
          ? { blobContentType: options.contentType }
          : undefined,
        metadata: options.metadata,
      });
      const metadata: BlobMetadata = {
        contentType: options.contentType,
        contentLength: buffer.length,
        etag: response.etag,
        versionId: response.versionId,
        custom: options.metadata,
      };
      return {
        key,
        uri: this.uri(
          key,
          "azure-blob",
          response.versionId ? `version=${response.versionId}` : undefined
        ),
        provider: this.provider,
        sourceId: this.sourceId,
        metadata,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async get(
    key: BlobKey,
    options: BlobGetOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<BlobGetResult> {
    const { log } = (await this.logCtx(args, "get", true)).for(this.get);
    log.verbose(`Getting blob ${key}`);
    const blobName = this.physicalKey(key);
    try {
      const blobClient = this.client.getBlobClient(blobName);
      const versionedBlobClient = options.versionId
        ? blobClient.withVersion(options.versionId)
        : blobClient;
      const downloadResponse = await versionedBlobClient.download(
        options.range?.start,
        options.range
          ? (options.range.end ?? undefined) !== undefined
            ? (options.range.end ?? undefined)! -
              (options.range?.start ?? 0) +
              1
            : undefined
          : undefined
      );

      const metadata: BlobMetadata = {
        contentType: downloadResponse.contentType,
        contentLength: downloadResponse.contentLength,
        etag: downloadResponse.etag,
      };

      const readable = downloadResponse.readableStreamBody as any;
      return {
        key,
        value: toAsyncIterable(readable),
        uri: this.uri(key, "azure-blob"),
        provider: this.provider,
        sourceId: this.sourceId,
        metadata,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async has(key: BlobKey, ...args: MaybeContextualArg<any>): Promise<boolean> {
    const { log } = (await this.logCtx(args, "has", true)).for(this.has);
    log.verbose(`Checking blob ${key}`);
    try {
      const blobClient = this.client.getBlobClient(this.physicalKey(key));
      return Boolean(await blobClient.exists());
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async stat(
    key: BlobKey,
    ...args: MaybeContextualArg<any>
  ): Promise<BlobMetadata> {
    const { log } = (await this.logCtx(args, "stat", true)).for(this.stat);
    log.verbose(`Statting blob ${key}`);
    try {
      const blobClient = this.client.getBlobClient(this.physicalKey(key));
      const props = await blobClient.getProperties();
      return {
        contentType: props.contentType,
        contentLength: props.contentLength,
        etag: props.etag,
        custom: props.metadata as Record<string, string> | undefined,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async delete(key: BlobKey, ...args: MaybeContextualArg<any>): Promise<void> {
    const { log } = (await this.logCtx(args, "delete", true)).for(this.delete);
    log.verbose(`Deleting blob ${key}`);
    try {
      const blobClient = this.client.getBlobClient(this.physicalKey(key));
      await blobClient.deleteIfExists();
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async copy(
    fromKey: BlobKey,
    toKey: BlobKey,
    options: BlobPutOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<BlobPutResult> {
    const { log } = (await this.logCtx(args, "copy", true)).for(this.copy);
    log.verbose(`Copying blob ${fromKey} to ${toKey}`);
    const source = await this.get(fromKey, {}, ...args);
    const buffer = await collectToBuffer(source.value);
    return this.put(
      toKey,
      buffer,
      {
        ...options,
        contentType: options.contentType ?? source.metadata.contentType,
        metadata: options.metadata ?? source.metadata.custom,
      },
      ...args
    );
  }

  async list(
    options: BlobListOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<BlobListResult> {
    const { log } = (await this.logCtx(args, "list", true)).for(this.list);
    log.verbose("Listing blobs");
    const prefix = options.prefix
      ? this.physicalKey(options.prefix)
      : this.config.prefix?.replace(/^\/+|\/+$/g, "") || undefined;
    try {
      const items: { key: string; metadata?: BlobMetadata }[] = [];
      const pageSize = options.limit && options.limit > 0 ? options.limit : undefined;
      const iterator = this.client.listBlobsFlat({
        prefix: prefix || undefined,
        includeMetadata: true,
      }).byPage({ continuationToken: options.cursor, maxPageSize: pageSize });
      const page = await iterator.next();
      for (const blob of page.value?.segment.blobItems ?? []) {
        items.push({
          key: blob.name,
          metadata: {
            contentLength: blob.properties.contentLength,
            etag: blob.properties.etag,
            contentType: blob.properties.contentType,
            custom: blob.metadata as Record<string, string> | undefined,
          },
        });
      }
      return { items, cursor: page.value?.continuationToken || undefined };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async url(
    key: BlobKey,
    options: BlobUrlOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<BlobUrlResult> {
    const { log } = (await this.logCtx(args, "url", true)).for(this.url);
    log.verbose(`Building url for blob ${key}`);
    const blobName = this.physicalKey(key);
    const operation = options.operation ?? "get";
    const expiresIn = options.expiresInSeconds ?? 300;
    try {
      const { generateBlobSASQueryParameters, BlobSASPermissions } =
        await import("@azure/storage-blob");
      const blobClient = this.client.getBlobClient(blobName);

      const credential = (this.blobServiceClient as any).credential as
        | StorageSharedKeyCredential
        | undefined;

      let url: string;
      if (credential && typeof (credential as any).accountName === "string") {
        const sasToken = generateBlobSASQueryParameters(
          {
            containerName: this.config.container,
            blobName,
            permissions: BlobSASPermissions.from({
              read: operation === "get",
              create: operation === "put",
              write: operation === "put",
            }),
            startsOn: new Date(),
            expiresOn: new Date(Date.now() + expiresIn * 1000),
            contentType: options.responseContentType ?? options.contentType,
            contentDisposition: options.responseContentDisposition,
          },
          credential
        ).toString();
        url = `${blobClient.url}?${sasToken}`;
      } else {
        const startsOn = new Date(Date.now() - 5 * 60 * 1000);
        const expiresOn = new Date(Date.now() + expiresIn * 1000);
        const delegationKey = await this.blobServiceClient.getUserDelegationKey(
          startsOn,
          expiresOn
        );
        const accountName = this.config.accountName || new URL(this.blobServiceClient.url).hostname.split(".")[0];
        const sasToken = generateBlobSASQueryParameters(
          {
            containerName: this.config.container,
            blobName,
            permissions: BlobSASPermissions.from({
              read: operation === "get",
              create: operation === "put",
              write: operation === "put",
            }),
            startsOn,
            expiresOn,
            contentType: options.responseContentType ?? options.contentType,
            contentDisposition: options.responseContentDisposition,
          },
          delegationKey,
          accountName
        ).toString();
        url = `${blobClient.url}?${sasToken}`;
      }

      return {
        url,
        method: operation === "put" ? "PUT" : "GET",
        expiresAt: new Date(Date.now() + expiresIn * 1000),
        headers: options.contentType
          ? { "Content-Type": options.contentType }
          : undefined,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  protected parseError(error: unknown): Error {
    const err = error as Error;
    if (
      err instanceof NotFoundError ||
      err instanceof ConflictError ||
      err instanceof AuthorizationError ||
      err instanceof ForbiddenError ||
      err instanceof ValidationError ||
      err instanceof ConnectionError ||
      err instanceof UnsupportedError ||
      err instanceof InternalError
    ) {
      return err;
    }
    const message = err.message || "Unknown error";
    const lower = message.toLowerCase();
    const statusCode =
      (err as any)?.statusCode || (err as any)?.$metadata?.httpStatusCode;
    const code = (err as any)?.code;

    if (
      lower.includes("blobnotfound") ||
      statusCode === 404 ||
      lower.includes("not found") ||
      code === "BlobNotFound"
    ) {
      return new NotFoundError(err);
    }
    if (
      statusCode === 409 ||
      statusCode === 412 ||
      lower.includes("conflict") ||
      lower.includes("already exists")
    ) {
      return new ConflictError(err);
    }
    if (statusCode === 401 || lower.includes("unauthorized")) {
      return new AuthorizationError(err);
    }
    if (
      statusCode === 403 ||
      lower.includes("permission") ||
      lower.includes("forbidden")
    ) {
      return new ForbiddenError(err);
    }
    if (statusCode === 429 || lower.includes("rate limit")) {
      return new ConflictError(err);
    }
    if (
      statusCode === 503 ||
      lower.includes("timeout") ||
      lower.includes("unavailable") ||
      lower.includes("connection")
    ) {
      return new ConnectionError(err);
    }
    return new InternalError(err);
  }
}
