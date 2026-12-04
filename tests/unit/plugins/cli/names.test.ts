/**
 * @module integrations/tests/unit/plugins/cli/names.test
 * @summary Unit coverage for package-name validation, plugin-id derivation,
 * and the case-conversion helpers used to render scaffold templates.
 */

import { PluginError } from "@decaf-ts/ui-decorators/plugin";
import {
  derivePluginId,
  toCamelCase,
  toKebabCase,
  toPascalCase,
  unscopedName,
  validatePackageName,
} from "../../../../src/plugins/cli/names";

describe("unscopedName", () => {
  it("drops the npm scope", () => {
    expect(unscopedName("@decaf-ts/notes")).toBe("notes");
    expect(unscopedName("@acme/super-widget")).toBe("super-widget");
  });

  it("returns an unscoped name unchanged", () => {
    expect(unscopedName("notes")).toBe("notes");
  });
});

describe("validatePackageName", () => {
  it("returns the trimmed package name", () => {
    expect(validatePackageName("  @decaf-ts/notes  ")).toBe("@decaf-ts/notes");
    expect(validatePackageName("notes")).toBe("notes");
  });

  it("rejects empty, whitespace, and traversal names", () => {
    expect(() => validatePackageName("")).toThrow(PluginError);
    expect(() => validatePackageName("   ")).toThrow(PluginError);
    expect(() => validatePackageName("My Notes")).toThrow(PluginError);
    expect(() => validatePackageName("../notes")).toThrow(PluginError);
    expect(() => validatePackageName("@scope/..")).toThrow(PluginError);
  });

  it("rejects non-string values", () => {
    expect(() => validatePackageName(42 as never)).toThrow(PluginError);
  });
});

describe("derivePluginId", () => {
  it("derives a lowercase id from the unscoped package name", () => {
    expect(derivePluginId("@decaf-ts/notes")).toBe("notes");
    expect(derivePluginId("@acme/super-widget")).toBe("super-widget");
    expect(derivePluginId("Notes")).toBe("notes");
  });

  it("normalizes separators and leading/trailing punctuation", () => {
    expect(derivePluginId("@acme/__my_plugin__")).toBe("my_plugin");
    expect(derivePluginId("@acme/-leading-")).toBe("leading");
  });

  it("throws when no valid id can be derived", () => {
    expect(() => derivePluginId("@scope/___")).toThrow(PluginError);
  });
});

describe("case helpers", () => {
  it("converts to PascalCase", () => {
    expect(toPascalCase("super-widget")).toBe("SuperWidget");
    expect(toPascalCase("notes_panel")).toBe("NotesPanel");
    expect(toPascalCase("notes")).toBe("Notes");
  });

  it("converts to camelCase", () => {
    expect(toCamelCase("super-widget")).toBe("superWidget");
    expect(toCamelCase("Notes Panel")).toBe("notesPanel");
  });

  it("converts to kebab-case", () => {
    expect(toKebabCase("SuperWidget")).toBe("super-widget");
    expect(toKebabCase("notes_panel")).toBe("notes-panel");
    expect(toKebabCase("Notes")).toBe("notes");
  });
});
