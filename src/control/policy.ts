import { CONTROL_CHANNELS, type ControlChannel } from "./constants";
import { controlError } from "./errors";
import type { SchemaValidationIssue, SchemaValidationResult } from "./schema";
import type {
  ControlAuditRecord,
  ControlPolicy,
  ControlPolicyChannelOverrides,
  ControlPolicyDecision,
  ControlPolicyOpTarget,
  ControlPolicyProfile,
  ControlPolicyRequest,
  ControlPolicyRuleSet,
  ControlPolicyScope,
  ControlSettingDescriptor,
} from "./types";

const PROTECTED_SETTING_SEGMENTS = new Set([
  "approval",
  "approvals",
  "security",
  "auth",
  "authentication",
  "authorization",
  "credential",
  "credentials",
  "secret",
  "secrets",
  "token",
  "tokens",
  "cookie",
  "cookies",
  "key",
  "keys",
  "policy",
  "policies",
  "tenant",
  "tenants",
  "rls",
  "row-level-security",
  "rowlevelsecurity",
  "tenantid",
  "plugin-trust",
  "plugintrust",
  "trust",
  "seam",
  "seams",
  "permission",
  "permissions",
  "preset",
  "presets",
  "env",
  "environment",
  "envfilter",
  "host",
  "hostcontrol",
  "sandbox",
  "remoteaccess",
  "startwithcomputer",
  "closetotray",
]);

const PROTECTED_SETTING_KEY_NAMES = new Set([
  "sessionpermission",
  "commandenvfilter",
  "permissionpreset",
  "permissionpresets",
  "approvalmode",
  "approvalpolicy",
  "approvalrequired",
  "securitymode",
  "hostcontrol",
  "hostcontrolflags",
  "startwithcomputer",
  "closetotray",
  "remoteaccess",
  "videoacceleration",
]);

/**
 * @description Names of control-protected setting namespaces.
 * @summary Lists protected setting namespace names; protected-key and operation
 * matching splits `.`, `/`, `-`, `_`, whitespace, camelCase, and acronym-to-word
 * camelCase boundaries (for example `RLSConfig` → `RLS Config`) and treats these
 * names and related variants, including `secret`, `token`/`tokens`,
 * `cookie`/`cookies`, `key`/`keys`, `rowlevelsecurity`, and `tenantid`, as
 * protected in any segment. All-caps concatenated segments are also protected
 * when they contain a protected token, so names such as `AUTHSECRET`,
 * `RLSCONFIG`, `TENANTIDVALUE`, and `ROWLEVELSECURITYENABLED` are matched.
 * Non-all-caps compact concatenations are matched when they contain a protected
 * token of length >= 5 or start with the `rls` prefix, so names such as
 * `authsecret`, `rlsconfig`, `tenantidvalue`, `rowlevelsecurityenabled`,
 * `Authsecret`, and `Rlsconfig` are protected, while benign names such as
 * `monkey` and `keyboard` stay unprotected.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const PROTECTED_SETTING_PREFIXES = [
  "approval",
  "approvals",
  "security",
  "auth",
  "credentials",
  "policy",
  "tenant",
  "rls",
  "plugin-trust",
  "seams",
  "permission",
  "env",
  "host-control",
  "sandbox",
] as const;

export const PROTECTED_SAFE_TAG = "control:protected-safe";

/**
 * @description Default allow rules for tool and command channels.
 * @summary Allows read and app tiers by default.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const DEFAULT_POLICY_ALLOW = ["tier:read", "tier:app"] as const;

/**
 * @description Default deny rules for the local-user profile.
 * @summary Blocks admin risk, protected settings, creator mutations, workflow publishing, OS access, and desktop input.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const DEFAULT_POLICY_DENY = [
  "risk:admin",
  "settings.security.*",
  "settings.approval.*",
  "creator.approve",
  "creator.apply",
  "creator.rollback",
  "workflow.publish",
  "os.*",
  "desktop.input.*",
] as const;

/**
 * @description Default allow rules for the voice channel.
 * @summary Limits voice control to cost summary, inbox, session, settings, and workspace listing actions.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const DEFAULT_VOICE_ALLOW = [
  "usage.cost.summary",
  "inbox.list",
  "session.create",
  "session.focus",
  "settings.set",
  "workspace.list",
] as const;

/**
 * @description Default deny rules for the voice channel.
 * @summary Blocks all desktop actions on voice.
 *
 * @constant
 * @type {string[]}
 * @memberOf module:integrations.control
 */
export const DEFAULT_VOICE_DENY = ["desktop.*"] as const;

function normalizeSegment(segment: string): string {
  return segment.trim().toLowerCase().replace(/_/g, "-").replace(/\s+/g, "");
}

function isProtectedSegment(segment: string): boolean {
  const normalized = normalizeSegment(segment);
  if (PROTECTED_SETTING_SEGMENTS.has(normalized)) return true;
  const compact = normalized.replace(/-/g, "");
  if (PROTECTED_SETTING_SEGMENTS.has(compact)) return true;
  if (/^[A-Z][A-Z0-9]+$/.test(segment.trim())) {
    for (const candidate of PROTECTED_SETTING_SEGMENTS) {
      const token = candidate.replace(/-/g, "");
      if (token.length >= 3 && compact.includes(token)) return true;
    }
    return false;
  }
  if (compact.startsWith("rls")) return true;
  for (const candidate of PROTECTED_SETTING_SEGMENTS) {
    const token = candidate.replace(/-/g, "");
    if (token.length >= 5 && compact.includes(token)) return true;
  }
  return false;
}

