/**
 * @module integrations/devops/git/service
 * @summary Local Git repository service (clone, init, commit, push, pull, status, ...).
 * @description Drives the host `git` binary through `child_process.execFile`
 * with argv arrays (never a shell string) against a configured working
 * directory. Every operation returns the captured streams and exit code, and
 * non-zero exits raise a typed {@link GitError} carrying the git stderr. This
 * is the service layer for the `core.devops.git` graph node and for workflows
 * that need local-repository automation without the GitHub/GitLab APIs.
 */
import { execFile } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { gitError } from "./errors";

/** Configuration for {@link GitService}. */
export interface GitServiceConfig {
  /** Working directory the git commands run in (required). */
  cwd: string;
  /** Git executable name or path (default `git`). */
  gitBinary?: string;
  /** Extra environment variables merged over `process.env`. */
  env?: Record<string, string>;
  /** Per-command timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Maximum captured bytes per stream (default 10 MiB). */
  maxBufferBytes?: number;
}

/** Options shared by every git invocation. */
export interface GitRunOptions {
  /** Override the configured timeout for this call. */
  timeoutMs?: number;
  /** Resolve with a non-zero exit instead of throwing. */
  allowFailure?: boolean;
}

/** Raw result of one git invocation. */
export interface GitRawResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Repository status summary. */
export interface GitStatus {
  /** Current branch (or `HEAD` when detached). */
  branch: string;
  /** `true` when there are no staged, unstaged, or untracked changes. */
  clean: boolean;
  /** Raw `--porcelain=v1` change lines. */
  changes: string[];
  /** Upstream tracking branch, when configured. */
  upstream?: string;
}

/** One parsed commit from {@link GitService.log}. */
export interface GitCommitSummary {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

/** Options for {@link GitService.clone}. */
export interface GitCloneOptions {
  /** Target directory (relative to the working directory); defaults to the repository name. */
  directory?: string;
  /** Branch to check out after cloning. */
  branch?: string;
  /** Shallow-clone depth. */
  depth?: number;
}

/** Options for {@link GitService.commit}. */
export interface GitCommitOptions {
  /** Override the author identity as `"Name <email>"`. */
  author?: string;
  /** Allow an empty commit. */
  allowEmpty?: boolean;
}

/** Options for {@link GitService.pull}. */
export interface GitPullOptions {
  /** Remote name (default `origin`). */
  remote?: string;
  /** Branch name. */
  branch?: string;
  /** Rebase instead of merge. */
  rebase?: boolean;
}

/** Options for {@link GitService.push}. */
export interface GitPushOptions {
  /** Remote name (default `origin`). */
  remote?: string;
  /** Branch name. */
  branch?: string;
  /** Set the upstream tracking reference. */
  setUpstream?: boolean;
  /** Push to an explicit URL instead of a named remote. */
  url?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/** Returns a non-empty trimmed string, or throws the given error factory result. */
function requireText(value: unknown, field: string, reason: "GIT_DIRECTORY_REQUIRED" | "GIT_URL_REQUIRED" | "GIT_MESSAGE_REQUIRED" | "GIT_REF_REQUIRED"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw gitError(`Git ${field} is required`, reason, { field });
  }
  return value.trim();
}

/**
 * Local Git repository client.
 *
 * @example
 * ```ts
 * const git = new GitService({ cwd: "/workspace/repo" });
 * await git.add(["."]);
 * await git.commit("chore: update");
 * await git.push({ setUpstream: true });
 * ```
 */
export class GitService {
  private readonly config: Required<
    Pick<GitServiceConfig, "cwd" | "gitBinary" | "timeoutMs" | "maxBufferBytes">
  > & { env?: Record<string, string> };

