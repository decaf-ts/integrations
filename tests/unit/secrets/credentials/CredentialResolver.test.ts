import { NotFoundError } from "@decaf-ts/db-decorators";
import {
  CredentialError,
  CredentialResolver,
  containsCredentialReference,
  credentialReferenceToken,
  extractCredentialReferences,
  isCredentialReference,
  resolveCredentialReferenceTarget,
  type CredentialReferenceStore,
} from "../../../../src/secrets/credentials";
import { SecretError } from "../../../../src/secrets/core/SecretErrors";
import type { SecretPayload } from "../../../../src/secrets/core/SecretTypes";

type Retriever = (
  nameOrRef: unknown,
  options?: unknown
) => Promise<SecretPayload>;

function store(
  retrieve: Retriever,
  metadata?: (nameOrRef: unknown) => Promise<unknown>
): CredentialReferenceStore {
  return {
    retrieve: retrieve as CredentialReferenceStore["retrieve"],
    ...(metadata
      ? { metadata: metadata as CredentialReferenceStore["metadata"] }
      : {}),
  };
}

function expectCredentialError(
  promise: Promise<unknown>,
  credentialCode: CredentialError["credentialCode"]
): Promise<void> {
  return expect(promise).rejects.toMatchObject({ credentialCode });
}

describe("CredentialResolver", () => {
  describe("resolve existing credentials", () => {
    it("interpolates a whole-string token from a string payload", async () => {
      const resolver = new CredentialResolver(
        store(async () => "sk-value")
      );

      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe(
        "sk-value"
      );
    });

    it("interpolates a whole-string token from an object payload", async () => {
      const resolver = new CredentialResolver(
        store(async () => ({ value: "sk-value" }))
      );

      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe(
        "sk-value"
      );
    });

    it("interpolates a token embedded in a larger string", async () => {
      const resolver = new CredentialResolver(
        store(async () => "sk-value")
      );

      await expect(
        resolver.resolve("Bearer ${credential:MY_KEY}")
      ).resolves.toBe("Bearer sk-value");
    });

    it("returns values without a credential reference unchanged", async () => {
      const resolver = new CredentialResolver(
        store(async () => {
          throw new Error("retrieve must not be called");
        })
      );

      await expect(resolver.resolve("literal-api-key")).resolves.toBe(
        "literal-api-key"
      );
    });

    it("resolves an object payload that exposes the token under `token`", async () => {
      const resolver = new CredentialResolver(
        store(async () => ({ token: "sk-token" }))
      );

      await expect(
        resolver.resolveReference("MY_KEY")
      ).resolves.toMatchObject({
        reference: "MY_KEY",
        value: "sk-token",
        source: "store",
      });
    });
  });

  describe("missing credentials fail closed", () => {
    it("maps NotFoundError from retrieve to CREDENTIAL_NOT_FOUND", async () => {
      const resolver = new CredentialResolver(
        store(async () => {
          throw new NotFoundError("secret does not exist");
        })
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_NOT_FOUND"
      );
    });

    it("maps SecretError(SECRET_NOT_FOUND) from retrieve to CREDENTIAL_NOT_FOUND", async () => {
      const resolver = new CredentialResolver(
        store(async () => {
          throw new SecretError("SECRET_NOT_FOUND", "secret does not exist");
        })
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_NOT_FOUND"
      );
    });

    it("fails closed when metadata reports undefined but retrieve succeeds", async () => {
      const resolver = new CredentialResolver(
        store(
          async () => {
            throw new NotFoundError("secret does not exist");
          },
          async () => undefined
        )
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_NOT_FOUND"
      );
    });
  });

  describe("expired credentials fail closed", () => {
    it("rejects an expired credential declared in metadata tags", async () => {
      const expiresAt = new Date(Date.now() - 60_000).toISOString();
      const resolver = new CredentialResolver(
        store(
          async () => "sk-value",
          async () => ({ tags: { expiresAt } })
        )
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_EXPIRED"
      );
    });

    it("rejects an expired credential declared in the object payload", async () => {
      const expiresAt = new Date(Date.now() - 60_000).toISOString();
      const resolver = new CredentialResolver(
        store(async () => ({ value: "sk-value", expiresAt }))
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_EXPIRED"
      );
    });
  });

  describe("cache and refresh", () => {
    it("serves from cache, then refresh re-reads and updates the resolved value", async () => {
      const state = { value: "A" };
      const resolver = new CredentialResolver(
        store(async () => state.value),
        { cacheTtlMs: 60_000 }
      );

      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe("A");

      state.value = "B";
      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe("A");
      expect(resolver.size).toBe(1);

      await expect(resolver.refresh("${credential:MY_KEY}")).resolves.toBe("B");
      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe("B");
    });

    it("invalidate forces the next resolve to read again", async () => {
      const state = { value: "A" };
      const resolver = new CredentialResolver(
        store(async () => state.value),
        { cacheTtlMs: 60_000 }
      );

      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe("A");
      state.value = "B";
      resolver.invalidate("MY_KEY");
      expect(resolver.size).toBe(0);
      await expect(resolver.resolve("${credential:MY_KEY}")).resolves.toBe("B");
    });
  });

  describe("invalid references fail closed", () => {
    it("rejects a reference containing whitespace", async () => {
      const resolver = new CredentialResolver(
        store(async () => "sk-value")
      );

      await expectCredentialError(
        resolver.resolve("${credential:bad ref}"),
        "CREDENTIAL_REFERENCE_INVALID"
      );
    });

    it("rejects an empty reference passed directly", async () => {
      const resolver = new CredentialResolver(
        store(async () => "sk-value")
      );

      await expectCredentialError(
        resolver.resolveReference(""),
        "CREDENTIAL_REFERENCE_INVALID"
      );
    });

    it("rejects a ${credential:} token with no reference name", async () => {
      const resolver = new CredentialResolver(
        store(async () => "sk-value")
      );

      await expectCredentialError(
        resolver.resolve("${credential:}"),
        "CREDENTIAL_REFERENCE_INVALID"
      );
    });
  });

  describe("optional fail-closed and payload shapes", () => {
    it("rejects a disabled credential", async () => {
      const resolver = new CredentialResolver(
        store(
          async () => "sk-value",
          async () => ({ enabled: false })
        )
      );

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_DISABLED"
      );
    });

    it("rejects an empty string payload", async () => {
      const resolver = new CredentialResolver(store(async () => ""));

      await expectCredentialError(
        resolver.resolve("${credential:MY_KEY}"),
        "CREDENTIAL_INVALID_PAYLOAD"
      );
    });
  });
});

