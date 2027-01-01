import { unzipExtensionPackage } from "#extensions/packageCache.ts";
import {
  type ExtensionPermission,
  isExtensionPermission,
} from "#extensions/permissions.ts";
import { sanitizeSvgMarkup } from "#utils/html.ts";

export type ExtensionViewSurface =
  | "page"
  | "home"
  | "panel"
  | "document"
  | "database"
  | "workflow"
  | "inline";

const VALID_VIEW_SURFACES = new Set<string>([
  "page",
  "home",
  "panel",
  "document",
  "database",
  "workflow",
  "inline",
]);

export interface ExtensionViewMenuItem {
  title: string;
  icon?: string;
}

export interface ExtensionView {
  /** View identifier (also the URL segment for the `page` surface). */
  id: string;
  title?: string;
  description?: string;
  /** Surfaces where this view appears. Defaults to `["page"]`; use `[]` for views only referenced by `agent.uiComponents`. */
  surfaces?: ExtensionViewSurface[];
  menuItem?: ExtensionViewMenuItem;
}

export type JobIOFieldType =
  | "string"
  | "text"
  | "number"
  | "boolean"
  | "object"
  | "array"
  | "file"
  | "blob"
  | "document"
  | "database"
  | "enum";

const VALID_JOB_IO_TYPES = new Set<string>([
  "string",
  "text",
  "number",
  "boolean",
  "object",
  "array",
  "file",
  "blob",
  "document",
  "database",
  "enum",
]);

export interface JobIOField {
  type: JobIOFieldType;
  required?: boolean;
  description?: string;
  default?: string | number | boolean;
  /** Allowed values when `type === "enum"`. */
  options?: string[];
}

export type JobVisibility = "public" | "internal";

export interface JobDefinition {
  id: string;
  name: string;
  description?: string;
  entry: string;
  /** `"public"` (default) appears in workflow/job pickers; `"internal"` is only invoked by the extension itself or its agent commands. */
  visibility?: JobVisibility;
  inputs?: Record<string, JobIOField>;
  outputs?: Record<string, JobIOField>;
}

export interface ExtensionSecretDeclaration {
  /** Uppercase env-style name, e.g. `OPENAI_API_KEY`. */
  name: string;
  description?: string;
  required?: boolean;
}

export type ExtensionSettingType =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "document"
  | "database";

const VALID_SETTING_TYPES = new Set<string>([
  "string",
  "number",
  "boolean",
  "enum",
  "document",
  "database",
]);

export interface ExtensionSettingDeclaration {
  key: string;
  label: string;
  type: ExtensionSettingType;
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
  /** Allowed values when `type === "enum"`. */
  options?: string[];
}

export interface ExtensionIntegrationProfile {
  accountId: string[];
  username?: string[];
}

export interface ExtensionIntegrationRegistration {
  hostIdParam: string;
}

export interface ExtensionOAuthConfig {
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl?: string;
  clientId?: string;
  redirectUri?: string;
  scopes?: string[];
  authorizationParams?: Record<string, string>;
  tokenParams?: Record<string, string>;
  registration?: ExtensionIntegrationRegistration;
  profile: ExtensionIntegrationProfile;
}

export interface ExtensionIntegration {
  id: string;
  label: string;
  description?: string;
  defaultInstanceUrl?: string;
  apiBasePath?: string;
  manageUrl?: string;
  oauth: ExtensionOAuthConfig;
}

export interface ExtensionAIProvider {
  id: string;
  /** Must reference an `id` declared in `integrations`. */
  integration: string;
  format: "openai-responses";
  /** Must start with `/`. */
  path: string;
  /** Must start with `/`. */
  modelsPath: string;
}

export interface ExtensionAgentInstruction {
  text: string;
  /** Only active when this integration is connected. */
  integration?: string;
}

export interface ExtensionAgentCommand {
  name: string;
  /** Must reference a job declared in `jobs`. */
  jobId: string;
  /** Only active when this integration is connected. */
  integration?: string;
}

/** An MCP server over HTTP whose tools the agent gets. */
export interface ExtensionHttpMcpServer {
  id: string;
  label: string;
  transport: "http";
  /** `{instance}` stands for the instance URL of `integration`. */
  url: string;
  /** Signs in with each person's own connection of this integration. */
  integration?: string;
  /** `${NAME}` stands for a space secret declared in `secrets`. */
  headers?: Record<string, string>;
}

