import type { AgentTool } from "@vektorapp/agent";
import { spaceRequest } from "#agent/toolkit/api.ts";
import { assertObject } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { ToolInputSchema, VektorTool } from "#agent/toolkit/tool.ts";
import { type ToolWorkspace, toolWorkspace } from "#agent/toolkit/workspace.ts";
import type { ChatDocumentChange } from "#core/types.ts";
import { archiveBot } from "./archiveBot.ts";
import { commitFiles } from "./commitFiles.ts";
import { connectIntegrationTool } from "./connectIntegration.ts";
import { createAgentTrigger } from "./createAgentTrigger.ts";
import { deleteAgentTrigger } from "./deleteAgentTrigger.ts";
import { deleteDocument } from "./deleteDocument.ts";
import { deleteWorkflowSchedule } from "./deleteWorkflowSchedule.ts";
import { directMessage } from "./directMessage.ts";
import { editCanvas } from "./editCanvas.ts";
import { editDocument } from "./editDocument.ts";
import { inspectModel } from "./inspectModel.ts";
import { integrationApiRequest } from "./integrationApiRequest.ts";
import { listAgentTriggers } from "./listAgentTriggers.ts";
import { listBots } from "./listBots.ts";
import { listExtensions } from "./listExtensions.ts";
import { listSeries } from "./listSeries.ts";
import { listWorkflowSchedules } from "./listWorkflowSchedules.ts";
import { proposeRoleUpdate } from "./proposeRoleUpdate.ts";
import { querySeries } from "./querySeries.ts";
import { readCanvas } from "./readCanvas.ts";
import { readChat } from "./readChat.ts";
import { readDocument } from "./readDocument.ts";
import { readFile } from "./readFile.ts";
import { readRepository } from "./readRepository.ts";
import { recipes } from "./recipes.ts";
import { removeBot } from "./removeBot.ts";
import { requestApprovalTool } from "./requestApproval.ts";
import { restoreBot } from "./restoreBot.ts";
import { runExtensionJob } from "./runExtensionJob.ts";
import { runWorkflow } from "./runWorkflow.ts";
import { scheduleWorkflow } from "./scheduleWorkflow.ts";
import { scoreCandidates } from "./scoreCandidates.ts";
import { searchDocuments } from "./searchDocuments.ts";
import { sendBotMessage } from "./sendBotMessage.ts";
import { spawnBot } from "./spawnBot.ts";
import { updateDocumentProperties } from "./updateDocumentProperties.ts";
import { uploadArtifact } from "./uploadArtifact.ts";
import { viewCanvas } from "./viewCanvas.ts";
import { webSearch } from "./webSearch.ts";
import { workflowRuns } from "./workflowRuns.ts";
import { writeDocument } from "./writeDocument.ts";

/**
 * The tools every client gets, in the order the model sees them. The other files here
 * are tools only Vektor's own agent has; `setup.ts` adds those.
 */
const vektorTools: VektorTool[] = [
  recipes,
  webSearch,
  searchDocuments,
  readDocument,
  readFile,
  writeDocument,
  editDocument,
  readCanvas,
  editCanvas,
  viewCanvas,
  inspectModel,
  readRepository,
  commitFiles,
  deleteDocument,
  updateDocumentProperties,
  uploadArtifact,
  runWorkflow,
  workflowRuns,
  listSeries,
  querySeries,
  listExtensions,
  runExtensionJob,
  readChat,
  createAgentTrigger,
  proposeRoleUpdate,
  scoreCandidates,
  directMessage,
  listBots,
  sendBotMessage,
  spawnBot,
  archiveBot,
  restoreBot,
  removeBot,
  listAgentTriggers,
  deleteAgentTrigger,
  scheduleWorkflow,
  listWorkflowSchedules,
  deleteWorkflowSchedule,
  integrationApiRequest,
  requestApprovalTool,
  connectIntegrationTool,
];

function availableTools(config: ToolConfig): VektorTool[] {
  return vektorTools.filter(
    ({ name, available }) =>
      (!config.allowedTools || config.allowedTools.includes(name)) &&
      (!available || available(config)),
  );
}

function inputSchema(tool: VektorTool, config: ToolConfig): ToolInputSchema {
  const schema =
    typeof tool.inputSchema === "function" ? tool.inputSchema(config) : tool.inputSchema;
  if (!config.spaces) return schema;
  const space = {
    type: "string",
    description: `Id of the space to act in (default ${config.spaceId}).`,
  };
  return { ...schema, properties: { ...schema.properties, space } };
}

export function listTools(config: ToolConfig) {
  return availableTools(config).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: inputSchema(tool, config),
  }));
}

function inSpace(config: ToolConfig, spaceId: unknown): ToolConfig {
  const space = config.spaces?.find((candidate) => candidate.id === spaceId);
  if (!space) {
    throw new Error(
      `Unknown space "${String(spaceId)}". Available: ${(config.spaces ?? []).map((s) => s.id).join(", ") || config.spaceId}`,
    );
  }
  return {
    ...config,
    spaceId: space.id,
    jobToken: space.jobToken,
    documentId: undefined,
  };
}

const DOCUMENT_CHANGING_TOOLS = new Set([
  "write_document",
  "edit_document",
  "edit_canvas",
  "update_document_properties",
  "commit_files",
]);

