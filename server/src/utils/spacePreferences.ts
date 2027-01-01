import { highestPermission, Permission } from "#acl/permissions.ts";
import { isHexColor } from "#utils/color.ts";
import { isSafeUploadedImageUrl } from "#utils/html.ts";
import { quotaDefinition } from "#quota/registry.ts";
import { parseAppRouteId, parseSidebarLayout } from "#utils/spaceLayout.ts";

export const spacePreferenceKeys = {
  aiSystemPrompt: "aiSystemPrompt",
  brandColor: "brandColor",
  description: "description",
  homeApp: "homeApp",
  localAgent: "localAgent",
  logoSvg: "logoSvg",
  repositoryCreationEnabled: "repositoryCreationEnabled",
  sidebar: "sidebar",
  workflowCreationEnabled: "workflowCreationEnabled",
} as const;

export function isWorkflowCreationEnabled(
  preferences: Record<string, string> | null | undefined,
): boolean {
  return preferences?.[spacePreferenceKeys.workflowCreationEnabled] === "true";
}

/** What a refused workflow action says, so the caller knows the way out. */
export const WORKFLOWS_DISABLED_MESSAGE =
  "Workflows are disabled in this space. A manager can enable them under General in the space settings";

export function isRepositoryCreationEnabled(
  preferences: Record<string, string> | null | undefined,
): boolean {
  return preferences?.[spacePreferenceKeys.repositoryCreationEnabled] === "true";
}

const MAX_DESCRIPTION_LENGTH = 2000;

export const MAX_AI_SYSTEM_PROMPT_LENGTH = 20000;

type PreferenceRule = (value: string) => { value: string } | { error: string };

