/**
 * @module integrations/tests/unit/plugins/sdk/skills.test
 * @summary Unit coverage for `BundledSkillProvider`: multi-root discovery,
 * frontmatter parsing, include filters, symlink policy, kebab-case name
 * validation and fallbacks, `load`, and the missing-root error path.
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_SKILL_NAME_PATTERN,
  BundledSkillProvider,
  createBundledSkillProvider,
  PluginError,
} from "../../../../src/plugins/sdk";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bundled-skills-"));
  dirs.push(dir);
  return dir;
}

function writeSkill(
  root: string,
  directory: string,
  content: string
): string {
  const skillDir = join(root, directory);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), content, "utf8");
  return skillDir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createBundledSkillProvider", () => {
  it("returns a BundledSkillProvider with defaults", () => {
    const root = tempDir();
    const provider = createBundledSkillProvider({ name: "custom", root });

    expect(provider).toBeInstanceOf(BundledSkillProvider);
    expect(provider.name).toBe("custom");
    expect(provider.layers).toEqual(["custom"]);
  });

  it("discovers frontmatter skills across multiple roots and loads their bodies", async () => {
    const rootA = tempDir();
    const rootB = tempDir();
    writeSkill(
      rootA,
      "alpha-skill",
      "---\nname: alpha-skill\ndescription: Alpha from A.\n---\n# Alpha\nAlpha body.\n"
    );
    writeSkill(
      rootB,
      "beta-skill",
      "---\nname: beta-skill\ndescription: Beta from B.\n---\n# Beta\nBeta body.\n"
    );

    const provider = createBundledSkillProvider({
      name: "test",
      roots: [rootA, rootB],
      layers: ["builtin"],
    });

    const discovered = await provider.discover();
    const byName = new Map(discovered.map((entry) => [entry.name, entry]));

    expect([...byName.keys()].sort()).toEqual(["alpha-skill", "beta-skill"]);
    expect(byName.get("alpha-skill")).toMatchObject({
      description: "Alpha from A.",
      source: "builtin",
      rank: 250,
    });

    const loaded = await provider.load("alpha-skill");
    expect(loaded?.name).toBe("alpha-skill");
    expect(loaded?.description).toBe("Alpha from A.");
    expect(loaded?.content).toContain("Alpha body.");
    expect(loaded?.content).not.toContain("---");

    expect(await provider.load("missing-skill")).toBeUndefined();
  });

  it("keeps the first root when two roots expose the same skill name", async () => {
    const rootA = tempDir();
    const rootB = tempDir();
    writeSkill(
      rootA,
      "duplicate",
      "---\nname: duplicate\ndescription: from A\n---\nA body\n"
    );
    writeSkill(
      rootB,
      "duplicate",
      "---\nname: duplicate\ndescription: from B\n---\nB body\n"
    );

    const provider = createBundledSkillProvider({
      name: "test",
      roots: [rootA, rootB],
    });

    const discovered = await provider.discover();
    expect(discovered).toHaveLength(1);
    expect(discovered[0].description).toBe("from A");
    expect(discovered[0].path).toBe(join(rootA, "duplicate", "SKILL.md"));
  });
});

describe("BundledSkillProvider include filter", () => {
  function buildProvider(include: unknown) {
    const root = tempDir();
    writeSkill(root, "one-skill", "---\nname: one-skill\n---\none\n");
    writeSkill(root, "two-skill", "---\nname: two-skill\n---\ntwo\n");
    return createBundledSkillProvider({
      name: "test",
      root,
      include: include as never,
    });
  }

  it("filters by exact string name", async () => {
    const provider = buildProvider("one-skill");
    expect((await provider.discover()).map((entry) => entry.name)).toEqual([
      "one-skill",
    ]);
  });

  it("filters by RegExp", async () => {
    const provider = buildProvider(/^two-/);
    expect((await provider.discover()).map((entry) => entry.name)).toEqual([
      "two-skill",
    ]);
  });

  it("filters by a list and a predicate", async () => {
    const list = buildProvider(["one-skill"]);
    expect((await list.discover()).map((entry) => entry.name)).toEqual([
      "one-skill",
    ]);

    const predicate = buildProvider((candidate: { name: string }) =>
      candidate.name.endsWith("two-skill")
    );
    expect((await predicate.discover()).map((entry) => entry.name)).toEqual([
      "two-skill",
    ]);
  });
});

describe("BundledSkillProvider symlink policy", () => {
  it("skips symlinked skill directories unless followSymlinks is enabled", async () => {
    const root = tempDir();
    const external = tempDir();
    writeSkill(external, "linked-target", "# Linked\nLinked body.\n");
    symlinkSync(join(external, "linked-target"), join(root, "linked-skill"), "dir");

    const skipped = createBundledSkillProvider({ name: "test", root });
    expect(await skipped.discover()).toEqual([]);

    const followed = createBundledSkillProvider({
      name: "test",
      root,
      followSymlinks: true,
    });
    const discovered = await followed.discover();
    expect(discovered.map((entry) => entry.name)).toEqual(["linked-skill"]);
  });
});

describe("BundledSkillProvider name handling", () => {
  it("skips non-kebab names and falls back to directory/file names", async () => {
    const root = tempDir();
    writeSkill(root, "Bad_Name", "---\nname: Bad_Name\n---\nbad\n");
    writeSkill(root, "dir-fallback", "# Heading\nDir fallback body.\n");
    writeFileSync(join(root, "file-fallback.md"), "# File\nFile fallback body.\n", "utf8");

    const provider = createBundledSkillProvider({ name: "test", root });
    const discovered = await provider.discover();

    expect(discovered.map((entry) => entry.name).sort()).toEqual([
      "dir-fallback",
      "file-fallback",
    ]);
    expect(discovered.every((entry) => BUNDLED_SKILL_NAME_PATTERN.test(entry.name))).toBe(
      true
    );

    const loaded = await provider.load("file-fallback");
    expect(loaded?.content).toContain("File fallback body.");
  });
});

describe("BundledSkillProvider errors", () => {
  it("throws a PluginError when a configured root is missing", async () => {
    const provider = createBundledSkillProvider({
      name: "test",
      root: join(tempDir(), "does-not-exist"),
    });

    await expect(provider.discover()).rejects.toThrow(PluginError);
    await expect(provider.discover()).rejects.toThrow(/is not readable/);
  });

  it("requires a name and at least one root", () => {
    expect(() => createBundledSkillProvider({ name: "" })).toThrow(PluginError);
    expect(() => createBundledSkillProvider({ name: "test" })).toThrow(
      PluginError
    );
  });
});