const DOCUMENT_REFERENCE_TOOLS = new Set([
  ...DOCUMENT_CHANGING_TOOLS,
  "read_document",
  "search_documents",
  "read_canvas",
]);

function propertyText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const items = value
      .map((item) => propertyText(item))
      .filter((item): item is string => item !== undefined);
    return items.length ? items.join(", ") : undefined;
  }
  if (value && typeof value === "object" && "value" in value) {
    return propertyText((value as { value: unknown }).value);
  }
  return undefined;
}

function normalizePropertyPatch(
  raw: unknown,
): Record<string, string | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const normalized: Record<string, string | null> = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("_")) continue;
    if (value === null) {
      normalized[key] = null;
      hasAny = true;
      continue;
    }
    const text = propertyText(value);
    normalized[key] = text ?? null;
    hasAny = true;
  }
  return hasAny ? normalized : undefined;
}

function collectKnownDocuments(
  value: unknown,
  found: Map<string, { title?: string; slug?: string }>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectKnownDocuments(item, found);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.id === "string") {
    const properties = record.properties as Record<string, unknown> | undefined;
    const title = propertyText(properties?.title) ?? propertyText(record.title);
    const slug = typeof record.slug === "string" ? record.slug : undefined;
    if (title || slug) {
      const earlier = found.get(record.id);
      found.set(record.id, {
        title: title ?? earlier?.title,
        slug: slug ?? earlier?.slug,
      });
    }
  }
  for (const child of Object.values(record)) collectKnownDocuments(child, found);
}

async function reportDocumentChange(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  config: ToolConfig,
): Promise<void> {
  if (DOCUMENT_REFERENCE_TOOLS.has(name) && config.knownDocuments) {
    collectKnownDocuments(result, config.knownDocuments);
  }
  if (!DOCUMENT_CHANGING_TOOLS.has(name) || !config.onDocumentChange) return;

  const mentioned = new Map<string, { title?: string; slug?: string }>();
  collectKnownDocuments(result, mentioned);

  const argId = typeof args.documentId === "string" ? args.documentId.trim() : "";
  const resultRecord =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;
  const resultId =
    resultRecord && typeof resultRecord.id === "string" ? resultRecord.id : undefined;
  const documentId = argId || resultId || mentioned.keys().next().value;
  if (!documentId) return;

  const properties =
    name === "update_document_properties"
      ? normalizePropertyPatch(args.properties)
      : undefined;
  const argTitle =
    propertyText(args.title) ??
    (args.properties &&
    typeof args.properties === "object" &&
    !Array.isArray(args.properties)
      ? propertyText((args.properties as Record<string, unknown>).title)
      : undefined);
  const reported = mentioned.get(documentId);
  const cached = config.knownDocuments?.get(documentId);
  const resultSlug =
    resultRecord && typeof resultRecord.slug === "string"
      ? resultRecord.slug
      : undefined;

  let title = reported?.title ?? argTitle ?? cached?.title;
  let slug = reported?.slug ?? resultSlug ?? cached?.slug;

  if (!title) {
    try {
      const fetched = await spaceRequest<{
        document?: { properties?: Record<string, unknown>; slug?: string | null };
      }>(config, `/documents/${encodeURIComponent(documentId)}`);
      const doc = fetched?.document;
      if (doc) {
        title = propertyText(doc.properties?.title);
        slug = slug ?? (typeof doc.slug === "string" ? doc.slug : undefined);
      }
    } catch {
      // Best-effort title lookup; never fail the tool call.
    }
  }

  if (config.knownDocuments && (title || slug)) {
    config.knownDocuments.set(documentId, {
      title: title ?? cached?.title,
      slug: slug ?? cached?.slug,
    });
  }

  const change: ChatDocumentChange = {
    id: documentId,
    ...(title ? { title } : {}),
    ...(slug ? { slug } : {}),
    ...(properties ? { properties } : {}),
  };
  config.onDocumentChange(change);
}

export async function callTool(
  baseConfig: ToolConfig,
  name: string,
  rawArgs: unknown,
  workspace?: ToolWorkspace,
): Promise<unknown> {
  const { space, ...args } = assertObject(rawArgs ?? {}, "tool arguments");
  const config = space === undefined ? baseConfig : inSpace(baseConfig, space);
  const tool = vektorTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (!availableTools(config).includes(tool)) {
    throw new Error(`The ${name} tool is not available in this context`);
  }
  const result = await tool.run(args, config, workspace);
  await reportDocumentChange(name, args, result, config);
  return result;
}

export function agentTools(config: ToolConfig): AgentTool[] {
  return availableTools(config).map((tool) => {
    const { name, description, maxResultChars, stream } = tool;
    const definition = {
      name,
      description,
      parameters: inputSchema(tool, config),
      maxResultChars,
    };
    // A streamed call starts before its `space` argument is known.
    if (stream && !config.spaces) {
      return { ...definition, stream: ({ signal }) => stream(config, signal) };
    }
    return {
      ...definition,
      run: (args, { workspace: { bash } }) =>
        callTool(
          config,
          name,
          args,
          toolWorkspace(bash.fs, () => bash.getCwd()),
        ),
    };
  });
}
