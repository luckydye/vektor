import { type AppPermission, isAppPermission } from "#extensions/app/permissions.ts";
import { unzipExtensionPackage } from "#extensions/packageCache.ts";
import { sanitizeSvgMarkup } from "#utils/html.ts";

export interface ExtensionRouteMenuItem {
  title: string;
  icon?: string;
}

export type DeprecatedPageExtensionPlacement = "page";

export interface ExtensionRoute {
  path: string;
  title?: string;
  description?: string;
  menuItem?: ExtensionRouteMenuItem;
  placements?: Array<
    | "standalone"
    | "inline"
    | "document"
    | "database"
    | "workflow"
    | "panel"
    | "home"
    | DeprecatedPageExtensionPlacement
  >;
}

export interface JobIOField {
  type: "string" | "number" | "boolean" | "object" | "file" | "blob";
  required?: boolean;
  description?: string;
}

export interface JobDefinition {
  id: string;
  name: string;
  description?: string;
  entry: string;
  inputs?: Record<string, JobIOField>;
  outputs?: Record<string, JobIOField>;
}

export interface ExtensionIntegrationProfile {
  accountId: string[];
  username?: string[];
}

export interface ExtensionIntegrationAgent {
  instructions?: string;
  command?: { name: string; jobId: string };
}

export interface ExtensionIntegrationAI {
  format: "openai-responses";
  path: string;
  modelsPath: string;
}

export interface ExtensionIntegrationRegistration {
  hostIdParam: string;
}

export interface ExtensionIntegration {
  id: string;
  label: string;
  description?: string;
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl?: string;
  clientId?: string;
  redirectUri?: string;
  registration?: ExtensionIntegrationRegistration;
  tokenParams?: Record<string, string>;
  manageUrl?: string;
  ai?: ExtensionIntegrationAI;
  scopes?: string[];
  defaultInstanceUrl?: string;
  apiBasePath?: string;
  authorizationParams?: Record<string, string>;
  profile: ExtensionIntegrationProfile;
  agent?: ExtensionIntegrationAgent;
}

/** An MCP server over HTTP whose tools the agent gets. */
export interface ExtensionHttpMcpServer {
  id: string;
  label: string;
  /** `{instance}` stands for the instance URL of `integration`. */
  url: string;
  /** Signs in with each person's own connection of this integration. */
  integration?: string;
  /** `${NAME}` stands for the space secret of that name. */
  headers?: Record<string, string>;
}

/** A local stdio MCP server (used in no-auth local mode). */
export interface ExtensionStdioMcpServer {
  id: string;
  label: string;
  /** Local executable name or path, e.g. `"vm"`. */
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type ExtensionMcpServer = ExtensionHttpMcpServer | ExtensionStdioMcpServer;

export interface ExtensionUiComponent {
  tag: string;
  route: string;
  description?: string;
  props?: Record<string, string>;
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
  /** What a sandboxed app may ask the space for. */
  permissions?: AppPermission[];
  routes?: ExtensionRoute[];
  uiComponents?: ExtensionUiComponent[];
  jobs?: JobDefinition[];
  integrations?: ExtensionIntegration[];
  mcpServers?: ExtensionMcpServer[];
}

type ZipFiles = Record<string, Uint8Array>;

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

const INTEGRATION_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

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
  integration: ExtensionIntegration,
  field: "authorizationParams" | "tokenParams",
  reserved: Set<string>,
): void {
  const params = integration[field];
  if (params === undefined) return;

  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error(
      `Extension manifest integration '${integration.id}' has an invalid '${field}'`,
    );
  }

  for (const [name, value] of Object.entries(params)) {
    if (reserved.has(name.toLowerCase())) {
      throw new Error(
        `Extension manifest integration '${integration.id}' may not set the reserved parameter '${name}' in '${field}'`,
      );
    }
    if (typeof value !== "string") {
      throw new Error(
        `Extension manifest integration '${integration.id}' parameter '${name}' in '${field}' must be a string`,
      );
    }
  }
}

function validateOptionalStrings(
  integration: ExtensionIntegration,
  fields: Array<
    "userInfoUrl" | "defaultInstanceUrl" | "clientId" | "redirectUri" | "manageUrl"
  >,
): void {
  for (const field of fields) {
    const value = integration[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(
        `Extension manifest integration '${integration.id}' has an invalid '${field}'`,
      );
    }
  }
}

