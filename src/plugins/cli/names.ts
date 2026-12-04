import {
  PLUGIN_ID_PATTERN,
  PluginError,
} from "@decaf-ts/ui-decorators/plugin";

/**
 * @description Returns the unscoped portion of a package name.
 * @summary `@scope/name` becomes `name`; an unscoped name is returned unchanged.
 * @param {string} packageName Package name.
 * @returns {string} Unscoped name.
 * @function unscopedName
 * @memberOf module:create-decaf-plugin
 */
export function unscopedName(packageName: string): string {
  return packageName.split("/").filter(Boolean).pop() ?? packageName;
}

/**
 * @description Validates a package name for scaffolding.
 * @summary Requires a non-empty npm-style name without whitespace and without
 * path traversal segments. Scoped names are allowed.
 * @param {string} packageName Package name to validate.
 * @returns {string} The validated package name.
 * @throws {PluginError} When the name is empty, has whitespace, or has `..`.
 * @function validatePackageName
 * @memberOf module:create-decaf-plugin
 */
export function validatePackageName(packageName: string): string {
  if (typeof packageName !== "string" || !packageName.trim().length) {
    throw new PluginError("A plugin package name is required");
  }
  const name = packageName.trim();
  if (/\s/.test(name) || name.includes("..")) {
    throw new PluginError(
      `Plugin package name "${packageName}" must not contain whitespace or ".."`
    );
  }
  if (!unscopedName(name).length) {
    throw new PluginError(`Plugin package name "${packageName}" is invalid`);
  }
  return name;
}

/**
 * @description Derives a valid plugin id from a package name.
 * @summary Lowercases the unscoped package name, replaces characters outside
 * `[a-z0-9._-]` with `-`, collapses repeats, trims leading separators, and
 * validates the result against the standalone manifest id pattern.
 * @param {string} packageName Package name.
 * @returns {string} A valid plugin id.
 * @throws {PluginError} When no valid id can be derived.
 * @function derivePluginId
 * @memberOf module:create-decaf-plugin
 *
 * @example
 * ```typescript
 * derivePluginId("@decaf-ts/notes"); // "notes"
 * derivePluginId("My Notes"); // "my-notes"
 * ```
 */
export function derivePluginId(packageName: string): string {
  const base = unscopedName(validatePackageName(packageName))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[-.]+/g, (match) => (match.includes(".") ? "." : "-"))
    .replace(/^[-._]+/, "")
    .replace(/[-._]+$/, "");
  if (!base.length || !PLUGIN_ID_PATTERN.test(base)) {
    throw new PluginError(
      `Cannot derive a plugin id from "${packageName}"; pass an explicit id matching ${PLUGIN_ID_PATTERN}`
    );
  }
  return base;
}

/**
 * @description Converts a value to PascalCase.
 * @param {string} value Value to convert.
 * @returns {string} PascalCase value.
 * @function toPascalCase
 * @memberOf module:create-decaf-plugin
 */
export function toPascalCase(value: string): string {
  return splitWords(value)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}

/**
 * @description Converts a value to camelCase.
 * @param {string} value Value to convert.
 * @returns {string} camelCase value.
 * @function toCamelCase
 * @memberOf module:create-decaf-plugin
 */
export function toCamelCase(value: string): string {
  const pascal = toPascalCase(value);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/**
 * @description Converts a value to kebab-case.
 * @param {string} value Value to convert.
 * @returns {string} kebab-case value.
 * @function toKebabCase
 * @memberOf module:create-decaf-plugin
 */
export function toKebabCase(value: string): string {
  return splitWords(value)
    .map((word) => word.toLowerCase())
    .join("-");
}

function splitWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
}
