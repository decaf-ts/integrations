import { LspError } from "./errors";
import { assertExtension, assertProviderId, finalExtension } from "./names";
import type { LspProvider, LspQueryRequest, LspQueryResult } from "./types";

interface Route {
  provider: LspProvider;
  languageId: string;
}

export class LspService {
  private readonly providerIds = new Set<string>();
  private readonly providersById = new Map<string, LspProvider>();
  private readonly routes = new Map<string, Route>();

  registerProvider(provider: LspProvider): () => void {
    const id = assertProviderId(provider?.id);
    if (this.providerIds.has(id)) {
      throw new LspError(
        "LSP_CONFLICT",
        `an LSP provider with id "${id}" is already registered`
      );
    }
    const entries = Object.entries(provider.extensionToLanguage ?? {});
    if (entries.length === 0) {
      throw new LspError(
        "LSP_INVALID_PROVIDER",
        `LSP provider "${id}" registers no file extensions`
      );
    }
    const pending = new Map<string, Route>();
    for (const [rawExt, languageId] of entries) {
      const ext = assertExtension(rawExt, id);
      if (typeof languageId !== "string" || languageId.trim().length === 0) {
        throw new LspError(
          "LSP_INVALID_PROVIDER",
          `LSP provider "${id}" maps extension "${ext}" to an empty language id`
        );
      }
      if (pending.has(ext)) {
        throw new LspError(
          "LSP_INVALID_PROVIDER",
          `LSP provider "${id}" maps extension "${ext}" more than once`
        );
      }
      pending.set(ext, { provider, languageId });
    }
    for (const ext of pending.keys()) {
      if (this.routes.has(ext)) {
        throw new LspError(
          "LSP_CONFLICT",
          `extension "${ext}" is already handled by another LSP provider`
        );
      }
    }

    this.providerIds.add(id);
    this.providersById.set(id, provider);
    for (const [ext, route] of pending) this.routes.set(ext, route);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.providerIds.delete(id);
      this.providersById.delete(id);
      for (const ext of pending.keys()) this.routes.delete(ext);
    };
  }

  async query(
    request: LspQueryRequest,
    signal?: AbortSignal
  ): Promise<LspQueryResult> {
    const route = this.routes.get(finalExtension(request.filePath));
    if (route === undefined) {
      throw new LspError(
        "LSP_UNAVAILABLE",
        `no LSP provider handles "${request.filePath}"`
      );
    }
    return route.provider.query(
      { ...request, languageId: route.languageId },
      signal
    );
  }

  getProviders(): LspProvider[] {
    return [...this.providersById.values()];
  }

  hasProvider(id: string): boolean {
    return this.providerIds.has(id);
  }

  async dispose(): Promise<void> {
    const providers = [...this.providersById.values()];
    this.providersById.clear();
    this.providerIds.clear();
    this.routes.clear();
    await Promise.allSettled(
      providers.map(async (provider) => {
        if (typeof provider.dispose === "function") {
          await provider.dispose();
        }
      })
    );
  }
}