function validateRegistration(integration: ExtensionIntegration): void {
  const registration = integration.registration;
  if (registration === undefined) return;

  const hostIdParam = registration?.hostIdParam;
  if (typeof hostIdParam !== "string" || !hostIdParam.trim()) {
    throw new Error(
      `Extension manifest integration '${integration.id}' registration is missing 'hostIdParam'`,
    );
  }
  if (
    RESERVED_AUTHORIZATION_PARAMS.has(hostIdParam.toLowerCase()) ||
    Object.hasOwn(integration.authorizationParams ?? {}, hostIdParam)
  ) {
    throw new Error(
      `Extension manifest integration '${integration.id}' registration 'hostIdParam' collides with another authorization parameter`,
    );
  }
  if (!integration.clientId) {
    throw new Error(
      `Extension manifest integration '${integration.id}' registration needs the 'clientId' it registers with`,
    );
  }
}

function validateAI(integration: ExtensionIntegration): void {
  const ai = integration.ai;
  if (ai === undefined) return;

  if (ai?.format !== "openai-responses") {
    throw new Error(
      `Extension manifest integration '${integration.id}' ai 'format' must be "openai-responses"`,
    );
  }
  for (const field of ["path", "modelsPath"] as const) {
    if (typeof ai[field] !== "string" || !ai[field].startsWith("/")) {
      throw new Error(
        `Extension manifest integration '${integration.id}' ai '${field}' must be an absolute path`,
      );
    }
  }
}

function validateEndpointSchemes(integration: ExtensionIntegration): void {
  for (const field of [
    "authorizationUrl",
    "tokenUrl",
    "userInfoUrl",
    "defaultInstanceUrl",
    "manageUrl",
  ] as const) {
    const value = integration[field];
    if (value === undefined) continue;
    const resolved = value.replaceAll("{instance}", "https://instance.invalid");
    if (
      !URL.canParse(resolved) ||
      !["https:", "http:"].includes(new URL(resolved).protocol)
    ) {
      throw new Error(
        `Extension manifest integration '${integration.id}' '${field}' must be an http(s) URL`,
      );
    }
  }
}