describe("credential reference helpers", () => {
  it("detects whole-string and embedded references", () => {
    expect(isCredentialReference("${credential:MY_KEY}")).toBe(true);
    expect(isCredentialReference("Bearer ${credential:MY_KEY}")).toBe(false);
    expect(containsCredentialReference("Bearer ${credential:MY_KEY}")).toBe(
      true
    );
    expect(containsCredentialReference("literal")).toBe(false);
  });

  it("extracts unique references by name", () => {
    expect(
      extractCredentialReferences(
        "${credential:A}/${credential:B}/${credential:A}"
      )
    ).toEqual(["A", "B"]);
  });

  it("builds a token for a reference", () => {
    expect(credentialReferenceToken("MY_KEY")).toBe("${credential:MY_KEY}");
  });

  it("accepts secret names and secrets/<provider>/<name> references", () => {
    expect(resolveCredentialReferenceTarget("MY_KEY")).toBe("MY_KEY");
    expect(
      resolveCredentialReferenceTarget("secrets/model/MY_KEY")
    ).toMatchObject({ name: "MY_KEY" });
  });

  it("rejects an empty target", () => {
    expect(() => resolveCredentialReferenceTarget("")).toThrow(CredentialError);
    expect(() => resolveCredentialReferenceTarget("   ")).toThrow(
      CredentialError
    );
  });
});
