import { Bash } from "just-bash";
import {
  type AgentSpace,
  callTool as callVektorTool,
  isToolImage,
  listTools as listVektorTools,
  uploadFile,
  type VektorMcpConfig,
} from "#agent/tools.ts";
import type { AIProvider, ChatMessage } from "#api/provider/types.ts";
import { getAIProvider } from "#db/space/aiConfig.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { CodeVm } from "./code.ts";
import { htmlTableToCsvCommand, htmlToCsvCommand } from "./commands/htmlToCsv.ts";
import { integrationCommand } from "./commands/integration.ts";
import systemPromptRaw from "./commands/recipes/system-prompt.txt" with { type: "text" };
import { getRecipe, queryRecipes } from "./commands/recipes.ts";
import { runtimeStubCommands } from "./commands/runtimeStubs.ts";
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
  /** The turn's assistant and tool messages, for the persisted conversation history. */
  messages: ChatMessage[];
  shellSnapshot?: string | null;
};

/** What a turn sends the model besides its messages. */
export type AgentTurnSetup = {
  model: string;
  systemPrompt: string;
  tools: unknown[];
};

/**
 * What a turn needs from the main thread: the space databases and the job
 * scheduler. The agent runs in a worker, which reaches these only through here.
 */
export interface AgentHost {
  reserveAITokens(spaceId: string, inputTokens: number): Promise<SettleAITokens>;
  runIntegrationCommand(request: {
    command: IntegrationAgentCommand;
    spaceId: string;
    userId: string | null;
    args: string[];
  }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export type AgentShellBootstrap = {
  cwd?: string;
  env?: Record<string, string>;
  /** Shell commands contributed by the connected integrations' extensions. */
  integrationCommands?: IntegrationAgentCommand[];
  /** Whose credentials a contributed command's job runs under. */
  userId?: string | null;
  /** Runs the contributed commands; required when there are any. */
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
  /** A remote agent's screen the user can watch and drive. */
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

/**
 * The core system prompt, built fresh every turn. What changes between turns
 * goes in the turn context instead; the session's own sections and the space's
 * instructions are layered on top.
 */
function buildCoreAgentSystemPrompt(
  integrationInstructions: string[],
  userProfile?: string,
) {
  const integrationLines =
    integrationInstructions.length > 0
      ? `\n## Integrations\n${integrationInstructions.map((line) => `- ${line}\n`).join("")}`
      : "";
  return `${systemPromptRaw}${integrationLines}${userProfile ? `\n\n## User Profile\n${userProfile}` : ""}`;
}

const spaceInstructionsHeader = "\n\n## Space Instructions\n";

/** Ends a system prompt with the space's current instructions, when it has any. */
function withSpaceInstructions(systemPrompt: string, instructions?: string): string {
  const trimmed = instructions?.trim();
  return trimmed ? `${systemPrompt}${spaceInstructionsHeader}${trimmed}` : systemPrompt;
}

const turnContextHeader = "Context for this message, from Vektor:\n";
const unchangedDocumentNote =
  "\n## Current document\n- Unchanged; see the earlier context.";

/** Sent after the user's message: the facts of this turn the session's system prompt cannot hold. */
function buildTurnContext(
  history: ChatMessage[],
  timeZone: string,
  documentId?: string,
  documentType?: string | null,
  documentReadonly?: boolean,
): string {
  const section = documentEditingSection(documentId, documentType, documentReadonly);
  // The last context that states its document in full; the playbook is only repeated when it changed.
  const lastStated = history.findLast(
    (m) =>
      m.role === "user" &&
      m.content?.startsWith(turnContextHeader) &&
      !m.content.endsWith(unchangedDocumentNote),
  );
  const repeated = section !== "" && lastStated?.content?.endsWith(section);
  return `${turnContextHeader}${describeNow(timeZone)}${repeated ? unchangedDocumentNote : section}`;
}

/** Maps a document type to the recipe that best explains how to edit it. */
function recipeForDocumentType(documentType?: string | null): string {
  if (documentType === "canvas") return "canvas";
  if (documentType === "database" || documentType === "record") return "database";
  return "edit-text";
}

/**
 * When a document is in context, inline the editing playbook directly instead
 * of making the model discover it via \`recipes\`. Small models skip the lookup
 * step, so the most common task gets its instructions up front. The inlined
 * recipe is chosen by document type (canvas / database / html).
 */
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
    documentType === "database" || documentType === "record"
      ? `- Its data lives in properties: change columns (the database's \`_schema\`) and cells (a row's properties) with \`update_document_properties\`, never with \`edit_document\`.`
      : `- To change it, ALWAYS use \`edit_document\` with documentId \`${documentId}\`. NEVER edit document content with
  sed, perl, python, or by piping through grep/awk — those corrupt unicode (emoji,
  umlauts) and bypass collaborative editing. There is no temp-file step.`;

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

/** Best-effort lookup of document metadata used to tailor the system prompt. */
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

/** The system prompt and tools a turn starts from, before any message. */
async function prepareAgentTurn(options: {
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  documentType?: string | null;
  documentReadonly?: boolean;
  connectedProviders?: string[];
  userProfile?: string;
  /** IANA zone the turn context states the time in; UTC when unset. */
  timeZone?: string;
  jobToken: string;
  spaces?: AgentSpace[];
  integrationSurface: IntegrationAgentSurface;
  /** Tools for managing sub-agents; unset when the turn cannot start any. */
  subagentTools?: object[];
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

  // Resolve document metadata so the turn context can inline the right
  // editing playbook and avoid suggesting mutations for locked documents.
  // A failed lookup falls back to the caller-provided context.
  let documentType = options.documentType;
  let documentReadonly = options.documentReadonly;
  if (documentId && (documentType === undefined || documentReadonly === undefined)) {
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
    apiUrl,
    spaceId,
    jobToken,
    documentId,
    connectedProviders,
    spaces,
  };
  const { integrationSurface } = options;
  const vektorTools = await listVektorTools(mcpConfig);
  const vektorToolNames = new Set(vektorTools.map((tool) => tool.name));
  const tools = [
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
          "`listFiles`, `exists` and `fileInfo`. Use this for binary/image/HTTP parsing instead of " +
          "`curl` + `od`/`awk` shell pipelines. Check `fileInfo` before reading a large file. All helpers " +
          "are async, so await them. Large return values are summarized instead of being put in context; " +
          "write full results to a file. The VM is reused for this chat to avoid cold starts, but calls " +
          "are isolated: `globalThis` is read-only and local state does not carry over. Pass data with " +
          "`input` or files. No imports, require, node or bun built-ins. Prefer this over bash for any " +
          "data transformation beyond a one-line filter.",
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
    {
      type: "function",
      function: {
        name: "bash",
        description:
          "Run a command in a sandboxed bash with an in-memory filesystem and network access. " +
          "Besides the usual utilities it has vektor (every Vektor tool, plus upload, commit and extension subcommands), curl, jq, zip/unzip/zipinfo, html-to-markdown, and the connected integrations' commands. " +
          "Use the javascript tool for JSON, binary, image or HTTP data work; do not build " +
          "jq/awk/sed/od/tr pipelines. " +
          "Output past about 6000 characters is cut in the middle.",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    },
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
    webSearchTool,
    ...(options.subagentTools ?? []),
    ...vektorTools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    })),
  ];

  const systemPrompt = buildCoreAgentSystemPrompt(
    integrationSurface.instructions,
    userProfile,
  );
  const turnContext = buildTurnContext(
    options.messages,
    options.timeZone ?? "UTC",
    documentId,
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
  /** The chat's stable ID, sent to providers that route by conversation. */
  chatId?: string;
  messages: ChatMessage[];
  apiUrl: string;
  spaceId: string;
  documentId?: string;
  documentType?: string | null;
  documentReadonly?: boolean;
  connectedProviders?: string[];
  userProfile?: string;
  timeZone?: string;
  /** The session's bot role and memory, after the core prompt. */
  sessionSections?: string;
  /** The space's own instructions, added to the system prompt on every turn. */
  spaceSystemPrompt?: string;
  /** Whose credentials a contributed integration command runs under. */
  userId?: string | null;
  jobToken: string;
  /** Every space the turn works in, `spaceId` included, when there are several. */
  spaces?: AgentSpace[];
  /** What the connected integrations add; unset adds nothing. */
  integrationSurface?: IntegrationAgentSurface;
  /** Required unless `modelCaller` is given and no integration command is contributed. */
  host?: AgentHost;
  fetch: SafeFetch;
  bash?: Bash;
  /** The chat's warm JavaScript VM; a turn-scoped one is created when unset. */
  codeVm?: CodeVm;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void | Promise<void>;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  /** Test seam for deterministic provider responses. */
  modelCaller?: (
    options: Omit<Parameters<typeof callModel>[0], "reserveAITokens" | "fetch">,
  ) => ReturnType<typeof callModel>;
  /** Unset runs on the instance's provider. */
  provider?: AIProvider;
  /** Receives the turn's setup before its first model call, for the persisted history. */
  onSetup?: (setup: AgentTurnSetup) => void;
  /**
   * Receives the turn's messages so far after each step whose tool calls all
   * have results, so they can be kept against a restart.
   */
  onStep?: (messages: ChatMessage[]) => void | Promise<void>;
  /** Set on a sub-agent's run: its messaging tools and inbox, and no way to start sub-agents. */
  link?: AgentLink;
}): Promise<AgentResult> {
  const { messages, spaceId, bash: providedBash, signal, onChunk, onEvent } = options;

  const provider = options.provider ?? getAIProvider();
  /** A sub-agent has no chat of its own, so its run is the conversation. */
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
  // A chat reuses the VM its session owns; a one-off run (a sub-agent, a test)
  // gets its own for the turn, still reused by every call in that turn.
  const codeVm =
    options.codeVm ?? new CodeVm({ bash, config: { current: mcpConfig }, fetch });
  // The turn context follows the input, so it is the first of the turn's own messages and persists with them.
  const agentMessages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...messages,
    { role: "user", content: turnContext },
  ];
  const allChunks: string[] = [];
  let emptyResponseRetries = 0;
  const maxEmptyResponseRetries = 2;

  // Empty retries are dropped: providers reject assistant turns with no content.
  // Image bytes stay out of stored history; their uploads are reloaded instead.
  const turnMessages = () =>
    agentMessages
      .slice(1 + messages.length)
      .filter((m) => m.role !== "assistant" || m.content?.trim() || m.tool_calls?.length)
      .map(({ images, ...m }) => (m.imageAttachments ? m : { ...m, images }));

  try {
    while (true) {
      const incoming = link.drain();
      if (incoming) agentMessages.push({ role: "user", content: incoming });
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

      // Images a tool produced; the model sees them in one message after the results.
      const images: ChatMessage[] = [];
      for (const toolCall of message.tool_calls) {
        await onEvent?.({
          type: "tool_call",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          toolArguments: toolCall.function.arguments,
        });

        let result: unknown;
        let isError = false;
        try {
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
            // The turn's signal stops commands when the round is cancelled, so
            // Stop cancels the running command instead of leaving it to finish.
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
            result = await callVektorTool(mcpConfig, toolCall.function.name, record);
          } else {
            throw new Error(
              `Unknown tool "${toolCall.function.name}". Use the bash tool for shell commands.`,
            );
          }
        } catch (error) {
          isError = true;
          result = error instanceof Error ? error.message : String(error);
        }

        // A cancelled round stops here: the command's partial output and any
        // later tool calls belong to work the user already stopped.
        signal?.throwIfAborted();

        if (isToolImage(result)) {
          images.push({
            role: "user",
            content: `The image from ${toolCall.function.name} (${toolCall.id}): ${result.description}`,
            images: [{ mediaType: result.mediaType, data: result.data }],
            imageAttachments: [{ key: result.key, mediaType: result.mediaType }],
          });
          result = `${result.description} The image follows the tool results.`;
        }
        const content = typeof result === "string" ? result : JSON.stringify(result);

        // Full content goes to the client for display.
        await onEvent?.({
          type: "tool_result",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          content,
          isError,
        });

        // Truncate before adding to the LLM context window. Preserve the tail so
        // structured responses keep pagination metadata such as nextCursor.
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
      ...runtimeStubCommands,
    ],
  });
}
