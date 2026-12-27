import { RipgrepSearch, buildGlobCommand, createRipgrepSearch } from "../../../../src/fs/search";
import { installTestRipgrepBinary } from "./binary.fixture";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

describe("RipgrepSearch.glob golden fixtures", () => {
  let root: string;
  let search: RipgrepSearch;
  let restoreBinary: () => void;

  beforeAll(async () => {
    restoreBinary = installTestRipgrepBinary();
    root = await makeTempDir("rg-glob-");
    await writeFixture(root, {
      "index.ts": "export {};\n",
      "src/a.ts": "export const a = 1;\n",
      "src/styles.css": "body { color: red; }\n",
      "src/nested/b.ts": "export const b = 2;\n",
      "src/nested/deep/c.ts": "export const c = 3;\n",
      "docs/readme.md": "# docs\n",
    });
    search = createRipgrepSearch({ cwd: root });
  });

  afterAll(async () => {
    if (restoreBinary) restoreBinary();
    if (root) await removeFixture(root);
  });

  it("is created by the factory and returns the exact sorted, deduped relative paths", async () => {
    expect(search).toBeInstanceOf(RipgrepSearch);
    const result = await search.glob({ pattern: "**/*.ts" });
    expect(result.root).toBe(".");
    expect(result.paths).toEqual([
      "index.ts",
      "src/a.ts",
      "src/nested/b.ts",
      "src/nested/deep/c.ts",
    ]);
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(false);
  });

  it("returns an empty result with total 0 for a non-matching pattern", async () => {
    const result = await search.glob({ pattern: "**/*.nomatch" });
    expect(result.paths).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("scopes the walk to a requested subtree while keeping workdir-relative paths", async () => {
    const result = await search.glob({
      pattern: "**/*.ts",
      path: "src/nested",
    });
    expect(result.root).toBe("src/nested");
    expect(result.paths).toEqual([
      "src/nested/b.ts",
      "src/nested/deep/c.ts",
    ]);
    expect(result.total).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("builds the canonical --files argv with default node_modules and VCS negatives", () => {
    expect(buildGlobCommand({ pattern: "**/*.ts" })).toEqual([
      "--files",
      "--no-config",
      "--color=never",
      "--glob=**/*.ts",
      "--glob=!**/node_modules/**",
      "--glob=!node_modules/**",
      "--glob=!**/.git/**",
      "--glob=!.git/**",
      "--glob=!**/.hg/**",
      "--glob=!.hg/**",
      "--glob=!**/.svn/**",
      "--glob=!.svn/**",
      "--glob=!**/.bzr/**",
      "--glob=!.bzr/**",
      "--glob=!**/.jj/**",
      "--glob=!.jj/**",
    ]);
  });

  it("adds ignore files, visibility flags, excludes and the path separator to the argv", () => {
    const argv = buildGlobCommand(
      {
        pattern: "*.ts",
        path: "src",
        exclude: ["**/gen/**", "!**/vendor/**"],
        hidden: true,
        noIgnore: true,
        includeNodeModules: true,
      },
      { ignoreFiles: ["/tmp/fixture/.gitignore"] }
    );
    expect(argv).toContain("--hidden");
    expect(argv).toContain("--no-ignore");
    expect(argv).toContain("--ignore-file=/tmp/fixture/.gitignore");
    expect(argv).toContain("--glob=*.ts");
    expect(argv).toContain("--glob=!**/gen/**");
    expect(argv).toContain("--glob=!**/vendor/**");
    expect(argv).not.toContain("--glob=!**/node_modules/**");
    expect(argv.slice(-2)).toEqual(["--", "src"]);
  });
});
