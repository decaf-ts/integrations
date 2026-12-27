/**
 * @module integrations/blob/s3/base-service
 * @summary S3-compatible blob store base implementation.
 * @description Shared CRUD implementation backed by the AWS SDK v3 S3Client, used by
 * the S3, MinIO, and Cloudflare R2 provider services. Deliberately left undecorated:
 * concrete providers are plain classes that consumers construct and boot
 * explicitly (no injectable registration, no `Service.boot` auto-boot), and
 * each extends this base directly instead of stacking on top of one another.
 */
import type { S3Client, S3ClientConfig } from "@aws-sdk/client-s3";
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
import { collectToBuffer, computeSha256, toAsyncIterable } from "../core/BlobValue";
import type {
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
  S3BlobStoreServiceConfig,
} from "../core/BlobTypes";

/**
 * @description Base implementation for S3-compatible blob stores
 * @summary Implements the full blob CRUD API on top of the AWS SDK v3
 * `S3Client` and is shared by the S3, MinIO, and Cloudflare R2 provider
 * services. Deliberately left undecorated: concrete providers are plain
 * classes that consumers construct and boot explicitly, so no injectable
 * registration or `Service.boot` auto-boot applies here.
 * @class S3CompatibleBlobStoreService
 * @memberOf module:integrations/blob/s3/base-service
 */
export abstract class S3CompatibleBlobStoreService extends BlobStoreService<
  S3Client,
  S3BlobStoreServiceConfig
