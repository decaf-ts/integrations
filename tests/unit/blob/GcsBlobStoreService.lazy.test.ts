/**
 * @module integrations/tests/unit/blob/gcs-blob-lazy
 * @summary Proves the GCS blob provider dynamically loads @google-cloud/storage
 * at initialize time and that put/get/has/stat work through an in-memory fake.
 */
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { collectToBuffer } from "../../../src/blob/core/BlobValue";

let storageInstances: MockStorage[] = [];
let bucketInstances: Array<{ name: string; options: Record<string, unknown> }> = [];

class MockStorage {
  readonly options: Record<string, unknown>;
  readonly buckets: Array<{
    name: string;
    options: Record<string, unknown>;
    files: Map<string, { content: Buffer; contentType?: string }>;
  }> = [];

  constructor(options: Record<string, unknown> = {}) {
    this.options = options;
    storageInstances.push(this);
  }

  bucket(name: string) {
    const files = new Map<string, { content: Buffer; contentType?: string }>();
    const bucket = { name, options: this.options, files };
    bucketInstances.push(bucket);
    return {
      name,
      options: this.options,
      files,
      create: async () => undefined,
      file(objectName: string) {
        return {
          async save(buffer: Buffer, options: any) {
            files.set(objectName, {
              content: Buffer.from(buffer),
              contentType: options?.contentType,
            });
          },
          async getMetadata() {
            const stored = files.get(objectName);
            return [
              {
                size: String(stored?.content.length ?? 0),
                etag: `etag-${objectName}`,
                contentType: stored?.contentType,
                metadata: {},
              },
            ];
          },
          async exists() {
            return [files.has(objectName)];
          },
          createReadStream() {
            const stored = files.get(objectName);
            return Readable.from([stored?.content ?? Buffer.alloc(0)]);
          },
          async delete() {
            files.delete(objectName);
          },
        };
      },
    };
  }
}

jest.unstable_mockModule("@google-cloud/storage", () => ({
  Storage: MockStorage,
}));

type GcsMod = typeof import("../../../src/blob/gcp/GcsBlobStoreService");
let GcsBlobStoreService: GcsMod["GcsBlobStoreService"];

beforeAll(async () => {
  ({ GcsBlobStoreService } = await import(
    "../../../src/blob/gcp/GcsBlobStoreService"
  ));
});

beforeEach(() => {
  storageInstances = [];
  bucketInstances = [];
});

describe("GcsBlobStoreService lazy SDK loading", () => {
  it("initializes Storage with the config options and round-trips blobs", async () => {
    const store = new GcsBlobStoreService();
    await store.initialize({
      provider: "gcs",
      sourceId: "gcs-unit",
      bucket: "unit-bucket",
      projectId: "unit-project",
      apiEndpoint: "http://localhost:4443",
      credentials: { client_email: "test@example.com" },
    });

    expect(storageInstances).toHaveLength(1);
    expect(storageInstances[0].options).toEqual({
      projectId: "unit-project",
      credentials: { client_email: "test@example.com" },
      apiEndpoint: "http://localhost:4443",
    });
    expect(bucketInstances[0].name).toBe("unit-bucket");
    expect(store.config.bucket).toBe("unit-bucket");

    const put = await store.put("docs/readme.txt", Buffer.from("gcs hello"), {
      contentType: "text/plain",
    });
    expect(put.provider).toBe("gcs");
    expect(put.metadata.contentLength).toBe(9);

    const got = await store.get("docs/readme.txt");
    expect((await collectToBuffer(got.value)).toString()).toBe("gcs hello");
    await expect(store.has("docs/readme.txt")).resolves.toBe(true);
    await expect(store.has("docs/missing.txt")).resolves.toBe(false);
    const stat = await store.stat("docs/readme.txt");
    expect(stat.contentLength).toBe(9);
  });
});
