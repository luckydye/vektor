import type {
  AgentTool,
  ChatMessage,
  ScriptVm,
  WorkspaceOptions,
} from "@vektorapp/agent";
import type { AgentHost, IntegrationAgentCommand } from "#agent/agent.ts";
import { getRecipe } from "#agent/recipes/recipes.ts";
import { spaceRequest } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { bash, bashCommands } from "#agent/tools/bash.ts";
import {
  type ConnectOffer,
  connectIntegration,
} from "#agent/tools/connectIntegration.ts";
import { endVoiceSession } from "#agent/tools/endVoiceSession.ts";
import { generateImage } from "#agent/tools/generateImage.ts";
import { agentTools } from "#agent/tools/index.ts";
import { javascript, javascriptFunctions } from "#agent/tools/javascript.ts";
import { readScreen, type ScreenContext } from "#agent/tools/readScreen.ts";
import { recipes } from "#agent/tools/recipes.ts";
import { type AskApproval, requestApproval } from "#agent/tools/requestApproval.ts";
import { type RunnerAgent, runRunnerAgent } from "#agent/tools/runRunnerAgent.ts";
import { type SubagentThreads, subagentTools } from "#agent/tools/subagents.ts";
import { webSearch } from "#agent/tools/webSearch.ts";
import type { ImageProvider } from "#integrations/aiConfig.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import systemPromptRaw from "./system-prompt.txt" with { type: "text" };

/** Gathers what the model needs to answer `messages` in a space: its tools, instructions and context. */
export async function prepareVektorTurn(options: {
  config: ToolConfig;
  messages: ChatMessage[];
  imageProvider: ImageProvider | null;
  skipDocumentContext?: boolean;
  userProfile?: string;
  timeZone?: string;
  sessionSections?: string;
  spaceSystemPrompt?: string;
  integrationInstructions?: string[];
  mcpTools: AgentTool[];
  connectOffers: ConnectOffer[];
  /** Null where nobody could answer. */
  askApproval: AskApproval | null;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
  runnerAgent?: RunnerAgent;
  /** Null for no subagents; left out, they work within the turn and end with it. */
  subagents?: SubagentThreads | null;
}) {
  const { config, imageProvider, mcpTools, connectOffers, askApproval, runnerAgent } =
    options;
  const { allowedTools } = config;
  const documentId = options.skipDocumentContext ? undefined : config.documentId;

  const [document, databases] = await Promise.all([
    documentId ? fetchCurrentDocument(config, documentId) : null,
    fetchSpaceDatabases(config),
  ]);
  const tools: AgentTool[] = [
    ...[javascript, bash, recipes, webSearch, ...mcpTools].filter(
      (tool) => !allowedTools || allowedTools.includes(tool.name),
    ),
    ...(askApproval && !allowedTools ? [requestApproval(askApproval)] : []),
    ...(connectOffers.length && !allowedTools ? [connectIntegration(connectOffers)] : []),
    ...(runnerAgent ? [runRunnerAgent(runnerAgent)] : []),
    ...(options.subagents && !allowedTools ? subagentTools(options.subagents) : []),
    ...(options.voiceTurn ? [endVoiceSession] : []),
    ...(options.screen ? [readScreen(options.screen, config)] : []),
    ...agentTools(config),
    ...(imageProvider && (!allowedTools || allowedTools.includes("generate_image"))
      ? [generateImage(imageProvider, config)]
      : []),
  ];

  const systemPrompt = [
    buildCoreAgentSystemPrompt(
      options.integrationInstructions ?? [],
      databases,
      options.userProfile,
    ),
    ...(options.voiceContext ? [`## Voice Turn\n${options.voiceContext}`] : []),
  ].join("\n\n");
  const instructions = (sections?: string) =>
    withSpaceInstructions(
      sections ? `${systemPrompt}\n\n${sections}` : systemPrompt,
      options.spaceSystemPrompt,
    );
  const context = (history: ChatMessage[]) =>
    buildTurnContext(
      history,
      options.timeZone ?? "UTC",
      documentId,
      document?.type,
      document?.readonly,
    );
  return {
    tools,
    instructions: instructions(options.sessionSections),
    context: context(options.messages),
    subagents:
      allowedTools || options.subagents !== undefined
        ? undefined
        : { instructions: instructions(), context: context([]) },
  };
}

/** What Vektor adds to an agent's shell and scripts. */
export function vektorWorkspace(
  configRef: { current: ToolConfig },
  options: {
    fetch: SafeFetch;
    /** Runs the scripts agents write. */
    vm: () => Promise<ScriptVm>;
    host: Pick<AgentHost, "runIntegrationCommand">;
    userId: string | null;
    integrationCommands: IntegrationAgentCommand[];
  },
): WorkspaceOptions {
  return {
    fetch: options.fetch,
    commands: bashCommands(configRef, options),
    javascript: { vm: options.vm, functions: javascriptFunctions(configRef) },
  };
}