function validateIntegrations(manifest: ExtensionManifest): void {
  const integrations = manifest.integrations;
  if (!Array.isArray(integrations)) {
    throw new Error("Extension manifest 'integrations' must be an array");
  }

  const seen = new Set<string>();
  for (const integration of integrations) {
    if (!integration || typeof integration !== "object") {
      throw new Error("Extension manifest contains an invalid integration");
    }
    if (
      typeof integration.id !== "string" ||
      !INTEGRATION_ID_PATTERN.test(integration.id)
    ) {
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

    if (typeof integration.label !== "string" || !integration.label.trim()) {
      throw new Error(
        `Extension manifest integration '${integration.id}' is missing required 'label' field`,
      );
    }
    for (const field of ["authorizationUrl", "tokenUrl"] as const) {
      if (typeof integration[field] !== "string" || !integration[field].trim()) {
        throw new Error(
          `Extension manifest integration '${integration.id}' is missing required '${field}' field`,
        );
      }
    }
    if (
      !integration.profile ||
      !Array.isArray(integration.profile.accountId) ||
      integration.profile.accountId.length === 0
    ) {
      throw new Error(
        `Extension manifest integration '${integration.id}' needs 'profile.accountId' naming at least one response field`,
      );
    }

    validateOptionalStrings(integration, [
      "userInfoUrl",
      "defaultInstanceUrl",
      "clientId",
      "redirectUri",
      "manageUrl",
    ]);
    validateEndpointSchemes(integration);
    validateParams(integration, "authorizationParams", RESERVED_AUTHORIZATION_PARAMS);
    validateParams(integration, "tokenParams", RESERVED_TOKEN_PARAMS);
    validateRegistration(integration);
    validateAI(integration);

    const commandJobId = integration.agent?.command?.jobId;
    if (commandJobId && !manifest.jobs?.some((job) => job.id === commandJobId)) {
      throw new Error(
        `Extension manifest integration '${integration.id}' names agent command job '${commandJobId}', which is not in 'jobs'`,
      );
    }
    if (integration.agent?.command && !integration.agent.command.name?.trim()) {
      throw new Error(
        `Extension manifest integration '${integration.id}' agent command is missing 'name'`,
      );
    }
  }
}

const RESERVED_MCP_HEADERS = /^(host|content-type|accept|mcp-.*)$/i;

function validateMcpServers(manifest: ExtensionManifest): void {
  const servers = manifest.mcpServers;
  if (servers === undefined) return;
  if (!Array.isArray(servers)) {
    throw new Error("Extension manifest 'mcpServers' must be an array");
  }
  const declaredIntegrations = new Set(
    (manifest.integrations ?? []).map((integration) => integration.id),
  );
  const seen = new Set<string>();
  for (const server of servers) {
    if (typeof server?.id !== "string" || !INTEGRATION_ID_PATTERN.test(server.id)) {
      throw new Error(
        "Extension manifest mcpServers id must be lowercase alphanumeric with hyphens",
      );
    }
    const name = `Extension manifest MCP server '${server.id}'`;
    if (seen.has(server.id)) throw new Error(`${name} is declared twice`);
    seen.add(server.id);
    if (typeof server.label !== "string" || !server.label.trim()) {
      throw new Error(`${name} is missing required 'label' field`);
    }
    if ("command" in server && server.command !== undefined) {
      if (typeof server.command !== "string" || !server.command.trim()) {
        throw new Error(`${name} 'command' must be a non-empty string`);
      }
      if ("url" in server && server.url !== undefined) {
        throw new Error(`${name} cannot specify both 'command' and 'url'`);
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
          typeof server.env !== "object" ||
          server.env === null ||
          Array.isArray(server.env) ||
          Object.values(server.env).some((value) => typeof value !== "string")
        ) {
          throw new Error(`${name} 'env' must be an object of strings`);
        }
      }
      continue;
    }
    const { integration, headers = {} } = server;
    if (integration !== undefined) {
      if (!INTEGRATION_ID_PATTERN.test(integration)) {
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
    const url = server.url.replaceAll("{instance}", "https://instance.invalid");
    if (!URL.canParse(url) || !["https:", "http:"].includes(new URL(url).protocol)) {
      throw new Error(`${name} 'url' must be an http(s) URL`);
    }
    for (const [header, value] of Object.entries(headers)) {
      const isTaken =
        RESERVED_MCP_HEADERS.test(header) ||
        (integration && header.toLowerCase() === "authorization");
      if (isTaken) throw new Error(`${name} may not set the '${header}' header`);
      if (typeof value !== "string") {
        throw new Error(`${name} header '${header}' must be a string`);
      }
    }
  }
}

function validateApp(manifest: ExtensionManifest): void {
  const { app, frontend, view } = manifest.entries;
  if (app === undefined) {
    if (manifest.permissions !== undefined) {
      throw new Error("Extension manifest 'permissions' only apply to an entries.app");
    }
    return;
  }
  if (typeof app !== "string" || !app.startsWith("app/") || !app.endsWith(".js")) {
    throw new Error("Extension manifest entries.app must be a .js file inside app/");
  }
  if (frontend || view) {
    throw new Error(
      "Extension manifest entries.app cannot be combined with entries.frontend or entries.view",
    );
  }
  if (manifest.permissions === undefined) return;
  if (!Array.isArray(manifest.permissions)) {
    throw new Error("Extension manifest 'permissions' must be an array");
  }
  for (const permission of manifest.permissions) {
    if (!isAppPermission(permission)) {
      throw new Error(`Extension manifest asks for unknown permission '${permission}'`);
    }
  }
}

export function extractFile(zipBuffer: Buffer, filePath: string): Buffer | null {
  const file = findZipEntry(unzipPackage(zipBuffer), filePath);
  return file ? Buffer.from(file) : null;
}

export function extractManifest(zipBuffer: Buffer): ExtensionManifest {
  const files = unzipPackage(zipBuffer);
  const manifestFile = findZipEntry(files, "manifest.json");

  if (!manifestFile) {
    throw new Error("Extension package missing manifest.json");
  }

  const manifestText = Buffer.from(manifestFile).toString("utf-8");
  const manifest = JSON.parse(manifestText) as ExtensionManifest;

  if (!manifest || typeof manifest !== "object") {
    throw new Error("Extension manifest must be a JSON object");
  }
  if (!manifest.id || typeof manifest.id !== "string") {
    throw new Error("Extension manifest missing required 'id' field");
  }
  if (!EXTENSION_ID_PATTERN.test(manifest.id)) {
    throw new Error(
      "Extension manifest 'id' must be lowercase alphanumeric with hyphens (max 64 characters)",
    );
  }
  if (!manifest.name || typeof manifest.name !== "string") {
    throw new Error("Extension manifest missing required 'name' field");
  }
  if (!manifest.version || typeof manifest.version !== "string") {
    throw new Error("Extension manifest missing required 'version' field");
  }
  if (!manifest.entries || typeof manifest.entries !== "object") {
    throw new Error("Extension manifest missing required 'entries' field");
  }

  if (manifest.routes !== undefined) {
    if (!Array.isArray(manifest.routes)) {
      throw new Error("Extension manifest 'routes' must be an array");
    }
    const routePaths = new Set<string>();
    for (const [index, route] of manifest.routes.entries()) {
      if (!route || typeof route !== "object") {
        throw new Error(`Extension manifest route at index ${index} is invalid`);
      }
      if (!route.path || typeof route.path !== "string") {
        throw new Error(
          `Extension manifest route at index ${index} is missing required 'path' field`,
        );
      }
      if (routePaths.has(route.path)) {
        throw new Error(`Extension manifest declares route '${route.path}' twice`);
      }
      routePaths.add(route.path);
      if (route.menuItem?.icon && typeof route.menuItem.icon === "string") {
        route.menuItem.icon = resolveMenuIcon(route.menuItem.icon, files);
        if (!route.menuItem.icon) {
          delete route.menuItem.icon;
        }
      }
    }
  }

  if (manifest.uiComponents !== undefined) {
    if (!Array.isArray(manifest.uiComponents)) {
      throw new Error("Extension manifest 'uiComponents' must be an array");
    }
    const componentTags = new Set<string>();
    for (const [index, comp] of manifest.uiComponents.entries()) {
      if (!comp || typeof comp !== "object") {
        throw new Error(`Extension manifest uiComponent at index ${index} is invalid`);
      }
      if (
        !comp.tag ||
        typeof comp.tag !== "string" ||
        !/^[A-Z][A-Za-z0-9]*$/.test(comp.tag)
      ) {
        throw new Error(
          `Extension manifest uiComponent at index ${index} must have a PascalCase 'tag'`,
        );
      }
      if (!comp.route || typeof comp.route !== "string") {
        throw new Error(
          `Extension manifest uiComponent '${comp.tag}' is missing required 'route' field`,
        );
      }
      if (componentTags.has(comp.tag)) {
        throw new Error(`Extension manifest declares uiComponent '${comp.tag}' twice`);
      }
      componentTags.add(comp.tag);
    }
  }

  if (manifest.jobs !== undefined) {
    if (!Array.isArray(manifest.jobs)) {
      throw new Error("Extension manifest 'jobs' must be an array");
    }
    const jobIds = new Set<string>();
    for (const job of manifest.jobs) {
      if (!job || typeof job !== "object") {
        throw new Error("Extension manifest contains invalid job definition");
      }
      if (!job.id || typeof job.id !== "string") {
        throw new Error("Extension manifest job is missing required 'id' field");
      }
      if (!job.entry || typeof job.entry !== "string") {
        throw new Error(
          `Extension manifest job '${job.id}' is missing required 'entry' field`,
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
    }
  }

  if (manifest.integrations !== undefined) {
    validateIntegrations(manifest);
  }

  validateMcpServers(manifest);
  validateApp(manifest);

  for (const [key, entryPath] of Object.entries(manifest.entries)) {
    if (entryPath && !findZipEntry(files, entryPath)) {
      throw new Error(
        `Extension manifest entries.${key} references '${entryPath}' which is not in the package`,
      );
    }
  }

  const hasRoutes = manifest.routes && manifest.routes.length > 0;
  const hasUiComponents = manifest.uiComponents && manifest.uiComponents.length > 0;
  const hasViewEntry = Boolean(manifest.entries.view || manifest.entries.app);
  if ((hasRoutes || hasUiComponents) && !hasViewEntry) {
    throw new Error(
      "Extension manifest has routes or uiComponents but no entries.view or entries.app — add one or remove them",
    );
  }
  if (hasViewEntry && !hasRoutes && !hasUiComponents) {
    throw new Error(
      "Extension manifest has a view or app entry but no routes or uiComponents — add routes/uiComponents or remove the entry",
    );
  }

  return manifest;
}
