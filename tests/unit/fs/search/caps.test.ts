import { RipgrepSearch, SearchOutputOverflowError } from "../../../../src/fs/search";
import { installTestRipgrepBinary } from "./binary.fixture";
import { makeTempDir, removeFixture, writeFixture } from "./fixture";

describe("RipgrepSearch output caps", () => {
  let root: string;
  let search: RipgrepSearch;
  let restoreBinary: () => void;

  beforeAll(async () => {
    restoreBinary = installTestRipgrepBinary();
    root = await makeTempDir("rg-caps-");
    await writeFixture(root, {
      "a.ts": "needle one\n",
      "b.ts": "needle two\n",
      "c.ts": "needle three\n",
      "long.ts": `needle ${"x".repeat(200)}\n`,
    });
    search = new RipgrepSearch({ cwd: root });
  });

  afterAll(async () => {
    if (restoreBinary) restoreBinary();
    if (root) await removeFixture(root);
  });

  it("caps glob results while reporting the full total", async () => {
    const result = await search.glob({ pattern: "**/*.ts" }, { maxResults: 1 });
    expect(result.paths.length).toBe(1);
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(true);
  });

  it("caps grep matches while reporting the full total", async () => {
    const result = await search.grep({ pattern: "needle" }, { maxMatches: 1 });
    expect(result.matches.length).toBe(1);
    expect(result.total).toBe(4);
    expect(result.truncated).toBe(true);
  });

  it("truncates long match lines on a UTF-8 boundary with the suffix", async () => {
    const result = await search.grep(
      { pattern: "needle", path: "long.ts" },
      { maxLineBytes: 10 }
    );
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].line).toBe("needle xxx (line truncated)");
  });

  it("throws SearchOutputOverflowError when stdout exceeds maxOutputBytes", async () => {
    await expect(
      search.grep({ pattern: "needle" }, { maxOutputBytes: 10 })
    ).rejects.toBeInstanceOf(SearchOutputOverflowError);
  });
});