> {
  private s3?: Promise<typeof import("@aws-sdk/client-s3")>;
  private presigner?: Promise<typeof import("@aws-sdk/s3-request-presigner")>;

  /**
   * @description Lazily imports and memoizes the AWS S3 SDK module
   * @summary Reuses one in-flight or resolved import promise and clears it on
   * failure so a later call retries the import.
   * @return {Promise<typeof import("@aws-sdk/client-s3")>} The AWS S3 SDK module namespace
   */
  private loadS3(): Promise<typeof import("@aws-sdk/client-s3")> {
    this.s3 ??= import("@aws-sdk/client-s3").catch((error) => {
      this.s3 = undefined;
      throw error;
    });
    return this.s3;
  }

  /**
   * @description Lazily imports and memoizes the S3 request presigner module
   * @summary Reuses one in-flight or resolved import promise and clears it on
   * failure so a later call retries the import.
   * @return {Promise<typeof import("@aws-sdk/s3-request-presigner")>} The S3 request presigner module namespace
   */
  private loadPresigner(): Promise<
    typeof import("@aws-sdk/s3-request-presigner")
  > {
    this.presigner ??= import("@aws-sdk/s3-request-presigner").catch((error) => {
      this.presigner = undefined;
      throw error;
    });
    return this.presigner;
  }

  /**
   * @description Initializes the S3 client from config or environment
   * @summary Resolves the config via `getConfigFromArgs` (explicit config,
   * then the provider's environment slice). When no config resolves and the
   * arguments carry a decaf `Context` (e.g. an unconfigured optional
   * `blob-minio`/`blob-r2` provider next to `blob-s3`), returns
   * `skipInitialization()` so the context-bearing boot does not throw; an
   * explicit `initialize()` with no resolvable config still throws a
   * `ValidationError`. Requires a `bucket`, lazily loads the AWS S3 SDK to
   * build the `S3Client` (with optional static credentials), stores config and
   * client, and optionally creates the bucket when `autoCreateBucket` is set.
   * @param {...ContextualArgs<any>} args - An optional `S3BlobStoreServiceConfig`, optionally followed by a decaf `Context`
   * @return {Promise<{config: S3BlobStoreServiceConfig, client: S3Client}>} The resolved config and the constructed `S3Client`
   * @throws {InternalError} When a resolved config has no `bucket`
   */
  override async initialize(
    ...args: ContextualArgs<any>
  ): Promise<{
    config: S3BlobStoreServiceConfig;
    client: S3Client;
  }> {
    const { log } = (
      await this.logCtx(args, "initialize", true)
    ).for(this.initialize);
    const config =
      this.getConfigFromArgs<S3BlobStoreServiceConfig>(...args);
    if (!config) {
      return this.skipInitialization() as never;
    }
    if (!config.bucket) {
      throw new InternalError("S3BlobStoreService requires a bucket");
    }

    const clientConfig: S3ClientConfig = {
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      maxAttempts: config.maxRetries,
    };
    if (config.credentials) {
      clientConfig.credentials = {
        accessKeyId: config.credentials.accessKeyId,
        secretAccessKey: config.credentials.secretAccessKey,
        sessionToken: config.credentials.sessionToken,
      };
    }

    const { S3Client } = await this.loadS3();
    const client = new S3Client(clientConfig);
    this._config = config;
    this._client = client;

    if (config.autoCreateBucket) {
      await this.ensureBucket(log);
    }

    log.verbose(`Initialized S3 blob store ${config.sourceId}`);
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
    const objectKey = this.physicalKey(key);

    if (options.ifNotExists) {
      if (await this.has(key)) {
        throw new ConflictError(`Blob already exists: ${key}`);
      }
    }

    const body = await collectToBuffer(value);

    if (options.expectedSha256) {
      const sha256 = await computeSha256(body);
      if (options.expectedSha256 !== sha256) {
        throw new ValidationError(`Checksum mismatch for ${key}`);
      }
    }

    try {
      const { PutObjectCommand } = await this.loadS3();
      const response = await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
          Body: body,
          ContentType: options.contentType,
          Metadata: options.metadata,
          IfNoneMatch: options.ifNotExists ? "*" : undefined,
        })
      );
      const metadata: BlobMetadata = {
        contentType: options.contentType,
        contentLength: body.length,
        etag: response.ETag?.replace(/"/g, ""),
        versionId: response.VersionId,
        custom: options.metadata,
      };
      return {
        key,
        uri: this.uri(key, "s3", response.VersionId ? `versionId=${response.VersionId}` : undefined),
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
    const objectKey = this.physicalKey(key);

    try {
      const { GetObjectCommand } = await this.loadS3();
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
          Range: options.range
            ? `bytes=${options.range.start}-${options.range.end ?? ""}`
            : undefined,
          VersionId: options.versionId,
        })
      );

      const body = response.Body as any;
      const metadata: BlobMetadata = {
        contentType: response.ContentType,
        contentLength: response.ContentLength,
        etag: response.ETag?.replace(/"/g, ""),
        versionId: response.VersionId,
      };

      return {
        key,
        value: toAsyncIterable(body),
        uri: this.uri(key, "s3", response.VersionId ? `versionId=${response.VersionId}` : undefined),
        provider: this.provider,
        sourceId: this.sourceId,
        metadata,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async has(
    key: BlobKey,
    ...args: MaybeContextualArg<any>
  ): Promise<boolean> {
    const { log } = (await this.logCtx(args, "has", true)).for(this.has);
    log.verbose(`Checking blob ${key}`);
    try {
      await this.stat(key);
      return true;
    } catch (error) {
      if (error instanceof NotFoundError) {
        return false;
      }
      throw error;
    }
  }

  async stat(
    key: BlobKey,
    ...args: MaybeContextualArg<any>
  ): Promise<BlobMetadata> {
    const { log } = (await this.logCtx(args, "stat", true)).for(this.stat);
    log.verbose(`Statting blob ${key}`);
    const objectKey = this.physicalKey(key);
    try {
      const { HeadObjectCommand } = await this.loadS3();
      const response = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
        })
      );
      return {
        contentType: response.ContentType,
        contentLength: response.ContentLength,
        etag: response.ETag?.replace(/"/g, ""),
        versionId: response.VersionId,
        custom: response.Metadata,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async delete(
    key: BlobKey,
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { log } = (await this.logCtx(args, "delete", true)).for(this.delete);
    log.verbose(`Deleting blob ${key}`);
    const objectKey = this.physicalKey(key);
    try {
      const { DeleteObjectCommand } = await this.loadS3();
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
        })
      );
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
    const from = this.physicalKey(fromKey);
    const to = this.physicalKey(toKey);
    try {
      const { CopyObjectCommand } = await this.loadS3();
      const response = await this.client.send(
        new CopyObjectCommand({
          Bucket: this.config.bucket,
          CopySource: `${this.config.bucket}/${from}`,
          Key: to,
          ContentType: options.contentType,
          Metadata: options.metadata,
        })
      );
      const metadata: BlobMetadata = {
        contentType: options.contentType,
        etag: response.CopyObjectResult?.ETag?.replace(/"/g, ""),
        versionId: response.VersionId,
        custom: options.metadata,
      };
      return {
        key: toKey,
        uri: this.uri(toKey, "s3"),
        provider: this.provider,
        sourceId: this.sourceId,
        metadata,
      };
    } catch (error) {
      throw this.parseError(error as Error);
    }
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
      const { ListObjectsV2Command } = await this.loadS3();
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.config.bucket,
          Prefix: prefix || undefined,
          MaxKeys: options.limit,
          ContinuationToken: options.cursor,
        })
      );
      const items = (response.Contents ?? []).map((obj) => ({
        key: obj.Key as string,
        metadata: {
          contentLength: obj.Size,
          etag: obj.ETag?.replace(/"/g, ""),
        } as BlobMetadata,
      }));
      return {
        items,
        cursor: response.IsTruncated ? response.NextContinuationToken : undefined,
      };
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
    const objectKey = this.physicalKey(key);
    const operation = options.operation ?? "get";
    const expiresIn = options.expiresInSeconds ?? 300;
    try {
      const sdk = await this.loadS3();
      const command =
        operation === "put"
          ? new sdk.PutObjectCommand({
              Bucket: this.config.bucket,
              Key: objectKey,
              ContentType: options.contentType,
              Metadata: options.metadata,
            })
          : new sdk.GetObjectCommand({
              Bucket: this.config.bucket,
              Key: objectKey,
              ResponseContentDisposition: options.responseContentDisposition,
              ResponseContentType: options.responseContentType,
            });
      const { getSignedUrl } = await this.loadPresigner();
      const url = await getSignedUrl(this.client, command, { expiresIn });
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
    const message = err.message || err.name || "Unknown error";
    const lower = message.toLowerCase();
    const name = (err as any).name || "";
    const statusCode = (err as any)?.$metadata?.httpStatusCode;

    if (
      name === "NotFound" ||
      name === "NoSuchKey" ||
      statusCode === 404 ||
      lower.includes("not found") ||
      lower.includes("nosuchkey")
    ) {
      return new NotFoundError(err);
    }

    if (
      name === "BucketAlreadyExists" ||
      name === "BucketAlreadyOwnedByYou" ||
      statusCode === 412 ||
      statusCode === 409 ||
      lower.includes("already exists") ||
      lower.includes("conflict")
    ) {
      return new ConflictError(err);
    }

    if (statusCode === 401 || lower.includes("unauthorized")) {
      return new AuthorizationError(err);
    }

    if (statusCode === 403 || lower.includes("permission") || lower.includes("forbidden")) {
      return new ForbiddenError(err);
    }

    if (statusCode === 429 || lower.includes("rate limit")) {
      return new ConflictError(err);
    }

    if (statusCode === 503 || lower.includes("timeout") || lower.includes("unavailable") || lower.includes("connection")) {
      return new ConnectionError(err);
    }

    return new InternalError(err);
  }

  private async ensureBucket(log: any): Promise<void> {
    try {
      const { CreateBucketCommand } = await this.loadS3();
      await this.client.send(
        new CreateBucketCommand({ Bucket: this.config.bucket })
      );
      log.verbose(`Created bucket ${this.config.bucket}`);
    } catch (error) {
      const name = (error as any)?.name || "";
      if (
        name === "BucketAlreadyExists" ||
        name === "BucketAlreadyOwnedByYou" ||
        (error as any)?.$metadata?.httpStatusCode === 409
      ) {
        log.verbose(`Bucket ${this.config.bucket} already exists`);
        return;
      }
      throw this.parseError(error as Error);
    }
  }
}