/** A local stdio MCP server (used in no-auth local mode; requires `mcp:local` permission). */
export interface ExtensionStdioMcpServer {
  id: string;
  label: string;
  transport: "stdio";
  /** Local executable name or path, e.g. `"vm"`. */
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type ExtensionMcpServer = ExtensionHttpMcpServer | ExtensionStdioMcpServer;

export interface ExtensionUiComponent {
  tag: string;
  /** Must reference a declared `views[].id`. */
  view: string;
  description?: string;
  props?: Record<string, string>;
}

export interface ExtensionAgent {
  instructions?: Array<string | ExtensionAgentInstruction>;
  commands?: ExtensionAgentCommand[];
  mcpServers?: ExtensionMcpServer[];
  uiComponents?: ExtensionUiComponent[];
}

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  entries: {
    frontend?: string;
    view?: string;
    /** A sandboxed app, `app/….js`. It replaces `frontend` and `view`. */
    app?: string;
  };
  /** Extension-wide capability declarations shown to reviewers and enforced at runtime. */
  permissions?: ExtensionPermission[];
  /** Space secrets used by this extension (e.g. MCP headers or jobs). */
  secrets?: ExtensionSecretDeclaration[];
  /** Declarative configuration fields for this extension. */
  settings?: ExtensionSettingDeclaration[];
  /** Renderable UI views and the surfaces where they appear. */
  views?: ExtensionView[];
  jobs?: JobDefinition[];
  integrations?: ExtensionIntegration[];
  aiProviders?: ExtensionAIProvider[];
  agent?: ExtensionAgent;
}