function splitSettingSegments(value: string): string[] {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s./_-]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/**
 * @description Reports whether a setting key is control-protected.
 * @summary Splits the key on `.`, `/`, `-`, `_`, whitespace, camelCase, and
 * acronym-to-word camelCase boundaries (for example `RLSConfig` → `RLS Config`),
 * normalizes each segment, and reports `true` when any segment matches a protected
 * security, approval, auth, credential, secret, token/tokens, cookie/cookies,
 * key/keys, policy, tenant, RLS (including `rowlevelsecurity`), `tenantid`,
 * trust, or seam name (including compound names such as `config_security`,
 * `app_security_mode`, `tenant_id`, and `workspace-tenant.x`). All-caps
 * concatenated segments are matched when they contain a protected token, so
 * `AUTHSECRET`, `RLSCONFIG`, `TENANTIDVALUE`, and `ROWLEVELSECURITYENABLED`
 * are protected. Non-all-caps compact concatenations are matched when they
 * contain a protected token of length >= 5 or start with the `rls` prefix, so
 * `authsecret`, `rlsconfig`, `tenantidvalue`, `rowlevelsecurityenabled`,
 * `Authsecret`, and `Rlsconfig` are protected, while benign names such as
 * `monkey` and `keyboard` stay unprotected.
 *
 * @param {string} key Setting key to test.
 * @returns {boolean} `true` when any segment is a protected setting segment.
 * @function isProtectedSettingKey
 * @memberOf module:integrations.control
 */
function rawSettingTokens(value: string): string[] {
  return value
    .split(/[\s./_-]+/)
    .map((token) => token.trim().toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter(Boolean);
}

function isProtectedCompactSettingName(value: string): boolean {
  const compact = splitSettingSegments(value).join("").toLowerCase();
  if (!compact) return false;
  return (
    PROTECTED_SETTING_KEY_NAMES.has(compact) ||
    PROTECTED_SETTING_SEGMENTS.has(compact)
  );
}

export function isProtectedSettingKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const rawTokens = rawSettingTokens(key);
  if (rawTokens.some((token) => PROTECTED_SETTING_KEY_NAMES.has(token))) {
    return true;
  }
  if (isProtectedCompactSettingName(key)) return true;
  const segments = splitSettingSegments(key);
  return segments.some((segment) => isProtectedSegment(segment));
}

/**
 * @description Reports whether an operation targets a protected setting.
 * @summary Splits the operation name on `.`, `/`, `-`, `_`, whitespace,
 * camelCase, and acronym-to-word camelCase boundaries (for example `RLSConfig` →
 * `RLS Config`), normalizes each segment, and reports `true` when any segment
 * matches a protected setting segment, including `token`/`tokens`,
 * `cookie`/`cookies`, `key`/`keys`, `rowlevelsecurity`, and `tenantid`. All-caps
 * concatenated segments are matched when they contain a protected token, so
 * names such as `AUTHSECRET`, `RLSCONFIG`, `TENANTIDVALUE`, and
 * `ROWLEVELSECURITYENABLED` are protected. Non-all-caps compact concatenations
 * are matched when they contain a protected token of length >= 5 or start with
 * the `rls` prefix, so names such as `authsecret`, `rlsconfig`,
 * `tenantidvalue`, `rowlevelsecurityenabled`, `Authsecret`, and `Rlsconfig`
 * are protected, while benign names such as `monkey` and `keyboard` stay
 * unprotected.
 *
 * @param {string} opName Operation or full operation name to test.
 * @returns {boolean} `true` when the operation targets a protected setting.
 * @function isProtectedSettingOp
 * @memberOf module:integrations.control
 */
export function isProtectedSettingOp(opName: string): boolean {
  if (typeof opName !== "string") return false;
  const rawTokens = rawSettingTokens(opName);
  if (rawTokens.some((token) => PROTECTED_SETTING_KEY_NAMES.has(token))) {
    return true;
  }
  if (isProtectedCompactSettingName(opName)) return true;
  const segments = splitSettingSegments(opName);
  return segments.some((segment) => isProtectedSegment(segment));
}

function isUiFormOrActionTarget(target: NormalizedTarget): boolean {
  for (const value of [target.name, target.fullName]) {
    const segments = value.split(".");
    if (segments.length < 2) continue;
    const tail = segments.slice(-2).join(".");
    if (
      tail === "form.fill" ||
      tail === "form.submit" ||
      tail === "action.trigger"
    ) {
      return true;
    }
  }
  return false;
}

function findProtectedSettingKeyInValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findProtectedSettingKeyInValue(entry, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isProtectedSettingKey(key)) return key;
    if (
      (key === "form" || key === "action" || key === "target") &&
      typeof entry === "string" &&
      isProtectedSettingKey(entry)
    ) {
      return entry;
    }
    const found = findProtectedSettingKeyInValue(entry, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function protectedUiSettingKey(
  request: ControlPolicyRequest,
  target: NormalizedTarget
): string | undefined {
  if (!isUiFormOrActionTarget(target)) return undefined;
  if (
    typeof request.target === "string" &&
    isProtectedSettingKey(request.target)
  ) {
    return request.target;
  }
  if (request.args && typeof request.args === "object") {
    const args = request.args as Record<string, unknown>;
    for (const key of [
      "values",
      "args",
      "data",
      "queryParams",
      "targets",
      "target",
    ]) {
      const found = findProtectedSettingKeyInValue(args[key]);
      if (found !== undefined) return found;
    }
    for (const key of ["form", "action", "target"]) {
      const value = args[key];
      if (typeof value === "string" && isProtectedSettingKey(value)) {
        return value;
      }
    }
  }
  return undefined;
}

/**
 * @description Creates a normalized setting descriptor.
 * @summary Forces protected settings to be non-writable with a reason, and otherwise preserves caller metadata while defaulting `controlWritable` to false unless explicitly true.
 *
 * @param {ControlSettingDescriptor} input Descriptor to normalize.
 * @throws {ControlError} With code `VALIDATION` when the key is missing.
 * @returns {ControlSettingDescriptor} Normalized descriptor with protection and writability resolved.
 * @function createSettingDescriptor
 * @memberOf module:integrations.control
 */
export function createSettingDescriptor(
  input: ControlSettingDescriptor
): ControlSettingDescriptor {
  if (!input || typeof input.key !== "string" || input.key.trim().length === 0) {
    throw controlError("VALIDATION", "setting descriptor requires a non-empty key");
  }
  const protectedSetting =
    input.protected === true || isProtectedSettingKey(input.key);
  const descriptor: ControlSettingDescriptor = { ...input };
  if (protectedSetting) {
    descriptor.protected = true;
    descriptor.controlWritable = false;
    if (descriptor.reason === undefined) {
      descriptor.reason = "protected setting is never control-writable";
    }
    return descriptor;
  }
  descriptor.protected = false;
  descriptor.controlWritable = input.controlWritable === true;
  return descriptor;
}

/**
 * @description Reports whether a setting is control-writable.
 * @summary Rejects protected keys, protected descriptors, and descriptors without `controlWritable: true`; strings are writable when non-empty and not protected.
 *
 * @param {string | ControlSettingDescriptor} value Setting key or descriptor to test.
 * @returns {boolean} `true` when the setting may be written through control.
 * @function isControlWritableSetting
 * @memberOf module:integrations.control
 */
export function isControlWritableSetting(
  value: string | ControlSettingDescriptor
): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0 && !isProtectedSettingKey(value);
  }
  if (!value || typeof value.key !== "string") return false;
  if (value.protected === true || isProtectedSettingKey(value.key)) return false;
  return value.controlWritable === true;
}

/**
 * @description Filters and normalizes control-writable settings.
 * @summary Normalizes each descriptor through {@link createSettingDescriptor} and keeps only those allowed by {@link isControlWritableSetting}.
 *
 * @param {readonly ControlSettingDescriptor[]} descriptors Descriptors to normalize and filter.
 * @returns {ControlSettingDescriptor[]} Normalized control-writable descriptors.
 * @function filterControlWritableSettings
 * @memberOf module:integrations.control
 */
