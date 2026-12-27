import {
  RipgrepSearch,
  buildGrepCommand,
  parseGrepJson,
} from "../../../../src/fs/search";
import { installTestRipgrepBinary } from "./binary.fixture";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

describe("RipgrepSearch.grep golden fixtures and JSON parsing", () => {
  let root: string;
  let search: RipgrepSearch;
  let restoreBinary: () => void;

  beforeAll(async () => {
    restoreBinary = installTestRipgrepBinary();
    root = await makeTempDir("rg-grep-");
    await writeFixture(root, {
      "src/a.ts": "const needle = 1;\nconst other = 2;\nconst needleAgain = 3;\n",
      "src/b.ts": "needle here\n",
      "docs/readme.md": "needle docs\n",
    });
    search = new RipgrepSearch({ cwd: root });
  });

  afterAll(async () => {
    if (restoreBinary) restoreBinary();
    if (root) await removeFixture(root);
  });

  it("returns exact matches sorted by path then line number", async () => {
    const result = await search.grep({ pattern: "needle" });
    expect(result.root).toBe(".");
    expect(result.matches).toEqual([
      { path: "docs/readme.md", lineNumber: 1, line: "needle docs" },
      { path: "src/a.ts", lineNumber: 1, line: "const needle = 1;" },
      { path: "src/a.ts", lineNumber: 3, line: "const needleAgain = 3;" },
      { path: "src/b.ts", lineNumber: 1, line: "needle here" },
    ]);
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(false);
  });

  it("narrows the searched files with a positive include glob", async () => {
    const result = await search.grep({ pattern: "needle", include: "*.ts" });
    expect(result.matches).toEqual([
      { path: "src/a.ts", lineNumber: 1, line: "const needle = 1;" },
      { path: "src/a.ts", lineNumber: 3, line: "const needleAgain = 3;" },
      { path: "src/b.ts", lineNumber: 1, line: "needle here" },
    ]);
    expect(result.total).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("returns an empty result with total 0 for a non-matching pattern", async () => {
    const result = await search.grep({ pattern: "zzzz-no-such-token" });
    expect(result.matches).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("builds the canonical --json argv with the regexp as one element", () => {
    expect(buildGrepCommand({ pattern: "needle" })).toEqual([
      "--json",
      "--no-config",
      "--color=never",
      "--regexp=needle",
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

  it("includes the include glob, excludes and path separator in the grep argv", () => {
    const argv = buildGrepCommand(
      {
        pattern: "needle",
        include: "*.{ts,jsx}",
        path: "src",
        exclude: ["dist/**"],
      },
      { ignoreFiles: ["/tmp/fixture/.ignore"] }
    );
    expect(argv).toContain("--regexp=needle");
    expect(argv).toContain("--glob=*.{ts,jsx}");
    expect(argv).toContain("--glob=!dist/**");
    expect(argv).toContain("--ignore-file=/tmp/fixture/.ignore");
    expect(argv.slice(-2)).toEqual(["--", "src"]);
  });

  it("parses match records and skips begin, end and summary records", () => {
    const stdout = [
      JSON.stringify({ type: "begin", data: { path: { text: "src/a.ts" } } }),
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "src/a.ts" },
          line_number: 7,
          lines: { text: "needle here\n" },
        },
      }),
      JSON.stringify({ type: "end", data: { path: { text: "src/a.ts" } } }),
      JSON.stringify({ type: "summary", data: { stats: {} } }),
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "src/b.ts" },
          line_number: 2,
          lines: { text: "another needle" },
        },
      }),
      "",
    ].join("\n");

    expect(parseGrepJson(stdout)).toEqual([
      { path: "src/a.ts", lineNumber: 7, line: "needle here" },
      { path: "src/b.ts", lineNumber: 2, line: "another needle" },
    ]);
  });
});
