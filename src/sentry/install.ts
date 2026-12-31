import { LoggedEnvironment, Logging, MiniLogger } from "@decaf-ts/logging";
import type {
  Logger,
  LoggerFactory,
  LoggingConfig,
} from "@decaf-ts/logging";
import { SentryFactory } from "./logger";
import {
  configureSentry,
  getSentryOptions,
  resetSentryOptions,
} from "./options";
import { resetSentryRuntime, setSentryRuntime } from "./runtime";
import { SentryTransport } from "./transport";
import type {
  InstallSentryOptions,
  SentryInstallation,
  SentryInstallMode,
  SentryTransportTarget,
} from "./types";

/**
 * @description Restores the default MiniLogger factory when Sentry installation is reset.
 * @summary Preserves the logged environment `app` context segment while
 * rebuilding a plain `MiniLogger`, so `resetSentryInstallation` can undo
 * `Logging.setFactory(SentryFactory)`.
 * @param {string} [object] - Logger context name.
 * @param {Partial<LoggingConfig>} [config] - Logger configuration.
 * @returns {Logger} A new `MiniLogger` instance.
 */
const defaultLoggerFactory: LoggerFactory = (
  object?: string,
  config?: Partial<LoggingConfig>
): Logger => {
  const app = (LoggedEnvironment as unknown as { app?: unknown }).app;
  const base = typeof app === "string" ? [app] : [];
  return new MiniLogger(object, config, base) as unknown as Logger;
};

let installation: SentryInstallation | undefined;
let previousGlobalTransports: object[] | undefined;
let previousTarget:
  | { target: SentryTransportTarget; transports?: object[] }
  | undefined;

/**
 * @description Resolves the installation mode from explicit options.
 * @summary An explicit `"factory"` or `"transport"` wins; otherwise supplying a
 * custom `transport` implies `"transport"` mode and everything else defaults to
 * `"factory"`. The installer never returns both modes.
 * @param {InstallSentryOptions} [options] - Installation options.
 * @returns {SentryInstallMode} The selected mode.
 */
function effectiveMode(options?: InstallSentryOptions): SentryInstallMode {
  if (options?.mode === "transport" || options?.mode === "factory") {
    return options.mode;
  }
  return options?.transport ? "transport" : "factory";
}

/**
 * @description Performs the one-time Sentry installation for the selected mode.
 * @summary Applies the supplied options to the global Sentry configuration and
 * injects a runtime when provided. In `factory` mode it calls
 * `Logging.setFactory(SentryFactory)`. In `transport` mode it uses the supplied
 * transport or creates a {@link SentryTransport}, treating a supplied
 * `transportId` as an explicit id; it then appends the transport to either the
 * specified logger target (`options.logger`, preserving `options.transports`)
 * or the global logging config, remembering the previous transports for reset.
 * @param {InstallSentryOptions} [options] - Installation options.
 * @returns {SentryInstallation} The installation descriptor.
 */
function applyInstall(options?: InstallSentryOptions): SentryInstallation {
  const mode = effectiveMode(options);
  configureSentry(options);
  if (options?.runtime) setSentryRuntime(options.runtime);

  if (mode === "factory") {
    Logging.setFactory(SentryFactory);
    return { mode, alreadyInstalled: false };
  }

  const transport =
    options?.transport ||
    new SentryTransport({
      ...getSentryOptions(),
      ...(options || {}),
      id: options?.transportId,
    });
  const existing = Array.isArray(options?.transports)
    ? options.transports
    : undefined;

  if (options?.logger) {
    const list = [...(existing || []), transport];
    previousTarget = { target: options.logger, transports: existing };
    options.logger.setConfig({ transports: list });
    return { mode, alreadyInstalled: false, transport };
  }

  const current = Logging.getConfig() as LoggingConfig<object>;
  const currentTransports: object[] = Array.isArray(current.transports)
    ? current.transports
    : [];
  previousGlobalTransports = currentTransports;
  Logging.setConfig({ transports: [...currentTransports, transport] });
  return { mode, alreadyInstalled: false, transport };
}

