/**
 * @module integrations/feature-flags
 * @summary Feature-flag models, services, decorators, OpenFeature-shaped
 * engine/providers/runtime, route-gate wiring, composition, and environment
 * helpers.
 */

export * from "./constants";
export * from "./types";
export * from "./utils";
export * from "./environment";
export * from "./openfeature/types";
export * from "./engine/FeatureFlagEngine";
export * from "./engine/FeatureFlagRuntime";
export * from "./providers/EnvironmentFeatureFlagProvider";
export * from "./providers/RepositoryFeatureFlagProvider";
export * from "./providers/EngineManifestFeatureFlagProvider";
export * from "./providers/CompositeFeatureFlagProvider";
export * from "./providers/NoopProvider";
export * from "./providers/InMemoryFeatureFlagProvider";
export * from "./providers/AccessGateProvider";
export * from "./providers/AuthGateProvider";
export * from "./providers/AccountGateProvider";
export * from "./providers/PrerequisiteGateProvider";
export * from "./providers/RolloutGateProvider";
export * from "./openfeature/OpenFeatureProvider";
export * from "./providers/OfrepProvider";
export * from "./models/FeatureFlag.model";
export * from "./models/FeatureFlagAccess.model";
export * from "./readers";
export * from "./services/FeatureFlag.service";
export * from "./EngineCapabilityFeatureFlag.service";
export * from "./decorators";
export * from "./boot";
