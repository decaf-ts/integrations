/**
 * @module integrations/tests/unit/blob/azure-blob-lazy
 * @summary Proves the Azure blob provider's optional SDKs are loaded through
 * the dynamic import paths at initialize time and that the resulting client
 * drives put/get/has/stat correctly against an in-memory fake.
 */
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { collectToBuffer } from "../../../src/blob/core/BlobValue";

const fromConnectionString = jest.fn((connectionString: string) => connectionString);
let credentialInstances = 0;
let lastEndpoint = "";
let lastCredential: unknown;

class MockBlobServiceClient {
  static fromConnectionString(connectionString: string) {
    fromConnectionString(connectionString);
    return new MockBlobServiceClient(`cs:${connectionString}`, "connection-string");
  }

  constructor(endpoint: string, credential: unknown) {
    lastEndpoint = endpoint;
    lastCredential = credential;
  }

  getContainerClient(name: string) {
    const blobs = new Map<string, { content: Buffer; contentType?: string }>();
    const endpoint = lastEndpoint;
    const credential = lastCredential;
    return {
      name,
      endpoint,
      credential,
      _blobs: blobs,
      getBlockBlobClient(blobName: string) {
        return {
          uploadData: async (buffer: Buffer, options: any) => {
            blobs.set(blobName, {
              content: Buffer.from(buffer),
              contentType: options?.blobHTTPHeaders?.blobContentType,
            });
            return { etag: `etag-${name}-${blobName}`, versionId: "v1" };
          },
        };
      },
      getBlobClient(blobName: string) {
        return {
          withVersion() {
            return this;
          },
          async exists() {
            return blobs.has(blobName);
          },
          async getProperties() {
            const blob = blobs.get(blobName);
            if (!blob) throw new Error("BlobNotFound");
            return {
              contentType: blob.contentType,
              contentLength: blob.content.length,
              etag: `etag-${name}-${blobName}`,
            };
          },
          async download() {
            const blob = blobs.get(blobName);
            if (!blob) throw new Error("BlobNotFound");
            return {
              contentType: blob.contentType,
              contentLength: blob.content.length,
              etag: `etag-${name}-${blobName}`,
              readableStreamBody: Readable.from([blob.content]),
            };
          },
        };
      },
    };
  }
}

let tokenInstances = 0;
class MockDefaultAzureCredential {
  readonly kind = "default-azure-credential";
  constructor() {
    tokenInstances += 1;
    credentialInstances += 1;
  }
}

jest.unstable_mockModule("@azure/storage-blob", () => ({
  BlobServiceClient: MockBlobServiceClient,
  generateBlobSASQueryParameters: jest.fn(),
  BlobSASPermissions: class {
    static parse() {
      return new this();
    }
  },
}));

jest.unstable_mockModule("@azure/identity", () => ({
  DefaultAzureCredential: MockDefaultAzureCredential,
}));

type AzureMod = typeof import("../../../src/blob/azure/AzureBlobStoreService");
let AzureBlobStoreService: AzureMod["AzureBlobStoreService"];

beforeAll(async () => {
  ({ AzureBlobStoreService } = await import(
    "../../../src/blob/azure/AzureBlobStoreService"
  ));
});

beforeEach(() => {
  fromConnectionString.mockClear();
  credentialInstances = 0;
  tokenInstances = 0;
  lastEndpoint = "";
  lastCredential = undefined;
});

describe("AzureBlobStoreService lazy SDK loading", () => {
  it("initializes from a connection string and round-trips blobs through the fake SDK", async () => {
    const store = new AzureBlobStoreService();
    await store.initialize({
      provider: "azure-blob",
      sourceId: "azure-unit-cs",
      connectionString: "UseDevelopmentStorage=true",
      container: "unit-container",
    });

    expect(fromConnectionString).toHaveBeenCalledWith("UseDevelopmentStorage=true");
    expect(credentialInstances).toBe(0);
    expect(store.config.container).toBe("unit-container");

    const put = await store.put("docs/readme.txt", Buffer.from("hello"), {
      contentType: "text/plain",
    });
    expect(put.provider).toBe("azure-blob");
    expect(put.metadata.contentLength).toBe(5);

    const got = await store.get("docs/readme.txt");
    expect((await collectToBuffer(got.value)).toString()).toBe("hello");
    await expect(store.has("docs/readme.txt")).resolves.toBe(true);
    await expect(store.has("docs/missing.txt")).resolves.toBe(false);
    const stat = await store.stat("docs/readme.txt");
    expect(stat.contentLength).toBe(5);
    await expect(store.stat("docs/missing.txt")).rejects.toThrow();
  });

  it("initializes with DefaultAzureCredential from @azure/identity when no connection string is given", async () => {
    const store = new AzureBlobStoreService();
    await store.initialize({
      provider: "azure-blob",
      sourceId: "azure-unit-mi",
      accountName: "myaccount",
      container: "unit-container",
    });

    expect(fromConnectionString).not.toHaveBeenCalled();
    expect(tokenInstances).toBe(1);
    expect(lastEndpoint).toBe("https://myaccount.blob.core.windows.net");
    expect((lastCredential as { kind?: string })?.kind).toBe(
      "default-azure-credential"
    );
    expect(store.config.accountName).toBe("myaccount");
  });
});
