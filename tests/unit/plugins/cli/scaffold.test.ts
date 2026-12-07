/**
 * @module integrations/tests/unit/plugins/cli/scaffold.test
 * @summary Unit coverage for the v2 plugin scaffold against the pinned local
 * template tree: the rendered file set, manifest parsing, identity derivation,
 * the SDK entrypoint, CSS-only theming, scaffold metadata, and the disk-write
 * semantics (empty target, non-empty refusal, force overwrite, dry planning).
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePluginManifest,
  PluginError,
} from "@decaf-ts/ui-decorators/plugin";
import {
  LocalTemplateSource,
  computeTemplateDigest,
  readTemplateManifest,
} from "../../../../src/plugins/cli/template-source";
import { planScaffold, scaffoldPlugin } from "../../../../src/plugins/cli/scaffold";

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_ROOT = resolve(HERE, "../../../..");
const TEMPLATE_ROOT = resolve(INTEGRATIONS_ROOT, "templates/plugin/v2");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "create-decaf-plugin-"));
  dirs.push(dir);
  return dir;
}

function localSource(): LocalTemplateSource {
  return new LocalTemplateSource({ root: TEMPLATE_ROOT });
}

function customPropertyTokens(block: string): string[] {
  return [...block.matchAll(/--([\w-]+)\s*:/g)].map((match) => match[1]);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("planScaffold with the local template source", () => {
  it("renders the 21-file v2 layout for an npm package name", async () => {
    const plan = await planScaffold({
      name: "@decaf-ts/notes",
      source: localSource(),
    });
    const files = Object.keys(plan.files);

    expect(files).toHaveLength(21);
    expect(files).toEqual(
      expect.arrayContaining([
        "package.json",
        "tsconfig.json",
        "jest.config.cjs",
        "eslint.config.js",
        ".gitignore",
        "src/index.ts",
        "src/shared/plugin.ts",
        "src/shared/index.ts",
        "src/shared/notes-panel.model.ts",
        "src/shared/notes-page.model.ts",
        "src/shared/notes-locale.model.ts",
        "src/shared/i18n/en.json",
        "src/backend/index.ts",
        "src/ui/index.ts",
        "theme/notes.css",
        "assets/.gitkeep",
        "skills/.gitkeep",
        "tests/unit/notes.test.ts",
        "README.md",
        "AGENTS.md",
        ".decaf-scaffold.json",
      ])
    );
    expect(plan.root.endsWith("notes")).toBe(true);
  });

  it("derives the identity from the package name", async () => {
    const plan = await planScaffold({
      name: "@acme/super-widget",
      source: localSource(),
    });

    expect(plan.identity).toEqual({
      packageName: "@acme/super-widget",
      pluginId: "super-widget",
      description: "A decaf plugin (super-widget).",
      className: "SuperWidget",
      variableName: "superWidget",
      fileBase: "super-widget",
    });
  });

  it("honors an explicit description and plugin id", async () => {
    const plan = await planScaffold({
      name: "@acme/widget",
      id: "custom-id",
      description: "Custom plugin",
      source: localSource(),
    });

    expect(plan.identity.pluginId).toBe("custom-id");
    expect(plan.identity.description).toBe("Custom plugin");
    expect(plan.identity.className).toBe("CustomId");
  });

  it("rejects an invalid explicit plugin id", async () => {
    await expect(
      planScaffold({ name: "notes", id: "Bad Id", source: localSource() })
    ).rejects.toThrow(PluginError);
  });

  it("produces a manifest that parses with parsePluginManifest", async () => {
    const plan = await planScaffold({
      name: "@decaf-ts/notes",
      source: localSource(),
    });
    const raw = JSON.parse(plan.files["package.json"]);
    const manifest = parsePluginManifest(raw);

    expect(raw.decaf.plugin.id).toBe("notes");
    expect(manifest.id).toBe("notes");
    expect(manifest.apiVersion).toBe(2);
    expect(manifest.name).toBe("@decaf-ts/notes");
    expect(manifest.capabilities).toEqual(
      expect.arrayContaining(["panels", "pages", "theme", "i18n", "models"])
    );
    expect(plan.manifest).toEqual(manifest);
  });

  it("emits the decaf.plugin manifest key and never a legacy harness key", async () => {
    const plan = await planScaffold({
      name: "@decaf-ts/notes",
      source: localSource(),
    });
    const raw = JSON.parse(plan.files["package.json"]);

    expect(raw.decaf.plugin.id).toBe("notes");
    expect(raw.decaf.plugin.apiVersion).toBe(
      plan.templateManifest.pluginApiVersion
    );
    expect(raw.decaf.plugin.capabilities).toEqual([
      "panels",
      "pages",
      "theme",
      "i18n",
      "models",
    ]);
    expect(Object.prototype.hasOwnProperty.call(raw.decaf, "harness")).toBe(
      false
    );

    const legacyHits = Object.entries(plan.files).filter(([, content]) =>
      content.includes("decaf.harness.plugin")
    );
    expect(legacyHits).toEqual([]);
  });

  it("binds the integrations dependency to the template sdkRange", async () => {
    const plan = await planScaffold({ name: "notes", source: localSource() });
    const pkg = JSON.parse(plan.files["package.json"]);

    expect(pkg.dependencies["@decaf-ts/integrations"]).toBe(
      plan.templateManifest.sdkRange
    );
  });

  it("generates an SDK defineBundle entrypoint with panel/page/locale", async () => {
    const plan = await planScaffold({ name: "notes", source: localSource() });
    const entry = plan.files["src/shared/plugin.ts"];

    expect(entry).toContain('from "@decaf-ts/integrations/plugins/sdk"');
    expect(entry).toContain("defineBundle({");
    expect(entry).toContain('name: "notes"');
    expect(entry).toContain("NotesPanelModel");
    expect(entry).toContain("NotesPageModel");
    expect(entry).toContain("NotesLocale");

    expect(plan.files["src/shared/notes-panel.model.ts"]).toContain("@panel(");
    expect(plan.files["src/shared/notes-page.model.ts"]).toContain("@page(");
    expect(plan.files["src/shared/notes-locale.model.ts"]).toContain("@locale(");
  });

  it("renders CSS-only theming with no theme model", async () => {
    const plan = await planScaffold({ name: "notes", source: localSource() });
    const id = plan.identity.pluginId;

    expect(plan.files[`theme/${id}.css`]).toBeDefined();
    expect(Object.keys(plan.files).some((file) => /-theme\.model\.ts$/.test(file))).toBe(
      false
    );
    for (const content of Object.values(plan.files)) {
      expect(content).not.toMatch(/ThemeModel|createThemeModel/);
    }
  });

  it("scopes host token overrides and plugin-private tokens correctly", async () => {
    const plan = await planScaffold({ name: "notes", source: localSource() });
    const id = plan.identity.pluginId;
    const css = plan.files[`theme/${id}.css`];

    expect(css).toContain(`:root[data-decaf-plugin-theme="${id}"]`);
    expect(css).toContain(`[data-plugin-id="${id}"]`);

    const hostBlock = new RegExp(
      `:root\\[data-decaf-plugin-theme="${id}"\\]\\s*\\{([^}]*)\\}`
    ).exec(css);
    expect(hostBlock).not.toBeNull();
    const hostTokens = customPropertyTokens(hostBlock![1]);
    expect(hostTokens.length).toBeGreaterThan(0);
    for (const token of hostTokens) {
      expect(
        token.startsWith("dsw-alias-") || token.startsWith("dsh-")
      ).toBe(true);
    }

    const pluginBlock = new RegExp(
      `\\[data-plugin-id="${id}"\\]\\s*\\{([^}]*)\\}`
    ).exec(css);
    expect(pluginBlock).not.toBeNull();
    const pluginTokens = customPropertyTokens(pluginBlock![1]);
    expect(pluginTokens.length).toBeGreaterThan(0);
    for (const token of pluginTokens) {
      expect(token.startsWith(`ds-plugin-${id}-`)).toBe(true);
    }
  });

  it("records the template ref, api version, and integrity digest", async () => {
    const plan = await planScaffold({ name: "notes", source: localSource() });
    const metadata = JSON.parse(plan.files[".decaf-scaffold.json"]);
    const templateManifest = readTemplateManifest(TEMPLATE_ROOT);

    expect(metadata.schema).toBe("decaf.scaffold.v1");
    expect(metadata.template.source).toBe("local");
    expect(metadata.template.repo).toBe("local");
    expect(metadata.template.ref).toBe(plan.template.ref);
    expect(metadata.pluginApiVersion).toBe(templateManifest.pluginApiVersion);
    expect(metadata.sdkRange).toBe(templateManifest.sdkRange);
    expect(metadata.template.integrity.digest).toBe(
      computeTemplateDigest(TEMPLATE_ROOT)
    );
    expect(metadata.template.integrity.verified).toBe(false);
    expect(metadata.fallback).toBe(false);
  });

  it("does not touch disk", async () => {
    const root = join(tempDir(), "notes");
    await planScaffold({ name: "notes", directory: root, source: localSource() });

    expect(existsSync(root)).toBe(false);
  });
});

describe("scaffoldPlugin", () => {
  it("writes every rendered file to the target directory", async () => {
    const root = join(tempDir(), "notes");
    const result = await scaffoldPlugin({
      name: "@decaf-ts/notes",
      directory: root,
      source: localSource(),
    });

    expect(result.written).toHaveLength(Object.keys(result.files).length);
    expect(result.written).toHaveLength(21);

    for (const [relativePath, content] of Object.entries(result.files)) {
      const absolutePath = join(root, relativePath);
      expect(existsSync(absolutePath)).toBe(true);
      expect(readFileSync(absolutePath, "utf8")).toBe(content);
    }

    const writtenManifest = parsePluginManifest(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    );
    expect(writtenManifest.id).toBe("notes");
    expect(writtenManifest.apiVersion).toBe(2);
  });

  it("creates nested directories for the generated tree", async () => {
    const root = join(tempDir(), "notes");
    await scaffoldPlugin({ name: "notes", directory: root, source: localSource() });

    expect(existsSync(join(root, "src/shared/i18n/en.json"))).toBe(true);
    expect(existsSync(join(root, "tests/unit/notes.test.ts"))).toBe(true);
    expect(existsSync(join(root, "theme/notes.css"))).toBe(true);
  });

  it("accepts an existing empty target directory", async () => {
    const root = join(tempDir(), "notes");
    mkdirSync(root);

    await expect(
      scaffoldPlugin({ name: "notes", directory: root, source: localSource() })
    ).resolves.toBeDefined();
    expect(existsSync(join(root, "package.json"))).toBe(true);
  });

  it("refuses a non-empty target without force", async () => {
    const root = join(tempDir(), "notes");
    mkdirSync(root);
    writeFileSync(join(root, "sentinel.txt"), "keep me", "utf8");

    await expect(
      scaffoldPlugin({ name: "notes", directory: root, source: localSource() })
    ).rejects.toThrow(PluginError);
    await expect(
      scaffoldPlugin({ name: "notes", directory: root, source: localSource() })
    ).rejects.toThrow(/already exists and is not empty/);
    expect(existsSync(join(root, "package.json"))).toBe(false);
    expect(readFileSync(join(root, "sentinel.txt"), "utf8")).toBe("keep me");
  });

  it("overwrites existing generated files when force is set", async () => {
    const root = join(tempDir(), "notes");
    mkdirSync(root);
    writeFileSync(join(root, "package.json"), '{"old":true}\n', "utf8");

    const result = await scaffoldPlugin({
      name: "notes",
      directory: root,
      force: true,
      source: localSource(),
    });

    const manifest = parsePluginManifest(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    );
    expect(manifest.id).toBe("notes");
    expect(manifest.apiVersion).toBe(2);
    expect(result.written).toHaveLength(21);
  });
});
