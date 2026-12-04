import { planScaffold, scaffoldPlugin, type ScaffoldOptions } from "./scaffold";

/**
 * @description Output and environment surface for {@link runCli}.
 * @summary Keeps the CLI testable and embeddable: callers supply the success
 * and error writers, the working directory used to resolve the target, and
 * optionally the embedded template root handed to the scaffold.
 * @interface CliIo
 * @memberOf module:create-decaf-plugin
 */
export interface CliIo {
  /** Writes a normal output line. */
  out: (message: string) => void;
  /** Writes an error line. */
  err: (message: string) => void;
  /** Working directory used to resolve a relative target. */
  cwd: string;
  /** Embedded fallback template root, when the host ships one. */
  embeddedTemplateRoot?: string;
}

const HELP = `create-decaf-plugin

Usage:
  create-decaf-plugin <name> [options]
  decaf-plugin <name> [options]

Arguments:
  name                    Package name, for example @decaf-ts/notes or notes

Options:
  -d, --dir <path>        Target directory (default: the unscoped package name)
  -D, --description <s>   Package description
      --id <id>           Explicit plugin id (default: derived from the name)
  -f, --force             Overwrite a non-empty target directory
      --dry-run           Print the files that would be written
      --template-ref <r>  Template tag or commit sha (default: the CLI pin)
      --template-source <s>
                          Local directory, .tar.gz, or github:owner/repo#ref
      --template-path <p> Subdirectory inside a GitHub template repository
      --template-integrity <sha256>
                          Expected tree digest; required for a non-default
                          --template-ref so the download can be verified
      --offline           Use the template cache or the embedded fallback
      --cache-dir <path>  Template cache root (default: ~/.cache/decaf/plugin-templates)
  -h, --help              Show this help
`;

interface ParsedArgs {
  options?: ScaffoldOptions;
  dryRun: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const options: Partial<ScaffoldOptions> = {};
  let dryRun = false;
  let help = false;
  let name: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "-f":
      case "--force":
        options.force = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--offline":
        options.offline = true;
        break;
      case "-d":
      case "--dir":
      case "--directory":
        options.directory = argv[++index];
        break;
      case "-D":
      case "--description":
        options.description = argv[++index];
        break;
      case "--id":
        options.id = argv[++index];
        break;
      case "--template-ref":
        options.templateRef = argv[++index];
        break;
      case "--template-source":
        options.templateSource = argv[++index];
        break;
      case "--template-path":
        options.templatePath = argv[++index];
        break;
      case "--template-integrity":
        options.templateIntegrity = argv[++index];
        break;
      case "--cache-dir":
        options.cacheDir = argv[++index];
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (name) throw new Error(`Unexpected argument: ${arg}`);
        name = arg;
        break;
    }
  }

  if (!name) return { dryRun, help };
  return { options: { ...options, name }, dryRun, help };
}

/**
 * @description Runs the `create-decaf-plugin` CLI against an argument vector.
 * @summary Parses the arguments, then either prints help, prints a dry-run plan,
 * or scaffolds the plugin. All user-facing output goes through the supplied
 * {@link CliIo}, so the function never reads `process.argv` or writes to the
 * console directly. It resolves to an exit code instead of throwing.
 * @param {string[]} argv Arguments after the binary name (for example
 * `process.argv.slice(2)`).
 * @param {CliIo} [io] Output and working-directory overrides.
 * @returns {Promise<number>} `0` on success, `1` on parse/scaffold failure or
 * when help was not requested.
 * @function runCli
 * @memberOf module:create-decaf-plugin
 *
 * @example
 * ```typescript
 * import { runCli } from "@decaf-ts/integrations/plugins/cli";
 *
 * const code = await runCli(["@decaf-ts/notes", "--offline"], {
 *   out: console.log,
 *   err: console.error,
 *   cwd: process.cwd(),
 * });
 * process.exit(code);
 * ```
 */
export async function runCli(
  argv: string[],
  io: CliIo = {
    out: (message) => process.stdout.write(`${message}\n`),
    err: (message) => process.stderr.write(`${message}\n`),
    cwd: process.cwd(),
  }
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(HELP);
    return 1;
  }

  if (parsed.help || !parsed.options) {
    io.out(HELP.trimEnd());
    return parsed.help ? 0 : 1;
  }

  try {
    if (parsed.dryRun) {
      const plan = await planScaffold({
        ...parsed.options,
        cwd: io.cwd,
        embeddedTemplateRoot: io.embeddedTemplateRoot,
      });
      io.out(`Would create ${Object.keys(plan.files).length} files in ${plan.root}:`);
      io.out(`Template: ${plan.template.repo}@${plan.template.ref} (${plan.template.origin})`);
      for (const file of Object.keys(plan.files)) io.out(`  ${file}`);
      return 0;
    }
    const result = await scaffoldPlugin({
      ...parsed.options,
      cwd: io.cwd,
      embeddedTemplateRoot: io.embeddedTemplateRoot,
    });
    io.out(`Created ${result.written.length} files in ${result.root}`);
    io.out(`Plugin id: ${result.identity.pluginId}`);
    io.out(`Manifest: ${result.manifest.name} (apiVersion ${result.manifest.apiVersion})`);
    io.out(`Template: ${result.template.repo}@${result.template.ref} (${result.template.origin})`);
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
