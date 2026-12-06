import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { LspError } from "./errors";
import { throwIfAborted } from "./async";
import type { LspSource } from "./types";

export interface HostWorkspace {
  readonly path: string;
  readonly fileUrl: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function canonicalizeWorkspace(
  workspaceRoot: string,
  signal?: AbortSignal
): Promise<HostWorkspace> {
  throwIfAborted(signal);
  let canonical: string;
  try {
    canonical = await realpath(workspaceRoot);
  } catch (error: unknown) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `workspace root "${workspaceRoot}" cannot be resolved: ${describe(
        error
      )}`,
      { cause: error }
    );
  }
  throwIfAborted(signal);
  let info;
  try {
    info = await stat(canonical);
  } catch (error: unknown) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `workspace root "${workspaceRoot}" cannot be inspected: ${describe(
        error
      )}`,
      { cause: error }
    );
  }
  if (!info.isDirectory()) {
    throw new LspError(
      "LSP_CONFIGURATION_ERROR",
      `workspace root "${workspaceRoot}" is not a directory`
    );
  }
  return { path: canonical, fileUrl: pathToFileURL(canonical).href };
}

export async function readHostSource(
  filePath: string,
  workspace: HostWorkspace,
  maxDocumentBytes: number,
  signal?: AbortSignal
): Promise<LspSource> {
  throwIfAborted(signal);
  const candidate = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(workspace.path, filePath);
  let canonical: string;
  try {
    canonical = await realpath(candidate);
  } catch (error: unknown) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `source "${filePath}" cannot be resolved: ${describe(error)}`,
      { cause: error }
    );
  }
  throwIfAborted(signal);
  const rel = relative(workspace.path, canonical);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new LspError(
      "LSP_FILE_OUTSIDE_WORKSPACE",
      `source "${filePath}" resolves outside the workspace`
    );
  }
  let info;
  try {
    info = await stat(canonical);
  } catch (error: unknown) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `source "${filePath}" cannot be inspected: ${describe(error)}`,
      { cause: error }
    );
  }
  if (!info.isFile()) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `source "${filePath}" is not a regular file`
    );
  }
  if (info.size > maxDocumentBytes) {
    throw new LspError(
      "LSP_FILE_TOO_LARGE",
      `source "${filePath}" exceeds the ${maxDocumentBytes}-byte limit`
    );
  }
  throwIfAborted(signal);
  let text: string;
  try {
    text = await readFile(canonical, "utf8");
  } catch (error: unknown) {
    throw new LspError(
      "LSP_FILE_NOT_FOUND",
      `source "${filePath}" could not be read: ${describe(error)}`,
      { cause: error }
    );
  }
  if (Buffer.byteLength(text, "utf8") > maxDocumentBytes) {
    throw new LspError(
      "LSP_FILE_TOO_LARGE",
      `source "${filePath}" exceeds the ${maxDocumentBytes}-byte limit`
    );
  }
  throwIfAborted(signal);
  return { fileUrl: pathToFileURL(canonical).href, text };
}
