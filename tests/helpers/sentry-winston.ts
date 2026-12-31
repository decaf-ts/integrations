import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface WinstonSupport {
  WinstonLogger: new (
    context?: string,
    conf?: Record<string, unknown>,
    driver?: unknown
  ) => any;
  Transport: any;
}

let cached: WinstonSupport | undefined;

export function loadWinstonSupport(): WinstonSupport {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  try {
    const mod = require("@decaf-ts/logging/winston");
    let Transport: any;
    try {
      Transport = require("winston-transport");
    } catch {
      Transport = undefined;
    }
    if (mod?.WinstonLogger && Transport) {
      cached = { WinstonLogger: mod.WinstonLogger, Transport };
      return cached;
    }
  } catch {
    // Fall through to the sibling logging build used in the shared worktree.
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const loggingRoot = path.resolve(here, "../../../logging");
  const mod = require(path.join(loggingRoot, "lib/cjs/winston/index.cjs"));
  let Transport: any;
  try {
    Transport = require(path.join(loggingRoot, "node_modules/winston-transport"));
  } catch {
    Transport = require("winston-transport");
  }
  if (!mod?.WinstonLogger) {
    throw new Error("Unable to load WinstonLogger for Sentry tests");
  }
  cached = { WinstonLogger: mod.WinstonLogger, Transport };
  return cached;
}

export function createWinstonSink(): { sink: any; messages: any[] } {
  const { Transport } = loadWinstonSupport();
  class WinstonSink extends Transport {
    messages: Record<string, any>[] = [];

    constructor() {
      super();
      this.level = "silly";
    }

    log(info: Record<string, any>, callback?: () => void): void {
      this.messages.push(info);
      if (typeof callback === "function") callback();
    }
  }
  const sink = new WinstonSink();
  return { sink, messages: sink.messages };
}
