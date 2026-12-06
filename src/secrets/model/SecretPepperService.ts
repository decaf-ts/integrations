import {
  ClientBasedService,
  Condition,
  ContextualArgs,
  OrderDirection,
  Repository,
} from "@decaf-ts/core";
import { ValidationError } from "@decaf-ts/db-decorators";
import { CryptoService } from "@decaf-ts/crypto/integration/services/crypto";
import { getCrypto } from "@decaf-ts/crypto/common";
import { SecretError } from "../core/SecretErrors";
import type { SecretServiceConfig } from "../core/SecretTypes";
import type { PepperMaterial } from "../core/SecretKdf";
import { SecretPepper, SecretPepperScope } from "./SecretPepper";

export interface SecretPepperServiceConfig extends SecretServiceConfig {
  provider: "model";
  keySecret: string;
  keyId?: string;
  scope?: SecretPepperScope;
  tenantId?: string;
}

const DEFAULT_PEPPER_KEY_ID = "pepper-default-key";
const PEPPER_BYTES = 32;

export class SecretPepperService extends ClientBasedService<
  Repository<SecretPepper, any>,
  SecretPepperServiceConfig
> {
  readonly provider = "model";
  private cryptoService?: CryptoService;

  async initialize(...args: ContextualArgs<any>): Promise<{
    config: SecretPepperServiceConfig;
    client: Repository<SecretPepper, any>;
  }> {
    const config = args[0] as SecretPepperServiceConfig | undefined;
    if (!config || !config.keySecret) {
      throw new ValidationError(
        "Secret pepper service requires a pepper keySecret"
      );
    }
    const repository =
      (args[1] as Repository<SecretPepper, any> | undefined) ??
      Repository.forModel<SecretPepper, Repository<SecretPepper, any>>(
        SecretPepper
      );
    this.cryptoService = new CryptoService();
    await this.cryptoService.boot({});
    return {
      config: {
        provider: "model",
        keySecret: config.keySecret,
        keyId: config.keyId ?? DEFAULT_PEPPER_KEY_ID,
        scope: config.scope ?? "global",
        tenantId: config.tenantId,
      },
      client: repository,
    };
  }

  async getActive(
    options: { scope?: SecretPepperScope; tenantId?: string } = {},
    ...args: any[]
  ): Promise<PepperMaterial> {
    const scope = options.scope ?? this.config.scope ?? "global";
    const tenantId =
      scope === "tenant"
        ? (options.tenantId ?? this.config.tenantId)
        : undefined;
    if (scope === "tenant" && !tenantId) {
      throw new ValidationError(
        "Tenant-scoped secret peppers require a tenantId"
      );
    }
    let condition = Condition.attr<SecretPepper>("enabled").eq(true);
    condition = condition.and(
      Condition.attr<SecretPepper>("active").eq(true)
    );
    condition = condition.and(Condition.attr<SecretPepper>("scope").eq(scope));
    if (tenantId) {
      condition = condition.and(
        Condition.attr<SecretPepper>("tenantId").eq(tenantId)
      );
    }
    const rows: SecretPepper[] = (
      await this.client
        .select()
        .where(condition)
        .orderBy(["version", OrderDirection.DSC])
        .execute(...args)
    ).filter((row) => this.matchesTenant(row, tenantId));
    const row = rows[0];
    if (row) return this.materialize(row);
    return this.create({ scope, tenantId }, ...args);
  }

  async getById(
    pepperId: string,
    ...args: any[]
  ): Promise<PepperMaterial> {
    let row: SecretPepper;
    try {
      row = await this.client.read(pepperId, ...args);
    } catch (error) {
      throw new SecretError(
        "SECRET_PEPPER_MISSING",
        `Secret pepper '${pepperId}' referenced by the ciphertext is missing`,
        error as Error
      );
    }
    if (row.enabled === false) {
      throw new SecretError(
        "SECRET_PEPPER_MISSING",
        `Secret pepper '${pepperId}' referenced by the ciphertext is disabled`
      );
    }
    return this.materialize(row);
  }

  async create(
    options: { scope?: SecretPepperScope; tenantId?: string } = {},
    ...args: any[]
  ): Promise<PepperMaterial> {
    const scope = options.scope ?? this.config.scope ?? "global";
    const tenantId =
      scope === "tenant"
        ? (options.tenantId ?? this.config.tenantId)
        : undefined;
    if (scope === "tenant" && !tenantId) {
      throw new ValidationError(
        "Tenant-scoped secret peppers require a tenantId"
      );
    }
    const version = await this.nextVersion(scope, tenantId, ...args);
    const value = await this.generatePepper();
    const encrypted = await this.crypto.encrypt(
      value,
      this.config.keySecret
    );
    const row = new SecretPepper({
      scope,
      tenantId,
      version,
      encryptedValue: encrypted.encryptedData,
      encryption: {
        keyId: this.config.keyId ?? DEFAULT_PEPPER_KEY_ID,
        iv: encrypted.iv,
        salt: encrypted.salt,
      },
      active: true,
      enabled: true,
    });
    const created = await this.client.create(row, ...args);
    return this.materialize(created);
  }

  async rotate(
    options: { scope?: SecretPepperScope; tenantId?: string } = {},
    ...args: any[]
  ): Promise<PepperMaterial> {
    const active = await this.getActive(options, ...args).catch(
      () => undefined
    );
    if (active) {
      const row = await this.client.read(active.id, ...args);
      row.active = false;
      row.rotatedAt = new Date();
      await this.client.update(row, ...args);
    }
    return this.create(options, ...args);
  }

  async list(...args: any[]): Promise<SecretPepper[]> {
    return this.client
      .select()
      .where(Condition.attr<SecretPepper>("enabled").eq(true))
      .execute(...args);
  }

  private async nextVersion(
    scope: SecretPepperScope,
    tenantId: string | undefined,
    ...args: any[]
  ): Promise<string> {
    let condition = Condition.attr<SecretPepper>("scope").eq(scope);
    if (tenantId) {
      condition = condition.and(
        Condition.attr<SecretPepper>("tenantId").eq(tenantId)
      );
    }
    const rows: SecretPepper[] = (
      await this.client.select().where(condition).execute(...args)
    ).filter((row) => this.matchesTenant(row, tenantId));
    const highest = rows.reduce((max, row) => {
      const value = Number.parseInt(row.version, 10);
      return Number.isFinite(value) && value > max ? value : max;
    }, 0);
    return String(highest + 1);
  }

  private matchesTenant(
    row: SecretPepper,
    tenantId: string | undefined
  ): boolean {
    if (tenantId) return row.tenantId === tenantId;
    return row.tenantId === undefined || row.tenantId === null;
  }

  private async generatePepper(): Promise<string> {
    const crypto = (await getCrypto()) as any;
    return Buffer.from(crypto.randomBytes(PEPPER_BYTES)).toString("base64");
  }

  private async materialize(row: SecretPepper): Promise<PepperMaterial> {
    let value: string;
    try {
      value = await this.crypto.decrypt(
        row.encryptedValue,
        this.config.keySecret,
        row.encryption.salt as string
      );
    } catch (error) {
      throw new SecretError(
        "SECRET_PEPPER_MISMATCH",
        `Failed to decrypt secret pepper '${row.id}'`,
        error as Error
      );
    }
    return {
      id: row.id,
      version: row.version,
      value,
      scope: row.scope,
      tenantId: row.tenantId,
    };
  }

  private get crypto(): CryptoService {
    if (!this.cryptoService) {
      throw new SecretError(
        "SECRET_PROVIDER_UNAVAILABLE",
        "Secret pepper service is not initialized"
      );
    }
    return this.cryptoService;
  }
}
