import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { BadRequestError } from "@decaf-ts/db-decorators";

export type FileWatchEventType = "add" | "change" | "unlink";

export interface FileWatchEvent {
  event: FileWatchEventType;
  path: string;
  absolutePath: string;
  size?: number;
  modifiedAt?: string;
}

export interface FileWatchServiceConfig {
  paths: string | string[];
  recursive?: boolean;
  debounceMs?: number;
  match?: string;
  ignoreInitial?: boolean;
}

export interface FileWatchServiceOptions {
  watch?: typeof watch;
  stat?: typeof stat;
}

export interface FileWatchWaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

function toArray(value: string | string[]): string[] {
  return (Array.isArray(value) ? value : [value])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (".+^${}()|[]\\".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}

export class FileWatchService {
  private readonly paths: string[];
  private readonly config: FileWatchServiceConfig;
  private readonly watchImpl: typeof watch;
  private readonly statImpl: typeof stat;

  constructor(
    config: FileWatchServiceConfig,
    options: FileWatchServiceOptions = {}
  ) {
    this.config = config;
    this.paths = toArray(config.paths).map((entry) => resolve(entry));
    if (this.paths.length === 0) {
      throw new BadRequestError("File watch service requires at least one path");
    }
    this.watchImpl = options.watch ?? watch;
    this.statImpl = options.stat ?? stat;
  }

  async waitForChange(options: FileWatchWaitOptions): Promise<FileWatchEvent> {
    const { timeoutMs, signal } = options;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new BadRequestError("File watch timeout must be a positive duration");
    }
    if (signal?.aborted) {
      throw new BadRequestError("File watch was aborted");
    }
    const matcher = this.config.match ? globToRegExp(this.config.match) : undefined;
    const debounceMs = Math.max(0, this.config.debounceMs ?? 50);
    const watchers: FSWatcher[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let onAbort: (() => void) | undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (debounce) clearTimeout(debounce);
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // best-effort teardown
        }
      }
    };

    return new Promise<FileWatchEvent>((resolvePromise, reject) => {
      const settle = (action: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };

      const inspect = async (base: string, filename: string | null): Promise<void> => {
        if (settled) return;
        const absolutePath = filename ? resolve(base, filename) : base;
        const displayPath = relative(process.cwd(), absolutePath) || basename(absolutePath);
        if (matcher && !matcher.test(displayPath) && !matcher.test(absolutePath)) {
          return;
        }
        let eventType: FileWatchEventType = "change";
        let size: number | undefined;
        let modifiedAt: string | undefined;
        try {
          const info = await this.statImpl(absolutePath);
          size = info.size;
          modifiedAt = info.mtime.toISOString();
          eventType = "change";
        } catch {
          eventType = "unlink";
        }
        settle(() =>
          resolvePromise({
            event: eventType,
            path: displayPath,
            absolutePath,
            size,
            modifiedAt,
          })
        );
      };

      const schedule = (base: string, filename: string | null): void => {
        if (settled) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          void inspect(base, filename);
        }, debounceMs);
      };

      timer = setTimeout(
        () =>
          settle(() =>
            reject(
              new BadRequestError(
                `File watch timed out after ${timeoutMs}ms without a change`
              )
            )
          ),
        timeoutMs
      );

      if (signal) {
        onAbort = () =>
          settle(() => reject(new BadRequestError("File watch was aborted")));
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        for (const path of this.paths) {
          const watcher = this.watchImpl(
            path,
            { recursive: this.config.recursive === true },
            (eventType, filename) => {
              if (this.config.ignoreInitial === true && eventType === "rename") {
                return;
              }
              schedule(path, filename ? String(filename) : null);
            }
          );
          watcher.on("error", (error: Error) => {
            settle(() =>
              reject(
                new BadRequestError(`File watch failed: ${error.message}`)
              )
            );
          });
          watchers.push(watcher);
        }
      } catch (error) {
        settle(() =>
          reject(
            new BadRequestError(
              `File watch could not start: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          )
        );
      }
    });
  }
}