async function fetchSpaceDatabases(config: ToolConfig): Promise<SpaceDatabase[]> {
  const { documents } = await spaceRequest<{
    documents: { id: string; properties: { title?: unknown } }[];
  }>(config, "/documents", { query: { type: "database", limit: 100 } });
  return documents.map(({ id, properties: { title } }) => ({
    id,
    title: typeof title === "string" ? title : "Untitled",
  }));
}

type CurrentDocument = { type?: string | null; readonly?: boolean };

async function fetchCurrentDocument(
  config: ToolConfig,
  documentId: string,
): Promise<CurrentDocument | null> {
  try {
    const { document } = await spaceRequest<{ document: CurrentDocument }>(
      config,
      `/documents/${encodeURIComponent(documentId)}`,
    );
    return document;
  } catch {
    return null;
  }
}

function describeNow(timeZone: string): string {
  const now = new Date();
  const weekday = now.toLocaleDateString("en-US", { weekday: "long", timeZone });
  const date = now.toLocaleDateString("en-CA", { timeZone });
  const time = now.toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  });
  const offset = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  })
    .formatToParts(now)
    .find((part) => part.type === "timeZoneName")?.value;
  return `It is ${weekday}, ${date} ${time} in the user's time zone ${timeZone} (${offset}), epoch ms ${now.getTime()}; give times in it.`;
}

type SpaceDatabase = { id: string; title: string };

function buildCoreAgentSystemPrompt(
  integrationInstructions: string[],
  databases: SpaceDatabase[],
  userProfile?: string,
) {
  const integrationLines =
    integrationInstructions.length > 0
      ? `\n## Integrations\n${integrationInstructions.map((line) => `- ${line}\n`).join("")}`
      : "";
  const databaseLines =
    databases.length > 0
      ? `\n## Databases in this space\n${databases.map((db) => `- ${db.title} (\`${db.id}\`)\n`).join("")}`
      : "";
  return `${systemPromptRaw}${integrationLines}${databaseLines}${userProfile ? `\n\n## User Profile\n${userProfile}` : ""}`;
}

const spaceInstructionsHeader = "\n\n## Space Instructions\n";

function withSpaceInstructions(systemPrompt: string, instructions?: string): string {
  const trimmed = instructions?.trim();
  return trimmed ? `${systemPrompt}${spaceInstructionsHeader}${trimmed}` : systemPrompt;
}

const turnContextHeader = "Context for this message, from Vektor:\n";
const unchangedDocumentNote =
  "\n## Current document\n- Unchanged; see the earlier context.";

function buildTurnContext(
  history: ChatMessage[],
  timeZone: string,
  documentId?: string,
  documentType?: string | null,
  documentReadonly?: boolean,
): string {
  const section = documentEditingSection(documentId, documentType, documentReadonly);
  const lastStated = history.findLast(
    (m) =>
      m.role === "user" &&
      m.content?.startsWith(turnContextHeader) &&
      !m.content.endsWith(unchangedDocumentNote),
  );
  const repeated = section !== "" && lastStated?.content?.endsWith(section);
  return `${turnContextHeader}${describeNow(timeZone)}${repeated ? unchangedDocumentNote : section}`;
}

function recipeForDocumentType(documentType?: string | null): string {
  if (documentType === "canvas") return "canvas";
  if (documentType === "database" || documentType === "record") return "database";
  return "edit-text";
}

function documentEditingSection(
  documentId?: string,
  documentType?: string | null,
  documentReadonly?: boolean,
): string {
  if (!documentId) return "";

  if (documentReadonly) {
    const typeDescription = documentType ? ` (type "${documentType}")` : "";
    return `
## Current document
- The current document is read-only${typeDescription} and cannot be edited.
  If the user asks to change it, explain that it is read-only.`;
  }

  const recipeName = recipeForDocumentType(documentType);
  const recipe = getRecipe(recipeName);
  const mutationInstructions =
    documentType === "canvas"
      ? `- To change it, use \`edit_canvas\` with documentId \`${documentId}\`. Read elements with \`read_canvas\`; \`edit_canvas\` returns a preview of the change, and \`view_canvas\` renders any detail you need to inspect.`
      : documentType === "database" || documentType === "record"
        ? `- Its data lives in properties: change columns (the database's \`_schema\`) and cells (a row's properties) with \`update_document_properties\`, never with \`edit_document\`.`
        : `- To change it, ALWAYS use \`edit_document\` with documentId \`${documentId}\`.`;

  return `
## Editing the current document
- "this document" / "the page" = document ID \`${documentId}\`. Read it first with \`get_current_document\`.
${mutationInstructions}
${
  recipe
    ? `- Playbook (\`recipes\` tool, name: "${recipeName}"):\n${recipe.body
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n")}`
    : ""
}`;
}
