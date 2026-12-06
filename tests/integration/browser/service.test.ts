/**
 * @module integrations/tests/integration/browser/service
 * @summary P2-05 B1: persisted browser-profile lifecycle over the RAM adapter,
 * including owner/namespace scoping, persisted-authoritative resolution, and the
 * inline (no-persistence) profile path.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { Model } from "@decaf-ts/decorator-validation";
import { NotFoundError } from "@decaf-ts/db-decorators";
import { RamAdapter } from "@decaf-ts/core/ram";
import {
  BrowserAccessError,
  BrowserService,
  BrowserValidationError,
  type BrowserConfig,
  type BrowserCookie,
  type BrowserDriver,
  type BrowserScopeSpec,
} from "../../../src/browser";

RamAdapter.decoration();
Model.setBuilder(Model.fromModel);

const scope: BrowserScopeSpec = { owner: "alice", namespace: "ns-1" };
const otherOwner: BrowserScopeSpec = { owner: "bob", namespace: "ns-1" };
const otherNamespace: BrowserScopeSpec = { owner: "alice", namespace: "ns-2" };

class NoopDriver implements BrowserDriver {
  readonly provider = "playwright" as const;
  async launch(): Promise<void> {}
  async close(): Promise<void> {}
  isRunning(): boolean {
    return false;
  }
  async navigate(_config: BrowserConfig, url: string) {
    return { url, title: "noop" };
  }
  async snapshot() {
    return { url: "about:blank", title: "" };
  }
  async screenshot() {
    return { url: "about:blank", format: "png" as const, data: "", fullPage: false };
  }
  async click(): Promise<void> {}
  async fill(): Promise<void> {}
  async press(): Promise<void> {}
  async selectOption(
    _config: BrowserConfig,
    _selector: string,
    values: readonly string[]
  ): Promise<string[]> {
    return [...values];
  }
  async waitFor(): Promise<boolean> {
    return true;
  }
  async evaluate(): Promise<unknown> {
    return null;
  }
  async tabs() {
    return [];
  }
  async cookies(): Promise<BrowserCookie[]> {
    return [];
  }
  async setCookies(): Promise<void> {}
}

describe("BrowserService persistence + scope (P2-05 B1)", () => {
  let adapter: RamAdapter;
  let service: BrowserService;

  beforeAll(async () => {
    adapter = new RamAdapter(undefined, `browser-profile-it-${randomUUID()}`);
    await adapter.initialize();
    service = new BrowserService({ adapter, driver: new NoopDriver() });
  });

  afterAll(async () => {
    await adapter.shutdown();
  });

  it("reports persistence and stamps owner/namespace from scope", async () => {
    expect(service.hasPersistence).toBe(true);

    const created = await service.registerProfile(
      {
        name: "profile-scoped",
        provider: "playwright",
        headless: false,
        viewport: { width: 1024, height: 768 },
        timeout: 12_000,
        allowPrivateHosts: true,
        metadata: { team: "qa" },
      },
      scope
    );

    expect(created.id).toBeDefined();
    expect(created.owner).toBe("alice");
    expect(created.namespace).toBe("ns-1");
    expect(created.allowPrivateHosts).toBe(true);

    const read = await service.getProfile(created.id, scope);
    expect(read.id).toBe(created.id);
    expect(read.name).toBe("profile-scoped");

    const config = await service.getProfileConfig(created.id, scope);
    expect(config).toMatchObject({
      id: created.id,
      name: "profile-scoped",
      provider: "playwright",
      headless: false,
      viewport: { width: 1024, height: 768 },
      timeout: 12_000,
      allowPrivateHosts: true,
      metadata: { team: "qa" },
    });
  });

  it("lists only the profiles readable in the requested scope", async () => {
    const mine = await service.registerProfile(
      { name: "list-mine", provider: "playwright" },
      scope
    );
    const theirs = await service.registerProfile(
      { name: "list-theirs", provider: "playwright" },
      otherOwner
    );

    const inScope = await service.listProfiles(scope);
    const ids = inScope.map((row) => row.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);

    const other = await service.listProfiles(otherOwner);
    expect(other.map((row) => row.id)).toContain(theirs.id);
    expect(other.map((row) => row.id)).not.toContain(mine.id);
  });

  it("enforces owner and namespace scope on read, resolve and delete", async () => {
    const created = await service.registerProfile(
      { name: "profile-access", provider: "playwright" },
      scope
    );

    await expect(
      service.getProfile(created.id, otherOwner)
    ).rejects.toBeInstanceOf(BrowserAccessError);
    await expect(
      service.getProfile(created.id, otherNamespace)
    ).rejects.toBeInstanceOf(BrowserAccessError);
    await expect(
      service.resolveProfile(created.id, otherOwner)
    ).rejects.toBeInstanceOf(BrowserAccessError);
    await expect(
      service.deleteProfile(created.id, otherOwner)
    ).rejects.toBeInstanceOf(BrowserAccessError);

    // Still readable in its own scope after the rejected mutations.
    await expect(service.getProfile(created.id, scope)).resolves.toBeDefined();
  });

  it("uses the persisted profile as authoritative when resolving by id", async () => {
    const created = await service.registerProfile(
      {
        name: "stored-name",
        provider: "playwright",
        headless: false,
        viewport: { width: 640, height: 480 },
      },
      scope
    );

    const resolved = await service.resolveProfile(
      { id: created.id, name: "inline-override", headless: true },
      scope
    );
    expect(resolved.name).toBe("stored-name");
    expect(resolved.headless).toBe(false);
    expect(resolved.viewport).toEqual({ width: 640, height: 480 });
  });

  it("rejects resolving a persisted id that does not exist", async () => {
    await expect(
      service.resolveProfile({ id: "missing-profile", name: "missing" }, scope)
    ).rejects.toBeInstanceOf(BrowserValidationError);
  });

  it("deletes a scoped profile", async () => {
    const created = await service.registerProfile(
      { name: "profile-delete", provider: "playwright" },
      scope
    );
    await service.deleteProfile(created.id, scope);
    await expect(
      service.getProfile(created.id, scope)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("BrowserService inline profiles + persistence guard (P2-05 B1)", () => {
  it("resolves an inline profile without persistence", async () => {
    const service = new BrowserService({ driver: new NoopDriver() });
    expect(service.hasPersistence).toBe(false);

    const config = await service.resolveProfile({
      name: "inline-browser",
      headless: false,
      viewport: "window",
    });
    expect(config).toMatchObject({
      name: "inline-browser",
      headless: false,
      viewport: "window",
      scope: "thread",
    });
  });

  it("requires persistence for register/get/list/delete", async () => {
    const service = new BrowserService({ driver: new NoopDriver() });

    await expect(
      service.registerProfile({ name: "no-store" })
    ).rejects.toBeInstanceOf(BrowserValidationError);
    await expect(service.getProfile("any-id")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    await expect(service.listProfiles()).rejects.toBeInstanceOf(
      BrowserValidationError
    );
    await expect(service.deleteProfile("any-id")).rejects.toBeInstanceOf(
      BrowserValidationError
    );
  });
});
