/**
 * @module integrations/tests/unit/blob/s3-compatible-lazy-retry
 * @summary Proves a transient dynamic-import rejection of `@aws-sdk/client-s3`
 * is not cached permanently on the blob service instance and a later initialize
 * retries the import.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let attempts = 0;
const clients: Array<{ config: Record<string, unknown> }> = [];

class FakeS3Client {
  constructor(public config: Record<string, unknown>) {
    clients.push(this);
  }

  async send(): Promise<Record<string, unknown>> {
    return {};
  }
}

jest.unstable_mockModule("@aws-sdk/client-s3", () => {
  attempts += 1;
  if (attempts === 1) {
    throw new Error("transient s3 sdk import failure");
  }
  return {
    S3Client: FakeS3Client,
    CreateBucketCommand: class {},
    PutObjectCommand: class {},
    GetObjectCommand: class {},
    HeadObjectCommand: class {},
    DeleteObjectCommand: class {},
    CopyObjectCommand: class {},
    ListObjectsV2Command: class {},
  };
});

type S3Mod = typeof import("../../../src/blob/s3/S3BlobStoreService");
let S3BlobStoreService: S3Mod["S3BlobStoreService"];

beforeAll(async () => {
  ({ S3BlobStoreService } = await import(
    "../../../src/blob/s3/S3BlobStoreService"
  ));
});

beforeEach(() => {
  attempts = 0;
  clients.length = 0;
});

describe("S3CompatibleBlobStoreService lazy SDK load retry", () => {
  it("retries a transient dynamic import rejection on the same instance", async () => {
    const service = new S3BlobStoreService();
    const config = {
      provider: "s3" as const,
      sourceId: "s3-retry",
      bucket: "retry-bucket",
      region: "us-east-1",
    };

    await expect(service.initialize(config)).rejects.toThrow(
      "transient s3 sdk import failure"
    );
    expect(attempts).toBe(1);
    expect(clients).toHaveLength(0);

    const result = await service.initialize(config);
    expect(attempts).toBe(2);
    expect(clients).toHaveLength(1);
    expect(result.client).toBe(clients[0]);
    expect(result.config.bucket).toBe("retry-bucket");
    expect(service.config.bucket).toBe("retry-bucket");
  });
});