/**
 * @description Installs Sentry integration once per process in a single mode.
 * @summary Idempotent single-mode installer. The first call installs exactly
 * one mode — `factory` (`Logging.setFactory(SentryFactory)`) or `transport`
 * (append a record-aware {@link SentryTransport}) — and never both
 * automatically. Subsequent calls return a copy of the active installation
 * with `alreadyInstalled: true` and do not register another sink or mode.
 * Installing Sentry does not initialize `@sentry/node`; `Sentry.init` remains
 * owned by the application, and the optional peer is loaded lazily.
 * @param {InstallSentryOptions} [options] - Installation and Sentry options.
 * @returns {SentryInstallation} The active (or newly created) installation
 * descriptor.
 * @function installSentry
 * @example
 * ```ts
 * import { installSentry } from "@decaf-ts/integrations/sentry";
 *
 * const first = installSentry({ mode: "transport" });
 * const second = installSentry(); // { mode: "transport", alreadyInstalled: true, ... }
 * ```
 */
export function installSentry(
  options?: InstallSentryOptions
): SentryInstallation {
  if (installation) {
    return {
      mode: installation.mode,
      alreadyInstalled: true,
      transport: installation.transport,
    };
  }
  installation = applyInstall(options);
  return installation;
}

/**
 * @description Installs Sentry in factory mode.
 * @summary Convenience wrapper around {@link installSentry} forcing
 * `mode: "factory"`, which calls `Logging.setFactory(SentryFactory)` once.
 * @param {Omit<InstallSentryOptions, "mode">} [options] - Installation and
 * Sentry options.
 * @returns {SentryInstallation} The active (or newly created) installation.
 * @function installSentryLogger
 */
export function installSentryLogger(
  options?: Omit<InstallSentryOptions, "mode">
): SentryInstallation {
  return installSentry({ ...(options || {}), mode: "factory" });
}

/**
 * @description Installs Sentry in record-aware transport mode.
 * @summary Convenience wrapper around {@link installSentry} forcing
 * `mode: "transport"`, which appends a {@link SentryTransport} (or the supplied
 * `transport`) to the logger configuration once.
 * @param {Omit<InstallSentryOptions, "mode">} [options] - Installation and
 * Sentry options.
 * @returns {SentryInstallation} The active (or newly created) installation.
 * @function installSentryTransport
 */
export function installSentryTransport(
  options?: Omit<InstallSentryOptions, "mode">
): SentryInstallation {
  return installSentry({ ...(options || {}), mode: "transport" });
}

/**
 * @description Returns the current Sentry installation descriptor.
 * @returns {SentryInstallation | undefined} The active installation, or
 * `undefined` when not installed or after reset.
 * @function getSentryInstallation
 */
export function getSentryInstallation(): SentryInstallation | undefined {
  return installation;
}

/**
 * @description Undoes the active Sentry installation.
 * @summary Restores the previous logger factory in factory mode (to a plain
 * `MiniLogger` factory) or removes the appended transport from the affected
 * logger/global transports in transport mode, then clears installation state.
 * No-op when nothing is installed. Does not reset options or the runtime —
 * use {@link resetSentryState} for a full reset.
 * @returns {void}
 * @function resetSentryInstallation
 */
export function resetSentryInstallation(): void {
  if (!installation) return;
  if (installation.mode === "factory") {
    Logging.setFactory(defaultLoggerFactory);
  } else {
    if (previousTarget) {
      previousTarget.target.setConfig({
        transports: previousTarget.transports || [],
      });
    } else if (previousGlobalTransports !== undefined) {
      Logging.setConfig({ transports: previousGlobalTransports });
    }
  }
  installation = undefined;
  previousGlobalTransports = undefined;
  previousTarget = undefined;
}

/**
 * @description Resets all process-global Sentry state.
 * @summary Resets the installation, configured options, and injected/loaded
 * runtime. Intended for tests and teardown between independent runtimes.
 * @returns {void}
 * @function resetSentryState
 */
export function resetSentryState(): void {
  resetSentryInstallation();
  resetSentryOptions();
  resetSentryRuntime();
}
