import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { PluginError } from "@decaf-ts/ui-decorators/plugin";
import type { TemplateManifest } from "./template-source";

/**
 * @description Derived identity used to fill template placeholders.
 * @summary The scaffolder computes these once from the requested package name
 * and plugin id, then exposes them to templates as `{{packageName}}`,
 * `{{pluginId}}`, `{{description}}`, `{{className}}`, `{{variableName}}`, and
 * `{{fileBase}}`.
 * @interface ScaffoldIdentity
 * @memberOf module:create-decaf-plugin
 */
export interface ScaffoldIdentity {
  /** Package name as requested, including any npm scope. */
  packageName: string;
  /** Validated plugin id. */
  pluginId: string;
  /** Package description (defaults to a generated sentence). */
  description: string;
  /** PascalCase identifier derived from the plugin id. */
  className: string;
  /** camelCase identifier derived from the plugin id. */
  variableName: string;
  /** kebab-case file base derived from the plugin id. */
  fileBase: string;
}

/**
 * @description Placeholder values available while rendering a template.
 * @summary Maps each variable name to its string value. Rendering fails with a
 * {@link PluginError} when a template references a name that is absent.
 * @typedef {Record<string, string>} TemplateVariables
 * @memberOf module:create-decaf-plugin
 */
export type TemplateVariables = Record<string, string>;

const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const IDENTITY_VARIABLES = [
  "packageName",
  "pluginId",
  "description",
  "className",
  "variableName",
  "fileBase",
] as const;

/**
 * @description Builds the variable map used to render a template tree.
 * @summary Merges the identity variables, the template manifest's API/range
 * metadata, and any manifest-declared defaults. Required variables without a
 * value throw a {@link PluginError}; the resulting map is what
 * {@link renderTemplateTree} substitutes.
 * @param {TemplateManifest} manifest Parsed `template.json`.
 * @param {ScaffoldIdentity} identity Derived plugin identity.
 * @returns {TemplateVariables} The complete variable map.
 * @throws {PluginError} When a required template variable has no value.
 * @function buildTemplateVariables
 * @memberOf module:create-decaf-plugin
 */
export function buildTemplateVariables(
  manifest: TemplateManifest,
  identity: ScaffoldIdentity
): TemplateVariables {
  const variables: TemplateVariables = {
    pluginApiVersion: String(manifest.pluginApiVersion),
    sdkRange: manifest.sdkRange,
    ...(manifest.integrationsRange
      ? { integrationsRange: manifest.integrationsRange }
      : {}),
    ...(manifest.uiDecoratorsRange
      ? { uiDecoratorsRange: manifest.uiDecoratorsRange }
      : {}),
    ...Object.fromEntries(
      IDENTITY_VARIABLES.map((key) => [key, identity[key]])
    ),
    descriptionJson: JSON.stringify(identity.description).slice(1, -1),
  };
  for (const [name, spec] of Object.entries(manifest.variables)) {
    if (!(name in variables) && spec.default !== undefined) {
      variables[name] = spec.default;
    }
    if (spec.required && (variables[name] === undefined || variables[name] === "")) {
      throw new PluginError(
        `Template variable "${name}" is required but has no value`
      );
    }
  }
  return variables;
}

/**
 * @description Substitutes `{{name}}` placeholders in one template string.
 * @summary Unknown placeholders throw a {@link PluginError} whose message names
 * the template `context`, so a broken template fails loudly instead of emitting
 * a literal `{{name}}` into generated code.
 * @param {string} template Template content.
 * @param {TemplateVariables} variables Variable values.
 * @param {string} context Human-readable source description for errors.
 * @returns {string} The rendered string.
 * @throws {PluginError} When the template references an unknown variable.
 * @function renderTemplateString
 * @memberOf module:create-decaf-plugin
 */
export function renderTemplateString(
  template: string,
  variables: TemplateVariables,
  context: string
): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    if (!(name in variables)) {
      throw new PluginError(
        `Template ${context} references unknown variable "${name}"`
      );
    }
    return variables[name];
  });
}

function safeDestination(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = normalized.split("/").filter(Boolean);
  if (!normalized || isAbsolute(normalized) || parts.some((part) => part === "..")) {
    throw new PluginError(`Template destination "${path}" is invalid`);
  }
  return parts.join("/");
}

function safeSource(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = normalized.split("/").filter(Boolean);
  if (
    !normalized ||
    isAbsolute(normalized) ||
    parts.some((part) => part === "." || part === "..")
  ) {
    throw new PluginError(`Template source "${path}" is invalid`);
  }
  return parts.join("/");
}

function assertWithinRoot(path: string, root: string, pathLabel: string): void {
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    throw new PluginError(
      `Template ${pathLabel} resolves outside the template root`
    );
  }
}

/**
 * @description Renders every file in a template manifest.
 * @summary Resolves each destination path from the manifest's `files` map,
 * reads the source file from `root`, and substitutes the variables. Both
 * destinations and sources are normalised and validated so a template cannot
 * escape the target directory or read outside the template root. A source that
 * is absolute, traversal-based, or resolves (including through a symlink)
 * outside `root` throws a {@link PluginError}, as does a missing source file.
 * @param {string} root Resolved template root directory.
 * @param {TemplateManifest} manifest Parsed `template.json`.
 * @param {TemplateVariables} variables Variable values.
 * @returns {Record<string, string>} Destination path to rendered content.
 * @throws {PluginError} When a destination or source is unsafe, resolves outside
 * the template root, or a source file is missing.
 * @function renderTemplateTree
 * @memberOf module:create-decaf-plugin
 */
export function renderTemplateTree(
  root: string,
  manifest: TemplateManifest,
  variables: TemplateVariables
): Record<string, string> {
  const files: Record<string, string> = {};
  const resolvedRoot = resolve(root);
  for (const [destinationTemplate, sourceTemplate] of Object.entries(
    manifest.files
  )) {
    const destination = safeDestination(
      renderTemplateString(destinationTemplate, variables, "file map")
    );
    const source = safeSource(sourceTemplate);
    const sourcePath = resolve(resolvedRoot, source);
    assertWithinRoot(sourcePath, resolvedRoot, `source "${sourceTemplate}"`);
    let content: string;
    try {
      const realRoot = realpathSync(resolvedRoot);
      const realSource = realpathSync(sourcePath);
      assertWithinRoot(
        realSource,
        realRoot,
        `source "${sourceTemplate}"`
      );
      content = readFileSync(realSource, "utf8");
    } catch (error: unknown) {
      if (error instanceof PluginError) {
        throw error;
      }
      throw new PluginError(
        `Template file "${sourceTemplate}" is missing from ${root}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    files[destination] = renderTemplateString(
      content,
      variables,
      `file "${source}"`
    );
  }
  return files;
}
