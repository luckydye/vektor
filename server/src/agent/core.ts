import { Bash } from "just-bash";
import { StreamedCanvasEdit } from "#agent/canvasEditStream.ts";
import {
  type AgentSpace,
  type ScreenContext,
  callTool as callVektorTool,
  isToolImage,
  listTools as listVektorTools,
  toolWorkspace,
  uploadFile,
  type VektorMcpConfig,
} from "#agent/tools.ts";
import type { AIProvider, ChatMessage } from "#ai/types.ts";
import type { ToolCallDelta } from "#ai/utils.ts";
import type { PdfReader } from "#files/pdf.ts";
import { getAIProvider } from "#integrations/aiConfig.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { CodeVm } from "./code.ts";
import { htmlTableToCsvCommand, htmlToCsvCommand } from "./commands/htmlToCsv.ts";
import { integrationCommand } from "./commands/integration.ts";
import systemPromptRaw from "./commands/recipes/system-prompt.txt" with { type: "text" };
import { getRecipe, queryRecipes } from "./commands/recipes.ts";
import { createSandboxFetch } from "./commands/sandboxFetch.ts";
import { vektorCommand } from "./commands/vektor.ts";
import { unzipCommand, zipCommand, zipinfoCommand } from "./commands/zip.ts";
import { generateImage, generateImageTool } from "./imageGeneration.ts";
import type { IntegrationAgentCommand, IntegrationAgentSurface } from "./integrations.ts";
import { callModel, type SettleAITokens } from "./model.ts";
import { type AgentLink, createSubagentHub } from "./subagents.ts";
import { AgentTurnError } from "./turnError.ts";
import { webSearch, webSearchTool } from "./webSearch.ts";

export type AgentResult = {
  content: string;
  stopReason: string;
  messages: ChatMessage[];
  shellSnapshot?: string | null;
};

export type AgentTurnSetup = {
  model: string;
  systemPrompt: string;
  tools: unknown[];
};

