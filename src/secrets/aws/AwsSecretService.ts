import type {
  SecretsManagerClient,
  GetSecretValueCommandInput,
  PutSecretValueCommandInput,
  DeleteSecretCommandInput,
  ListSecretsCommandInput,
  DescribeSecretCommandInput,
} from "@aws-sdk/client-secrets-manager";
import {
  AuthorizationError,
  type MaybeContextualArg,
} from "@decaf-ts/core";
import {
  ClientBasedSecretService,
  SecretProvider,
  SecretName,
  SecretPayload,
  SecretReference,
  SecretMetadata,
} from "../../secrets/core";
import {
  StoreSecretOptions,
  RetrieveSecretOptions,
  DeleteSecretOptions,
  ListSecretsOptions,
} from "../../secrets/core";
import { validateSecretName, normalizeSecretName } from "../../secrets/core";
import {
  serializeSecretPayload,
  deserializeSecretPayload,
  type SerializedSecretPayload,
} from "../../secrets/core";
import { AwsSecretServiceConfig } from "./AwsSecretServiceConfig";
import { AwsSecretEnvironment } from "./AwsSecretEnvironment";
import { envString } from "../../shared/environmentValue";
import {
  BadRequestError,
  BaseError,
  ConflictError,
  InternalError,
  NotFoundError,
} from "@decaf-ts/db-decorators";

export class AwsSecretService extends ClientBasedSecretService<
  SecretsManagerClient,
  AwsSecretServiceConfig
