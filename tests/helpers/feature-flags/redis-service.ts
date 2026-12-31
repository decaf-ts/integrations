import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  Repository,
  type Repository as RepositoryType,
} from "@decaf-ts/core";
import {
  EnvironmentFeatureFlagReader,
  FeatureFlag,
  FeatureFlagAccess,
  FeatureFlagService,
  type FeatureFlagServiceConfig,
} from "../../../src/feature-flags";
import type { RedisAdapter } from "../../../src/redis";
import {
  cleanupRedisTestResources,
  setupRedisAdapter,
  type RedisTestResources,
} from "../redis";

let counter = 0;

function uniqueSuffix(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid}-${counter}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export interface FeatureFlagRedisResources {
  redis: RedisTestResources;
  adapter: RedisAdapter;
  prefix: string;
  url: string;
  featureRepository: RepositoryType<FeatureFlag, RedisAdapter>;
  accessRepository: RepositoryType<FeatureFlagAccess, RedisAdapter>;
  service: FeatureFlagService;
  options: FeatureFlagServiceConfig;
}

export interface SetupFeatureFlagRedisOptions
  extends Omit<FeatureFlagServiceConfig, "repository"> {
  prefix?: string;
  initialFlags?: Partial<FeatureFlag>[];
  initialAccess?: Partial<FeatureFlagAccess>[];
  seedViaRepository?: boolean;
}

export class StaticFeatureFlagReader extends EnvironmentFeatureFlagReader {
  constructor(private readonly registry: Record<string, unknown>) {
    super();
  }

  override async read() {
    return { ...this.registry } as any;
  }
}

/**
 * Boots a real RedisAdapter with a unique key namespace, builds real decaf
 * repositories for `FeatureFlag`/`FeatureFlagAccess`, and initializes a fresh
 * `FeatureFlagService` against them. Every resource is torn down by
 * `cleanupFeatureFlagRedisResources`.
 */
export async function setupFeatureFlagRedisService(
  options: SetupFeatureFlagRedisOptions = {}
): Promise<FeatureFlagRedisResources> {
  Injectables.setRegistry(Injectables.clone());
  const {
    prefix = "feature-flags",
    initialFlags = [],
    initialAccess = [],
    seedViaRepository = true,
    ...serviceOptions
  } = options;
  const redis = await setupRedisAdapter(
    uniqueSuffix(prefix),
    uniqueSuffix(`redis-ff-${prefix}`)
  );
  const adapter = redis.adapter;
  const featureRepository = new Repository(adapter, FeatureFlag, true);
  const accessRepository = new Repository(adapter, FeatureFlagAccess, true);
  const service = new FeatureFlagService();
  (service as any).accessRepository = accessRepository;

  const config: FeatureFlagServiceConfig = {
    ...serviceOptions,
    repository: featureRepository,
  };
  const { config: effectiveConfig } = await service.initialize(config);

  if (seedViaRepository) {
    for (const flag of initialFlags) {
      await service.create(new FeatureFlag(flag));
    }
    for (const access of initialAccess) {
      await accessRepository.create(new FeatureFlagAccess(access));
    }
    if (initialFlags.length > 0) {
      await service.refreshNow("manual");
    }
  }

  return {
    redis,
    adapter,
    prefix: redis.prefix,
    url: redis.url,
    featureRepository,
    accessRepository,
    service,
    options: effectiveConfig,
  };
}

async function deleteTestKeys(url: string, prefix: string): Promise<void> {
  const redis = (await import("redis")) as {
    createClient?: (options?: { url?: string }) => {
      connect(): Promise<unknown>;
      keys(pattern: string): Promise<string[]>;
      del(keys: string[]): Promise<number>;
      quit(): Promise<unknown>;
    };
  };
  if (typeof redis.createClient !== "function") return;
  const client = redis.createClient({ url });
  await client.connect();
  try {
    const keys = await client.keys(`${prefix}*`);
    if (keys.length) await client.del(keys);
  } finally {
    await client.quit();
  }
}

export async function cleanupFeatureFlagRedisResources(
  resources: FeatureFlagRedisResources | undefined
): Promise<void> {
  if (!resources) return;
  try {
    resources.service.stopPolling();
  } catch {
    // polling already stopped or adapter already closed
  }
  let deleted = false;
  try {
    const client = resources.adapter.client;
    const keys = await client.keys(`${resources.prefix}*`);
    if (keys.length) await client.del(keys);
    deleted = true;
  } catch {
    // The adapter may already be shut down by an outage test; clean with a
    // fresh client bound to the same unique namespace below.
  }
  if (!deleted) {
    try {
      await deleteTestKeys(resources.url, resources.prefix);
    } catch {
      // best-effort; the unique namespace was already isolated for this test
    }
  }
  try {
    await cleanupRedisTestResources(resources.redis);
  } catch {
    // adapter shutdown is best-effort; cleanupRedisTestResources already
    // attempts key removal and shutdown.
  }
}
