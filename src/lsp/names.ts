import { LspError } from "./errors";

const EXTENSION_PATTERN = /^\.[^./\\]+$/;

export function finalExtension(filePath: string): string {
  const lastSlash = Math.max(
    filePath.lastIndexOf("/"),
    filePath.lastIndexOf("\\")
  );
  const base = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

export function normalizeExtension(ext: string): string {
  const lower = ext.trim().toLowerCase();
  return lower.startsWith(".") ? lower : `.${lower}`;
}

export function assertProviderId(id: string): string {
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (trimmed.length === 0) {
    throw new LspError(
      "LSP_INVALID_PROVIDER",
      "an LSP provider id must be a non-empty string"
    );
  }
  return trimmed;
}

export function assertExtension(ext: string, providerId: string): string {
  const normalized = normalizeExtension(ext);
  if (!EXTENSION_PATTERN.test(normalized)) {
    throw new LspError(
      "LSP_INVALID_PROVIDER",
      `LSP provider "${providerId}" maps an invalid extension "${ext}"`
    );
  }
  return normalized;
}
