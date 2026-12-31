import {
  EnvironmentProviders,
  ErrorHandler,
  Injector,
  inject,
  makeEnvironmentProviders,
  provideAppInitializer,
} from "@angular/core";
import { DecafSentryErrorHandler } from "./error-handler";
import { SentryNavigationInstrumentation } from "./instrumentation";
import {
  resolveDecafSentryAngularOptions,
  setDecafSentryAngularGlobalOptions,
} from "./options";
import { startSentryAngularTrace } from "./trace";
import { DECAF_SENTRY_ANGULAR_CONFIG } from "./token";
import type { DecafSentryAngularOptions } from "./types";

/**
 * @description Provides the Angular Sentry bridge to a standalone application.
 * @summary Stores the global enabled state, registers the options token,
 * replaces Angular's `ErrorHandler` with {@link DecafSentryErrorHandler}, and
 * adds an app initializer that starts
 * {@link SentryNavigationInstrumentation} and
 * {@link startSentryAngularTrace} when enabled. Instrumentation startup is
 * best-effort and only fails silently.
 * @param {DecafSentryAngularOptions} [options] - Angular Sentry bridge options.
 * @returns {EnvironmentProviders} Providers for `bootstrapApplication`.
 * @function provideDecafSentryAngular
 */
export function provideDecafSentryAngular(
  options?: DecafSentryAngularOptions
): EnvironmentProviders {
  setDecafSentryAngularGlobalOptions(options);
  return makeEnvironmentProviders([
    { provide: DECAF_SENTRY_ANGULAR_CONFIG, useValue: options ?? {} },
    { provide: ErrorHandler, useClass: DecafSentryErrorHandler },
    provideAppInitializer(() => {
      const config = inject(DECAF_SENTRY_ANGULAR_CONFIG);
      const resolved = resolveDecafSentryAngularOptions(config);
      if (resolved.enabled === false) return;
      const injector = inject(Injector);
      try {
        injector.get(SentryNavigationInstrumentation).start();
      } catch {
        // instrumentation is best-effort
      }
      return startSentryAngularTrace(injector, config);
    }),
  ]);
}
