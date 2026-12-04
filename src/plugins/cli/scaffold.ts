import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  parsePluginManifest,
  PLUGIN_ID_PATTERN,
  PluginError,
  type ParsedPluginManifest,
} from "@decaf-ts/ui-decorators/plugin";
import {
  derivePluginId,
  toCamelCase,
  toKebabCase,
  toPascalCase,
  unscopedName,
  validatePackageName,
} from "./names";
import {
  buildTemplateVariables,
  renderTemplateTree,
  type ScaffoldIdentity,
} from "./render";
import {
  createTemplateSource,
  readTemplateManifest,
  SCAFFOLD_SCHEMA,
  type TemplateManifest,
  type TemplateResolution,
  type TemplateSource,
} from "./template-source";

/**
 * @description Options accepted by {@link planScaffold} and
 * {@link scaffoldPlugin}.
 * @summary `name` is the only required field; the plugin id, description, and
 * target directory default from it. Template selection can be overridden with
 * `templateSource` / `templateRef` / `templatePath` / `cacheDir`, or bypassed
 * entirely by passing an already-created `source`.
 * @interface ScaffoldOptions
 * @memberOf module:create-decaf-plugin
 */
export interface ScaffoldOptions {
  /** Package name to scaffold, for example `@decaf-ts/notes` or `notes`. */
  name: string;
  /** Target directory; defaults to the unscoped package name. */
  directory?: string;
  /** Package description; defaults to a generated sentence. */
  description?: string;
  /** Explicit plugin id; defaults to an id derived from `name`. */
  id?: string;
  /** Working directory used to resolve a relative target or template source. */
  cwd?: string;
  /** Overwrite a non-empty target directory. */
  force?: boolean;
  /** Template tag or commit ref. */
  templateRef?: string;
  /** Prefer the template cache or embedded fallback over the network. */
  offline?: boolean;
  /** Local directory, `.tar.gz`, or `github:owner/repo#ref` template source. */
  templateSource?: string;
  /** Subdirectory inside a GitHub template repository. */
  templatePath?: string;
  /** Template cache root; defaults to the user cache directory. */
  cacheDir?: string;
  /** Expected SHA-256 digest for the resolved template tree. */
  templateIntegrity?: string;
  /** Embedded fallback template root, when the host ships one. */
  embeddedTemplateRoot?: string;
  /** Downloaded-archive cap in bytes for remote template sources. */
  maxDownloadBytes?: number;
  /** Decompressed-archive cap in bytes for remote and tarball templates. */
  maxUncompressedBytes?: number;
  /** Custom `fetch` implementation for template downloads. */
  fetchImpl?: typeof fetch;
  /** Pre-built template source; bypasses template selection. */
  source?: TemplateSource;
}

/**
 * @description Everything the scaffolder computed before writing files.
 * @summary Returned by {@link planScaffold} and embedded in
 * {@link ScaffoldResult}. `files` maps destination paths to rendered content,
 * including the generated `.decaf-scaffold.json` provenance record.
 * @interface ScaffoldPlan
 * @memberOf module:create-decaf-plugin
 */
export interface ScaffoldPlan {
  /** Absolute target directory. */
  root: string;
  /** Derived plugin identity. */
  identity: ScaffoldIdentity;
  /** Destination path to rendered content. */
  files: Record<string, string>;
  /** Parsed manifest from the rendered `package.json`. */
  manifest: ParsedPluginManifest;
  /** How the template was resolved. */
  template: TemplateResolution;
  /** Parsed template `template.json`. */
  templateManifest: TemplateManifest;
}

/**
 * @description Result of a completed scaffold.
 * @summary Extends the plan with the absolute paths that were written.
 * @interface ScaffoldResult
 * @extends ScaffoldPlan
 * @memberOf module:create-decaf-plugin
 */
export interface ScaffoldResult extends ScaffoldPlan {
  /** Absolute paths of the written files, in write order. */
  written: string[];
}

function resolveRoot(options: ScaffoldOptions): string {
  const cwd = resolve(options.cwd ?? process.cwd());
  const target =
    options.directory ?? unscopedName(validatePackageName(options.name));
  return isAbsolute(target) ? target : resolve(cwd, target);
}

function validatePluginId(id: string): string {
  if (typeof id !== "string" || !PLUGIN_ID_PATTERN.test(id)) {
    throw new PluginError(
      `Plugin id "${id}" is invalid; it must match ${PLUGIN_ID_PATTERN}`
    );
  }
  return id;
}