export interface AgentHost {
  reserveAITokens(spaceId: string, inputTokens: number): Promise<SettleAITokens>;
  runIntegrationCommand(request: {
    command: IntegrationAgentCommand;
    spaceId: string;
    userId: string | null;
    args: string[];
  }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

type AgentShellBootstrap = {
  cwd?: string;
  env?: Record<string, string>;
  integrationCommands?: IntegrationAgentCommand[];
  userId?: string | null;
  host?: AgentHost;
};

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "status"; text: string }
  | {
      type: "tool_call";
      toolCallId: string;
      toolName: string;
      toolArguments: string;
    }
  | {
      type: "tool_result";
      toolCallId: string;
      toolName: string;
      content: string;
      isError: boolean;
    }
  | { type: "screen"; sessionId: string; runner: string; task: string };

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

async function prepareAgentTurn(options: {
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  documentType?: string | null;
  documentReadonly?: boolean;
  skipDocumentContext?: boolean;
  connectedProviders?: string[];
  userProfile?: string;
  timeZone?: string;
  jobToken: string;
  spaces?: AgentSpace[];
  fetch: SafeFetch;
  pdf: PdfReader;
  integrationSurface: IntegrationAgentSurface;
  subagentTools?: object[];
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
}) {
  const {
    apiUrl,
    spaceId,
    documentId,
    connectedProviders,
    userProfile,
    jobToken,
    spaces,
  } = options;

  let documentType = options.documentType;
  let documentReadonly = options.documentReadonly;
  if (
    !options.skipDocumentContext &&
    documentId &&
    (documentType === undefined || documentReadonly === undefined)
  ) {
    const documentContext = await fetchDocumentContext(
      apiUrl,
      spaceId,
      documentId,
      jobToken,
    );
    if (documentType === undefined) {
      documentType = documentContext?.type;
    }
    if (documentReadonly === undefined) {
      documentReadonly = documentContext?.readonly;
    }
  }

  const mcpConfig: VektorMcpConfig = {
    fetch: options.fetch,
    pdf: options.pdf,
    apiUrl,
    spaceId,
    jobToken,
    documentId,
    connectedProviders,
    spaces,
    allowedTools: options.allowedTools,
    idAliases: options.idAliases,
  };
  const { integrationSurface } = options;
  const [vektorTools, databases] = await Promise.all([
    listVektorTools(mcpConfig),
    fetchSpaceDatabases(apiUrl, spaceId, jobToken),
  ]);
  const vektorToolNames = new Set(vektorTools.map((tool) => tool.name));
  const allowed = options.allowedTools ? new Set(options.allowedTools) : null;
  const allow = (name: string) => !allowed || allowed.has(name);
  const tools = [
    ...(allow("javascript")
      ? [
          {
            type: "function",
            function: {
              name: "javascript",
              description:
                "Run JavaScript in a sandbox to transform data or script tool calls. Top-level await works; " +
                "`return` a value to get it back as the result. Globals: `input` (the optional input value), " +
                "`vektor(name, args)` calls any Vektor tool, `fetch` makes safe HTTP requests and returns " +
                "`text()`, `json()`, `bytes()` or `arrayBuffer()`, and the bash workspace is available through " +
                "`readFile`/`writeFile` (UTF-8 text), `readBytes`/`writeBytes` (binary `Uint8Array`), " +
                "`listFiles`, `exists` and `fileInfo`, plus `zlib.inflate` for zlib-wrapped bytes. Check " +
                "`fileInfo` before reading a large file. All helpers " +
                "are async, so await them. Large return values are summarized instead of being put in context; " +
                "write full results to a file. The VM is reused for this chat to avoid cold starts, but calls " +
                "are isolated: `globalThis` is read-only and local state does not carry over. Pass data with " +
                "`input` or files. No imports, require, node or bun built-ins. Use this instead of shell " +
                "pipelines for any JSON, binary or HTTP data work beyond a one-line `jq` filter; the `code` " +
                "recipe has examples.",
              parameters: {
                type: "object",
                properties: {
                  code: {
                    type: "string",
                    description:
                      "JavaScript source. Use `await` and `return`; write files with `writeFile` when the result is large.",
                  },
                  input: {
                    type: ["object", "array", "string", "number", "boolean", "null"],
                    description:
                      "Optional JSON value available as `input` in the script. Prefer `vektor` for data that is already in Vektor.",
                  },
                },
                required: ["code"],
              },
            },
          },
        ]
      : []),
    ...(allow("bash")
      ? [
          {
            type: "function",
            function: {
              name: "bash",
              description:
                "Run a command in a sandboxed bash with an in-memory filesystem and network access. " +
                "It has no node, python or PDF utilities. " +
                "Besides the usual utilities it has vektor (every Vektor tool, plus upload, commit and extension subcommands), curl, jq, zip/unzip/zipinfo, html-to-markdown, and the connected integrations' commands. " +
                "Output past about 6000 characters is cut in the middle.",
              parameters: {
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command"],
              },
            },
          },
        ]
      : []),
    ...(allow("recipes")
      ? [
          {
            type: "function",
            function: {
              name: "recipes",
              description:
                "List, search, or fetch a step-by-step playbook for a common task (editing " +
                "documents, canvases, workflows, uploads, etc). Call with no arguments to list " +
                "all recipes.",
              parameters: {
                type: "object",
                properties: {
                  name: {
                    type: "string",
                    description: 'Exact recipe name to fetch, e.g. "canvas".',
                  },
                  search: {
                    type: "string",
                    description: "Search terms to find a recipe by keyword.",
                  },
                },
              },
            },
          },
        ]
      : []),
    ...(allow(webSearchTool.function.name) ? [webSearchTool] : []),
    ...(allowed ? [] : (options.subagentTools ?? [])),
    ...(options.voiceTurn
      ? [
          {
            type: "function",
            function: {
              name: "end_voice_session",
              description:
                "End the voice conversation. REQUIRED whenever the user says goodbye in any language, " +
                "thanks and is done, or asks to stop. Put the short goodbye to say aloud in `goodbye`; " +
                "the session ends right after it is spoken. Without this call the microphone keeps " +
                "listening for another turn.",
              parameters: {
                type: "object",
                properties: {
                  goodbye: {
                    type: "string",
                    description: "The short farewell to say aloud to the user, in their language.",
                  },
                },
                required: ["goodbye"],
              },
            },
          },
        ]
      : []),
    ...(options.screen
      ? [
          {
            type: "function",
            function: {
              name: "read_screen",
              description:
                "See what is on the user's phone screen right now (the app behind the assistant overlay): " +
                "its visible text and a screenshot. Call it when the request refers to what the user is " +
                "looking at, such as 'what does this say', 'this page', or 'add this to Vektor'.",
              parameters: { type: "object", properties: {} },
            },
          },
        ]
      : []),
    ...vektorTools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    })),
  ];

  const baseSystemPrompt = buildCoreAgentSystemPrompt(
    integrationSurface.instructions,
    databases,
    userProfile,
  );
  const systemPrompt = options.voiceContext
    ? `${baseSystemPrompt}\n\n## Voice Turn\n${options.voiceContext}`
    : baseSystemPrompt;
  const turnContext = buildTurnContext(
    options.messages,
    options.timeZone ?? "UTC",
    options.skipDocumentContext ? undefined : documentId,
    documentType,
    documentReadonly,
  );
  return {
    systemPrompt,
    turnContext,
    tools,
    mcpConfig,
    integrationSurface,
    vektorToolNames,
  };
}

