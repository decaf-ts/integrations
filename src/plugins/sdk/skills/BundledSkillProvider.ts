import { access, readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { PluginError } from "@decaf-ts/ui-decorators/plugin";

/**
 * @description Kebab-case skill name pattern accepted by the provider.
 * @summary A skill name is one or more lowercase alphanumeric segments joined
 * by single hyphens (`notes`, `harness-theme`, `a1-b2`). Hidden directories,
 * underscores, dots, and uppercase names are rejected during discovery.
 * @constant
 * @type {RegExp}
 * @memberOf module:integrations.plugins.sdk.skills
 */
export const BUNDLED_SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @description Name of a skill precedence layer.
 * @summary The bundled provider copies its first configured layer onto every
 * candidate it discovers; the harness catalog uses those layer names to rank
 * skills. Common values are `project`, `custom`, and `user`, but the type is an
 * open string so hosts can define additional layers.
 * @typedef {string} BundledSkillLayer
 * @memberOf module:integrations.plugins.sdk.skills
 */
export type BundledSkillLayer = string;

/**
 * @description Predicate controlling which discovered skills are exposed.
 * @summary Accepts a single exact name, a `RegExp` tested against the name, an
 * array mixing the two, or a callback that receives the full candidate. When
 * omitted, every name-valid skill is included.
 * @typedef {string | RegExp | ReadonlyArray<string | RegExp> | ((candidate: BundledSkillCandidate) => boolean)} BundledSkillInclude
 * @memberOf module:integrations.plugins.sdk.skills
 */
export type BundledSkillInclude =
  | string
  | RegExp
  | ReadonlyArray<string | RegExp>
  | ((candidate: BundledSkillCandidate) => boolean);

/**
 * @description Metadata for one discovered bundled skill.
 * @summary Produced by discovery before the file body is read. The `path` points
 * at the skill markdown file, `source` is the provider's first configured
 * layer, and `rank` is the provider-wide precedence rank (lower wins).
 * @interface BundledSkillCandidate
 * @memberOf module:integrations.plugins.sdk.skills
 */
export interface BundledSkillCandidate {
  /** Skill name parsed from frontmatter or the directory/file name. */
  name: string;
  /** Short description from frontmatter or the first body paragraph. */
  description: string;
  /** Precedence layer the candidate is attributed to. */
  source: BundledSkillLayer;
  /** Absolute path to the skill markdown file. */
  path: string;
  /** Provider precedence rank; lower values win. */
  rank: number;
}

/**
 * @description A discovered skill plus its full markdown body.
 * @summary Returned by {@link BundledSkillProvider.load} after the candidate
 * file is read; `content` is the body with any frontmatter stripped.
 * @interface BundledSkillContent
 * @extends BundledSkillCandidate
 * @memberOf module:integrations.plugins.sdk.skills
 */
export interface BundledSkillContent extends BundledSkillCandidate {
  /** Markdown body with the leading frontmatter removed. */
  content: string;
}

/**
 * @description Read-only bundled skill provider contract.
 * @summary The shape both the harness skill registry and the generic plugin SDK
 * consume: a stable `name`, the layers it feeds, a `discover` call that lists
 * candidates, and a `load` call that resolves one skill's content. Keeping the
 * contract structural lets a host register any provider that implements it.
 * @interface BundledSkillProviderContract
 * @memberOf module:integrations.plugins.sdk.skills
 */
export interface BundledSkillProviderContract {
  /** Provider name recorded in the harness skill catalog. */
  readonly name: string;
  /** Precedence layers this provider contributes to. */
  readonly layers: ReadonlyArray<BundledSkillLayer>;
  /** Lists the skills this provider exposes. */
  discover(): Promise<BundledSkillCandidate[]>;
  /** Loads one skill's content, or `undefined` when absent. */
  load(name: string): Promise<BundledSkillContent | undefined>;
}

/**
 * @description Configuration accepted by {@link BundledSkillProvider}.
 * @summary At least one of `root` or `roots` is required. Discovery scans roots
 * in order and keeps the first candidate for each name, so earlier roots win
 * within a single provider. `rank` defaults to `250` and `layers` to
 * `["custom"]`.
 * @interface BundledSkillProviderConfig
 * @memberOf module:integrations.plugins.sdk.skills
 */
export interface BundledSkillProviderConfig {
  /** Provider name recorded in the harness skill catalog. */
  name: string;
  /** Single skill root directory. */
  root?: string;
  /** One or more skill root directories, scanned in order. */
  roots?: string | ReadonlyArray<string>;
  /** Provider precedence rank; lower values win. Defaults to `250`. */
  rank?: number;
  /** Layers to advertise; the first value is stamped on candidates. Defaults to `["custom"]`. */
  layers?: ReadonlyArray<BundledSkillLayer>;
  /** Optional filter applied to discovered candidates. */
  include?: BundledSkillInclude;
  /** Whether symbolic-link roots/entries are followed. Defaults to `false`. */
  followSymlinks?: boolean;
}

interface ParsedSkill {
  name: string;
  description: string;
  content: string;
}

function parseFrontmatter(raw: string): {
  data: Record<string, string>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---")) {
    return { data: {}, body: normalized };
  }
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return { data: {}, body: normalized };
  const header = normalized.slice(3, end).split("\n");
  const data: Record<string, string> = {};
  for (const line of header) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key) data[key] = value;
  }
  return { data, body: normalized.slice(end + 4).replace(/^\n+/, "") };
}