type ZipFiles = Record<string, Uint8Array>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normaliseZipPath(filePath: string): string {
  const normalised = filePath.replace(/^\.?\//, "").trim();
  if (!normalised || normalised.split(/[\\/]/).includes("..")) {
    throw new Error(`Invalid extension asset path: '${filePath}'`);
  }
  return normalised;
}

function findZipEntry(files: ZipFiles, filePath: string): Uint8Array | undefined {
  const normalisedPath = normaliseZipPath(filePath);
  for (const [name, data] of Object.entries(files)) {
    if (name.replace(/^\.?\//, "").trim() === normalisedPath) return data;
  }
  return undefined;
}

function unzipPackage(buffer: Buffer): ZipFiles {
  try {
    return unzipExtensionPackage(buffer);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

function resolveMenuIcon(icon: string, files: ZipFiles): string {
  try {
    const trimmedIcon = icon.trim();

    if (trimmedIcon.startsWith("<svg")) {
      return sanitizeSvgMarkup(trimmedIcon);
    }

    const normalisedPath = normaliseZipPath(trimmedIcon);
    if (!normalisedPath.toLowerCase().endsWith(".svg")) {
      console.warn(
        `Ignoring extension menu icon '${trimmedIcon}': icon must be inline SVG or a .svg asset path`,
      );
      return "";
    }

    const iconFile = findZipEntry(files, normalisedPath);
    if (!iconFile) {
      console.warn(
        `Ignoring extension menu icon '${trimmedIcon}': referenced file was not found in package`,
      );
      return "";
    }

    const svgContent = Buffer.from(iconFile).toString("utf-8").trim();
    if (!svgContent.startsWith("<svg")) {
      console.warn(
        `Ignoring extension menu icon '${trimmedIcon}': file content is not SVG`,
      );
      return "";
    }

    return sanitizeSvgMarkup(svgContent);
  } catch (err) {
    console.warn(`Ignoring extension menu icon '${icon}':`, err);
    return "";
  }
}

const SLUG_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const SECRET_REFERENCE = /\$\{([A-Z][A-Z0-9_]*)\}/g;

export const EXTENSION_ID_PATTERN = SLUG_ID_PATTERN;

const RESERVED_AUTHORIZATION_PARAMS = new Set([
  "response_type",
  "client_id",
  "client_secret",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
]);

const RESERVED_TOKEN_PARAMS = new Set([
  "grant_type",
  "code",
  "code_verifier",
  "client_id",
  "client_secret",
  "redirect_uri",
  "refresh_token",
]);

function validateParams(
  integrationId: string,
  oauth: ExtensionOAuthConfig,
  field: "authorizationParams" | "tokenParams",
  reserved: Set<string>,
): void {
  const params = oauth[field];
  if (params === undefined) return;

  if (!isPlainObject(params)) {
    throw new Error(
      `Extension manifest integration '${integrationId}' has an invalid 'oauth.${field}'`,
    );
  }

  for (const [name, value] of Object.entries(params)) {
    if (reserved.has(name.toLowerCase())) {
      throw new Error(
        `Extension manifest integration '${integrationId}' may not set the reserved parameter '${name}' in 'oauth.${field}'`,
      );
    }
    if (typeof value !== "string") {
      throw new Error(
        `Extension manifest integration '${integrationId}' parameter '${name}' in 'oauth.${field}' must be a string`,
      );
    }
  }
}

function validateOptionalStrings(
  owner: string,
  source: Record<string, unknown>,
  fields: string[],
): void {
  for (const field of fields) {
    const value = source[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${owner} has an invalid '${field}'`);
    }
  }
}

function validateRegistration(integrationId: string, oauth: ExtensionOAuthConfig): void {
  const registration = oauth.registration;
  if (registration === undefined) return;

  const hostIdParam = registration?.hostIdParam;
  if (typeof hostIdParam !== "string" || !hostIdParam.trim()) {
    throw new Error(
      `Extension manifest integration '${integrationId}' oauth.registration is missing 'hostIdParam'`,
    );
  }
  const lowerHostIdParam = hostIdParam.toLowerCase();
  const hasCollision =
    RESERVED_AUTHORIZATION_PARAMS.has(lowerHostIdParam) ||
    Object.keys(oauth.authorizationParams ?? {}).some(
      (key) => key.toLowerCase() === lowerHostIdParam,
    );
  if (hasCollision) {
    throw new Error(
      `Extension manifest integration '${integrationId}' oauth.registration 'hostIdParam' collides with another authorization parameter`,
    );
  }
  if (!oauth.clientId) {
    throw new Error(
      `Extension manifest integration '${integrationId}' oauth.registration needs the 'oauth.clientId' it registers with`,
    );
  }
}

function validateHttpUrl(owner: string, field: string, value: string): void {
  const resolved = value.replaceAll("{instance}", "https://instance.invalid");
  if (
    !URL.canParse(resolved) ||
    !["https:", "http:"].includes(new URL(resolved).protocol)
  ) {
    throw new Error(`${owner} '${field}' must be an http(s) URL`);
  }
}

function validateIntegrations(manifest: ExtensionManifest): void {
  const integrations = manifest.integrations;
  if (!Array.isArray(integrations)) {
    throw new Error("Extension manifest 'integrations' must be an array");
  }

  const seen = new Set<string>();
  for (const integration of integrations) {
    if (!isPlainObject(integration)) {
      throw new Error("Extension manifest contains an invalid integration");
    }
    if (typeof integration.id !== "string" || !SLUG_ID_PATTERN.test(integration.id)) {
      throw new Error(
        "Extension manifest integration id must be lowercase alphanumeric with hyphens",
      );
    }
    if (seen.has(integration.id)) {
      throw new Error(
        `Extension manifest declares integration '${integration.id}' twice`,
      );
    }
    seen.add(integration.id);

    const owner = `Extension manifest integration '${integration.id}'`;
    if (typeof integration.label !== "string" || !integration.label.trim()) {
      throw new Error(`${owner} is missing required 'label' field`);
    }

    validateOptionalStrings(owner, integration as unknown as Record<string, unknown>, [
      "defaultInstanceUrl",
      "manageUrl",
      "apiBasePath",
    ]);
    for (const field of ["defaultInstanceUrl", "manageUrl"] as const) {
      const value = integration[field];
      if (value !== undefined) validateHttpUrl(owner, field, value);
    }

    const oauth = integration.oauth;
    if (!isPlainObject(oauth)) {
      throw new Error(`${owner} is missing required 'oauth' object`);
    }

    for (const field of ["authorizationUrl", "tokenUrl"] as const) {
      if (typeof oauth[field] !== "string" || !oauth[field].trim()) {
        throw new Error(`${owner} is missing required 'oauth.${field}' field`);
      }
      validateHttpUrl(owner, `oauth.${field}`, oauth[field]);
    }

    validateOptionalStrings(owner, oauth as unknown as Record<string, unknown>, [
      "userInfoUrl",
      "clientId",
      "redirectUri",
    ]);
    for (const field of ["userInfoUrl", "redirectUri"] as const) {
      const value = oauth[field];
      if (value !== undefined) validateHttpUrl(owner, `oauth.${field}`, value);
    }

    if (oauth.scopes !== undefined) {
      if (
        !Array.isArray(oauth.scopes) ||
        oauth.scopes.some((scope) => typeof scope !== "string" || !scope.trim())
      ) {
        throw new Error(`${owner} 'oauth.scopes' must be an array of non-empty strings`);
      }
    }

    if (
      !isPlainObject(oauth.profile) ||
      !Array.isArray(oauth.profile.accountId) ||
      oauth.profile.accountId.length === 0 ||
      oauth.profile.accountId.some((field) => typeof field !== "string" || !field.trim())
    ) {
      throw new Error(
        `${owner} needs 'oauth.profile.accountId' naming at least one response field`,
      );
    }
    if (
      oauth.profile.username !== undefined &&
      (!Array.isArray(oauth.profile.username) ||
        oauth.profile.username.some(
          (field) => typeof field !== "string" || !field.trim(),
        ))
    ) {
      throw new Error(
        `${owner} 'oauth.profile.username' must be an array of non-empty strings`,
      );
    }

    validateParams(
      integration.id,
      oauth,
      "authorizationParams",
      RESERVED_AUTHORIZATION_PARAMS,
    );
    validateParams(integration.id, oauth, "tokenParams", RESERVED_TOKEN_PARAMS);
    validateRegistration(integration.id, oauth);
  }
}

function validateAIProviders(manifest: ExtensionManifest): void {
  const providers = manifest.aiProviders;
  if (providers === undefined) return;
  if (!Array.isArray(providers)) {
    throw new Error("Extension manifest 'aiProviders' must be an array");
  }
  const declaredIntegrations = new Set(
    (manifest.integrations ?? []).map((integration) => integration.id),
  );
  const seen = new Set<string>();
  const seenIntegrations = new Set<string>();
  for (const provider of providers) {
    if (!isPlainObject(provider)) {
      throw new Error("Extension manifest contains an invalid aiProvider");
    }
    if (typeof provider.id !== "string" || !SLUG_ID_PATTERN.test(provider.id)) {
      throw new Error(
        "Extension manifest aiProvider id must be lowercase alphanumeric with hyphens",
      );
    }
    if (seen.has(provider.id)) {
      throw new Error(`Extension manifest declares aiProvider '${provider.id}' twice`);
    }
    seen.add(provider.id);

    const owner = `Extension manifest aiProvider '${provider.id}'`;
    if (
      typeof provider.integration !== "string" ||
      !declaredIntegrations.has(provider.integration)
    ) {
      throw new Error(
        `${owner} references integration '${provider.integration}', which is not declared in 'integrations'`,
      );
    }
    if (seenIntegrations.has(provider.integration)) {
      throw new Error(
        `Extension manifest declares multiple aiProviders for integration '${provider.integration}'`,
      );
    }
    seenIntegrations.add(provider.integration);
    if (provider.format !== "openai-responses") {
      throw new Error(`${owner} 'format' must be "openai-responses"`);
    }
    for (const field of ["path", "modelsPath"] as const) {
      if (typeof provider[field] !== "string" || !provider[field].startsWith("/")) {
        throw new Error(`${owner} '${field}' must be an absolute path`);
      }
    }
  }
}

function validateSecrets(manifest: ExtensionManifest): Set<string> {
  const declared = new Set<string>();
  const secrets = manifest.secrets;
  if (secrets === undefined) return declared;
  if (!Array.isArray(secrets)) {
    throw new Error("Extension manifest 'secrets' must be an array");
  }
  for (const secret of secrets) {
    if (!isPlainObject(secret)) {
      throw new Error("Extension manifest contains an invalid secret declaration");
    }
    if (typeof secret.name !== "string" || !SECRET_NAME_PATTERN.test(secret.name)) {
      throw new Error(
        "Extension manifest secret 'name' must be uppercase alphanumeric with underscores",
      );
    }
    if (declared.has(secret.name)) {
      throw new Error(`Extension manifest declares secret '${secret.name}' twice`);
    }
    declared.add(secret.name);
  }
  return declared;
}

function validateSettings(manifest: ExtensionManifest): void {
  const settings = manifest.settings;
  if (settings === undefined) return;
  if (!Array.isArray(settings)) {
    throw new Error("Extension manifest 'settings' must be an array");
  }
  const seen = new Set<string>();
  for (const setting of settings) {
    if (!isPlainObject(setting)) {
      throw new Error("Extension manifest contains an invalid setting declaration");
    }
    if (typeof setting.key !== "string" || !SLUG_ID_PATTERN.test(setting.key)) {
      throw new Error(
        "Extension manifest setting 'key' must be lowercase alphanumeric with hyphens",
      );
    }
    if (seen.has(setting.key)) {
      throw new Error(`Extension manifest declares setting '${setting.key}' twice`);
    }
    seen.add(setting.key);
    if (typeof setting.label !== "string" || !setting.label.trim()) {
      throw new Error(
        `Extension manifest setting '${setting.key}' is missing required 'label' field`,
      );
    }
    if (typeof setting.type !== "string" || !VALID_SETTING_TYPES.has(setting.type)) {
      throw new Error(
        `Extension manifest setting '${setting.key}' has invalid type '${setting.type}'`,
      );
    }
    if (setting.type === "enum") {
      if (
        !Array.isArray(setting.options) ||
        setting.options.length === 0 ||
        setting.options.some((opt) => typeof opt !== "string" || !opt.trim())
      ) {
        throw new Error(
          `Extension manifest setting '${setting.key}' of type 'enum' requires non-empty string 'options'`,
        );
      }
    }
  }
}

function validateJobIOFields(
  jobId: string,
  direction: "inputs" | "outputs",
  fields: Record<string, JobIOField> | undefined,
): void {
  if (fields === undefined) return;
  if (!isPlainObject(fields)) {
    throw new Error(`Extension manifest job '${jobId}' '${direction}' must be an object`);
  }
  for (const [key, field] of Object.entries(fields)) {
    if (!isPlainObject(field)) {
      throw new Error(
        `Extension manifest job '${jobId}' ${direction}.${key} must be an object`,
      );
    }
    if (typeof field.type !== "string" || !VALID_JOB_IO_TYPES.has(field.type)) {
      throw new Error(
        `Extension manifest job '${jobId}' ${direction}.${key} has invalid type '${field.type}'`,
      );
    }
    if (field.type === "enum") {
      if (
        !Array.isArray(field.options) ||
        field.options.length === 0 ||
        field.options.some((opt) => typeof opt !== "string" || !opt.trim())
      ) {
        throw new Error(
          `Extension manifest job '${jobId}' ${direction}.${key} of type 'enum' requires non-empty string 'options'`,
        );
      }
    }
  }
}

const RESERVED_MCP_HEADERS = /^(host|content-type|accept|mcp-.*)$/i;

function validateAgent(
  manifest: ExtensionManifest,
  declaredViews: Set<string>,
  declaredSecrets: Set<string>,
): void {
  const agent = manifest.agent;
  if (agent === undefined) return;
  if (!isPlainObject(agent)) {
    throw new Error("Extension manifest 'agent' must be an object");
  }

  const declaredIntegrations = new Set(
    (manifest.integrations ?? []).map((integration) => integration.id),
  );
  const declaredJobs = new Set((manifest.jobs ?? []).map((job) => job.id));
  const permissions = new Set(manifest.permissions ?? []);

  if (agent.instructions !== undefined) {
    if (!Array.isArray(agent.instructions)) {
      throw new Error("Extension manifest 'agent.instructions' must be an array");
    }
    for (const [index, instruction] of agent.instructions.entries()) {
      if (typeof instruction === "string") {
        if (!instruction.trim()) {
          throw new Error(
            `Extension manifest agent.instructions[${index}] must be non-empty`,
          );
        }
        continue;
      }
      if (
        !isPlainObject(instruction) ||
        typeof instruction.text !== "string" ||
        !instruction.text.trim()
      ) {
        throw new Error(
          `Extension manifest agent.instructions[${index}] must be a string or { text, integration? }`,
        );
      }
      if (
        instruction.integration !== undefined &&
        (typeof instruction.integration !== "string" ||
          !declaredIntegrations.has(instruction.integration))
      ) {
        throw new Error(
          `Extension manifest agent.instructions[${index}] references integration '${instruction.integration}', which is not in 'integrations'`,
        );
      }
    }
  }

  if (agent.commands !== undefined) {
    if (!Array.isArray(agent.commands)) {
      throw new Error("Extension manifest 'agent.commands' must be an array");
    }
    const seenCommands = new Set<string>();
    for (const [index, command] of agent.commands.entries()) {
      if (!isPlainObject(command)) {
        throw new Error(`Extension manifest agent.commands[${index}] is invalid`);
      }
      if (typeof command.name !== "string" || !command.name.trim()) {
        throw new Error(`Extension manifest agent.commands[${index}] is missing 'name'`);
      }
      if (seenCommands.has(command.name)) {
        throw new Error(
          `Extension manifest declares agent command '${command.name}' twice`,
        );
      }
      seenCommands.add(command.name);
      if (typeof command.jobId !== "string" || !declaredJobs.has(command.jobId)) {
        throw new Error(
          `Extension manifest agent command '${command.name}' references job '${command.jobId}', which is not in 'jobs'`,
        );
      }
      if (
        command.integration !== undefined &&
        (typeof command.integration !== "string" ||
          !declaredIntegrations.has(command.integration))
      ) {
        throw new Error(
          `Extension manifest agent command '${command.name}' references integration '${command.integration}', which is not in 'integrations'`,
        );
      }
    }
  }

  if (agent.mcpServers !== undefined) {
    if (!Array.isArray(agent.mcpServers)) {
      throw new Error("Extension manifest 'agent.mcpServers' must be an array");
    }
    const seen = new Set<string>();
    for (const server of agent.mcpServers) {
      if (
        !isPlainObject(server) ||
        typeof server.id !== "string" ||
        !SLUG_ID_PATTERN.test(server.id)
      ) {
        throw new Error(
          "Extension manifest agent.mcpServers id must be lowercase alphanumeric with hyphens",
        );
      }
      const name = `Extension manifest MCP server '${server.id}'`;
      if (seen.has(server.id)) throw new Error(`${name} is declared twice`);
      seen.add(server.id);
      if (typeof server.label !== "string" || !server.label.trim()) {
        throw new Error(`${name} is missing required 'label' field`);
      }

      if (server.transport === "stdio") {
        if (!permissions.has("mcp:local")) {
          throw new Error(
            `${name} uses stdio transport and requires the "mcp:local" permission`,
          );
        }
        if (typeof server.command !== "string" || !server.command.trim()) {
          throw new Error(`${name} 'command' must be a non-empty string`);
        }
        if ("url" in server && server.url !== undefined) {
          throw new Error(`${name} cannot specify 'url' with stdio transport`);
        }
        if (server.args !== undefined) {
          if (
            !Array.isArray(server.args) ||
            server.args.some((arg) => typeof arg !== "string")
          ) {
            throw new Error(`${name} 'args' must be an array of strings`);
          }
        }
        if (server.env !== undefined) {
          if (
            !isPlainObject(server.env) ||
            Object.values(server.env).some((value) => typeof value !== "string")
          ) {
            throw new Error(`${name} 'env' must be an object of strings`);
          }
        }
        continue;
      }

      if (server.transport !== "http") {
        throw new Error(`${name} 'transport' must be "http" or "stdio"`);
      }

      if ("command" in server && server.command !== undefined) {
        throw new Error(`${name} cannot specify 'command' with http transport`);
      }
      const { integration } = server;
      if (integration !== undefined) {
        if (typeof integration !== "string" || !SLUG_ID_PATTERN.test(integration)) {
          throw new Error(`${name} has an invalid 'integration'`);
        }
        if (!declaredIntegrations.has(integration)) {
          throw new Error(
            `${name} references integration '${integration}' which is not declared by this extension`,
          );
        }
      }
      if (typeof server.url !== "string") throw new Error(`${name} is missing its 'url'`);
      if (server.url.includes("{instance}") && !integration) {
        throw new Error(`${name} uses {instance} without an 'integration'`);
      }
      validateHttpUrl(name, "url", server.url);

      if (server.headers !== undefined) {
        if (!isPlainObject(server.headers)) {
          throw new Error(`${name} 'headers' must be an object of strings`);
        }
        for (const [header, value] of Object.entries(server.headers)) {
          const isTaken =
            RESERVED_MCP_HEADERS.test(header) ||
            (integration && header.toLowerCase() === "authorization");
          if (isTaken) throw new Error(`${name} may not set the '${header}' header`);
          if (typeof value !== "string") {
            throw new Error(`${name} header '${header}' must be a string`);
          }
          for (const [, secretName] of value.matchAll(SECRET_REFERENCE)) {
            if (!declaredSecrets.has(secretName)) {
              throw new Error(
                `${name} header '${header}' references secret '\${${secretName}}', which must be declared in 'secrets'`,
              );
            }
          }
        }
      }
    }
  }

  if (agent.uiComponents !== undefined) {
    if (!Array.isArray(agent.uiComponents)) {
      throw new Error("Extension manifest 'agent.uiComponents' must be an array");
    }
    const componentTags = new Set<string>();
    for (const [index, comp] of agent.uiComponents.entries()) {
      if (!isPlainObject(comp)) {
        throw new Error(`Extension manifest agent.uiComponents[${index}] is invalid`);
      }
      if (
        !comp.tag ||
        typeof comp.tag !== "string" ||
        !/^[A-Z][A-Za-z0-9]*$/.test(comp.tag)
      ) {
        throw new Error(
          `Extension manifest agent.uiComponents[${index}] must have a PascalCase 'tag'`,
        );
      }
      if (!comp.view || typeof comp.view !== "string") {
        throw new Error(
          `Extension manifest agent.uiComponents '${comp.tag}' is missing required 'view' field`,
        );
      }
      if (!declaredViews.has(comp.view)) {
        throw new Error(
          `Extension manifest agent.uiComponents '${comp.tag}' references view '${comp.view}', which is not in 'views'`,
        );
      }
      if (componentTags.has(comp.tag)) {
        throw new Error(
          `Extension manifest declares agent.uiComponents '${comp.tag}' twice`,
        );
      }
      componentTags.add(comp.tag);
    }
  }
}

function validateEntriesAndPermissions(manifest: ExtensionManifest): void {
  const allowedEntryKeys = new Set(["frontend", "view", "app"]);
  for (const key of Object.keys(manifest.entries)) {
    if (!allowedEntryKeys.has(key)) {
      throw new Error(`Extension manifest has unknown entry '${key}'`);
    }
  }

  const { app, frontend, view } = manifest.entries;
  if (app !== undefined) {
    if (typeof app !== "string" || !app.startsWith("app/") || !app.endsWith(".js")) {
      throw new Error("Extension manifest entries.app must be a .js file inside app/");
    }
    if (frontend || view) {
      throw new Error(
        "Extension manifest entries.app cannot be combined with entries.frontend or entries.view",
      );
    }
  }

  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions)) {
      throw new Error("Extension manifest 'permissions' must be an array");
    }
    const seen = new Set<string>();
    for (const permission of manifest.permissions) {
      if (!isExtensionPermission(permission)) {
        throw new Error(`Extension manifest asks for unknown permission '${permission}'`);
      }
      if (seen.has(permission)) {
        throw new Error(`Extension manifest declares permission '${permission}' twice`);
      }
      seen.add(permission);
    }
  }
}

export function extractFile(zipBuffer: Buffer, filePath: string): Buffer | null {
  const file = findZipEntry(unzipPackage(zipBuffer), filePath);
  return file ? Buffer.from(file) : null;
}

const ALLOWED_MANIFEST_KEYS = new Set([
  "id",
  "name",
  "version",
  "description",
  "entries",
  "permissions",
  "secrets",
  "settings",
  "views",
  "jobs",
  "integrations",
  "aiProviders",
  "agent",
]);

export function extractManifest(zipBuffer: Buffer): ExtensionManifest {
  const files = unzipPackage(zipBuffer);
  const manifestFile = findZipEntry(files, "manifest.json");

  if (!manifestFile) {
    throw new Error("Extension package missing manifest.json");
  }

  const manifestText = Buffer.from(manifestFile).toString("utf-8");
  const manifest = JSON.parse(manifestText) as ExtensionManifest;

  if (!isPlainObject(manifest)) {
    throw new Error("Extension manifest must be a JSON object");
  }
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      throw new Error(`Extension manifest has unknown field '${key}'`);
    }
  }
  if (!manifest.id || typeof manifest.id !== "string") {
    throw new Error("Extension manifest missing required 'id' field");
  }
  if (!EXTENSION_ID_PATTERN.test(manifest.id)) {
    throw new Error(
      "Extension manifest 'id' must be lowercase alphanumeric with hyphens (max 64 characters)",
    );
  }
  if (!manifest.name || typeof manifest.name !== "string" || !manifest.name.trim()) {
    throw new Error("Extension manifest missing required 'name' field");
  }
  if (
    !manifest.version ||
    typeof manifest.version !== "string" ||
    !manifest.version.trim()
  ) {
    throw new Error("Extension manifest missing required 'version' field");
  }
  if (manifest.entries === undefined) {
    manifest.entries = {};
  } else if (!isPlainObject(manifest.entries)) {
    throw new Error("Extension manifest 'entries' must be an object");
  }

  validateEntriesAndPermissions(manifest);
  const declaredSecrets = validateSecrets(manifest);
  validateSettings(manifest);

  const declaredViews = new Set<string>();
  if (manifest.views !== undefined) {
    if (!Array.isArray(manifest.views)) {
      throw new Error("Extension manifest 'views' must be an array");
    }
    for (const [index, view] of manifest.views.entries()) {
      if (!isPlainObject(view)) {
        throw new Error(`Extension manifest view at index ${index} is invalid`);
      }
      if (!view.id || typeof view.id !== "string" || !SLUG_ID_PATTERN.test(view.id)) {
        throw new Error(
          `Extension manifest view at index ${index} 'id' must be lowercase alphanumeric with hyphens`,
        );
      }
      if (declaredViews.has(view.id)) {
        throw new Error(`Extension manifest declares view '${view.id}' twice`);
      }
      declaredViews.add(view.id);
      if (view.surfaces !== undefined) {
        if (
          !Array.isArray(view.surfaces) ||
          view.surfaces.some(
            (surface) => typeof surface !== "string" || !VALID_VIEW_SURFACES.has(surface),
          )
        ) {
          throw new Error(`Extension manifest view '${view.id}' has invalid 'surfaces'`);
        }
      }
      if (view.menuItem?.icon && typeof view.menuItem.icon === "string") {
        view.menuItem.icon = resolveMenuIcon(view.menuItem.icon, files);
        if (!view.menuItem.icon) {
          delete view.menuItem.icon;
        }
      }
    }
  }

  if (manifest.jobs !== undefined) {
    if (!Array.isArray(manifest.jobs)) {
      throw new Error("Extension manifest 'jobs' must be an array");
    }
    const jobIds = new Set<string>();
    for (const job of manifest.jobs) {
      if (!isPlainObject(job)) {
        throw new Error("Extension manifest contains invalid job definition");
      }
      if (!job.id || typeof job.id !== "string" || !SLUG_ID_PATTERN.test(job.id)) {
        throw new Error(
          "Extension manifest job 'id' must be lowercase alphanumeric with hyphens",
        );
      }
      if (!job.name || typeof job.name !== "string" || !job.name.trim()) {
        throw new Error(
          `Extension manifest job '${job.id}' is missing required 'name' field`,
        );
      }
      if (!job.entry || typeof job.entry !== "string") {
        throw new Error(
          `Extension manifest job '${job.id}' is missing required 'entry' field`,
        );
      }
      if (
        job.visibility !== undefined &&
        job.visibility !== "public" &&
        job.visibility !== "internal"
      ) {
        throw new Error(
          `Extension manifest job '${job.id}' 'visibility' must be "public" or "internal"`,
        );
      }
      if (jobIds.has(job.id)) {
        throw new Error(`Extension manifest declares job '${job.id}' twice`);
      }
      jobIds.add(job.id);
      if (!findZipEntry(files, job.entry)) {
        throw new Error(
          `Extension manifest job '${job.id}' references entry '${job.entry}' which is not in the package`,
        );
      }
      validateJobIOFields(job.id, "inputs", job.inputs);
      validateJobIOFields(job.id, "outputs", job.outputs);
    }
  }

  if (manifest.integrations !== undefined) {
    validateIntegrations(manifest);
  }

  validateAIProviders(manifest);
  validateAgent(manifest, declaredViews, declaredSecrets);

  for (const [key, entryPath] of Object.entries(manifest.entries)) {
    if (entryPath && !findZipEntry(files, entryPath)) {
      throw new Error(
        `Extension manifest entries.${key} references '${entryPath}' which is not in the package`,
      );
    }
  }

  const hasViews = declaredViews.size > 0;
  const hasViewEntry = Boolean(manifest.entries.view || manifest.entries.app);
  if (hasViews && !hasViewEntry) {
    throw new Error(
      "Extension manifest has views but no entries.view or entries.app — add one or remove them",
    );
  }
  if (hasViewEntry && !hasViews) {
    throw new Error(
      "Extension manifest has a view or app entry but no views — add views or remove the entry",
    );
  }

  return manifest;
}