/** Accepts whatever `parse` reads without throwing. */
function parsedBy(key: string, parse: (value: string) => unknown): PreferenceRule {
  return (value) => {
    try {
      parse(value);
      return { value };
    } catch (error) {
      return {
        error: `${key}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

const PREFERENCE_RULES = new Map<string, PreferenceRule>([
  [
    spacePreferenceKeys.aiSystemPrompt,
    (value) =>
      value.length <= MAX_AI_SYSTEM_PROMPT_LENGTH
        ? { value }
        : {
            error: `aiSystemPrompt must be at most ${MAX_AI_SYSTEM_PROMPT_LENGTH} characters`,
          },
  ],
  [
    spacePreferenceKeys.brandColor,
    (value) =>
      isHexColor(value)
        ? { value }
        : { error: "brandColor must be a hex color, e.g. #1e293b" },
  ],
  [
    spacePreferenceKeys.description,
    (value) =>
      value.length <= MAX_DESCRIPTION_LENGTH
        ? { value }
        : { error: `description must be at most ${MAX_DESCRIPTION_LENGTH} characters` },
  ],
  [spacePreferenceKeys.homeApp, parsedBy(spacePreferenceKeys.homeApp, parseAppRouteId)],
  [
    spacePreferenceKeys.localAgent,
    (value) =>
      value === "none" ||
      value === "antigravity" ||
      value === "claude" ||
      value === "codex" ||
      value === "opencode"
        ? { value }
        : {
            error:
              "localAgent must be 'antigravity', 'claude', 'codex', 'opencode', or 'none'",
          },
  ],
  [
    spacePreferenceKeys.sidebar,
    parsedBy(spacePreferenceKeys.sidebar, parseSidebarLayout),
  ],
  [
    spacePreferenceKeys.logoSvg,
    (value) =>
      isSafeUploadedImageUrl(value)
        ? { value }
        : { error: "logoSvg must be an image URL or data URI" },
  ],
  [
    spacePreferenceKeys.repositoryCreationEnabled,
    (value) =>
      value === "true" || value === "false"
        ? { value }
        : { error: "repositoryCreationEnabled must be 'true' or 'false'" },
  ],
  [
    spacePreferenceKeys.workflowCreationEnabled,
    (value) =>
      value === "true" || value === "false"
        ? { value }
        : { error: "workflowCreationEnabled must be 'true' or 'false'" },
  ],
]);

const MAX_PREFERENCES_BYTES = 512 * 1024;

const PREFERENCE_NAMESPACE_SEPARATOR = ":";

export const spacePreferenceNamespaces = {
  ai: "ai",
  quota: "quota",
  user: "user",
} as const;

const PREFERENCE_NAMESPACE_PATTERN = /^[a-z\d_-]{1,32}$/i;

const PREFERENCE_NAME_PATTERN = /^[a-z\d_.:-]{1,96}$/i;

interface PreferenceKey {
  readonly namespace: string | null;
  readonly name: string;
}

export function parsePreferenceKey(key: string): PreferenceKey | null {
  const separator = key.indexOf(PREFERENCE_NAMESPACE_SEPARATOR);

  if (separator === -1) {
    return PREFERENCE_NAME_PATTERN.test(key) ? { namespace: null, name: key } : null;
  }

  const namespace = key.slice(0, separator);
  const name = key.slice(separator + 1);
  if (!PREFERENCE_NAMESPACE_PATTERN.test(namespace)) return null;
  if (!PREFERENCE_NAME_PATTERN.test(name)) return null;
  return { namespace, name };
}

export function preferenceKey(namespace: string, name: string): string {
  return `${namespace}${PREFERENCE_NAMESPACE_SEPARATOR}${name}`;
}

type PreferenceScope = "space" | "user";

interface PreferenceNamespaceRules {
  readonly scope: PreferenceScope;
  readonly writeRole: Permission;
}

const PREFERENCE_NAMESPACES = new Map<string, PreferenceNamespaceRules>([
  [spacePreferenceNamespaces.ai, { scope: "space", writeRole: Permission.OWNER }],
  [spacePreferenceNamespaces.quota, { scope: "space", writeRole: Permission.OWNER }],
  [spacePreferenceNamespaces.user, { scope: "user", writeRole: Permission.VIEWER }],
]);

const OWNER_ONLY_CORE_PREFERENCES = new Set<string>([
  spacePreferenceKeys.aiSystemPrompt,
  spacePreferenceKeys.homeApp,
  spacePreferenceKeys.localAgent,
  spacePreferenceKeys.repositoryCreationEnabled,
  spacePreferenceKeys.sidebar,
  spacePreferenceKeys.workflowCreationEnabled,
]);

function namespaceRules(key: string): PreferenceNamespaceRules | undefined {
  const parsed = parsePreferenceKey(key);
  if (!parsed?.namespace) return undefined;
  return PREFERENCE_NAMESPACES.get(parsed.namespace);
}

export function preferenceScope(key: string): PreferenceScope {
  return namespaceRules(key)?.scope ?? "space";
}

function preferenceWriteRole(key: string): Permission {
  const parsed = parsePreferenceKey(key);
  if (!parsed) return Permission.OWNER;

  if (parsed.namespace !== null) {
    return PREFERENCE_NAMESPACES.get(parsed.namespace)?.writeRole ?? Permission.EDITOR;
  }

  return OWNER_ONLY_CORE_PREFERENCES.has(parsed.name)
    ? Permission.OWNER
    : Permission.EDITOR;
}

export function requiredPreferenceWriteRole(
  preferences: Record<string, string> | undefined,
): Permission {
  return (
    highestPermission(Object.keys(preferences ?? {}).map(preferenceWriteRole)) ??
    Permission.VIEWER
  );
}

export function splitPreferencesByScope(preferences: Record<string, string>): {
  space: Record<string, string>;
  user: Record<string, string>;
} {
  const space: Record<string, string> = {};
  const user: Record<string, string> = {};

  for (const [key, value] of Object.entries(preferences)) {
    if (preferenceScope(key) === "user") user[key] = value;
    else space[key] = value;
  }

  return { space, user };
}

export function validateSpacePreferences(
  preferences: unknown,
): { preferences: Record<string, string> | undefined } | { error: string } {
  if (preferences === undefined) return { preferences: undefined };

  if (
    typeof preferences !== "object" ||
    preferences === null ||
    Array.isArray(preferences)
  ) {
    return { error: "preferences must be an object" };
  }

  if (
    new TextEncoder().encode(JSON.stringify(preferences)).length > MAX_PREFERENCES_BYTES
  ) {
    return { error: "preferences must be smaller than 512 KB" };
  }

  const validated: Record<string, string> = Object.create(null);

  for (const [key, raw] of Object.entries(preferences)) {
    if (key === "ai:provider" || key === "ai:model" || key === "ai:baseUrl") {
      return { error: `${key} is configured by the instance operator` };
    }
    const parsed = parsePreferenceKey(key);
    if (!parsed) {
      return {
        error: `"${key}" is not a usable preference key: a name, or "namespace:name"`,
      };
    }

    if (typeof raw !== "string") return { error: `${key} must be a string` };

    if (parsed.namespace === spacePreferenceNamespaces.quota) {
      const definition = quotaDefinition(parsed.name);
      if (!definition || definition.scope !== "space" || !definition.ownerSettable) {
        return { error: `"${key}" is not a configurable quota` };
      }
      if (raw === "") {
        validated[key] = "";
        continue;
      }
      const limit = Number(raw);
      if (!Number.isSafeInteger(limit) || limit < 1) {
        return { error: `${key} must be a positive integer` };
      }
      validated[key] = String(limit);
      continue;
    }

    if (raw === "") {
      validated[key] = "";
      continue;
    }

    const rule = PREFERENCE_RULES.get(key);
    if (!rule) {
      validated[key] = raw;
      continue;
    }

    const result = rule(raw);
    if ("error" in result) return result;
    validated[key] = result.value;
  }

  return { preferences: { ...validated } };
}
