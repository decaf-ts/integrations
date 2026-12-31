import { ModuleWithProviders, NgModule } from "@angular/core";
import { provideDecafSentryAngular } from "./providers";
import type { DecafSentryAngularOptions } from "./types";

/**
 * @description Empty NgModule that wires the Angular Sentry bridge via `forRoot`.
 * @summary Use `DecafSentryAngularModule.forRoot(options)` in a module-based
 * Angular application; the module itself declares no components or imports.
 * @class DecafSentryAngularModule
 */
@NgModule({})
export class DecafSentryAngularModule {
  /**
   * @description Configures the Angular Sentry bridge for a module-based app.
   * @summary Returns module providers produced by
   * {@link provideDecafSentryAngular}.
   * @param {DecafSentryAngularOptions} [options] - Angular Sentry bridge options.
   * @returns {ModuleWithProviders<DecafSentryAngularModule>} Module import configuration.
   */
  static forRoot(
    options?: DecafSentryAngularOptions
  ): ModuleWithProviders<DecafSentryAngularModule> {
    return {
      ngModule: DecafSentryAngularModule,
      providers: [provideDecafSentryAngular(options)],
    };
  }
}