  constructor(config: GitServiceConfig) {
    const cwd = requireText(config?.cwd, "directory", "GIT_DIRECTORY_REQUIRED");
    this.config = {
      cwd,
      gitBinary: config.gitBinary?.trim() || "git",
      env: config.env,
      timeoutMs: Math.max(1, Math.floor(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
      maxBufferBytes: Math.max(
        1024,
        Math.floor(config.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES)
      ),
    };
  }

  /** Runs one git invocation as an argv array (no shell interpretation). */
  async run(args: string[], options: GitRunOptions = {}): Promise<GitRawResult> {
    const timeoutMs = Math.max(
      1,
      Math.floor(options.timeoutMs ?? this.config.timeoutMs)
    );
    return new Promise<GitRawResult>((resolve, reject) => {
      execFile(
        this.config.gitBinary,
        args,
        {
          cwd: this.config.cwd,
          env: { ...process.env, ...(this.config.env ?? {}) },
          timeout: timeoutMs,
          maxBuffer: this.config.maxBufferBytes,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = String(stdout ?? "");
          const err = String(stderr ?? "");
          const raw = (error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) ?? undefined;
          const code =
            raw && typeof raw.code === "number"
              ? raw.code
              : raw
                ? 1
                : 0;
          if (error && !options.allowFailure) {
            if (raw?.killed) {
              reject(
                gitError(
                  `Git ${args[0] ?? "command"} timed out after ${timeoutMs}ms`,
                  "GIT_TIMEOUT",
                  { timeoutMs },
                  args[0]
                )
              );
              return;
            }
            reject(
              gitError(
                `Git ${args[0] ?? "command"} failed: ${err.trim() || error.message}`,
                "GIT_OPERATION_FAILED",
                { exitCode: code, stderr: err },
                args[0]
              )
            );
            return;
          }
          resolve({ stdout: out, stderr: err, code });
        }
      );
    });
  }

  /** Returns `true` when the working directory is inside a git work tree. */
  async isRepository(): Promise<boolean> {
    const result = await this.run(["rev-parse", "--is-inside-work-tree"], {
      allowFailure: true,
    });
    return result.code === 0 && result.stdout.trim() === "true";
  }

  /** Initializes a repository (optionally with an initial branch name). */
  async init(options: { initialBranch?: string } = {}): Promise<GitRawResult> {
    const args = ["init"];
    if (options.initialBranch?.trim()) {
      args.push("--initial-branch", options.initialBranch.trim());
    }
    return this.run(args);
  }

  /** Clones a repository into the working directory (or `options.directory`). */
  async clone(url: string, options: GitCloneOptions = {}): Promise<{ directory: string; branch?: string }> {
    const remote = requireText(url, "URL", "GIT_URL_REQUIRED");
    const args = ["clone"];
    if (options.branch?.trim()) args.push("--branch", options.branch.trim());
    if (options.depth !== undefined) {
      args.push("--depth", String(Math.max(1, Math.floor(options.depth))));
    }
    args.push(remote);
    if (options.directory?.trim()) args.push(options.directory.trim());
    await this.run(args);
    const directory = options.directory?.trim()
      ? resolvePath(this.config.cwd, options.directory.trim())
      : this.config.cwd;
    return { directory, branch: options.branch?.trim() };
  }

  /** Reads the current branch name (`HEAD` when detached). */
  async currentBranch(): Promise<string> {
    const result = await this.run(["rev-parse", "--abbrev-ref", "HEAD"], {
      allowFailure: true,
    });
    if (result.code === 0) return result.stdout.trim();
    const symbolic = await this.run(["symbolic-ref", "--short", "HEAD"], {
      allowFailure: true,
    });
    return symbolic.code === 0 ? symbolic.stdout.trim() : result.stdout.trim();
  }

  /** Reads a porcelain=v1 status summary. */
  async status(): Promise<GitStatus> {
    const result = await this.run(["status", "--porcelain=v1", "--branch"]);
    const lines = result.stdout.split("\n").filter((line) => line.length > 0);
    const header = lines[0]?.startsWith("## ") ? lines.shift() ?? "" : "";
    const headerBody = header.replace(/^## /, "");
    const [branchPart, upstreamPart] = headerBody.split("...");
    let branch = branchPart?.trim() ?? "";
    if (branch.startsWith("No commits yet on ")) {
      branch = branch.slice("No commits yet on ".length).trim();
    }
    branch = branch || (await this.currentBranch());
    const upstream = upstreamPart?.split(" ")[0]?.trim() || undefined;
    return {
      branch,
      clean: lines.length === 0,
      changes: lines,
      upstream,
    };
  }

  /** Stages the given paths (defaults to the whole work tree). */
  async add(files: string[] = ["."]): Promise<GitRawResult> {
    const paths = files.length > 0 ? files : ["."];
    return this.run(["add", "--", ...paths]);
  }

  /** Creates a commit with the given message and returns its short hash. */
  async commit(message: string, options: GitCommitOptions = {}): Promise<{ commit: string; summary: string }> {
    const text = requireText(message, "commit message", "GIT_MESSAGE_REQUIRED");
    const args = ["commit", "-m", text];
    if (options.author?.trim()) args.push("--author", options.author.trim());
    if (options.allowEmpty) args.push("--allow-empty");
    const result = await this.run(args);
    const head = await this.run(["rev-parse", "--short", "HEAD"], {
      allowFailure: true,
    });
    return {
      commit: head.code === 0 ? head.stdout.trim() : "",
      summary: result.stdout.trim(),
    };
  }

  /** Pulls from a remote (optionally rebasing). */
  async pull(options: GitPullOptions = {}): Promise<GitRawResult> {
    const args = ["pull"];
    if (options.rebase) args.push("--rebase");
    args.push(options.remote?.trim() || "origin");
    if (options.branch?.trim()) args.push(options.branch.trim());
    return this.run(args);
  }

  /** Pushes to a remote or explicit URL. */
  async push(options: GitPushOptions = {}): Promise<GitRawResult> {
    const args = ["push"];
    if (options.setUpstream) args.push("--set-upstream");
    const target = options.url?.trim() || options.remote?.trim() || "origin";
    args.push(target);
    if (options.branch?.trim()) args.push(options.branch.trim());
    return this.run(args);
  }

  /** Checks out a ref, optionally creating a new branch. */
  async checkout(ref: string, options: { create?: boolean } = {}): Promise<GitRawResult> {
    const target = requireText(ref, "ref", "GIT_REF_REQUIRED");
    const args = ["checkout"];
    if (options.create) args.push("-b");
    args.push(target);
    return this.run(args);
  }

  /** Lists local (and optionally remote) branches. */
  async branch(options: { all?: boolean } = {}): Promise<{ current?: string; branches: string[] }> {
    const args = ["branch", "--format=%(refname:short)%(HEAD)"];
    if (options.all) args.splice(1, 0, "--all");
    const result = await this.run(args);
    let current: string | undefined;
    const branches: string[] = [];
    for (const line of result.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const isCurrent = trimmed.endsWith("*");
      const name = isCurrent ? trimmed.slice(0, -1) : trimmed;
      branches.push(name);
      if (isCurrent) current = name;
    }
    return { current, branches };
  }

  /** Returns the most recent commits. */
  async log(options: { limit?: number; ref?: string } = {}): Promise<GitCommitSummary[]> {
    const limit = Math.max(1, Math.floor(options.limit ?? 20));
    const format = "--pretty=format:%H%x09%an%x09%aI%x09%s";
    const args = ["log", `-n${limit}`, format];
    if (options.ref?.trim()) args.push(options.ref.trim());
    const result = await this.run(args);
    return result.stdout
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .map((line) => {
        const [hash, author, date, ...subject] = line.split("\t");
        return {
          hash: hash ?? "",
          author: author ?? "",
          date: date ?? "",
          subject: subject.join("\t"),
        };
      });
  }

  /** Returns the configured remotes as a name-to-URL map. */
  async remote(options: { verbose?: boolean } = {}): Promise<Record<string, string>> {
    const result = await this.run(["remote", "-v"]);
    const remotes: Record<string, string> = {};
    for (const line of result.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [name, url, direction] = trimmed.split(/\s+/);
      if (!name || !url) continue;
      if (!(name in remotes) || (options.verbose && direction === "(push)")) {
        remotes[name] = url;
      }
    }
    return remotes;
  }

  /** Adds a named remote. */
  async remoteAdd(name: string, url: string): Promise<GitRawResult> {
    const remote = requireText(name, "remote name", "GIT_REF_REQUIRED");
    const target = requireText(url, "URL", "GIT_URL_REQUIRED");
    return this.run(["remote", "add", remote, target]);
  }

  /** Reads the URL configured for a named remote. */
  async remoteGetUrl(name: string): Promise<string> {
    const remote = requireText(name, "remote name", "GIT_REF_REQUIRED");
    const result = await this.run(["remote", "get-url", remote]);
    return result.stdout.trim();
  }

  /** Rewrites the URL configured for a named remote (used to strip embedded credentials after a clone). */
  async setRemoteUrl(name: string, url: string): Promise<GitRawResult> {
    const remote = requireText(name, "remote name", "GIT_REF_REQUIRED");
    const target = requireText(url, "URL", "GIT_URL_REQUIRED");
    return this.run(["remote", "set-url", remote, target]);
  }

  /** Resolves a revision to its full hash. */
  async revParse(ref: string): Promise<string> {
    const target = requireText(ref, "ref", "GIT_REF_REQUIRED");
    const result = await this.run(["rev-parse", target]);
    return result.stdout.trim();
  }
}
