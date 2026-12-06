import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyPatchFile } from "../../../src/fs/patch";

async function writeTarget(
  root: string,
  relative: string,
  content: string
): Promise<string> {
  const target = join(root, relative);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

describe("applyPatchFile structured and unified patches", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "integrations-patch-"));
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("applies a golden structured patch with add, update, and delete", async () => {
    await writeTarget(root, "src/app.txt", "old line\nkeep\n");
    await writeTarget(root, "src/old.txt", "delete me\n");

    const patch = [
      "*** Begin Patch",
      "*** Add File: src/new.txt",
      "+hello",
      "+world",
      "*** Update File: src/app.txt",
      "@@",
      "-old line",
      "+new line",
      "*** Delete File: src/old.txt",
      "*** End Patch",
      "",
    ].join("\n");

    const result = await applyPatchFile(root, patch);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.phase).toBe("commit");
    expect(result.files).toHaveLength(3);
    const kinds = result.files.map((file) => file.kind);
    expect(kinds).toEqual(["add", "update", "delete"]);

    expect(await readFile(join(root, "src/new.txt"), "utf8")).toBe(
      "hello\nworld\n"
    );
    expect(await readFile(join(root, "src/app.txt"), "utf8")).toBe(
      "new line\nkeep\n"
    );
    await expect(readFile(join(root, "src/old.txt"), "utf8")).rejects.toMatchObject(
      { code: "ENOENT" }
    );
  });

  it("matches a whitespace-only difference and normalizes CRLF targets to LF", async () => {
    await writeTarget(root, "app.txt", "alpha\r\nbeta\r\ngamma\r\n");

    const patch = [
      "*** Begin Patch",
      "*** Update File: app.txt",
      "@@",
      "-beta   ",
      "+BETA",
      "*** End Patch",
      "",
    ].join("\n");

    const result = await applyPatchFile(root, patch);

    expect(result.ok).toBe(true);
    const written = await readFile(join(root, "app.txt"), "utf8");
    expect(written).toBe("alpha\nBETA\ngamma\n");
    expect(written).not.toContain("\r");
  });

  it("returns a syntax failure and leaves the target byte-for-byte unchanged", async () => {
    const target = await writeTarget(root, "app.txt", "original content\n");
    const before = await readFile(target);

    const malformed = [
      "*** Begin Patch",
      "*** Update File: app.txt",
      "@@",
      "-original content",
      "+changed content",
      "",
    ].join("\n");

    const result = await applyPatchFile(root, malformed);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.phase).toBe("syntax");
    expect(result.code).toBe("PATCH_SYNTAX");
    expect(typeof result.lineNumber).toBe("number");

    const after = await readFile(target);
    expect(after.equals(before)).toBe(true);
    expect(after.toString("utf8")).toBe("original content\n");
  });

  it("applies a standard unified diff to a file", async () => {
    await writeTarget(root, "src/app.txt", "alpha\nbeta\ngamma\n");

    const patch = [
      "--- a/src/app.txt",
      "+++ b/src/app.txt",
      "@@ -1,3 +1,3 @@",
      " alpha",
      "-beta",
      "+BETA",
      " gamma",
      "",
    ].join("\n");

    const result = await applyPatchFile(root, patch);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toHaveLength(1);
    expect(result.files[0].kind).toBe("update");
    expect(await readFile(join(root, "src/app.txt"), "utf8")).toBe(
      "alpha\nBETA\ngamma\n"
    );
  });
});
