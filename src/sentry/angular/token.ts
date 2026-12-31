import { InjectionToken } from "@angular/core";
import { getDecafSentryAngularGlobalOptions } from "./options";
import type { DecafSentryAngularOptions } from "./types";

/**
 * @description Injection token for Angular Sentry bridge options.
 * @summary Root-provided with a factory that returns
 * {@link getDecafSentryAngularGlobalOptions}. `provideDecafSentryAngular`
 * overrides it with the supplied options object.
 * @constant {InjectionToken<DecafSentryAngularOptions>}
 */
export const DECAF_SENTRY_ANGULAR_CONFIG =
  new InjectionToken<DecafSentryAngularOptions>(
    "DECAF_SENTRY_ANGULAR_CONFIG",
    {
      providedIn: "root",
      factory: () => getDecafSentryAngularGlobalOptions(),
    }
  );
