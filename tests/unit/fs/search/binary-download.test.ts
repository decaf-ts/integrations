import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { describe, expect, it, jest } from "@jest/globals";
import { SearchBinaryMissingError } from "../../../../src/fs/search/errors";
import { makeTempDir, removeFixture } from "./fixture";

const ARCHIVE_BINARY_PATH = "ripgrep-15.2.0-x86_64-unknown-linux-musl/rg";

class FakeRequest extends EventEmitter {
  destroy = jest.fn();
}

class FakeResponse extends EventEmitter {
  destroy = jest.fn();
  resume = jest.fn();

  constructor(
    public statusCode: number,
    public headers: Record<string, string> = {}
  ) {
    super();
  }
}

type GetCallback = (response: FakeResponse) => void;

const httpsRequests: FakeRequest[] = [];
const httpsGet = jest.fn(
  (
    _url: URL,
    _options: { timeout?: number },
    _callback: GetCallback
  ): FakeRequest => {
    const request = new FakeRequest();
    httpsRequests.push(request);
    return request;
  }
);
const httpGet = jest.fn(() => {
  throw new Error("http.get must not be called");
});

jest.unstable_mockModule("node:https", () => ({ get: httpsGet }));
jest.unstable_mockModule("node:http", () => ({ get: httpGet }));

type BinaryModule = typeof import("../../../../src/fs/search/binary");
let binary: BinaryModule;

beforeAll(async () => {
  binary = await import("../../../../src/fs/search/binary");
});

beforeEach(() => {
  httpsGet.mockClear();
  httpGet.mockClear();
  httpsRequests.length = 0;
});

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000755\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(
    `${content.length.toString(8).padStart(11, "0")}\0`,
    124,
    "ascii"
  );
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
  content.copy(padded);
  return Buffer.concat([header, padded]);
}

function makeArchive(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const blocks = entries.map((entry) =>
    tarEntry(
      entry.name,
      Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, "utf8")
    )
  );
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024, 0)]));
}

async function withRelease(
  patch: Partial<BinaryModule["RIPGREP_RELEASES"][string]>,
  run: () => Promise<void>
): Promise<void> {
  const registry = binary.RIPGREP_RELEASES as unknown as Record<
    string,
    BinaryModule["RIPGREP_RELEASES"][string]
  >;
  const original = registry["linux-x64"];
  registry["linux-x64"] = { ...original, ...patch };
  try {
    await run();
  } finally {
    registry["linux-x64"] = original;
  }
}

async function withTempEnv(
  run: (paths: { root: string; cacheDir: string }) => Promise<void>
): Promise<void> {
  const root = await makeTempDir("rg-m1-root-");
  const cacheDir = await makeTempDir("rg-m1-cache-");
  try {
    await run({ root, cacheDir });
  } finally {
    await removeFixture(root);
    await removeFixture(cacheDir);
  }
}

function respondOnce(response: FakeResponse): void {
  httpsGet.mockImplementationOnce((_url, _options, callback) => {
    const request = new FakeRequest();
    httpsRequests.push(request);
    setImmediate(() => callback(response));
    return request;
  });
}

