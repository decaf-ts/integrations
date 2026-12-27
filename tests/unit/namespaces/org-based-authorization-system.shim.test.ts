import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "@jest/globals";
import { transactional } from "@decaf-ts/core";
import * as shim from "../../../src/namespaces/org-based-authorization-system.services";
import * as services from "../../../src/namespaces/services";

const OLD_MONOLITH_SERVICE_EXPORTS = [
  "TenantProfileService",
  "OrgUnitProfileService",
  "OrgUnitClosureService",
  "InheritanceBlockService",
  "TenantService",
  "OrgUnitService",
  "UserService",
  "PrincipalService",
  "TenantMembershipService",
  "OrgUnitMembershipService",
  "GroupService",
  "GroupMembershipService",
  "PermissionService",
  "RoleService",
  "RolePermissionService",
  "RoleAssignmentService",
  "EffectivePermissionService",
  "ProtectedResourceService",
  "ResourceGrantService",
  "ResourceLifecycleService",
  "StorageBindingService",
  "BootstrapService",
  "SystemManagementService",
  "AuthzService",
  "CredentialService",
];

describe("deprecated org-based authorization services shim", () => {
  it("re-exports every service from ./services plus transactional", () => {
    const parity = [
      ...new Set([...Object.keys(services), "transactional"]),
    ].sort();
    expect(Object.keys(shim).sort()).toEqual(parity);
    expect(shim.transactional).toBe(transactional);
  });

  it("preserves every service exported by the former monolith", () => {
    for (const name of OLD_MONOLITH_SERVICE_EXPORTS) {
      expect(typeof (shim as Record<string, unknown>)[name]).toBe("function");
      expect((shim as Record<string, unknown>)[name]).toBe(
        (services as Record<string, unknown>)[name]
      );
    }
  });

  it("is a thin compatibility module rather than a duplicated monolith", () => {
    const source = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../src/namespaces/org-based-authorization-system.services.ts"
      ),
      "utf8"
    );
    expect(source).toMatch(/export \* from "\.\/services";/);
    expect(source).toMatch(/export \{ transactional \} from "@decaf-ts\/core";/);
    expect(source.split("\n").length).toBeLessThan(20);
    expect(source).not.toMatch(/^export class /m);
  });
});
