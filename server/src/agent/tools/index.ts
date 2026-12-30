import type { AgentTool } from "@vektorapp/agent";
import { assertObject } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { ToolInputSchema, VektorTool } from "#agent/toolkit/tool.ts";
import { type ToolWorkspace, toolWorkspace } from "#agent/toolkit/workspace.ts";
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
  return await tool.run(args, config, workspace);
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
