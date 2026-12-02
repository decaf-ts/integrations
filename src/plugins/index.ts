/**
 * @namespace plugins
 * @summary BI dashboard embed plugin surface.
 * @description Entry point for `@decaf-ts/integrations/plugins`. Aggregates the
 * shared DOM-free contract, the backend plugin harness contract, and both BI
 * tool plugins (Kibana + Superset), which implement the exact same
 * `DashboardEmbedPlugin` API.
 *
 * - **Harness:** backend plugin manifest, context, host, installer, and
 *   contribution contracts ({@link BackendPluginContext}).
 * - **Kibana:** generated plugin source + installer (writes files, optional build).
 * - **Superset:** patch-and-build strategy (patches Superset's internal source,
 *   builds SDK + frontend + optionally Docker image).
 *
 * Both plugins are org-agnostic: there is never space switching. The current BI
 * space comes from the request/session/proxy context, not from the plugin.
 * @memberOf module:integrations
 */
export * from "./contract";
export * from "./harness";
export * from "./kibana";
export * from "./superset";