> {
  constructor() {
    super();
  }

  private aws?: Promise<typeof import("@aws-sdk/client-secrets-manager")>;

  private loadAws(): Promise<
    typeof import("@aws-sdk/client-secrets-manager")
  > {
    this.aws ??= import("@aws-sdk/client-secrets-manager").catch((error) => {
      this.aws = undefined;
      throw error;
    });
    return this.aws;
  }

  get provider(): SecretProvider {
    return "aws-secrets-manager";
  }

  protected configFromEnvironment(): AwsSecretServiceConfig | undefined {
    const env = AwsSecretEnvironment.secrets.aws;
    const region = envString(env?.region);
    if (!region) return undefined;
    const accessKeyId = envString(env.credentials?.accessKeyId);
    return {
      provider: "aws-secrets-manager",
      region,
      endpoint: envString(env.endpoint),
      keyId: envString(env.keyId),
      credentials: accessKeyId
        ? {
            accessKeyId,
            secretAccessKey: envString(env.credentials?.secretAccessKey) as string,
            sessionToken: envString(env.credentials?.sessionToken),
          }
        : undefined,
    };
  }

  async initialize(
    ...args: MaybeContextualArg<any>
  ): Promise<{ config: AwsSecretServiceConfig; client: SecretsManagerClient }> {
    const { log } = (await this.logCtx(args, "initialize", true)).for(
      this.initialize
    );
    const config = this.getConfigFromArgs<AwsSecretServiceConfig>(...args);
    const { SecretsManagerClient } = await this.loadAws();
    const client = new SecretsManagerClient({
      region: config.region,
      credentials: config.credentials,
      endpoint: config.endpoint,
    });
    this._config = config;
    this._client = client;
    log.verbose("Initialized AWS Secrets Manager client");
    return { config, client };
  }

  async store<T extends SecretPayload = SecretPayload>(
    name: SecretName,
    value: T,
    options: StoreSecretOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<SecretReference> {
    const { log } = (await this.logCtx(args, "store", true)).for(this.store);
    log.verbose(`Storing secret ${name}`);

    try {
      validateSecretName(name);
    } catch (error) {
      throw this.parseError(error as Error);
    }

    const normalizedName = normalizeSecretName(name);
    const serialized = serializeSecretPayload(value);
    const secretString = JSON.stringify(serialized);
    const { CreateSecretCommand, PutSecretValueCommand } = await this.loadAws();

    try {
      await this.client.send(
        new CreateSecretCommand({
          Name: normalizedName,
          SecretString: secretString,
        })
      );
    } catch (error: any) {
      if (error?.name === "ResourceExistsException") {
        try {
          const input: PutSecretValueCommandInput = {
            SecretId: normalizedName,
            SecretString: secretString,
          };
          await this.client.send(new PutSecretValueCommand(input));
        } catch (putError) {
          throw this.parseError(putError as Error);
        }
      } else {
        throw this.parseError(error as Error);
      }
    }

    return {
      provider: this.provider,
      name: normalizedName,
      version: options.version,
    };
  }

  async retrieve<T extends SecretPayload = SecretPayload>(
    nameOrRef: SecretName | SecretReference,
    options: RetrieveSecretOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<T> {
    const { log } = (await this.logCtx(args, "retrieve", true)).for(
      this.retrieve
    );
    const nameStr = typeof nameOrRef === "string" ? nameOrRef : nameOrRef.name;
    log.verbose(`Retrieving secret ${nameStr}`);

    let name: string;
    let versionStage: string | undefined;

    if (typeof nameOrRef === "string") {
      name = nameOrRef;
      versionStage = options.version;
    } else {
      name = nameOrRef.name;
      versionStage = nameOrRef.version;
    }

    try {
      validateSecretName(name);
    } catch (error) {
      throw this.parseError(error as Error);
    }

    const normalizedName = normalizeSecretName(name);

    const input: GetSecretValueCommandInput = {
      SecretId: normalizedName,
    };

    if (versionStage) {
      input.VersionStage = versionStage;
    }

    let payload: SerializedSecretPayload;
    try {
      const { GetSecretValueCommand } = await this.loadAws();
      const response = await this.client.send(new GetSecretValueCommand(input));
      if (response.SecretString !== undefined) {
        payload = JSON.parse(response.SecretString) as SerializedSecretPayload;
      } else {
        throw new NotFoundError(
          `No secret value found for "${normalizedName}"`
        );
      }
    } catch (error) {
      throw this.parseError(error as Error);
    }

    return deserializeSecretPayload(payload) as T;
  }

  async delete(
    nameOrRef: SecretName | SecretReference,
    options: DeleteSecretOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<void> {
    const { log } = (await this.logCtx(args, "delete", true)).for(this.delete);
    const nameStr = typeof nameOrRef === "string" ? nameOrRef : nameOrRef.name;
    log.verbose(`Deleting secret ${nameStr}`);

    let name: string;

    if (typeof nameOrRef === "string") {
      name = nameOrRef;
    } else {
      name = nameOrRef.name;
    }

    try {
      validateSecretName(name);
    } catch (error) {
      throw this.parseError(error as Error);
    }

    const normalizedName = normalizeSecretName(name);

    const input: DeleteSecretCommandInput = {
      SecretId: normalizedName,
      ForceDeleteWithoutRecovery: options.force ?? false,
    };

    try {
      const { DeleteSecretCommand } = await this.loadAws();
      await this.client.send(new DeleteSecretCommand(input));
    } catch (error) {
      throw this.parseError(error as Error);
    }
  }

  async exists(
    nameOrRef: SecretName | SecretReference,
    ...args: MaybeContextualArg<any>
  ): Promise<boolean> {
    const { log } = (await this.logCtx(args, "exists", true)).for(this.exists);
    const nameStr = typeof nameOrRef === "string" ? nameOrRef : nameOrRef.name;
    log.verbose(`Checking if secret ${nameStr} exists`);

    let name: string;

    if (typeof nameOrRef === "string") {
      name = nameOrRef;
    } else {
      name = nameOrRef.name;
    }

    try {
      validateSecretName(name);
    } catch (error) {
      throw this.parseError(error as Error);
    }

    const normalizedName = normalizeSecretName(name);

    const input: DescribeSecretCommandInput = {
      SecretId: normalizedName,
    };

    try {
      const { DescribeSecretCommand } = await this.loadAws();
      await this.client.send(new DescribeSecretCommand(input));
      return true;
    } catch (error) {
      const err = error as Error;
      if (
        err.name === "ResourceNotFoundException" ||
        err.message.toLowerCase().includes("not found") ||
        err.message.includes("404")
      ) {
        return false;
      }
      throw this.parseError(err);
    }
  }

  async list(
    options: ListSecretsOptions = {},
    ...args: MaybeContextualArg<any>
  ): Promise<SecretMetadata[]> {
    const { log } = (await this.logCtx(args, "list", true)).for(this.list);
    log.verbose("Listing secrets");

    const result: SecretMetadata[] = [];

    let nextToken: string | undefined;

    do {
      const input: ListSecretsCommandInput = {
        NextToken: nextToken,
        MaxResults: options.limit ?? 50,
      };

      try {
        const { ListSecretsCommand } = await this.loadAws();
        const response = await this.client.send(new ListSecretsCommand(input));
        nextToken = response.NextToken;

        if (response.SecretList) {
          for (const secret of response.SecretList) {
            if (secret.Name) {
              result.push({
                provider: this.provider,
                name: secret.Name,
                version: secret.LastChangedDate ? undefined : undefined,
                createdAt: secret.CreatedDate,
                updatedAt: secret.LastChangedDate,
                enabled: true,
                tags: secret.Tags?.reduce<Record<string, string>>(
                  (
                    acc: Record<string, string>,
                    tag: { Key?: string; Value?: string }
                  ) => {
                    if (tag.Key && tag.Value) {
                      acc[tag.Key] = tag.Value;
                    }
                    return acc;
                  },
                  {}
                ),
              });
            }
          }
        }
      } catch (error) {
        throw this.parseError(error as Error);
      }
    } while (nextToken);

    return result;
  }

  async metadata(
    nameOrRef: SecretName | SecretReference,
    ...args: MaybeContextualArg<any>
  ): Promise<SecretMetadata | undefined> {
    const { log } = (await this.logCtx(args, "metadata", true)).for(
      this.metadata
    );
    const nameStr = typeof nameOrRef === "string" ? nameOrRef : nameOrRef.name;
    log.verbose(`Getting metadata for secret ${nameStr}`);

    let name: string;

    if (typeof nameOrRef === "string") {
      name = nameOrRef;
    } else {
      name = nameOrRef.name;
    }

    try {
      validateSecretName(name);
    } catch (error) {
      throw this.parseError(error as Error);
    }

    const normalizedName = normalizeSecretName(name);

    const input: DescribeSecretCommandInput = {
      SecretId: normalizedName,
    };

    try {
      const { DescribeSecretCommand } = await this.loadAws();
      const response = await this.client.send(new DescribeSecretCommand(input));

      if (!response.Name) {
        return undefined;
      }

      const meta: SecretMetadata = {
        provider: this.provider,
        name: response.Name,
        createdAt: response.CreatedDate,
        updatedAt: response.LastChangedDate,
        enabled: true,
        tags: response.Tags?.reduce<Record<string, string>>(
          (
            acc: Record<string, string>,
            tag: { Key?: string; Value?: string }
          ) => {
            if (tag.Key && tag.Value) {
              acc[tag.Key] = tag.Value;
            }
            return acc;
          },
          {}
        ),
      };

      return meta;
    } catch (error) {
      const err = error as Error;
      if (
        err.name === "ResourceNotFoundException" ||
        err.message.toLowerCase().includes("not found") ||
        err.message.includes("404")
      ) {
        return undefined;
      }
      throw this.parseError(err);
    }
  }

  protected parseError(error: unknown): Error {
    const err = error as Error;
    if (err instanceof BaseError) return err;
    const message = err.message || err.name || "Unknown error";
    const lowerMessage = message.toLowerCase();

    if (
      err.name === "ResourceNotFoundException" ||
      lowerMessage.includes("not found") ||
      lowerMessage.includes("can't find") ||
      lowerMessage.includes("404")
    ) {
      return new NotFoundError(err);
    }

    if (
      err.name === "ResourceExistsException" ||
      lowerMessage.includes("already exists") ||
      lowerMessage.includes("conflict") ||
      lowerMessage.includes("409")
    ) {
      return new ConflictError(err);
    }

    if (lowerMessage.includes("disabled") || lowerMessage.includes("403")) {
      return new NotFoundError(err);
    }

    if (lowerMessage.includes("unauthorized") || lowerMessage.includes("401")) {
      return new NotFoundError(err);
    }

    if (lowerMessage.includes("permission") || lowerMessage.includes("403")) {
      return new AuthorizationError(err);
    }

    if (lowerMessage.includes("rate limit") || lowerMessage.includes("429")) {
      return new BadRequestError(err);
    }

    if (
      lowerMessage.includes("provider") ||
      lowerMessage.includes("unavailable") ||
      lowerMessage.includes("connection") ||
      lowerMessage.includes("timeout")
    ) {
      return new InternalError(err);
    }

    return new InternalError(err);
  }
}
