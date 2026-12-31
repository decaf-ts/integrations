/**
 * @module integrations/feature-flags/nest/module
 * @summary NestJS dynamic module that installs the feature-flag route-gate evaluator.
 */
import {
  installFeatureFlagNestRouteGateEvaluator,
  type FeatureFlagRouteGateInstallOptions,
} from "./runtime";

/** Options accepted by {@link FeatureFlagModule.forRoot}. */
export type FeatureFlagNestModuleOptions = FeatureFlagRouteGateInstallOptions;

/** Dynamic module metadata returned by {@link FeatureFlagModule.forRoot}. */
export interface FeatureFlagNestDynamicModule {
  /** Module class registered with Nest. */
  module: typeof FeatureFlagModule;
  /** Providers that await route-gate installation during module init. */
  providers: Array<{
    provide: string | symbol;
    useFactory: () => Promise<boolean>;
  }>;
}

const NEST_ROUTE_GATE_INSTALLER = Symbol.for(
  "@decaf-ts/integrations/feature-flags/nest/route-gate-installer"
);

/**
 * NestJS module that installs the feature-flag route-gate evaluator during
 * application initialization.
 */
export class FeatureFlagModule {
  /**
   * Creates the dynamic module, starting route-gate installation eagerly and
   * exposing a provider that awaits and reports installation failures.
   *
   * @param options - Route-gate installation options.
   * @returns Dynamic module metadata for `@Module`.
   */
  static forRoot(
    options: FeatureFlagNestModuleOptions = {}
  ): FeatureFlagNestDynamicModule {
    let installError: unknown;
    const installation = installFeatureFlagNestRouteGateEvaluator(options).catch(
      (error: unknown) => {
        installError = error;
        return undefined;
      }
    );
    return {
      module: FeatureFlagModule,
      providers: [
        {
          provide: NEST_ROUTE_GATE_INSTALLER,
          useFactory: async () => {
            await installation;
            if (installError) throw installError;
            return true;
          },
        },
      ],
    };
  }

  /** Installs the default route-gate evaluator when the module initializes. */
  async onModuleInit(): Promise<void> {
    await installFeatureFlagNestRouteGateEvaluator();
  }
}