export async function runAgentPrompt(options: {
  chatId?: string;
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  documentType?: string | null;
  documentReadonly?: boolean;
  skipDocumentContext?: boolean;
  connectedProviders?: string[];
  userProfile?: string;
  timeZone?: string;
  sessionSections?: string;
  spaceSystemPrompt?: string;
  userId?: string | null;
  jobToken: string;
  spaces?: AgentSpace[];
  integrationSurface?: IntegrationAgentSurface;
  allowedTools?: readonly string[];
  idAliases?: Record<string, string>;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
  host?: AgentHost;
  fetch: SafeFetch;
  pdf: PdfReader;
  bash?: Bash;
  codeVm?: CodeVm;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void | Promise<void>;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  modelCaller?: (
    options: Omit<Parameters<typeof callModel>[0], "reserveAITokens" | "fetch">,
  ) => ReturnType<typeof callModel>;
  provider?: AIProvider;
  onSetup?: (setup: AgentTurnSetup) => void;
  onStep?: (messages: ChatMessage[]) => void | Promise<void>;
  link?: AgentLink;
}): Promise<AgentResult> {
  const { messages, spaceId, bash: providedBash, signal, onChunk, onEvent } = options;

  const provider = options.provider ?? getAIProvider();
  const runSessionId = crypto.randomUUID();
  const { host, fetch } = options;
  const modelCaller =
    options.modelCaller ??
    ((
      callOptions: Omit<Parameters<typeof callModel>[0], "reserveAITokens" | "fetch">,
    ) => {
      if (!host) throw new Error("runAgentPrompt needs a host to call the model");
      return callModel({
        ...callOptions,
        sessionId: options.chatId ?? runSessionId,
        fetch,
        reserveAITokens: (inputTokens) => host.reserveAITokens(spaceId, inputTokens),
      });
    });

  const hub = options.link
    ? undefined
    : createSubagentHub((task, subagentSignal, subagentLink) =>
        runAgentPrompt({
          ...options,
          messages: [{ role: "user", content: task }],
          sessionSections: undefined,
          bash: undefined,
          codeVm: undefined,
          onChunk: undefined,
          onEvent: undefined,
          onSetup: undefined,
          onStep: undefined,
          signal: subagentSignal,
          link: subagentLink,
        }).then((result) => result.content),
      );
  const link = (options.link ?? hub?.parent) as AgentLink;

  const prepared = await prepareAgentTurn({
    ...options,
    integrationSurface: options.integrationSurface ?? { instructions: [], commands: [] },
    subagentTools: link.tools,
  });
  const { turnContext, mcpConfig, integrationSurface, vektorToolNames } = prepared;
  const imageProvider =
    provider.provider === "integration" && provider.integration === "chatgpt"
      ? provider
      : undefined;
  const tools = imageProvider ? [...prepared.tools, generateImageTool] : prepared.tools;
  const systemPrompt = withSpaceInstructions(
    options.sessionSections
      ? `${prepared.systemPrompt}\n\n${options.sessionSections}`
      : prepared.systemPrompt,
    options.spaceSystemPrompt,
  );
  options.onSetup?.({ model: provider.model, systemPrompt, tools });
  const bash =
    providedBash ??
    createAgentShell({ current: mcpConfig }, fetch, {
      integrationCommands: integrationSurface.commands,
      userId: options.userId,
      host,
    });
  const workspace = toolWorkspace(bash.fs, () => bash.getCwd());
  const codeVm =
    options.codeVm ?? new CodeVm({ bash, config: { current: mcpConfig }, fetch });
  const agentMessages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...messages,
    { role: "user", content: turnContext },
  ];
  const allChunks: string[] = [];
  let emptyResponseRetries = 0;
  const maxEmptyResponseRetries = 2;
  const activeCanvasEdits = new Set<StreamedCanvasEdit>();
  const canEditCanvas =
    vektorToolNames.has("edit_canvas") &&
    (!mcpConfig.allowedTools || mcpConfig.allowedTools.includes("edit_canvas"));

  const turnMessages = () =>
    agentMessages
      .slice(1 + messages.length)
      .filter((m) => m.role !== "assistant" || m.content?.trim() || m.tool_calls?.length)
      .map(({ images, ...m }) => (m.imageAttachments ? m : { ...m, images }));

  try {
    while (true) {
      const incoming = link.drain();
      if (incoming) agentMessages.push({ role: "user", content: incoming });
      const toolDeltas = new Map<
        number,
        { name: string; args: string; handle?: StreamedCanvasEdit }
      >();
      const onToolCallDelta = (delta: ToolCallDelta) => {
        let state = toolDeltas.get(delta.index);
        if (!state) {
          state = { name: "", args: "" };
          toolDeltas.set(delta.index, state);
        }
        if (delta.name !== undefined) state.name = delta.name;
        if (delta.argumentsDelta) state.args += delta.argumentsDelta;
        if (!state.handle && state.name === "edit_canvas" && canEditCanvas) {
          const handle = new StreamedCanvasEdit(mcpConfig, signal);
          state.handle = handle;
          activeCanvasEdits.add(handle);
          if (state.args) handle.push(state.args);
        } else if (state.handle && delta.argumentsDelta) {
          state.handle.push(delta.argumentsDelta);
        }
      };
      const { message, finishReason } = await modelCaller({
        spaceId,
        provider,
        messages: agentMessages,
        tools,
        signal,
        onText: async (text) => {
          allChunks.push(text);
          await onEvent?.({ type: "text", text });
          await onChunk?.(text);
        },
        onThinking: async (text) => {
          await onEvent?.({ type: "thinking", text });
        },
        onToolCallDelta,
      });

      agentMessages.push(message);

      if (!message.tool_calls?.length) {
        if (!message.content?.trim()) {
          if (emptyResponseRetries >= maxEmptyResponseRetries) {
            throw new Error(
              `The model returned an empty response ${maxEmptyResponseRetries + 1} times.`,
            );
          }
          emptyResponseRetries += 1;
          await onEvent?.({
            type: "status",
            text: "Model planned an action but emitted no tool call; retrying.",
          });
          agentMessages.push({
            role: "user",
            content:
              "Continue the requested task now. Use the structured tools and javascript for Vektor and filesystem work, and bash for commands; do not only describe or plan the action. Otherwise provide a visible answer.",
          });
          continue;
        }
        return {
          content: allChunks.join(""),
          stopReason: finishReason,
          messages: turnMessages(),
        };
      }

      emptyResponseRetries = 0;

      const images: ChatMessage[] = [];
      let voiceEnded = false;
      let voiceEndText: string | null = null;
      for (let toolIndex = 0; toolIndex < message.tool_calls.length; toolIndex++) {
        const toolCall = message.tool_calls[toolIndex]!;
        await onEvent?.({
          type: "tool_call",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          toolArguments: toolCall.function.arguments,
        });

        let result: unknown;
        let isError = false;
        let handled = false;
        let streamedFinalized = false;
        let streamed = toolDeltas.get(toolIndex)?.handle;
        try {
          if (toolCall.function.name === "edit_canvas" && canEditCanvas) {
            if (!streamed) {
              streamed = new StreamedCanvasEdit(mcpConfig, signal);
              activeCanvasEdits.add(streamed);
            }
            const finalized = await streamed.finalize(toolCall.function.arguments);
            streamedFinalized = true;
            activeCanvasEdits.delete(streamed);
            result = finalized.result;
            isError = finalized.isError;
            handled = true;
          }
          if (!handled) {
          const args = JSON.parse(toolCall.function.arguments || "{}") as unknown;
          const record = (args && typeof args === "object" ? args : {}) as Record<
            string,
            unknown
          >;

          if (toolCall.function.name === "bash") {
            const command = record.command;
            if (typeof command !== "string" || !command.trim()) {
              throw new Error('bash requires a non-empty "command".');
            }
            const res = await bash.exec(command, { signal });
            const stdout = res.stdout.trim();
            const stderr = res.stderr.trim();
            const output = [stdout, stderr ? `stderr: ${stderr}` : ""]
              .filter(Boolean)
              .join("\n");
            if (res.exitCode !== 0) {
              result =
                output ||
                `Command failed with exit code ${res.exitCode}. Command may have redirected stderr or command may not exist.`;
            } else {
              result = output || "(no output)";
            }
            isError = res.exitCode !== 0;
          } else if (toolCall.function.name === "javascript") {
            const code = record.code;
            if (typeof code !== "string" || !code.trim()) {
              throw new Error('javascript requires a non-empty "code".');
            }
            result = await codeVm.eval(code, record.input, signal);
          } else if (toolCall.function.name === "recipes") {
            const name = record.name;
            const search = record.search;
            if (name !== undefined && typeof name !== "string") {
              throw new Error('recipes "name" must be a string.');
            }
            if (search !== undefined && typeof search !== "string") {
              throw new Error('recipes "search" must be a string.');
            }
            result = queryRecipes({ name, search });
          } else if (link.handles(toolCall.function.name)) {
            result = await link.call(toolCall.function.name, record);
          } else if (toolCall.function.name === "end_voice_session" && options.voiceTurn) {
            voiceEnded = true;
            const goodbye = typeof record.goodbye === "string" ? record.goodbye.trim() : "";
            voiceEndText = goodbye || null;
            result = "The voice session ended.";
          } else if (toolCall.function.name === "read_screen" && options.screen) {
            const screen = options.screen;
            const text = screen.text?.trim();
            if (screen.image) {
              const extension =
                screen.image.mediaType === "image/png"
                  ? "png"
                  : screen.image.mediaType === "image/webp"
                    ? "webp"
                    : screen.image.mediaType === "image/gif"
                      ? "gif"
                      : "jpg";
              const uploaded = (await uploadFile(mcpConfig, {
                filename: `screen-${Date.now()}.${extension}`,
                contentBase64: screen.image.data,
                contentType: screen.image.mediaType,
              })) as { key: string };
              result = {
                kind: "image",
                mediaType: screen.image.mediaType,
                data: screen.image.data,
                key: uploaded.key,
                description: `The user's phone screen.${text ? ` Visible text:\n${text}` : ""}`,
              };
            } else {
              result = text
                ? `The user's phone screen. Visible text:\n${text}`
                : "The user's screen has no readable content; the app on it blocks screen capture.";
            }
          } else if (toolCall.function.name === "web_search") {
            result = await webSearch(record);
          } else if (toolCall.function.name === "generate_image" && imageProvider) {
            const contentBase64 = await generateImage(imageProvider, record, signal);
            result = await uploadFile(mcpConfig, {
              filename: `generated-${Date.now()}.png`,
              contentBase64,
              contentType: "image/png",
            });
          } else if (vektorToolNames.has(toolCall.function.name)) {
            result = await callVektorTool(mcpConfig, toolCall.function.name, record, workspace);
          } else {
            throw new Error(
              `Unknown tool "${toolCall.function.name}". Use the bash tool for shell commands.`,
            );
          }
          }
        } catch (error) {
          isError = true;
          result = error instanceof Error ? error.message : String(error);
        }
        if (streamed) {
          activeCanvasEdits.delete(streamed);
          if (!streamedFinalized) streamed.cancel();
        }

        signal?.throwIfAborted();

        if (isToolImage(result)) {
          images.push({
            role: "user",
            content: `The image from ${toolCall.function.name} (${toolCall.id}): ${result.description}`,
            images: [{ mediaType: result.mediaType, data: result.data }],
            imageAttachments: [{ key: result.key, mediaType: result.mediaType }],
          });
          const meta =
            result.meta === undefined ? "" : ` ${JSON.stringify(result.meta)}`;
          result = `${result.description}${meta} The image follows the tool results.`;
        }
        const content = typeof result === "string" ? result : JSON.stringify(result);

        await onEvent?.({
          type: "tool_result",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          content,
          isError,
        });

        const MAX_TOOL_RESULT_CHARS =
          toolCall.function.name === "search_documents" ? 30_000 : 6_000;
        const TOOL_RESULT_TAIL_CHARS = Math.min(2_000, MAX_TOOL_RESULT_CHARS / 3);
        const modelContent =
          content.length > MAX_TOOL_RESULT_CHARS
            ? [
                content.slice(0, MAX_TOOL_RESULT_CHARS - TOOL_RESULT_TAIL_CHARS),
                "",
                `[Output truncated — ${(content.length - MAX_TOOL_RESULT_CHARS).toLocaleString()} middle characters not shown. For structured tools, narrow the query or request a smaller page and continue with nextCursor from the response tail. For bash output, rerun the command with output redirected to a file.]`,
                "",
                content.slice(-TOOL_RESULT_TAIL_CHARS),
              ].join("\n")
            : content;

        agentMessages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: modelContent,
        });
      }
      for (const state of toolDeltas.values()) {
        if (state.handle && activeCanvasEdits.delete(state.handle)) {
          state.handle.cancel();
        }
      }
      if (voiceEnded) {
        // The farewell came with the tool call: speak it and finish without another model round.
        if (!allChunks.join("").trim() && voiceEndText) {
          allChunks.push(voiceEndText);
          await onEvent?.({ type: "text", text: voiceEndText });
          await onChunk?.(voiceEndText);
          agentMessages.push({ role: "assistant", content: voiceEndText });
        }
        await options.onStep?.(turnMessages());
        return {
          content: allChunks.join(""),
          stopReason: finishReason,
          messages: turnMessages(),
        };
      }
      agentMessages.push(...images);
      await options.onStep?.(turnMessages());
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new AgentTurnError(
      error instanceof Error ? error.message : String(error),
      turnMessages(),
    );
  } finally {
    for (const handle of activeCanvasEdits) handle.cancel();
    activeCanvasEdits.clear();
    if (!options.codeVm) codeVm.dispose();
    hub?.cancelAll();
  }
}

export function createAgentShell(
  mcpConfigRef: { current: VektorMcpConfig },
  fetch: SafeFetch,
  bootstrap?: AgentShellBootstrap,
): Bash {
  return new Bash({
    cwd: bootstrap?.cwd,
    env: bootstrap?.env,
    fetch: createSandboxFetch(fetch),
    customCommands: [
      zipCommand,
      zipinfoCommand,
      unzipCommand,
      htmlToCsvCommand,
      htmlTableToCsvCommand,
      vektorCommand(mcpConfigRef),
      ...(bootstrap?.integrationCommands ?? []).map((command) => {
        if (!bootstrap?.host) {
          throw new Error("Integration commands need a host to run their jobs");
        }
        return integrationCommand(command, {
          host: bootstrap.host,
          spaceId: mcpConfigRef.current.spaceId,
          userId: bootstrap.userId ?? null,
        });
      }),
    ],
  });
}
