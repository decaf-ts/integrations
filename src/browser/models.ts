// Persistable browser profiles (P2-05). A row records the JSON-safe browser
// configuration only; live browser/page/context objects and any secret values
// are never stored on the row.

import { BaseModel } from "@decaf-ts/core";
import {
  column,
  createdAt,
  index,
  pk,
  table,
  updatedAt,
} from "@decaf-ts/core";
import { list, model } from "@decaf-ts/decorator-validation";
import {
  BROWSER_DEFAULT_TIMEOUT_MS,
  type BrowserConfig,
  type BrowserProviderId,
  type BrowserScope,
  type BrowserViewport,
} from "./types";

function viewportToRecord(
  viewport: BrowserViewport | undefined
): Record<string, unknown> | undefined {
  if (viewport === undefined) return undefined;
  if (viewport === "window") return { mode: "window" };
  return { width: viewport.width, height: viewport.height };
}

function viewportFromRecord(
  record: Record<string, unknown> | undefined
): BrowserViewport | undefined {
  if (!record) return undefined;
  if (record["mode"] === "window") return "window";
  const width = record["width"];
  const height = record["height"];
  if (typeof width === "number" && typeof height === "number") {
    return { width, height };
  }
  return undefined;
}

@table("graph_browser_profile")
@model()
export class BrowserProfileModel extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @column()
  @index()
  name!: string;

  @column()
  description?: string;

  @column()
  provider?: string;

  @column()
  headless?: boolean;

  @column()
  viewport?: Record<string, unknown>;

  @column()
  timeout?: number;

  @column()
  @index()
  scope?: string;

  @column()
  cdpUrl?: string;

  @column()
  executablePath?: string;

  @column()
  profilePath?: string;

  @column()
  deviceScaleFactor?: number;

  @column()
  locale?: string;

  @column()
  timezone?: string;

  @column()
  userAgent?: string;

  @column()
  @list(() => String)
  args?: string[];

  @column()
  allowPrivateHosts?: boolean;

  @column()
  metadata?: Record<string, unknown>;

  @column()
  @index()
  owner?: string;

  @column()
  @index()
  namespace?: string;

  @createdAt()
  createdAt!: Date;

  @updatedAt()
  updatedAt!: Date;

  constructor(arg?: Partial<BrowserProfileModel>) {
    super(arg);
  }
}

export function browserProfileModelFromConfig(
  config: BrowserConfig
): BrowserProfileModel {
  return new BrowserProfileModel({
    ...(config.id ? { id: config.id } : {}),
    name: config.name,
    ...(config.description ? { description: config.description } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.headless !== undefined ? { headless: config.headless } : {}),
    ...(config.viewport !== undefined
      ? { viewport: viewportToRecord(config.viewport) }
      : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.scope ? { scope: config.scope } : {}),
    ...(config.cdpUrl ? { cdpUrl: config.cdpUrl } : {}),
    ...(config.executablePath
      ? { executablePath: config.executablePath }
      : {}),
    ...(config.profilePath ? { profilePath: config.profilePath } : {}),
    ...(config.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: config.deviceScaleFactor }
      : {}),
    ...(config.locale ? { locale: config.locale } : {}),
    ...(config.timezone ? { timezone: config.timezone } : {}),
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.args ? { args: [...config.args] } : {}),
    ...(config.allowPrivateHosts
      ? { allowPrivateHosts: config.allowPrivateHosts }
      : {}),
    ...(config.metadata
      ? { metadata: { ...config.metadata } as Record<string, unknown> }
      : {}),
  });
}

export function browserConfigFromModel(
  model: BrowserProfileModel
): BrowserConfig {
  return {
    id: model.id,
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
    ...(model.provider
      ? { provider: model.provider as BrowserProviderId }
      : {}),
    ...(model.headless !== undefined ? { headless: model.headless } : {}),
    ...(model.viewport !== undefined
      ? { viewport: viewportFromRecord(model.viewport) }
      : {}),
    ...(model.timeout !== undefined
      ? { timeout: model.timeout ?? BROWSER_DEFAULT_TIMEOUT_MS }
      : {}),
    ...(model.scope ? { scope: model.scope as BrowserScope } : {}),
    ...(model.cdpUrl ? { cdpUrl: model.cdpUrl } : {}),
    ...(model.executablePath ? { executablePath: model.executablePath } : {}),
    ...(model.profilePath ? { profilePath: model.profilePath } : {}),
    ...(model.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: model.deviceScaleFactor }
      : {}),
    ...(model.locale ? { locale: model.locale } : {}),
    ...(model.timezone ? { timezone: model.timezone } : {}),
    ...(model.userAgent ? { userAgent: model.userAgent } : {}),
    ...(model.args ? { args: [...model.args] } : {}),
    ...(model.allowPrivateHosts
      ? { allowPrivateHosts: model.allowPrivateHosts }
      : {}),
    ...(model.metadata
      ? { metadata: { ...model.metadata } as Record<string, unknown> }
      : {}),
  };
}