export function filterControlWritableSettings(
  descriptors: readonly ControlSettingDescriptor[]
): ControlSettingDescriptor[] {
  return descriptors
    .map((descriptor) => createSettingDescriptor(descriptor))
    .filter((descriptor) => isControlWritableSetting(descriptor));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const expression = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${expression}$`);
}

/**
 * @description Matches a value against a policy glob pattern.
 * @summary Supports exact matches and `*`/`?` wildcards; non-string inputs return false.
 *
 * @param {string} pattern Policy rule pattern, optionally with `*` or `?` wildcards.
 * @param {string} value Candidate value to test.
 * @returns {boolean} `true` when the value matches the pattern.
 * @function matchPolicyGlob
 * @memberOf module:integrations.control
 */
export function matchPolicyGlob(pattern: string, value: string): boolean {
  if (typeof pattern !== "string" || typeof value !== "string") return false;
  if (!/[*?]/.test(pattern)) return pattern === value;
  return globToRegExp(pattern).test(value);
}

type ParsedEntry =
  | { type: "tag" | "risk" | "tier" | "surface" | "op"; value: string; raw: string };

function parseEntry(entry: string): ParsedEntry | undefined {
  if (typeof entry !== "string") return undefined;
  const raw = entry.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.startsWith("tag:")) {
    return { type: "tag", value: raw.slice(4).trim(), raw };
  }
  if (lower.startsWith("risk:")) {
    return { type: "risk", value: raw.slice(5).trim(), raw };
  }
  if (lower.startsWith("tier:")) {
    return { type: "tier", value: raw.slice(5).trim(), raw };
  }
  if (lower.startsWith("surface:")) {
    return { type: "surface", value: raw.slice(8).trim(), raw };
  }
  if (/[.*?]/.test(raw)) {
    return { type: "op", value: raw, raw };
  }
  return { type: "surface", value: raw, raw };
}

interface NormalizedTarget {
  surface: string;
  name: string;
  fullName: string;
  risk?: string;
  tier?: string;
  tags: string[];
  kind: "op" | "query" | "event";
}

function normalizeTarget(target: ControlPolicyOpTarget): NormalizedTarget {
  if (!target || typeof target !== "object") {
    throw controlError("VALIDATION", "policy op target is required");
  }
  const surface = target.surface;
  const name = target.name ?? target.op;
  if (typeof surface !== "string" || surface.trim().length === 0) {
    throw controlError("VALIDATION", "policy op target requires a surface");
  }
  if (typeof name !== "string" || name.trim().length === 0) {
    throw controlError("VALIDATION", "policy op target requires an op name");
  }
  const derivedFullName = name.includes(".") ? name : `${surface}.${name}`;
  if (
    target.fullName !== undefined &&
    target.fullName !== derivedFullName
  ) {
    throw controlError(
      "VALIDATION",
      "policy op target fullName must match surface and name"
    );
  }
  const fullName = derivedFullName;
  const tags = Array.isArray(target.tags)
    ? target.tags.filter((tag): tag is string => typeof tag === "string")
    : [];
  return {
    surface,
    name,
    fullName,
    risk: target.risk,
    tier: target.tier,
    tags,
    kind: target.kind ?? "op",
  };
}

function entryMatches(entry: string, target: NormalizedTarget): boolean {
  const parsed = parseEntry(entry);
  if (!parsed) return false;
  switch (parsed.type) {
    case "tag":
      return target.tags.some(
        (tag) => tag === parsed.value || matchPolicyGlob(parsed.value, tag)
      );
    case "risk":
      return target.risk !== undefined && matchPolicyGlob(parsed.value, target.risk);
    case "tier":
      return target.tier !== undefined && matchPolicyGlob(parsed.value, target.tier);
    case "surface":
      return matchPolicyGlob(parsed.value, target.surface);
    case "op":
      return (
        matchPolicyGlob(parsed.value, target.fullName) ||
        (target.name !== target.fullName &&
          matchPolicyGlob(parsed.value, target.name))
      );
    default:
      return false;
  }
}

function firstMatch(
  entries: string[] | undefined,
  target: NormalizedTarget
): string | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (entryMatches(entry, target)) return entry;
  }
  return undefined;
}

function scopeMatches(
  expected: string | string[] | undefined,
  actual: string | undefined
): boolean {
  if (expected === undefined) return true;
  const values = Array.isArray(expected) ? expected : [expected];
  if (values.length === 0) return false;
  if (actual === undefined) return false;
  return values.includes(actual);
}

function profileApplies(
  profile: ControlPolicyProfile,
  request: ControlPolicyRequest
): boolean {
  const scopes = profile.scopes;
  if (!scopes) return true;
  if (!scopeMatches(scopes.user, request.principal)) return false;
  if (!scopeMatches(scopes.tenant, request.tenant)) return false;
  if (!scopeMatches(scopes.workspace, request.workspace)) return false;
  if (!scopeMatches(scopes.session, request.session)) return false;
  return true;
}

function resolveSettingKey(
  request: ControlPolicyRequest,
  target: NormalizedTarget,
  protectedSafe = false
): string | undefined {
  if (typeof request.settingKey === "string") return request.settingKey;
  if (protectedSafe) return undefined;
  if (
    target.kind === "op" &&
    request.args &&
    typeof request.args === "object" &&
    typeof (request.args as Record<string, unknown>).key === "string"
  ) {
    return (request.args as Record<string, unknown>).key as string;
  }
  return undefined;
}

function denyDecision(
  policy: ControlPolicy,
  request: ControlPolicyRequest,
  target: NormalizedTarget,
  channel: ControlChannel,
  reasonCode: ControlPolicyDecision["reasonCode"],
  reason: string,
  matchedProfiles: string[],
  extra: { profileId?: string; entry?: string } = {}
): ControlPolicyDecision {
  const decision: ControlPolicyDecision = {
    allow: false,
    decision: "deny",
    reasonCode,
    reason,
    policyRev: policy.policyRev,
    channel,
    op: target.fullName,
    surface: target.surface,
    matchedProfiles,
  };
  if (extra.profileId !== undefined) decision.profileId = extra.profileId;
  if (extra.entry !== undefined) decision.entry = extra.entry;
  return decision;
}

function evaluateValidatedPolicy(
  policy: ControlPolicy,
  request: ControlPolicyRequest
): ControlPolicyDecision {
  if (!request || typeof request !== "object") {
    throw controlError("VALIDATION", "policy request is required");
  }
  if (typeof request.principal !== "string") {
    throw controlError("VALIDATION", "policy request requires a principal");
  }
  const channel = request.channel ?? "tool";
  if (!(CONTROL_CHANNELS as readonly string[]).includes(channel)) {
    throw controlError("VALIDATION", "unknown control channel", { channel });
  }
  const target = normalizeTarget(request.op);
  const protectedSafe = target.tags.includes(PROTECTED_SAFE_TAG);
  const settingKey = resolveSettingKey(request, target, protectedSafe);
  if (
    (settingKey !== undefined && isProtectedSettingKey(settingKey)) ||
    (!protectedSafe &&
      (isProtectedSettingOp(target.surface) ||
        isProtectedSettingOp(target.fullName) ||
        isProtectedSettingOp(target.name)))
  ) {
    return denyDecision(
      policy,
      request,
      target,
      channel,
      "PROTECTED_SETTING",
      "protected settings are never control-writable",
      [],
      settingKey !== undefined ? { entry: settingKey } : {}
    );
  }
  const protectedUiKey = protectedUiSettingKey(request, target);
  if (protectedUiKey !== undefined) {
    return denyDecision(
      policy,
      request,
      target,
      channel,
      "PROTECTED_SETTING",
      "protected settings are never control-writable",
      [],
      { entry: protectedUiKey }
    );
  }

  const applicable = policy.profiles.filter((profile) =>
    profileApplies(profile, request)
  );
  if (applicable.length === 0) {
    return denyDecision(
      policy,
      request,
      target,
      channel,
      "NO_APPLICABLE_PROFILE",
      `no applicable policy profile allows ${target.fullName}`,
      []
    );
  }

  let denyHit:
    | { profileId: string; entry: string; channelDeny: boolean }
    | undefined;
  let allowMiss:
    | { profileId: string; channelMiss: boolean }
    | undefined;
  const matchedProfiles: string[] = [];

  for (const profile of applicable) {
    matchedProfiles.push(profile.id);
    const override: ControlPolicyRuleSet | undefined =
      profile.channels?.[channel];
    const baseDeny = firstMatch(profile.deny, target);
    if (baseDeny !== undefined) {
      denyHit ??= { profileId: profile.id, entry: baseDeny, channelDeny: false };
      continue;
    }
    const channelDeny = firstMatch(override?.deny, target);
    if (channelDeny !== undefined) {
      denyHit ??= { profileId: profile.id, entry: channelDeny, channelDeny: true };
      continue;
    }
    const baseAllow = firstMatch(profile.allow, target);
    if (baseAllow === undefined) {
      allowMiss ??= { profileId: profile.id, channelMiss: false };
      continue;
    }
    if (override?.allow !== undefined) {
      const channelAllow = firstMatch(override.allow, target);
      if (channelAllow === undefined) {
        allowMiss ??= { profileId: profile.id, channelMiss: true };
      }
    }
  }

  if (denyHit) {
    return denyDecision(
      policy,
      request,
      target,
      channel,
      denyHit.channelDeny ? "CHANNEL_DENY" : "EXPLICIT_DENY",
      `${denyHit.channelDeny ? "channel" : "profile"} "${denyHit.profileId}" denies ${target.fullName} via "${denyHit.entry}"`,
      matchedProfiles,
      { profileId: denyHit.profileId, entry: denyHit.entry }
    );
  }

  if (allowMiss) {
    return denyDecision(
      policy,
      request,
      target,
      channel,
      allowMiss.channelMiss ? "CHANNEL_NOT_ALLOWED" : "NOT_ALLOWED",
      allowMiss.channelMiss
        ? `profile "${allowMiss.profileId}" does not allow ${target.fullName} on channel ${channel}`
        : `profile "${allowMiss.profileId}" does not explicitly allow ${target.fullName}`,
      matchedProfiles,
      { profileId: allowMiss.profileId }
    );
  }

  return {
    allow: true,
    decision: "allow",
    reasonCode: "ALLOWED",
    reason: `allowed by ${applicable.length} applicable profile(s)`,
    policyRev: policy.policyRev,
    channel,
    op: target.fullName,
    surface: target.surface,
    matchedProfiles,
  };
}

function validateRuleSet(
  ruleSet: ControlPolicyRuleSet | undefined,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  if (ruleSet === undefined) return;
  if (!ruleSet || typeof ruleSet !== "object" || Array.isArray(ruleSet)) {
    issues.push({ path, message: "rule set must be an object" });
    return;
  }
  for (const key of ["allow", "deny"] as const) {
    const entries = ruleSet[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      issues.push({ path: `${path}.${key}`, message: `${key} must be an array of strings` });
      continue;
    }
    entries.forEach((entry, index) => {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        issues.push({
          path: `${path}.${key}[${index}]`,
          message: "policy rule must be a non-empty string",
        });
      }
    });
  }
}

function validateScope(
  scopes: ControlPolicyScope | undefined,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  if (scopes === undefined) return;
  if (!scopes || typeof scopes !== "object" || Array.isArray(scopes)) {
    issues.push({ path, message: "scopes must be an object" });
    return;
  }
  for (const key of ["user", "tenant", "workspace", "session"] as const) {
    const value = scopes[key];
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    if (
      values.length === 0 ||
      values.some(
        (entry) => typeof entry !== "string" || entry.trim().length === 0
      )
    ) {
      issues.push({
        path: `${path}.${key}`,
        message: "scope values must be non-empty strings or arrays of strings",
      });
    }
  }
}

function validateChannels(
  channels: ControlPolicyChannelOverrides | undefined,
  path: string,
  issues: SchemaValidationIssue[]
): void {
  if (channels === undefined) return;
  if (!channels || typeof channels !== "object" || Array.isArray(channels)) {
    issues.push({ path, message: "channels must be an object" });
    return;
  }
  for (const [key, value] of Object.entries(channels)) {
    if (!(CONTROL_CHANNELS as readonly string[]).includes(key)) {
      issues.push({
        path: `${path}.${key}`,
        message: `unknown channel ${key}`,
      });
      continue;
    }
    validateRuleSet(value, `${path}.${key}`, issues);
  }
}

/**
 * @description Validates a policy document.
 * @summary Checks policy revision, optional default profile, profile list and unique ids, allow/deny rule arrays, scopes, and channel overrides.
 *
 * @param {ControlPolicy} policy Policy document to validate.
 * @returns {SchemaValidationResult} Validation outcome with collected issues.
 * @function validatePolicy
 * @memberOf module:integrations.control
 */
export function validatePolicy(policy: ControlPolicy): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    issues.push({ path: "$", message: "policy must be an object" });
    return { valid: false, ok: false, errors: issues };
  }
  if (typeof policy.policyRev !== "string" || policy.policyRev.trim().length === 0) {
    issues.push({
      path: "$.policyRev",
      message: "policyRev must be a non-empty string",
    });
  }
  if (policy.defaultProfile !== undefined && typeof policy.defaultProfile !== "string") {
    issues.push({
      path: "$.defaultProfile",
      message: "defaultProfile must be a string",
    });
  }
  if (!Array.isArray(policy.profiles)) {
    issues.push({ path: "$.profiles", message: "profiles must be an array" });
    return { valid: false, ok: false, errors: issues };
  }
  const ids = new Set<string>();
  policy.profiles.forEach((profile, index) => {
    const path = `$.profiles[${index}]`;
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      issues.push({ path, message: "profile must be an object" });
      return;
    }
    if (typeof profile.id !== "string" || profile.id.trim().length === 0) {
      issues.push({ path: `${path}.id`, message: "profile id must be a non-empty string" });
    } else if (ids.has(profile.id)) {
      issues.push({ path: `${path}.id`, message: `duplicate profile id ${profile.id}` });
    } else {
      ids.add(profile.id);
    }
    if (profile.mode !== undefined && typeof profile.mode !== "string") {
      issues.push({ path: `${path}.mode`, message: "mode must be a string" });
    }
    validateRuleSet(profile, path, issues);
    validateScope(profile.scopes, `${path}.scopes`, issues);
    validateChannels(profile.channels, `${path}.channels`, issues);
  });
  return { valid: issues.length === 0, ok: issues.length === 0, errors: issues };
}

/**
 * @description Asserts that a policy document is valid.
 * @summary Throws a `VALIDATION` {@link ControlError} with the validation issues when invalid.
 *
 * @param {ControlPolicy} policy Policy document to validate.
 * @throws {ControlError} With code `VALIDATION` and the issues when invalid.
 * @returns {void}
 * @function assertValidPolicy
 * @memberOf module:integrations.control
 */
export function assertValidPolicy(policy: ControlPolicy): void {
  const result = validatePolicy(policy);
  if (!result.valid) {
    throw controlError("VALIDATION", "policy validation failed", {
      issues: result.errors.map((issue) => ({
        path: issue.path,
        message: issue.message,
      })),
    });
  }
}

/**
 * @description Evaluates a request against a policy.
 * @summary Validates the policy, rejects a caller-supplied target `fullName`
 * that is inconsistent with `surface`/`name` with `VALIDATION`, and returns the
 * allow/deny decision with reason code, profile, and rule entry. Protected
 * setting keys and protected `surface`, `name`, or derived `fullName` segments
 * are denied with `PROTECTED_SETTING`.
 *
 * @param {ControlPolicy} policy Policy document to evaluate against.
 * @param {ControlPolicyRequest} request Request to authorize.
 * @throws {ControlError} When the policy is invalid, the request or target is
 * malformed, or a supplied `fullName` does not match `surface` and `name`.
 * @returns {ControlPolicyDecision} Allow or deny decision with reason details.
 * @function evaluatePolicy
 * @memberOf module:integrations.control
 */
export function evaluatePolicy(
  policy: ControlPolicy,
  request: ControlPolicyRequest
): ControlPolicyDecision {
  assertValidPolicy(policy);
  return evaluateValidatedPolicy(policy, request);
}

/**
 * @description Creates an audit record for a policy decision.
 * @summary Combines request scope, decision fields, and an ISO timestamp from the provided date or number.
 *
 * @param {ControlPolicyRequest} request Request that was evaluated.
 * @param {ControlPolicyDecision} decision Decision produced for the request.
 * @param {Date | number} [now] Timestamp source, defaulting to the current time.
 * @returns {ControlAuditRecord} Serializable audit record.
 * @function createPolicyAuditRecord
 * @memberOf module:integrations.control
 */
export function createPolicyAuditRecord(
  request: ControlPolicyRequest,
  decision: ControlPolicyDecision,
  now: Date | number = new Date()
): ControlAuditRecord {
  const record: ControlAuditRecord = {
    timestamp:
      now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    principal: request.principal,
    channel: decision.channel,
    policyRev: decision.policyRev,
    op: decision.op,
    surface: decision.surface,
    decision: decision.decision,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
  };
  if (request.tenant !== undefined) record.tenant = request.tenant;
  if (request.workspace !== undefined) record.workspace = request.workspace;
  if (request.session !== undefined) record.session = request.session;
  if (request.target !== undefined) record.target = request.target;
  if (decision.profileId !== undefined) record.profileId = decision.profileId;
  return record;
}

/**
 * @description Stateful wrapper around a validated control policy.
 * @summary Clones and validates the policy on construction, exposes its
 * revision, evaluates requests (rejecting caller-supplied target `fullName`
 * values inconsistent with `surface`/`name` and denying protected setting keys
 * or protected operation/surface segments), reports allow decisions, builds
 * audit records, and derives evaluators for replacement policies.
 *
 * @class ControlPolicyEvaluator
 * @memberOf module:integrations.control
 */
export class ControlPolicyEvaluator {
  readonly policy: ControlPolicy;
  readonly policyRev: string;

  /**
   * @description Validates and clones a policy for evaluation.
   * @param {ControlPolicy} policy Policy document to wrap.
   * @throws {ControlError} With code `VALIDATION` when the policy is invalid.
   */
  constructor(policy: ControlPolicy) {
    assertValidPolicy(policy);
    try {
      this.policy = JSON.parse(JSON.stringify(policy)) as ControlPolicy;
    } catch (error) {
      throw controlError("VALIDATION", "policy is not JSON-serializable", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    this.policyRev = this.policy.policyRev;
  }

  /**
   * @description Evaluates a request against the wrapped policy, rejecting a
   * caller-supplied target `fullName` inconsistent with `surface`/`name` and
   * denying protected setting keys or protected operation/surface segments.
   * @param {ControlPolicyRequest} request Request to authorize.
   * @throws {ControlError} With code `VALIDATION` when the request or target is
   * malformed or a supplied `fullName` does not match `surface` and `name`.
   * @returns {ControlPolicyDecision} Allow or deny decision.
   */
  decide(request: ControlPolicyRequest): ControlPolicyDecision {
    return evaluateValidatedPolicy(this.policy, request);
  }

  /**
   * @description Reports whether a request is allowed by the wrapped policy.
   * @param {ControlPolicyRequest} request Request to authorize.
   * @returns {boolean} `true` when the request is allowed.
   */
  allows(request: ControlPolicyRequest): boolean {
    return this.decide(request).allow;
  }

  /**
   * @description Builds an audit record for a request and decision.
   * @param {ControlPolicyRequest} request Request that was evaluated.
   * @param {ControlPolicyDecision} [decision] Decision to record; evaluated
   * when omitted.
   * @param {Date | number} [now] Timestamp source.
   * @returns {ControlAuditRecord} Audit record for the decision.
   */
  audit(
    request: ControlPolicyRequest,
    decision: ControlPolicyDecision = this.decide(request),
    now: Date | number = new Date()
  ): ControlAuditRecord {
    return createPolicyAuditRecord(request, decision, now);
  }

  /**
   * @description Creates an evaluator for a new policy document.
   * @param {ControlPolicy} next Policy document to wrap.
   * @returns {ControlPolicyEvaluator} Evaluator for the new policy.
   */
  withPolicy(next: ControlPolicy): ControlPolicyEvaluator {
    return new ControlPolicyEvaluator(next);
  }
}

/**
 * @description Creates a {@link ControlPolicyEvaluator}.
 * @summary Validates and clones the policy before returning the evaluator.
 *
 * @param {ControlPolicy} policy Policy document to validate and wrap.
 * @throws {ControlError} With code `VALIDATION` when the policy is invalid.
 * @returns {ControlPolicyEvaluator} New policy evaluator.
 * @function createPolicyEvaluator
 * @memberOf module:integrations.control
 */
export function createPolicyEvaluator(
  policy: ControlPolicy
): ControlPolicyEvaluator {
  return new ControlPolicyEvaluator(policy);
}

/**
 * @description Type guard for a policy evaluator.
 * @summary Checks for a `decide` function and string `policyRev` property.
 *
 * @param {unknown} value Value to test.
 * @returns {boolean} `true` when the value looks like a policy evaluator.
 * @function isPolicyEvaluator
 * @memberOf module:integrations.control
 */
export function isPolicyEvaluator(
  value: unknown
): value is ControlPolicyEvaluator {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as ControlPolicyEvaluator).decide === "function" &&
    typeof (value as ControlPolicyEvaluator).policyRev === "string"
  );
}

/**
 * @description Options for {@link createDefaultPolicy}.
 * @summary Overrides revisions, allow/deny lists, channel rules, and extra profiles.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface CreateDefaultPolicyOptions {
  policyRev?: string;
  defaultProfile?: string;
  allow?: string[];
  deny?: string[];
  voiceAllow?: string[];
  voiceDeny?: string[];
  commandAllow?: string[];
  commandDeny?: string[];
  extraProfiles?: ControlPolicyProfile[];
}

/**
 * @description Creates a default control policy.
 * @summary Builds the `local-user` allowlist profile with default tool, command, and voice rules, optionally extended by caller options and extra profiles.
 *
 * @param {CreateDefaultPolicyOptions} [options] Optional overrides and extra profiles.
 * @returns {ControlPolicy} Default policy document.
 * @function createDefaultPolicy
 * @memberOf module:integrations.control
 */
export function createDefaultPolicy(
  options: CreateDefaultPolicyOptions = {}
): ControlPolicy {
  const voice: ControlPolicyRuleSet = {
    allow: [...(options.voiceAllow ?? DEFAULT_VOICE_ALLOW)],
    deny: [...(options.voiceDeny ?? DEFAULT_VOICE_DENY)],
  };
  const command: ControlPolicyRuleSet = {
    allow: [...(options.commandAllow ?? DEFAULT_POLICY_ALLOW)],
  };
  if (options.commandDeny !== undefined) {
    command.deny = [...options.commandDeny];
  }
  return {
    policyRev: options.policyRev ?? "pv_1",
    defaultProfile: options.defaultProfile ?? "local-user",
    profiles: [
      {
        id: "local-user",
        mode: "allowlist",
        allow: [...(options.allow ?? DEFAULT_POLICY_ALLOW)],
        deny: [...(options.deny ?? DEFAULT_POLICY_DENY)],
        channels: {
          voice,
          command,
        },
      },
      ...(options.extraProfiles ? [...options.extraProfiles] : []),
    ],
  };
}

/**
 * @description Builds a policy cache key.
 * @summary Concatenates manifest and policy revisions with a pipe separator.
 *
 * @param {string} manifestRev Manifest revision.
 * @param {string} policyRev Policy revision.
 * @returns {string} Composite cache key.
 * @function policyCacheKey
 * @memberOf module:integrations.control
 */
export function policyCacheKey(manifestRev: string, policyRev: string): string {
  return `${manifestRev}|${policyRev}`;
}

/**
 * @description Reports whether cached manifest revisions are current.
 * @summary Compares both manifest and policy revisions for equality.
 *
 * @param {Object} known Known revision pair (`manifestRev`, `policyRev`).
 * @param {Object} current Current revision pair (`manifestRev`, `policyRev`).
 * @returns {boolean} `true` when both revisions match.
 * @function isManifestCacheValid
 * @memberOf module:integrations.control
 */
export function isManifestCacheValid(
  known: { manifestRev?: string; policyRev?: string },
  current: { manifestRev: string; policyRev: string }
): boolean {
  return (
    known.manifestRev === current.manifestRev &&
    known.policyRev === current.policyRev
  );
}

/**
 * @description Reports whether a policy changed.
 * @summary Returns true when no previous policy exists, the policy revision changed, or the serialized policy differs.
 *
 * @param {ControlPolicy | undefined} previous Previously known policy.
 * @param {ControlPolicy} next Candidate next policy.
 * @returns {boolean} `true` when the policy changed.
 * @function policyChanged
 * @memberOf module:integrations.control
 */
export function policyChanged(
  previous: ControlPolicy | undefined,
  next: ControlPolicy
): boolean {
  if (!previous) return true;
  if (previous.policyRev !== next.policyRev) return true;
  return JSON.stringify(previous) !== JSON.stringify(next);
}

/**
 * @description Result of updating a tracked policy revision.
 * @summary Reports changed/invalidated flags, previous revision, and current revision.
 *
 * @interface
 * @memberOf module:integrations.control
 */
export interface PolicyVersionChange {
  changed: boolean;
  invalidated: boolean;
  previous?: string;
  current: string;
}

/**
 * @description Tracks a policy revision and derives cache keys.
 * @summary Records the active policy revision, reports changes on update, checks
 * whether a revision is unchanged, and builds manifest/policy cache keys.
 *
 * @class PolicyVersionTracker
 * @memberOf module:integrations.control
 */
export class PolicyVersionTracker {
  private currentRev: string | undefined;

  /**
   * @description Creates a tracker with an optional initial policy revision.
   * @param {string} [policyRev] Initial non-empty policy revision.
   * @throws {ControlError} With code `VALIDATION` when the provided revision is
   * invalid.
   */
  constructor(policyRev?: string) {
    if (policyRev !== undefined) {
      if (typeof policyRev !== "string" || policyRev.trim().length === 0) {
        throw controlError("VALIDATION", "policyRev must be a non-empty string");
      }
      this.currentRev = policyRev;
    }
  }

  /**
   * @description Returns the currently tracked policy revision.
   * @returns {string | undefined} Tracked revision, or undefined when unset.
   */
  get policyRev(): string | undefined {
    return this.currentRev;
  }

  /**
   * @description Updates the tracked policy revision.
   * @param {string} policyRev New non-empty policy revision.
   * @returns {PolicyVersionChange} Change details including invalidation state.
   * @throws {ControlError} With code `VALIDATION` when policyRev is invalid.
   */
  update(policyRev: string): PolicyVersionChange {
    if (typeof policyRev !== "string" || policyRev.trim().length === 0) {
      throw controlError("VALIDATION", "policyRev must be a non-empty string");
    }
    const previous = this.currentRev;
    const changed = previous !== policyRev;
    this.currentRev = policyRev;
    const change: PolicyVersionChange = {
      changed,
      invalidated: changed,
      current: policyRev,
    };
    if (previous !== undefined) change.previous = previous;
    return change;
  }

  /**
   * @description Reports whether a revision matches the tracked revision.
   * @param {string} policyRev Candidate policy revision.
   * @returns {boolean} `true` when initialized with the same revision.
   */
  isUnchanged(policyRev: string): boolean {
    return this.currentRev !== undefined && this.currentRev === policyRev;
  }

  /**
   * @description Builds a cache key for a manifest revision and tracked policy
   * revision.
   * @param {string} manifestRev Manifest revision.
   * @returns {string} Composite cache key.
   * @throws {ControlError} With code `VALIDATION` when no revision is tracked.
   */
  cacheKey(manifestRev: string): string {
    if (this.currentRev === undefined) {
      throw controlError("VALIDATION", "policy revision has not been initialized");
    }
    return policyCacheKey(manifestRev, this.currentRev);
  }
}
