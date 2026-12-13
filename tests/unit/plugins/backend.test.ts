/**
 * @module integrations/tests/unit/plugins/backend.test
 * @summary Guard coverage for the backend plugin contract guards
 * (`isBackendPluginContribution`, `isBackendPluginManifestEntry`) and the
 * version/state constants that the backend host pins. This is the optional
 * backend-side counterpart to the ui-decorators plugin unit tests.
 */

import { it } from "@decaf-ts/for-testing";
import {
  BACKEND_PLUGIN_API_VERSION,
  BACKEND_PLUGIN_CONTRIBUTION_KINDS,
  BACKEND_PLUGIN_STATES,
  BACKEND_PLUGIN_TRUST_MODEL,
  isBackendPluginContribution,
  isBackendPluginManifestEntry,
} from "../../../src/plugins/backend";

describe("backend plugin contract constants", () => {
  it("pins the api version and trust model", () => {
    expect(BACKEND_PLUGIN_API_VERSION).toBe(2);
    expect(BACKEND_PLUGIN_TRUST_MODEL).toBe("process");
  });

  it("declares the plugin lifecycle states", () => {
    expect(BACKEND_PLUGIN_STATES).toEqual(
      expect.arrayContaining([
        "discovered",
        "validated",
        "rejected",
        "enabled",
        "active",
        "upgrading",
        "disabled",
        "uninstalled",
        "error",
      ])
    );
  });
});

describe("isBackendPluginContribution", () => {
  it("accepts a contribution with a known kind and non-empty id", () => {
    expect(isBackendPluginContribution({ kind: "model", id: "user" })).toBe(
      true
    );
  });

  it("mirrors the additive session-activity kind", () => {
    expect(BACKEND_PLUGIN_CONTRIBUTION_KINDS).toContain("session-activity");
    expect(
      isBackendPluginContribution({ kind: "session-activity", id: "x" })
    ).toBe(true);
  });

  it("mirrors the additive message-action kind", () => {
    expect(BACKEND_PLUGIN_CONTRIBUTION_KINDS).toContain("message-action");
    expect(
      isBackendPluginContribution({ kind: "message-action", id: "x" })
    ).toBe(true);
  });

  it.each([
    ["null", null],
    ["array", []],
    ["missing id", { kind: "model" }],
    ["empty id", { kind: "model", id: "" }],
    ["missing kind", { id: "user" }],
    ["unknown kind", { kind: "teleport", id: "user" }],
    ["non-string kind", { kind: 1, id: "user" }],
  ])("rejects %s", (_label, value) => {
    expect(isBackendPluginContribution(value)).toBe(false);
  });
});

describe("isBackendPluginManifestEntry", () => {
  it("accepts a minimal entry", () => {
    expect(isBackendPluginManifestEntry({ apiVersion: 2, id: "acme.plugin" })).toBe(
      true
    );
  });

  it("accepts capabilities and dependencies", () => {
    expect(
      isBackendPluginManifestEntry({
        apiVersion: 2,
        id: "acme.plugin",
        capabilities: ["panels", "services"],
        dependsOn: { core: "^1.0.0" },
      })
    ).toBe(true);
  });

  it.each([
    ["null", null],
    ["array", []],
    ["non-integer apiVersion", { apiVersion: 2.5, id: "acme.plugin" }],
    ["unsupported apiVersion", { apiVersion: 1, id: "acme.plugin" }],
    ["non-number apiVersion", { apiVersion: "2", id: "acme.plugin" }],
    ["missing id", { apiVersion: 2 }],
    ["empty id", { apiVersion: 2, id: "" }],
    ["whitespace id", { apiVersion: 2, id: "   " }],
    [
      "non-array capabilities",
      { apiVersion: 2, id: "acme.plugin", capabilities: "panels" },
    ],
    [
      "unknown capability",
      { apiVersion: 2, id: "acme.plugin", capabilities: ["teleport"] },
    ],
    [
      "non-string capability",
      { apiVersion: 2, id: "acme.plugin", capabilities: [1] },
    ],
    [
      "array dependsOn",
      { apiVersion: 2, id: "acme.plugin", dependsOn: [] },
    ],
    [
      "null dependsOn",
      { apiVersion: 2, id: "acme.plugin", dependsOn: null },
    ],
    [
      "non-string range",
      { apiVersion: 2, id: "acme.plugin", dependsOn: { core: 1 } },
    ],
    [
      "empty range",
      { apiVersion: 2, id: "acme.plugin", dependsOn: { core: "  " } },
    ],
  ])("rejects %s", (_label, value) => {
    expect(isBackendPluginManifestEntry(value)).toBe(false);
  });
});
