import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  SearchBinaryMissingError,
  SearchInvalidPatternError,
  SearchValidationError,
  createRipgrepSearch,
  resolveRipgrepBinary,
} from "../../../../src/fs/search";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

describe("packaged ripgrep binary resolution and argument validation", () => {
  let root: string;

  beforeAll(async () => {
    root = await makeTempDir("rg-binary-");
    await writeFixture(root, { "a.ts": "needle\n" });
  });

  afterAll(async () => {
    if (root) await removeFixture(root);
  });

  it("resolves the vendored linux-x64 binary and never the host /usr/bin/rg", () => {
    const binary = resolveRipgrepBinary({
      cwd: root,
      platform: "linux",
      arch: "x64",
      env: {},
    });

    expect(isAbsolute(binary)).toBe(true);
    expect(binary).not.toBe("/usr/bin/rg");
    expect(
      binary.endsWith(join("integrations", "src", "assets", "ripgrep", "linux-x64", "rg"))
    ).toBe(true);
    expect(existsSync(binary)).toBe(true);
    expect(statSync(binary).isFile()).toBe(true);

    const version = execFileSync(binary, ["--version"], { encoding: "utf8" });
    expect(version).toContain("ripgrep");
  });

  it("fails closed with SEARCH_BINARY_MISSING for an unsupported platform", () => {
    let caught: unknown;
    try {
      resolveRipgrepBinary({
        cwd: root,
        platform: "sunos",
        arch: "sparc",
        env: {},
      });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearchBinaryMissingError);
    expect((caught as SearchBinaryMissingError).searchCode).toBe(
      "SEARCH_BINARY_MISSING"
    );
  });

  it("rejects empty patterns, blank paths and invalid include globs", async () => {
    const search = createRipgrepSearch({ cwd: root });

    await expect(search.glob({ pattern: "" })).rejects.toBeInstanceOf(
      SearchValidationError
    );
    await expect(
      search.grep({ pattern: "needle", path: "   " })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "   " })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "!*.ts" })
    ).rejects.toBeInstanceOf(SearchValidationError);
    await expect(
      search.grep({ pattern: "needle", include: "*.ts,*.js" })
    ).rejects.toBeInstanceOf(SearchValidationError);
  });

  it("classifies a malformed glob as SearchInvalidPatternError", async () => {
    const search = createRipgrepSearch({ cwd: root });
    await expect(search.glob({ pattern: "[" })).rejects.toBeInstanceOf(
      SearchInvalidPatternError
    );
  });
});