function firstParagraph(body: string): string {
  for (const line of body.split("\n")) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    return text.slice(0, 300);
  }
  return "";
}

function parseSkillFile(raw: string, fallbackName: string): ParsedSkill {
  const { data, body } = parseFrontmatter(raw);
  return {
    name: data.name || fallbackName,
    description: data.description || firstParagraph(body),
    content: body,
  };
}

function toRoots(config: BundledSkillProviderConfig): string[] {
  const roots = [
    ...(config.roots
      ? Array.isArray(config.roots)
        ? config.roots
        : [config.roots]
      : []),
    ...(config.root ? [config.root] : []),
  ].filter((root): root is string => Boolean(root));
  return [...new Set(roots)];
}

function matchesInclude(
  candidate: BundledSkillCandidate,
  include?: BundledSkillInclude
): boolean {
  if (!include) return true;
  if (typeof include === "function") return include(candidate);
  if (include instanceof RegExp) return include.test(candidate.name);
  if (typeof include === "string") return candidate.name === include;
  return include.some((entry) =>
    entry instanceof RegExp ? entry.test(candidate.name) : entry === candidate.name
  );
}

/**
 * @description Filesystem-backed, read-only bundled skill provider.
 * @summary Discovers skills from one or more root directories. A candidate is
 * either a child directory containing `SKILL.md` or a top-level `*.md` file.
 * Each file's optional YAML frontmatter supplies `name` and `description`; a
 * missing name falls back to the directory/file name and a missing description
 * to the first body paragraph. Names must match
 * {@link BUNDLED_SKILL_NAME_PATTERN}. Discovery is cached per call only, so
 * callers can re-run it after files change.
 * @class BundledSkillProvider
 * @implements BundledSkillProviderContract
 * @memberOf module:integrations.plugins.sdk.skills
 *
 * @example
 * ```typescript
 * const provider = new BundledSkillProvider({
 *   name: "harness-creator",
 *   root: "/path/to/skills",
 *   rank: 50,
 * });
 * const skills = await provider.discover();
 * const content = await provider.load(skills[0].name);
 * ```
 */
export class BundledSkillProvider implements BundledSkillProviderContract {
  /** Provider name recorded in the harness skill catalog. */
  readonly name: string;
  /** Precedence layers this provider contributes to. */
  readonly layers: ReadonlyArray<BundledSkillLayer>;

  private readonly roots: string[];
  private readonly rank: number;
  private readonly include?: BundledSkillInclude;
  private readonly followSymlinks: boolean;

