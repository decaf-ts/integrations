import { RipgrepSearch } from "../../../../src/fs/search";
import { installTestRipgrepBinary } from "./binary.fixture";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

describe("RipgrepSearch ignore rules", () => {
  let root: string;
  let search: RipgrepSearch;
  let vcsRoot: string;
  let vcsSearch: RipgrepSearch;
  let restoreBinary: () => void;

  beforeAll(async () => {
    restoreBinary = installTestRipgrepBinary();
    root = await makeTempDir("rg-ignore-");
    await writeFixture(root, {
      "keep.ts": "needle keep\n",
      ".gitignore": "secret.ts\nignored/\n",
      ".ignore": "also-ignored.ts\n",
      "secret.ts": "needle secret\n",
      "also-ignored.ts": "needle also ignored\n",
      "ignored/inner.ts": "needle ignored\n",
      "node_modules/pkg/index.ts": "needle vendored\n",
      ".hidden/secret.ts": "needle hidden\n",
    });
    search = new RipgrepSearch({ cwd: root });

    vcsRoot = await makeTempDir("rg-ignore-vcs-");
    await writeFixture(vcsRoot, {
      "src/keep.ts": "keep\n",
      ".git/config": "[core]\n",
      ".git/objects/blob.ts": "vcs\n",
    });
    vcsSearch = new RipgrepSearch({ cwd: vcsRoot });
  });

  afterAll(async () => {
    if (restoreBinary) restoreBinary();
    if (root) await removeFixture(root);
    if (vcsRoot) await removeFixture(vcsRoot);
  });

  it("honors a root .gitignore and .ignore file in grep even when the fixture is not a git repo", async () => {
    const result = await search.grep({ pattern: "needle" });
    const paths = result.matches.map((match) => match.path);
    expect(paths).toContain("keep.ts");
    expect(paths).not.toContain("secret.ts");
    expect(paths).not.toContain("also-ignored.ts");
    expect(paths).not.toContain("ignored/inner.ts");
  });

  it("prunes a .gitignore-ignored directory in glob even when the fixture is not a git repo", async () => {
    const result = await search.glob({ pattern: "**/*.ts" });
    expect(result.paths).toContain("keep.ts");
    expect(result.paths).not.toContain("ignored/inner.ts");
  });

  it("excludes a .gitignore-ignored file in glob even when the fixture is not a git repo", async () => {
    const result = await search.glob({ pattern: "**/*.ts" });
    expect(result.paths).not.toContain("secret.ts");
  });

  it("excludes node_modules by default and includes it only when opted in", async () => {
    const excluded = await search.glob({ pattern: "**/*.ts" });
    expect(excluded.paths).not.toContain("node_modules/pkg/index.ts");

    const included = await search.glob({
      pattern: "**/*.ts",
      includeNodeModules: true,
    });
    expect(included.paths).toContain("node_modules/pkg/index.ts");
  });

  it("skips hidden files by default and finds them when hidden is requested", async () => {
    const byDefault = await search.glob({ pattern: "**/*.ts" });
    expect(byDefault.paths).not.toContain(".hidden/secret.ts");

    const visible = await search.glob({ pattern: "**/*.ts", hidden: true });
    expect(visible.paths).toContain(".hidden/secret.ts");
  });

  it("excludes VCS metadata (.git) even when hidden files are requested", async () => {
    const result = await vcsSearch.glob({ pattern: "**/*.ts", hidden: true });
    expect(result.paths).toContain("src/keep.ts");
    expect(result.paths).not.toContain(".git/objects/blob.ts");
  });

  it("drops the ignore files and node_modules guard when noIgnore and includeNodeModules are set", async () => {
    const result = await search.glob({
      pattern: "**/*.ts",
      noIgnore: true,
      includeNodeModules: true,
      hidden: true,
    });
    expect(result.paths).toContain("secret.ts");
    expect(result.paths).toContain("ignored/inner.ts");
    expect(result.paths).toContain("also-ignored.ts");
    expect(result.paths).toContain("node_modules/pkg/index.ts");
  });
});
