/**
 * @module integrations/tests/integration/feature-flags-persistence
 * @summary Real persistence coverage for FeatureFlag/FeatureFlagAccess.
 * @description Applies the feature-flag SQL migration fixture to a throwaway
 * Postgres 16 database (constraints, idempotent replay, round-trip) and
 * exercises the real decaf repository path: `FeatureFlagService` and
 * `RepositoryFeatureFlagProvider` over a `RedisAdapter` against DragonflyDB.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Condition } from "@decaf-ts/core";
import { InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import { Injectables } from "@decaf-ts/injectable-decorators";
import {
  EnvironmentFeatureFlagProvider,
  FeatureFlag,
  FeatureFlagAccess,
  RepositoryFeatureFlagProvider,
} from "../../src/feature-flags";
import {
  applyFeatureFlagsMigration,
  closeFeatureFlagsThrowawayDatabase,
  createFeatureFlagsThrowawayDatabase,
  type FeatureFlagsPostgresResources,
} from "../helpers/feature-flags/postgres";
import {
  cleanupFeatureFlagRedisResources,
  setupFeatureFlagRedisService,
  StaticFeatureFlagReader,
  type FeatureFlagRedisResources,
  type SetupFeatureFlagRedisOptions,
} from "../helpers/feature-flags/redis-service";
import { waitFor } from "../helpers/feature-flags/async";

jest.setTimeout(60_000);

const enabledCondition = () =>
  Condition.attr<FeatureFlag>("enabled").eq(true);

describe("FeatureFlag/FeatureFlagAccess SQL migration fixture on Postgres 16", () => {
  let resources: FeatureFlagsPostgresResources;
  const client = () => resources.client;

  beforeAll(async () => {
    resources = await createFeatureFlagsThrowawayDatabase("ffschema");
    await applyFeatureFlagsMigration(resources.client);
  });

  beforeEach(async () => {
    await client().query(
      "TRUNCATE feature_flag_access, feature_flags RESTART IDENTITY"
    );
  });

  afterAll(async () => {
    await closeFeatureFlagsThrowawayDatabase(resources);
  });

  it("creates feature_flags and feature_flag_access tables matching the models", async () => {
    const columns = await client().query(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name IN ('feature_flags', 'feature_flag_access')
       ORDER BY table_name, ordinal_position`
    );
    const byTable = new Map<string, Record<string, any>>();
    for (const row of columns.rows) {
      if (!byTable.has(row.table_name)) byTable.set(row.table_name, {});
      byTable.get(row.table_name)![row.column_name] = row;
    }

    const flags = byTable.get("feature_flags")!;
    expect(Object.keys(flags).sort()).toEqual(
      [
        "id",
        "key",
        "enabled",
        "description",
        "scope",
        "metadata",
        "config",
        "createdBy",
        "updatedBy",
        "createdAt",
        "updatedAt",
      ].sort()
    );
    expect(flags.id).toMatchObject({
      data_type: "uuid",
      is_nullable: "NO",
    });
    expect(flags.key).toMatchObject({
      data_type: "text",
      is_nullable: "NO",
    });
    expect(flags.enabled).toMatchObject({
      data_type: "boolean",
      is_nullable: "NO",
    });
    expect(flags.metadata.data_type).toBe("jsonb");
    expect(flags.config.data_type).toBe("jsonb");
    expect(flags.createdAt.data_type).toBe("timestamp with time zone");
    expect(flags.updatedAt.data_type).toBe("timestamp with time zone");

    const access = byTable.get("feature_flag_access")!;
    expect(Object.keys(access).sort()).toEqual(
      [
        "id",
        "featureKey",
        "subjectType",
        "subjectKey",
        "enabled",
        "metadata",
        "createdBy",
        "updatedBy",
        "createdAt",
        "updatedAt",
      ].sort()
    );
    expect(access.id).toMatchObject({
      data_type: "uuid",
      is_nullable: "NO",
    });
    for (const required of ["featureKey", "subjectType", "subjectKey"]) {
      expect(access[required]).toMatchObject({
        data_type: "text",
        is_nullable: "NO",
      });
    }

    const indexes = await client().query(
      `SELECT tablename, indexname, indexdef FROM pg_indexes
       WHERE tablename IN ('feature_flags', 'feature_flag_access')`
    );
    const flagIndexes = indexes.rows.filter(
      (row) => row.tablename === "feature_flags"
    );
    expect(
      flagIndexes.some(
        (row) =>
          /UNIQUE INDEX/.test(row.indexdef) && /\(key\)/.test(row.indexdef)
      )
    ).toBe(true);
    const pkConstraints = await client().query(
      `SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE contype = 'p'
         AND conrelid::regclass::text IN ('feature_flags', 'feature_flag_access')`
    );
    const flagPk = pkConstraints.rows.find(
      (row) => row.table_name === "feature_flags"
    );
    expect(flagPk?.definition).toMatch(/PRIMARY KEY \(id\)/);
    const accessPk = pkConstraints.rows.find(
      (row) => row.table_name === "feature_flag_access"
    );
    expect(accessPk?.definition).toMatch(/PRIMARY KEY \(id\)/);

    const accessIndexes = indexes.rows.filter(
      (row) => row.tablename === "feature_flag_access"
    );
    expect(
      accessIndexes.some((row) => /\(("?)featureKey("?)\)/.test(row.indexdef))
    ).toBe(true);
    expect(
      accessIndexes.some(
        (row) =>
          /UNIQUE INDEX/.test(row.indexdef) && /\(id\)/.test(row.indexdef)
      )
    ).toBe(true);
  });

  it("replays the migration idempotently on an already-migrated database", async () => {
    await expect(applyFeatureFlagsMigration(client())).resolves.toBeUndefined();
    await expect(applyFeatureFlagsMigration(client())).resolves.toBeUndefined();

    const tables = await client().query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('feature_flags', 'feature_flag_access')`
    );
    expect(tables.rows.map((row) => row.table_name).sort()).toEqual([
      "feature_flag_access",
      "feature_flags",
    ]);

    const unique = await client().query(
      `SELECT indexname FROM pg_indexes
       WHERE tablename = 'feature_flags'
         AND indexname = 'uq_feature_flags_key'`
    );
    expect(unique.rows).toHaveLength(1);
  });

  it("rejects duplicate feature_flags.key rows with a unique violation", async () => {
    await client().query(
      `INSERT INTO feature_flags (id, "key") VALUES ($1, 'duplicate.flag')`,
      [randomUUID()]
    );

    const failure = await client()
      .query(
        `INSERT INTO feature_flags (id, "key") VALUES ($1, 'duplicate.flag')`,
        [randomUUID()]
      )
      .catch((error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code?: string }).code).toBe("23505");
    const rows = await client().query(
      `SELECT count(*)::int AS total FROM feature_flags WHERE "key" = 'duplicate.flag'`
    );
    expect(rows.rows[0].total).toBe(1);
  });

  it("rejects rows missing required columns or carrying invalid UUID primary keys", async () => {
    const cases: Array<{ sql: string; params?: unknown[]; code: string }> = [
      {
        sql: `INSERT INTO feature_flags (id, "key") VALUES ($1, NULL)`,
        params: [randomUUID()],
        code: "23502",
      },
      {
        sql: `INSERT INTO feature_flags (id, "key") VALUES (NULL, 'no-id')`,
        code: "23502",
      },
      {
        sql: `INSERT INTO feature_flags (id, "key") VALUES ('not-a-uuid', 'bad-uuid')`,
        code: "22P02",
      },
      {
        sql: `INSERT INTO feature_flags ("key") VALUES ('missing-id')`,
        code: "23502",
      },
      {
        sql: `INSERT INTO feature_flag_access (id, "featureKey", "subjectType")
              VALUES ($1, 'flag', 'user')`,
        params: [randomUUID()],
        code: "23502",
      },
      {
        sql: `INSERT INTO feature_flag_access (id, "featureKey", "subjectKey")
              VALUES ($1, 'flag', 'u1')`,
        params: [randomUUID()],
        code: "23502",
      },
      {
        sql: `INSERT INTO feature_flag_access (id, "subjectType", "subjectKey")
              VALUES ($1, 'user', 'u1')`,
        params: [randomUUID()],
        code: "23502",
      },
    ];

    for (const testCase of cases) {
      const failure = await client()
        .query(testCase.sql, testCase.params ?? [])
        .catch((error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { code?: string }).code).toBe(testCase.code);
    }

    const counts = await client().query(
      `SELECT
         (SELECT count(*)::int FROM feature_flags) AS flags,
         (SELECT count(*)::int FROM feature_flag_access) AS access`
    );
    expect(counts.rows[0]).toEqual({ flags: 0, access: 0 });
  });

  it("round-trips FeatureFlag and FeatureFlagAccess model rows through Postgres", async () => {
    const flag = new FeatureFlag({
      id: randomUUID(),
      key: "billing.v2",
      enabled: true,
      description: "Billing v2 rollout",
      scope: "account",
      metadata: { owner: "billing", tier: 2, tags: ["beta"] },
      config: {
        enabled: true,
        rolloutPercent: 25,
        targets: ["account-1", "account-2"],
      },
      createdBy: "tester",
      updatedBy: "tester",
    });
    await client().query(
      `INSERT INTO feature_flags
         (id, "key", enabled, description, scope, metadata, config, "createdBy", "updatedBy")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
      [
        flag.id,
        flag.key,
        flag.enabled,
        flag.description,
        flag.scope,
        JSON.stringify(flag.metadata),
        JSON.stringify(flag.config),
        flag.createdBy,
        flag.updatedBy,
      ]
    );

    const access = new FeatureFlagAccess({
      id: randomUUID(),
      featureKey: "billing.v2",
      subjectType: "user",
      subjectKey: "user-123",
      enabled: true,
      metadata: { source: "migration" },
      createdBy: "tester",
    });
    await client().query(
      `INSERT INTO feature_flag_access
         (id, "featureKey", "subjectType", "subjectKey", enabled, metadata, "createdBy")
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        access.id,
        access.featureKey,
        access.subjectType,
        access.subjectKey,
        access.enabled,
        JSON.stringify(access.metadata),
        access.createdBy,
      ]
    );

    const flagRow = (
      await client().query(`SELECT * FROM feature_flags WHERE id = $1`, [
        flag.id,
      ])
    ).rows[0];
    expect(flagRow).toMatchObject({
      id: flag.id,
      key: "billing.v2",
      enabled: true,
      description: "Billing v2 rollout",
      scope: "account",
      metadata: { owner: "billing", tier: 2, tags: ["beta"] },
      config: {
        enabled: true,
        rolloutPercent: 25,
        targets: ["account-1", "account-2"],
      },
      createdBy: "tester",
      updatedBy: "tester",
    });
    expect(flagRow.createdAt).toBeInstanceOf(Date);
    expect(flagRow.updatedAt).toBeInstanceOf(Date);

    const accessRow = (
      await client().query(
        `SELECT * FROM feature_flag_access WHERE id = $1`,
        [access.id]
      )
    ).rows[0];
    expect(accessRow).toMatchObject({
      id: access.id,
      featureKey: "billing.v2",
      subjectType: "user",
      subjectKey: "user-123",
      enabled: true,
      metadata: { source: "migration" },
      createdBy: "tester",
    });
    expect(accessRow.createdAt).toBeInstanceOf(Date);
    expect(accessRow.updatedAt).toBeInstanceOf(Date);

    const updated = await client().query(
      `UPDATE feature_flags
       SET enabled = false,
           config = $2::jsonb,
           "updatedBy" = 'operator',
           "updatedAt" = "updatedAt" + interval '1 second'
       WHERE id = $1
       RETURNING *`,
      [flag.id, JSON.stringify({ enabled: false, rolloutPercent: 0 })]
    );
    expect(updated.rows[0]).toMatchObject({
      enabled: false,
      config: { enabled: false, rolloutPercent: 0 },
      updatedBy: "operator",
    });
    expect(updated.rows[0].updatedAt.getTime()).toBeGreaterThan(
      flagRow.updatedAt.getTime()
    );
  });
});

describe("FeatureFlagService over a real RedisAdapter repository", () => {
  let active: FeatureFlagRedisResources[] = [];

  async function boot(
    options: SetupFeatureFlagRedisOptions = {}
  ): Promise<FeatureFlagRedisResources> {
    const resources = await setupFeatureFlagRedisService(options);
    active.push(resources);
    return resources;
  }

  beforeEach(() => {
    Injectables.setRegistry(Injectables.clone());
  });

  afterEach(async () => {
    const current = active;
    active = [];
    for (const resources of current) {
      await cleanupFeatureFlagRedisResources(resources);
    }
  });

  it("initializes real repositories and persists create/update/delete for FeatureFlag rows", async () => {
    const { service, featureRepository } = await boot({
      prefix: "ffcrud",
      reader: new StaticFeatureFlagReader({ envFlag: true }),
    });
    expect(service.providerStatus).toBe("READY");
    expect(await service.resolveFeatureFlags()).toEqual({ envFlag: true });

    const created = await service.create(
      new FeatureFlag({
        id: randomUUID(),
        key: "billing_v2",
        enabled: true,
        description: "initial",
        config: { enabled: true, rolloutPercent: 10 },
      })
    );
    expect(created.id).toBeDefined();
    expect(created.key).toBe("billingV2");
    expect(created.enabled).toBe(true);
    expect(service.isEnabled("billing_v2")).toBe(true);

    const persisted = await featureRepository.read(created.id);
    expect(persisted).toMatchObject({
      id: created.id,
      key: "billingV2",
      enabled: true,
      description: "initial",
      config: { enabled: true, rolloutPercent: 10 },
    });
    expect(persisted.createdAt).toBeInstanceOf(Date);
    expect(persisted.updatedAt).toBeInstanceOf(Date);

    const updated = await service.update(
      Object.assign(persisted, {
        enabled: false,
        description: "updated",
        config: { enabled: false, rolloutPercent: 0 },
      })
    );
    expect(updated.enabled).toBe(false);
    expect(updated.key).toBe("billingV2");
    expect(service.isEnabled("billing_v2")).toBe(false);
    const reread = await featureRepository.read(created.id);
    expect(reread).toMatchObject({
      enabled: false,
      description: "updated",
      config: { enabled: false, rolloutPercent: 0 },
    });

    const normalized = await service.findOneBy("key", "BILLING_V2");
    expect(normalized.id).toBe(created.id);

    const readAll = await service.readAll([created.id]);
    expect(readAll.map((row) => row.id)).toEqual([created.id]);

    await service.delete(created.id);
    await expect(featureRepository.read(created.id)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it("persists FeatureFlagAccess grant/revoke/find/list rules and resolves subjects", async () => {
    const { service, accessRepository } = await boot({
      prefix: "ffaccess",
      reader: new StaticFeatureFlagReader({
        billingV2: true,
        featureBeta: { enabled: true, rolloutPercent: 25 },
        featureHidden: false,
      }),
    });
    await service.create(
      new FeatureFlag({
        id: randomUUID(),
        key: "billingV2",
        enabled: true,
        config: { enabled: true, rolloutPercent: 25 },
      })
    );
    await service.refreshNow("manual");

    const granted = await service.grantFeatureAccess({
      featureKey: "BILLING_V2",
      subjectType: "USER",
      subjectKey: " u1 ",
      metadata: { reason: "beta" },
    });
    expect(granted.id).toBeDefined();
    expect(granted.featureKey).toBe("billingV2");
    expect(granted.subjectType).toBe("user");
    expect(granted.subjectKey).toBe("u1");
    expect(granted.enabled).toBe(true);

    const fetched = await service.findFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
      featureKey: "billingV2",
    });
    expect(fetched.id).toBe(granted.id);
    expect(fetched.metadata).toEqual({ reason: "beta" });

    const second = await service.grantFeatureAccess({
      featureKey: "featureBeta",
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(second.id).not.toBe(granted.id);
    const other = await service.grantFeatureAccess({
      featureKey: "featureBeta",
      subjectType: "user",
      subjectKey: "u2",
    });

    const listed = await service.listFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(listed.map((row) => row.featureKey).sort()).toEqual([
      "billingV2",
      "featureBeta",
    ]);
    const plural = await service.listFeatureAccess({
      subjectType: "user",
      subjectKey: "u1",
      featureKeys: ["billingV2", "featureBeta", "featureHidden"],
    });
    expect(plural).toHaveLength(2);

    const updatedGrant = await service.grantFeatureAccess({
      featureKey: "billingV2",
      subjectType: "user",
      subjectKey: "u1",
      enabled: false,
      metadata: { reason: "revoked" },
    });
    expect(updatedGrant.id).toBe(granted.id);
    expect(updatedGrant.enabled).toBe(false);

    const resolved = await service.resolveFeatureFlagsForSubject({
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(resolved).toEqual({
      featureBeta: { enabled: true, rolloutPercent: 25 },
    });
    expect(
      await service.isEnabledForSubject("feature_beta", {
        subjectType: "user",
        subjectKey: "u1",
      })
    ).toBe(true);
    expect(
      await service.isEnabledForSubject("featureHidden", {
        subjectType: "user",
        subjectKey: "u1",
      })
    ).toBe(false);

    await expect(
      service.findFeatureAccess({
        subjectType: "user",
        subjectKey: "u1",
        featureKey: "featureHidden",
      })
    ).rejects.toBeInstanceOf(NotFoundError);

    await service.revokeFeatureAccess({
      featureKey: "featureBeta",
      subjectType: "user",
      subjectKey: "u1",
    });
    expect(
      (
        await service.listFeatureAccess({
          subjectType: "user",
          subjectKey: "u1",
        })
      ).map((row) => row.featureKey)
    ).toEqual(["billingV2"]);
    await expect(accessRepository.read(second.id)).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect((await accessRepository.read(other.id)).subjectKey).toBe("u2");
    expect(
      await service.revokeFeatureAccess({
        featureKey: "doesNotExist",
        subjectType: "user",
        subjectKey: "u1",
      })
    ).toBeUndefined();
  });

  it("syncFromEnvironment upserts normalized rows, disables vanished rows and can delete them", async () => {
    const { service, featureRepository } = await boot({
      prefix: "ffsync",
    });
    const events: any[] = [];
    service.subscribe((event) => events.push(event));

    const synced = await service.syncFromEnvironment({
      source: {
        featureFlag: {
          FEATURE_ALPHA: true,
          feature_beta: {
            enabled: true,
            description: "Beta",
            rollout_percent: 25,
            metadata: { owner: "growth" },
            scope: "account",
          },
        },
      },
    });
    expect(synced.map((row) => row.key).sort()).toEqual([
      "featureAlpha",
      "featureBeta",
    ]);
    const persisted = await featureRepository.select().execute();
    const alpha = persisted.find((row) => row.key === "featureAlpha")!;
    const beta = persisted.find((row) => row.key === "featureBeta")!;
    expect(alpha.enabled).toBe(true);
    expect(beta).toMatchObject({
      key: "featureBeta",
      enabled: true,
      description: "Beta",
      scope: "account",
      metadata: { owner: "growth" },
      config: {
        enabled: true,
        description: "Beta",
        rolloutPercent: 25,
        metadata: { owner: "growth" },
        scope: "account",
      },
    });
    expect(
      events.some(
        (event) =>
          event.type === "refresh" && event.reason === "environment"
      )
    ).toBe(true);
    expect((await service.resolveFeatureFlags()).featureBeta).toEqual({
      enabled: true,
      description: "Beta",
      rolloutPercent: 25,
      metadata: { owner: "growth" },
      scope: "account",
    });

    events.length = 0;
    await service.syncFromEnvironment({
      source: { featureFlag: { FEATURE_ALPHA: false } },
    });
    const afterDisable = await featureRepository.select().execute();
    const disabledBeta = afterDisable.find(
      (row) => row.key === "featureBeta"
    )!;
    expect(disabledBeta.enabled).toBe(false);
    expect(disabledBeta.config).toMatchObject({ enabled: false });
    expect(
      afterDisable.find((row) => row.key === "featureAlpha")!.enabled
    ).toBe(false);
    expect(
      events.some(
        (event) => event.type === "refresh" && event.reason === "environment"
      )
    ).toBe(true);
    expect(disabledBeta.enabled).toBe(false);

    await service.syncFromEnvironment({
      source: { featureFlag: { featureAlpha: true } },
      pruneVanished: false,
    });
    const afterKeep = await featureRepository.select().execute();
    expect(afterKeep.find((row) => row.key === "featureBeta")!.enabled).toBe(
      false
    );

    await service.syncFromEnvironment({
      source: { featureFlag: {} },
      vanishedPolicy: "delete",
    });
    expect(await featureRepository.select().execute()).toHaveLength(0);
  });

  it("emits refresh/change diffs and isolates throwing subscribers", async () => {
    const { service, featureRepository } = await boot({
      prefix: "ffevents",
      reader: new StaticFeatureFlagReader({
        alpha: true,
        beta: true,
        envOnly: true,
      }),
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
        {
          id: randomUUID(),
          key: "beta",
          enabled: true,
          config: { enabled: true, rolloutPercent: 25 },
        },
        {
          id: randomUUID(),
          key: "removable",
          enabled: true,
          config: true,
        },
      ],
    });
    expect(await service.resolveFeatureFlags()).toEqual({
      alpha: true,
      beta: { enabled: true, rolloutPercent: 25 },
      envOnly: true,
      removable: true,
    });

    const events: any[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));
    service.subscribe(() => {
      throw new Error("subscriber must not break refresh");
    });

    const beta = await featureRepository.findOneBy("key", "beta");
    await featureRepository.update(
      Object.assign(beta, {
        enabled: false,
        config: { enabled: false, rolloutPercent: 0 },
      })
    );
    await featureRepository.create(
      new FeatureFlag({
        id: randomUUID(),
        key: "gamma",
        enabled: true,
        config: { enabled: true, rolloutPercent: 10 },
      })
    );
    const alpha = await featureRepository.findOneBy("key", "alpha");
    await featureRepository.delete(alpha.id);
    const removable = await featureRepository.findOneBy("key", "removable");
    await featureRepository.delete(removable.id);

    await expect(service.refreshNow("manual")).resolves.toEqual({
      alpha: true,
      beta: false,
      envOnly: true,
      gamma: { enabled: true, rolloutPercent: 10 },
    });
    const refresh = events.find((event) => event.type === "refresh");
    expect(refresh).toMatchObject({
      type: "refresh",
      provider: "decaf-feature-flag-service",
      reason: "manual",
    });
    const change = events.find((event) => event.type === "change");
    expect(change).toMatchObject({
      type: "change",
      provider: "decaf-feature-flag-service",
      reason: "manual",
    });
    expect(change.changedKeys).toEqual(["beta"]);
    expect(change.addedKeys).toEqual(["gamma"]);
    expect(change.removedKeys).toEqual(["removable"]);

    events.length = 0;
    unsubscribe();
    await service.refreshNow("manual");
    expect(events).toHaveLength(0);
  });

  it("fails closed with status/lastError and error events when the real adapter is unavailable", async () => {
    const { service, adapter } = await boot({
      prefix: "fffailclosed",
      reader: new StaticFeatureFlagReader({ envFlag: true }),
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const events: any[] = [];
    service.subscribe((event) => events.push(event));
    expect(await service.resolveFeatureFlags()).toEqual({
      envFlag: true,
      alpha: true,
    });

    await adapter.shutdown();
    events.length = 0;

    await expect(service.refreshNow("manual")).rejects.toBeInstanceOf(
      InternalError
    );
    expect(service.providerStatus).toBe("ERROR");
    expect(service.lastError).toBeInstanceOf(Error);
    expect(
      events.some(
        (event) => event.type === "error" && event.reason === "manual"
      )
    ).toBe(true);

    expect(await service.resolveFeatureFlags()).toEqual({});
    expect(service.isEnabled("alpha")).toBe(false);
  });

  it("honors repositoryFailurePolicy ignore within maxStale and drops stale values beyond it", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const onRepositoryError = jest.fn();
      const { service, adapter } = await boot({
        prefix: "ffignore",
        reader: new StaticFeatureFlagReader({ envFlag: true }),
        cacheTtlMs: 1_000,
        maxStaleMs: 5_000,
        repositoryFailurePolicy: "ignore",
        onRepositoryError,
        initialFlags: [
          { id: randomUUID(), key: "alpha", enabled: true, config: true },
        ],
      });
      expect(await service.resolveFeatureFlags()).toEqual({
        envFlag: true,
        alpha: true,
      });

      await adapter.shutdown();
      now.mockReturnValue(3_000);
      await expect(service.refreshNow("manual")).resolves.toEqual({
        envFlag: true,
        alpha: true,
      });
      expect(service.providerStatus).toBe("ERROR");
      expect(service.lastError).toBeInstanceOf(Error);
      expect(onRepositoryError).toHaveBeenCalledTimes(1);

      now.mockReturnValue(9_000);
      await expect(service.refreshNow("manual")).resolves.toEqual({
        envFlag: true,
      });
      expect(service.providerStatus).toBe("ERROR");
      expect(service.isEnabled("alpha")).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("starts and stops background polling against the real repository", async () => {
    const { service, featureRepository } = await boot({
      prefix: "ffpoll",
      reader: new StaticFeatureFlagReader({ envFlag: true }),
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
      cacheTtlMs: 60_000,
    });
    const events: any[] = [];
    service.subscribe((event) => events.push(event));
    expect(service.polling).toBe(false);

    service.startPolling(20);
    expect(service.polling).toBe(true);
    await waitFor(
      () =>
        events.some(
          (event) => event.type === "refresh" && event.reason === "poll"
        ),
      3_000
    );

    const alpha = await featureRepository.findOneBy("key", "alpha");
    await featureRepository.update(
      Object.assign(alpha, { enabled: false, config: false })
    );
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === "change" &&
            event.reason === "poll" &&
            event.changedKeys.includes("alpha")
        ),
      3_000
    );
    expect((await service.resolveFeatureFlags()).alpha).toBe(false);

    service.stopPolling();
    expect(service.polling).toBe(false);
    const pollCount = events.filter(
      (event) => event.type === "refresh" && event.reason === "poll"
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      events.filter(
        (event) => event.type === "refresh" && event.reason === "poll"
      ).length
    ).toBe(pollCount);
  });

  it("refreshes the merged snapshot on demand and after the cache TTL expires", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const { service, featureRepository } = await boot({
        prefix: "ffttl",
        reader: new StaticFeatureFlagReader({ envFlag: true }),
        initialFlags: [
          { id: randomUUID(), key: "alpha", enabled: true, config: true },
        ],
        cacheTtlMs: 1_000,
      });
      const alpha = await featureRepository.findOneBy("key", "alpha");
      await featureRepository.update(
        Object.assign(alpha, { enabled: false, config: false })
      );

      now.mockReturnValue(10_500);
      expect((await service.resolveFeatureFlags()).alpha).toBe(true);

      now.mockReturnValue(10_600);
      await service.refreshSnapshot();
      expect((await service.resolveFeatureFlags()).alpha).toBe(false);

      const beta = new FeatureFlag({
        id: randomUUID(),
        key: "beta",
        enabled: true,
        config: { enabled: true, rolloutPercent: 15 },
      });
      await featureRepository.create(beta);
      expect((await service.resolveFeatureFlags()).beta).toBeUndefined();

      now.mockReturnValue(12_000);
      expect((await service.resolveFeatureFlags()).beta).toEqual({
        enabled: true,
        rolloutPercent: 15,
      });
      expect(service.providerStatus).toBe("READY");
    } finally {
      now.mockRestore();
    }
  });
});

describe("RepositoryFeatureFlagProvider over real repository rows", () => {
  let active: FeatureFlagRedisResources[] = [];

  async function boot(
    options: SetupFeatureFlagRedisOptions = {}
  ): Promise<FeatureFlagRedisResources> {
    const resources = await setupFeatureFlagRedisService(options);
    active.push(resources);
    return resources;
  }

  beforeEach(() => {
    Injectables.setRegistry(Injectables.clone());
  });

  afterEach(async () => {
    const current = active;
    active = [];
    for (const resources of current) {
      await cleanupFeatureFlagRedisResources(resources);
    }
    jest.restoreAllMocks();
  });

  it("resolves through the resolveFeatureFlags source shape with fallback registry and aliases", async () => {
    const { service, featureRepository } = await boot({
      prefix: "rffresolve",
      reader: new StaticFeatureFlagReader({
        stringFlag: "hello-world",
        numberFlag: 42,
        objectFlag: { enabled: true, levels: [1, 2] },
        FEATURE_ALPHA: true,
      }),
      cacheTtlMs: 0,
      initialFlags: [
        {
          id: randomUUID(),
          key: "billingV2",
          enabled: true,
          config: { enabled: true, rolloutPercent: 25 },
        },
        {
          id: randomUUID(),
          key: "disabledFlag",
          enabled: false,
          config: { enabled: true, rolloutPercent: 100 },
        },
      ],
    });
    const provider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: () => service.resolveFeatureFlags(),
      },
      {
        ttlMs: 0,
        fallback: { fallbackOnly: true, billingV2: false },
        normalizeAliases: true,
      }
    );

    await expect(
      provider.resolveBooleanEvaluation("billingV2", false)
    ).resolves.toMatchObject({ value: true, reason: "STATIC" });
    await expect(
      provider.resolveBooleanEvaluation("disabledFlag", true)
    ).resolves.toMatchObject({ value: false });
    await expect(
      provider.resolveBooleanEvaluation("fallbackOnly", false)
    ).resolves.toMatchObject({ value: true });
    await expect(
      provider.resolveStringEvaluation("stringFlag", "fallback")
    ).resolves.toMatchObject({ value: "hello-world" });
    await expect(
      provider.resolveNumberEvaluation("numberFlag", 0)
    ).resolves.toMatchObject({ value: 42 });
    await expect(
      provider.resolveObjectEvaluation("objectFlag", { enabled: false })
    ).resolves.toMatchObject({
      value: { enabled: true, levels: [1, 2] },
    });
    await expect(
      provider.resolveEvaluation("billingV2")
    ).resolves.toMatchObject({
      value: { enabled: true, rolloutPercent: 25 },
      reason: "STATIC",
    });
    expect(provider.metadata).toEqual({ name: "decaf-repository" });

    await expect(
      provider.resolveBooleanEvaluation("billing_v2", false)
    ).resolves.toMatchObject({ value: true });
    const strictProvider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: () => service.resolveFeatureFlags(),
      },
      { ttlMs: 0, normalizeAliases: false }
    );
    await expect(
      strictProvider.resolveBooleanEvaluation("billing_v2", false)
    ).resolves.toMatchObject({
      value: false,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      strictProvider.resolveStringEvaluation("missing", "fallback")
    ).resolves.toMatchObject({
      value: "fallback",
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      strictProvider.resolveNumberEvaluation("missing", 7)
    ).resolves.toMatchObject({
      value: 7,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      strictProvider.resolveObjectEvaluation("missing", { fallback: true })
    ).resolves.toMatchObject({
      value: { fallback: true },
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      strictProvider.resolveEvaluation("missing")
    ).resolves.toMatchObject({
      value: undefined,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });

    const providerFallback = new EnvironmentFeatureFlagProvider({
      registry: { providerFallback: true, billingV2: false },
    });
    const withProviderFallback = new RepositoryFeatureFlagProvider(
      { resolveFeatureFlags: () => service.resolveFeatureFlags() },
      { ttlMs: 0, fallback: providerFallback }
    );
    const snapshot = await withProviderFallback.snapshot();
    expect(snapshot.billingV2.value).toEqual({
      enabled: true,
      rolloutPercent: 25,
    });
    expect(snapshot.providerFallback.value).toBe(true);

    const row = await featureRepository.findOneBy("key", "billingV2");
    await featureRepository.update(
      Object.assign(row, { enabled: false, config: false })
    );
    provider.refresh();
    await expect(
      provider.resolveBooleanEvaluation("billingV2", true)
    ).resolves.toMatchObject({ value: false });
  });

  it("resolves through snapshot and listEnabled source shapes against real rows", async () => {
    const { service, featureRepository } = await boot({
      prefix: "rffshapes",
      reader: new StaticFeatureFlagReader({ envFlag: true }),
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
        {
          id: randomUUID(),
          key: "beta",
          enabled: true,
          config: { enabled: true, rolloutPercent: 40 },
        },
        { id: randomUUID(), key: "disabled", enabled: false, config: true },
      ],
    });

    const snapshotProvider = new RepositoryFeatureFlagProvider(
      { snapshot: () => service.snapshot() },
      { ttlMs: 0 }
    );
    expect(await snapshotProvider.reloadSnapshot()).toEqual({
      envFlag: true,
      alpha: true,
      beta: { enabled: true, rolloutPercent: 40 },
      disabled: false,
    });
    await expect(
      snapshotProvider.resolveBooleanEvaluation("alpha", false)
    ).resolves.toMatchObject({ value: true });

    const listProvider = new RepositoryFeatureFlagProvider(
      {
        listEnabled: () =>
          featureRepository
            .select()
            .where(enabledCondition())
            .execute(),
      },
      { ttlMs: 0 }
    );
    expect(await listProvider.reloadSnapshot()).toEqual({
      alpha: true,
      beta: { enabled: true, rolloutPercent: 40 },
    });
    await expect(
      listProvider.resolveBooleanEvaluation("disabled", true)
    ).resolves.toMatchObject({
      value: true,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
    });
    await expect(
      listProvider.resolveObjectEvaluation("beta", {})
    ).resolves.toMatchObject({
      value: { enabled: true, rolloutPercent: 40 },
    });

    const emptyProvider = new RepositoryFeatureFlagProvider({} as any, {
      ttlMs: 0,
    });
    await expect(emptyProvider.reloadSnapshot()).rejects.toThrow(
      /must expose resolveFeatureFlags\(\), snapshot\(\), or listEnabled\(\)/
    );
  });

  it("supports ttl caching, refresh, reloadSnapshot, refreshNow and polling/close", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const { service, featureRepository } = await boot({
      prefix: "rffttl",
      reader: new StaticFeatureFlagReader({}),
      cacheTtlMs: 0,
      initialFlags: [
        { id: randomUUID(), key: "alpha", enabled: true, config: true },
      ],
    });
    const provider = new RepositoryFeatureFlagProvider(
      { resolveFeatureFlags: () => service.resolveFeatureFlags() },
      { ttlMs: 1_000, pollIntervalMs: 20 }
    );
    try {
      await expect(
        provider.resolveBooleanEvaluation("alpha", false)
      ).resolves.toMatchObject({ value: true });
      expect(provider.lastRefreshAt).toBe(1_000);

      const alpha = await featureRepository.findOneBy("key", "alpha");
      await featureRepository.update(
        Object.assign(alpha, { enabled: false, config: false })
      );
      now.mockReturnValue(1_500);
      await expect(
        provider.resolveBooleanEvaluation("alpha", true)
      ).resolves.toMatchObject({ value: true });

      provider.refresh();
      await expect(
        provider.resolveBooleanEvaluation("alpha", true)
      ).resolves.toMatchObject({ value: false });

      await featureRepository.update(
        Object.assign(
          await featureRepository.findOneBy("key", "alpha"),
          { enabled: true, config: true }
        )
      );
      await expect(provider.reloadSnapshot()).resolves.toEqual({ alpha: true });
      await featureRepository.update(
        Object.assign(
          await featureRepository.findOneBy("key", "alpha"),
          { enabled: false, config: false }
        )
      );
      await expect(provider.refreshNow()).resolves.toEqual({ alpha: false });
    } finally {
      now.mockRestore();
    }

    let loads = 0;
    const pollingProvider = new RepositoryFeatureFlagProvider(
      {
        resolveFeatureFlags: async () => {
          loads += 1;
          return service.resolveFeatureFlags();
        },
      },
      { ttlMs: 60_000, pollIntervalMs: 20 }
    );
    pollingProvider.startPolling(20);
    expect(pollingProvider.polling).toBe(true);
    await waitFor(() => loads >= 1, 3_000);
    await pollingProvider.close();
    expect(pollingProvider.polling).toBe(false);
    const loadsAtClose = loads;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(loads).toBe(loadsAtClose);
  });

  it("fails closed on a real repository outage and drops stale values beyond maxStale", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const failClosed = await boot({
        prefix: "rfffail",
        reader: new StaticFeatureFlagReader({}),
        cacheTtlMs: 0,
        initialFlags: [
          { id: randomUUID(), key: "alpha", enabled: true, config: true },
        ],
      });
      const onError = jest.fn();
      const failClosedProvider = new RepositoryFeatureFlagProvider(
        {
          listEnabled: () =>
            failClosed.featureRepository
              .select()
              .where(enabledCondition())
              .execute(),
        },
        { ttlMs: 0, onError }
      );
      await expect(
        failClosedProvider.resolveBooleanEvaluation("alpha", false)
      ).resolves.toMatchObject({ value: true });

      await failClosed.adapter.shutdown();
      await expect(
        failClosedProvider.resolveBooleanEvaluation("alpha", false)
      ).rejects.toBeInstanceOf(Error);
      expect(failClosedProvider.lastError).toBeInstanceOf(Error);
      expect(onError).toHaveBeenCalled();

      const ignore = await boot({
        prefix: "rffignore",
        reader: new StaticFeatureFlagReader({}),
        cacheTtlMs: 0,
        initialFlags: [
          { id: randomUUID(), key: "beta", enabled: true, config: true },
        ],
      });
      const onStale = jest.fn();
      const ignoreError = jest.fn();
      const ignoreProvider = new RepositoryFeatureFlagProvider(
        {
          listEnabled: () =>
            ignore.featureRepository
              .select()
              .where(enabledCondition())
              .execute(),
        },
        {
          ttlMs: 0,
          maxStaleMs: 5_000,
          failurePolicy: "ignore",
          fallback: { fallbackOnly: true, beta: false },
          onError: ignoreError,
          onStale,
        }
      );
      await expect(
        ignoreProvider.resolveBooleanEvaluation("beta", false)
      ).resolves.toMatchObject({ value: true });

      await ignore.adapter.shutdown();
      now.mockReturnValue(3_000);
      await expect(
        ignoreProvider.resolveBooleanEvaluation("beta", false)
      ).resolves.toMatchObject({ value: true });
      expect(ignoreProvider.lastError).toBeInstanceOf(Error);
      expect(ignoreError).toHaveBeenCalled();
      expect(onStale).toHaveBeenCalledWith({
        ageMs: 2_000,
        maxStaleMs: 5_000,
      });

      onStale.mockClear();
      now.mockReturnValue(9_000);
      await expect(
        ignoreProvider.resolveBooleanEvaluation("beta", true)
      ).resolves.toMatchObject({ value: false });
      await expect(
        ignoreProvider.resolveBooleanEvaluation("fallbackOnly", false)
      ).resolves.toMatchObject({ value: true });
      expect(onStale).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