describe("ripgrep download hardening (M1)", () => {
  it("rejects a malformed redirect Location without an uncaught throw", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      respondOnce(new FakeResponse(302, { location: "http://[malformed" }));

      const attempt = binary.ensureRipgrepBinary({
        cwd: root,
        cacheDir,
        platform: "linux",
        arch: "x64",
        env: {},
        timeoutMs: 500,
      });

      await expect(attempt).rejects.toBeInstanceOf(SearchBinaryMissingError);
      await expect(attempt).rejects.toThrow(
        /Invalid URL|invalid ripgrep download URL|invalid redirect location/
      );
      expect(httpsGet).toHaveBeenCalledTimes(1);
      expect(httpGet).not.toHaveBeenCalled();
    });
  });

  it("rejects a response body larger than the 32 MiB cap and destroys the request", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      let request: FakeRequest | undefined;
      let response: FakeResponse | undefined;
      httpsGet.mockImplementationOnce((_url, _options, callback) => {
        request = new FakeRequest();
        httpsRequests.push(request);
        setImmediate(() => {
          response = new FakeResponse(200);
          callback(response);
          for (let index = 0; index < 33; index += 1) {
            response.emit("data", chunk);
          }
          response.emit("end");
        });
        return request;
      });

      await expect(
        binary.ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          timeoutMs: 500,
        })
      ).rejects.toThrow(
        /ripgrep download exceeded maximum size of 33554432 bytes/
      );

      expect(response?.destroy).toHaveBeenCalled();
      expect(request?.destroy).toHaveBeenCalled();
    });
  });

  it("rejects a redirect to an http: URL", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      respondOnce(
        new FakeResponse(302, { location: "http://github.com/archive.tar.gz" })
      );

      await expect(
        binary.ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          timeoutMs: 500,
        })
      ).rejects.toThrow(/https required/);
      expect(httpsGet).toHaveBeenCalledTimes(1);
      expect(httpGet).not.toHaveBeenCalled();
    });
  });

  it("rejects a redirect to an untrusted host", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      respondOnce(
        new FakeResponse(302, {
          location: "https://evil.example.com/archive.tar.gz",
        })
      );

      await expect(
        binary.ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          timeoutMs: 500,
        })
      ).rejects.toThrow(/untrusted host "evil\.example\.com"/);
      expect(httpsGet).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects a non-https initial archive URL before any request", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      await withRelease(
        {
          archiveUrl:
            "http://github.com/BurntSushi/ripgrep/releases/download/15.2.0/ripgrep.tar.gz",
        },
        async () => {
          await expect(
            binary.ensureRipgrepBinary({
              cwd: root,
              cacheDir,
              platform: "linux",
              arch: "x64",
              env: {},
              timeoutMs: 500,
            })
          ).rejects.toThrow(/https required/);
        }
      );
      expect(httpsGet).not.toHaveBeenCalled();
      expect(httpGet).not.toHaveBeenCalled();
    });
  });

  it("enforces the total download deadline across redirects", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      httpsGet.mockImplementationOnce((_url, _options, callback) => {
        const request = new FakeRequest();
        httpsRequests.push(request);
        setImmediate(() =>
          callback(
            new FakeResponse(302, {
              location: "https://objects.githubusercontent.com/archive.tar.gz",
            })
          )
        );
        return request;
      });
      httpsGet.mockImplementationOnce(() => {
        const request = new FakeRequest();
        httpsRequests.push(request);
        return request;
      });

      await expect(
        binary.ensureRipgrepBinary({
          cwd: root,
          cacheDir,
          platform: "linux",
          arch: "x64",
          env: {},
          timeoutMs: 40,
        })
      ).rejects.toThrow(/ripgrep download timed out/);

      expect(httpsGet).toHaveBeenCalledTimes(2);
      expect(httpsRequests[1]?.destroy).toHaveBeenCalled();
    });
  });

  it("follows an allowlisted https redirect and verifies the downloaded archive", async () => {
    await withTempEnv(async ({ root, cacheDir }) => {
      const binaryContent = Buffer.from("#!/bin/sh\necho verified rg\n", "utf8");
      const archive = makeArchive([
        { name: ARCHIVE_BINARY_PATH, content: binaryContent },
      ]);

      httpsGet.mockImplementationOnce((_url, _options, callback) => {
        const request = new FakeRequest();
        httpsRequests.push(request);
        setImmediate(() =>
          callback(
            new FakeResponse(302, {
              location: "https://objects.githubusercontent.com/archive.tar.gz",
            })
          )
        );
        return request;
      });
      httpsGet.mockImplementationOnce((_url, _options, callback) => {
        const request = new FakeRequest();
        httpsRequests.push(request);
        setImmediate(() => {
          const response = new FakeResponse(200);
          callback(response);
          response.emit("data", archive);
          response.emit("end");
        });
        return request;
      });

      await withRelease(
        {
          archiveSha256: sha256(archive),
          binarySha256: sha256(binaryContent),
        },
        async () => {
          const binaryPath = await binary.ensureRipgrepBinary({
            cwd: root,
            cacheDir,
            platform: "linux",
            arch: "x64",
            env: {},
            timeoutMs: 500,
          });
          expect(binaryPath).toBe(
            binary.ripgrepCachePath({
              cacheDir,
              platform: "linux",
              arch: "x64",
              env: {},
            })
          );
        }
      );

      expect(httpsGet).toHaveBeenCalledTimes(2);
      expect(httpGet).not.toHaveBeenCalled();
    });
  });
});
