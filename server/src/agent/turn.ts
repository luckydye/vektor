import type { AgentTool, AIProvider, ChatMessage } from "@vektorapp/agent";
import {
  buildCoreAgentSystemPrompt,
  buildTurnContext,
  type SpaceDatabase,
  withSpaceInstructions,
} from "#agent/prompt.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { bash } from "#agent/tools/bash.ts";
import { endVoiceSession } from "#agent/tools/endVoiceSession.ts";
import { generateImage } from "#agent/tools/generateImage.ts";
import { agentTools } from "#agent/tools/index.ts";
import { javascript } from "#agent/tools/javascript.ts";
import { readScreen, type ScreenContext } from "#agent/tools/readScreen.ts";
import { recipes } from "#agent/tools/recipes.ts";
import { webSearch } from "#agent/tools/webSearch.ts";

async function fetchSpaceDatabases(
  apiUrl: string,
  spaceId: string,
  jobToken: string,
): Promise<SpaceDatabase[]> {
  const res = await fetch(
    `${apiUrl.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/documents?type=database&limit=100`,
    { headers: { "X-Job-Token": jobToken } },
  );
  if (!res.ok) throw new Error(`Listing space databases failed: ${res.status}`);
  const data = (await res.json()) as {
    documents: { id: string; properties: { title?: unknown } }[];
  };
  return data.documents.map((doc) => ({
    id: doc.id,
    title: typeof doc.properties.title === "string" ? doc.properties.title : "Untitled",
  }));
}

type AgentDocumentContext = {
  type: string | null;
  readonly: boolean;
};

async function fetchDocumentContext(
  apiUrl: string,
  spaceId: string,
  documentId: string,
  jobToken: string,
): Promise<AgentDocumentContext | null> {
  try {
    const res = await fetch(
      `${apiUrl.replace(/\/$/, "")}/api/v1/spaces/${spaceId}/documents/${encodeURIComponent(documentId)}`,
      { headers: { "X-Job-Token": jobToken } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      document?: { type?: string | null; readonly?: boolean };
    };
    if (!data.document) return null;
    return {
      type: data.document.type ?? null,
      readonly: data.document.readonly === true,
    };
  } catch {
    return null;
  }
}

/** Gathers what the model needs to answer `messages` in a space: its tools, instructions and context. */
export async function prepareVektorTurn(options: {
  config: ToolConfig & { jobToken: string };
  messages: ChatMessage[];
  provider: AIProvider;
  skipDocumentContext?: boolean;
  userProfile?: string;
  timeZone?: string;
  sessionSections?: string;
  spaceSystemPrompt?: string;
  integrationInstructions?: string[];
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
}) {
  const { config, provider } = options;
  const { apiUrl, spaceId, jobToken, allowedTools } = config;
  const documentId = options.skipDocumentContext ? undefined : config.documentId;

  const [document, databases] = await Promise.all([
    documentId ? fetchDocumentContext(apiUrl, spaceId, documentId, jobToken) : null,
    fetchSpaceDatabases(apiUrl, spaceId, jobToken),
  ]);
  const tools: AgentTool[] = [
    ...[javascript, bash, recipes, webSearch].filter(
      (tool) => !allowedTools || allowedTools.includes(tool.name),
    ),
    ...(options.voiceTurn ? [endVoiceSession] : []),
    ...(options.screen ? [readScreen(options.screen, config)] : []),
    ...agentTools(config),
    ...(provider.provider === "integration" && provider.integration === "chatgpt"
      ? [generateImage(provider, config)]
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
    subagents: allowedTools
      ? undefined
      : { instructions: instructions(), context: context([]) },
  };
}
