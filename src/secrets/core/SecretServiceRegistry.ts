import { SecretError } from "./SecretErrors";
import { SecretProvider } from "./SecretTypes";

export interface SecretServiceLike {
  readonly provider?: SecretProvider | string;
  store?(
    name: string,
    value: unknown,
    options?: Record<string, unknown>,
    ...args: any[]
  ): Promise<unknown>;
  retrieve?(
    nameOrRef: string | { name: string; version?: string },
    options?: Record<string, unknown>,
    ...args: any[]
  ): Promise<unknown>;
  delete?(
    nameOrRef: string | { name: string; version?: string },
    options?: Record<string, unknown>,
    ...args: any[]
  ): Promise<void>;
  exists?(
    nameOrRef: string | { name: string; version?: string },
    options?: Record<string, unknown>,
    ...args: any[]
  ): Promise<boolean>;
  rotate?(
    nameOrRef: string | { name: string; version?: string },
    value: unknown,
    options?: Record<string, unknown>,
    ...args: any[]
  ): Promise<unknown>;
}

export type SecretServiceFactory = () =>
  | SecretServiceLike
  | Promise<SecretServiceLike>;

export type SecretUsage = "user" | "infra";

export const DEFAULT_SECRET_PROVIDER_BY_USAGE: Record<
  SecretUsage,
  SecretProvider
> = {
  user: "model",
  infra: "filesystem",
};

export class SecretServiceRegistry {
  private readonly services = new Map<string, SecretServiceLike>();
  private readonly factories = new Map<string, SecretServiceFactory>();

  register(service: SecretServiceLike & { provider: string }): this {
    this.services.set(service.provider, service);
    return this;
  }

  registerFactory(
    provider: SecretProvider | string,
    factory: SecretServiceFactory
  ): this {
    this.factories.set(provider, factory);
    return this;
  }

  has(provider: SecretProvider | string): boolean {
    return this.services.has(provider) || this.factories.has(provider);
  }

  providers(): string[] {
    return Array.from(
      new Set([...this.services.keys(), ...this.factories.keys()])
    ).sort();
  }

  async resolve(provider: SecretProvider | string): Promise<SecretServiceLike> {
    const registered = this.services.get(provider);
    if (registered) return registered;
    const factory = this.factories.get(provider);
    if (!factory) {
      throw new SecretError(
        "SECRET_PROVIDER_UNREGISTERED",
        `No secret service is registered for provider '${provider}'`
      );
    }
    const created = await factory();
    this.services.set(provider, created);
    return created;
  }
}

export function createSecretServiceRegistry(
  services: Array<SecretServiceLike & { provider: string }>
): SecretServiceRegistry {
  const registry = new SecretServiceRegistry();
  for (const service of services) registry.register(service);
  return registry;
}

export interface SecretProviderResolutionOptions {
  usage?: SecretUsage;
  credentialType?: string;
  overrides?: Record<string, SecretProvider | string>;
  defaultProvider?: SecretProvider | string;
}

export function resolveSecretProviderFor(
  options: SecretProviderResolutionOptions = {}
): SecretProvider | string {
  const { usage = "user", credentialType, overrides, defaultProvider } =
    options;
  if (credentialType && overrides && overrides[credentialType]) {
    return overrides[credentialType];
  }
  if (defaultProvider) return defaultProvider;
  return DEFAULT_SECRET_PROVIDER_BY_USAGE[usage];
}