function assertWritable(root: string, force: boolean): void {
  if (!existsSync(root)) return;
  if (!readdirSync(root).length) return;
  if (force) return;
  throw new PluginError(
    `Target directory "${root}" already exists and is not empty; pass --force to overwrite`
  );
}

function scaffoldMetadata(
  resolution: TemplateResolution,
  templateManifest: TemplateManifest
): string {
  const source =
    resolution.repo === "local"
      ? "local"
      : `github:${resolution.repo}${resolution.path ? `/${resolution.path}` : ""}`;
  const metadata: Record<string, unknown> = {
    schema: SCAFFOLD_SCHEMA,
    template: {
      source,
      repo: resolution.repo,
      path: resolution.path,
      ref: resolution.ref,
      integrity: resolution.integrity,
    },
    pluginApiVersion: templateManifest.pluginApiVersion,
    sdkRange: templateManifest.sdkRange,
    fallback: resolution.fallback,
  };
  if (resolution.fallback && resolution.reason) {
    metadata.fallbackReason = resolution.reason;
  }
  return `${JSON.stringify(metadata, null, 2)}\n`;
}

/**
 * @description Computes a scaffold without touching the filesystem target.
 * @summary Validates the package name and id, derives the plugin identity,
 * resolves the template, renders every file, and parses the generated
 * `package.json`. Use this for the CLI `--dry-run` path or to inspect a plan
 * before writing.
 * @param {ScaffoldOptions} options Scaffold options.
 * @returns {Promise<ScaffoldPlan>} The computed plan, including rendered files.
 * @throws {PluginError} When the name/id is invalid, the template cannot be
 * resolved, or the template does not render a `package.json`.
 * @function planScaffold
 * @memberOf module:create-decaf-plugin
 */
export async function planScaffold(
  options: ScaffoldOptions
): Promise<ScaffoldPlan> {
  const packageName = validatePackageName(options.name);
  const pluginId = options.id
    ? validatePluginId(options.id)
    : derivePluginId(packageName);
  const description =
    options.description ?? `A decaf harness plugin (${pluginId}).`;
  const identity: ScaffoldIdentity = {
    packageName,
    pluginId,
    description,
    className: toPascalCase(pluginId),
    variableName: toCamelCase(pluginId),
    fileBase: toKebabCase(pluginId),
  };
  const localSource =
    options.templateSource &&
    !options.templateSource.startsWith("github:") &&
    !isAbsolute(options.templateSource)
      ? resolve(options.cwd ?? process.cwd(), options.templateSource)
      : options.templateSource;
  const source =
    options.source ??
    createTemplateSource({
      source: localSource,
      ref: options.templateRef,
      offline: options.offline,
      cacheRoot: options.cacheDir,
      templatePath: options.templatePath,
      embeddedRoot: options.embeddedTemplateRoot,
      integrity: options.templateIntegrity,
      fetchImpl: options.fetchImpl,
      maxDownloadBytes: options.maxDownloadBytes,
      maxUncompressedBytes: options.maxUncompressedBytes,
    });
  const template = await source.resolve({
    ref: options.templateRef,
    offline: options.offline,
  });
  const templateManifest = readTemplateManifest(template.root);
  const variables = buildTemplateVariables(templateManifest, identity);
  const files = renderTemplateTree(template.root, templateManifest, variables);
  files[".decaf-scaffold.json"] = scaffoldMetadata(template, templateManifest);
  if (!files["package.json"]) {
    throw new PluginError(
      `Template ${template.repo}@${template.ref} did not render a package.json`
    );
  }
  const manifest = parsePluginManifest(JSON.parse(files["package.json"]));
  return {
    root: resolveRoot(options),
    identity,
    files,
    manifest,
    template,
    templateManifest,
  };
}

/**
 * @description Renders a template and writes the plugin package to disk.
 * @summary Plans the scaffold, refuses a non-empty target unless `force` is set,
 * then writes every rendered file and returns the plan plus the written paths.
 * @param {ScaffoldOptions} options Scaffold options.
 * @returns {Promise<ScaffoldResult>} The plan plus the written file paths.
 * @throws {PluginError} When the target is non-empty and `force` is not set, or
 * when planning fails.
 * @function scaffoldPlugin
 * @memberOf module:create-decaf-plugin
 */
export async function scaffoldPlugin(
  options: ScaffoldOptions
): Promise<ScaffoldResult> {
  const plan = await planScaffold(options);
  assertWritable(plan.root, Boolean(options.force));
  mkdirSync(plan.root, { recursive: true });

  const written: string[] = [];
  for (const [relativePath, content] of Object.entries(plan.files)) {
    const absolutePath = join(plan.root, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
    written.push(absolutePath);
  }

  return { ...plan, written };
}