  /**
   * @description Creates a bundled skill provider.
   * @param {BundledSkillProviderConfig} config Provider configuration.
   * @throws {PluginError} When the name is missing or no root is configured.
   */
  constructor(config: BundledSkillProviderConfig) {
    if (!config || !config.name) {
      throw new PluginError("A bundled skill provider requires a name");
    }
    const roots = toRoots(config);
    if (!roots.length) {
      throw new PluginError(
        `Bundled skill provider "${config.name}" requires at least one root directory`
      );
    }
    this.name = config.name;
    this.roots = roots;
    this.rank = config.rank ?? 250;
    this.layers = config.layers ?? ["custom"];
    this.include = config.include;
    this.followSymlinks = Boolean(config.followSymlinks);
  }

  /**
   * @description Lists the skills this provider exposes.
   * @summary Scans every root in order and keeps the first candidate for each
   * name. A root that cannot be read throws a {@link PluginError}.
   * @returns {Promise<BundledSkillCandidate[]>} De-duplicated candidates.
   */
  async discover(): Promise<BundledSkillCandidate[]> {
    const byName = new Map<string, BundledSkillCandidate>();
    for (const root of this.roots) {
      for (const candidate of await this.discoverRoot(root)) {
        if (!byName.has(candidate.name)) byName.set(candidate.name, candidate);
      }
    }
    return [...byName.values()];
  }

  /**
   * @description Loads one skill's markdown body.
   * @summary Resolves the name through {@link discover} and returns the
   * candidate metadata plus the body with frontmatter stripped.
   * @param {string} name Skill name.
   * @returns {Promise<BundledSkillContent | undefined>} The skill, or
   * `undefined` when no candidate has that name.
   */
  async load(name: string): Promise<BundledSkillContent | undefined> {
    const candidates = await this.discover();
    const candidate = candidates.find((entry) => entry.name === name);
    if (!candidate) return undefined;
    const raw = await readFile(candidate.path, "utf8");
    const fallbackName =
      basename(candidate.path) === "SKILL.md"
        ? basename(join(candidate.path, ".."))
        : basename(candidate.path, ".md");
    const parsed = parseSkillFile(raw, fallbackName);
    return { ...candidate, name, content: parsed.content };
  }

  private async discoverRoot(root: string): Promise<BundledSkillCandidate[]> {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error: unknown) {
      throw new PluginError(
        `Bundled skill root "${root}" is not readable: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    const candidates: BundledSkillCandidate[] = [];
    for (const entry of entries) {
      const entryPath = join(root, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        if (!this.followSymlinks) continue;
        try {
          const info = await stat(entryPath);
          isDirectory = info.isDirectory();
          isFile = info.isFile();
        } catch {
          continue;
        }
      }
      const path = isDirectory
        ? join(entryPath, "SKILL.md")
        : isFile && entry.name.endsWith(".md")
        ? entryPath
        : undefined;
      if (!path) continue;
      try {
        await access(path);
      } catch {
        continue;
      }
      const raw = await readFile(path, "utf8");
      const fallbackName = isDirectory ? entry.name : basename(entry.name, ".md");
      const parsed = parseSkillFile(raw, fallbackName);
      if (!BUNDLED_SKILL_NAME_PATTERN.test(parsed.name)) continue;
      const candidate: BundledSkillCandidate = {
        name: parsed.name,
        description: parsed.description,
        source: this.layers[0] ?? "custom",
        path,
        rank: this.rank,
      };
      if (!matchesInclude(candidate, this.include)) continue;
      candidates.push(candidate);
    }
    return candidates;
  }
}

/**
 * @description Creates a {@link BundledSkillProvider} from configuration.
 * @param {BundledSkillProviderConfig} config Provider configuration.
 * @returns {BundledSkillProvider} A new provider instance.
 * @function createBundledSkillProvider
 * @memberOf module:integrations.plugins.sdk.skills
 */
export function createBundledSkillProvider(
  config: BundledSkillProviderConfig
): BundledSkillProvider {
  return new BundledSkillProvider(config);
}
