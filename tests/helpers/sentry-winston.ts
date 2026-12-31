import { InternalError } from "@decaf-ts/db-decorators";
import { createRequire } from "node:module";

export interface WinstonSupport {
  WinstonLogger: new (
    context?: string,
    conf?: Record<string, unknown>,
    driver?: unknown
  ) => any;
  Transport: any;
}

let cached: WinstonSupport | undefined;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function loadWinstonSupport(): WinstonSupport {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  let mod: any;
  try {
    mod = require("@decaf-ts/logging/winston");
  } catch (error) {
    throw new InternalError(
      `Unable to load @decaf-ts/logging/winston for Sentry tests: ${describeError(error)}`
    );
  }
  if (!mod?.WinstonLogger) {
    throw new InternalError("Unable to load WinstonLogger for Sentry tests");
  }
  let Transport: any;
  try {
    Transport = require("winston-transport");
  } catch (error) {
    throw new InternalError(
      `Unable to load winston-transport for Sentry tests: ${describeError(error)}`
    );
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
