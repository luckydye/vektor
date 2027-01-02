import { type ChatImage, type ChatMessage, callModel } from "@vektorapp/agent";
import type { Identity } from "@vektorapp/identity";
import { appOfPrincipal } from "#acl/apps.ts";
import { resolveGranteeName } from "#acl/directory.ts";
import { canAccess } from "#acl/guards.ts";
import { createJobToken } from "#acl/jobToken.ts";
import {
  botPrincipal,
  channelOfBotPrincipal,
  Permission,
  ResourceType,
  sourceOfEventAuthor,
} from "#acl/permissions.ts";
import type { AgentEvent } from "#agent/agent.ts";
import { CANVAS_COMMENT_SESSION_TITLE } from "#canvas/comments.ts";
import { canBeWoken, isSubagent } from "#chat/subagents.ts";
import { invoke } from "#core/client.ts";
import type {
  ChatDocumentChange,
  NewChatMessage,
  StoredChatMessage,
  StoredChatSession,
} from "#core/types.ts";
import { listExtensions } from "#extensions/store.ts";
import { blobs } from "#files/blobs.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import { reserveQuota } from "#quota/client.ts";
import { quotaKeys } from "#quota/registry.ts";
import type { RunnerTarget } from "#runners/contract.ts";
import { agentRunners, runnerTarget } from "#runners/runners.ts";
import { targetFacts } from "#runners/targets.ts";
import type { Services } from "#services/services.ts";

const MEMORY_BUDGET_CHARS = 120_000;

const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;

const VOICE_HISTORY_USER_MESSAGES = 10;

export type RoundContext = {
  channel: StoredChatSession;
  ownerId: string;
  principal: string;
  jobToken: string;
  bot: { name: string; rolePrompt: string | null } | null;
  root: StoredChatMessage | null;
  /** Where a subagent of this chat can run besides the server. */
  runners: RunnerTarget[];
};

export async function roundContext(
  services: Pick<Services, "authDb" | "fetch" | "fetchWorkersAI" | "identity">,
  spaceId: string,
  session: StoredChatSession,
  jobToken: string | null,
): Promise<RoundContext> {
  const channel = session.parentSessionId
    ? await invoke(spaceId, "chat.get", { sessionId: session.parentSessionId })
    : session;
  if (!channel) throw new Error(`Channel ${session.parentSessionId} was deleted`);
  const root =
    session.threadRootSeq === null
      ? null
      : await invoke(spaceId, "chat.message", {
          sessionId: channel.id,
          seq: session.threadRootSeq,
        });

  let context: Omit<RoundContext, "runners">;
  if (session.visibility === "private") {
    if (!jobToken) throw new Error("A private round needs its poster's job token");
    const isCanvasComment = channel.title === CANVAS_COMMENT_SESSION_TITLE;
    context = {
      channel,
      ownerId: channel.createdBy,
      principal: channel.createdBy,
      jobToken,
      bot: isCanvasComment
        ? null
        : { name: channel.title, rolePrompt: channel.rolePrompt },
      root,
    };
  } else {
    const owner = channel.createdBy;
    if (
      !(await canAccess(
        services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        owner,
        Permission.EDITOR,
      ))
    ) {
      throw new Error("This bot's owner is no longer an editor of the space.");
    }
    const principal = botPrincipal(channel.id);
    context = {
      channel,
      ownerId: owner,
      principal,
      jobToken: createJobToken(spaceId, principal, {
        app: "agent",
      }),
      bot: { name: channel.title, rolePrompt: channel.rolePrompt },
      root,
    };
  }
  const runners = context.bot
    ? await agentRunners(services.fetch, {
        spaceId,
        privateTo: session.visibility === "private" ? context.ownerId : null,
      })
    : [];
  return { ...context, runners: runners.map(runnerTarget) };
}

export async function authorNames(
  identity: Identity,
  spaceId: string,
  rows: StoredChatMessage[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      rows.flatMap(({ authorId, metadata }) =>
        [authorId, metadata.onBehalfOf].filter((id): id is string => !!id),
      ),
    ),
  ];
  const names = await Promise.all(
    ids.map(async (id) => {
      const source = sourceOfEventAuthor(id);
      if (source) return [id, `${source} (event)`] as const;
      const app = appOfPrincipal(id);
      if (app) return [id, app.label] as const;
      const channelId = channelOfBotPrincipal(id);
      if (channelId) {
        const channel = await invoke(spaceId, "chat.get", { sessionId: channelId });
        return [id, channel?.title ?? id] as const;
      }
      return [id, (await resolveGranteeName(identity, id)) ?? id] as const;
    }),
  );
  return new Map(names);
}

const SCHEDULED_TASK = "a task it scheduled";

function authorName(row: StoredChatMessage, names: Map<string, string>): string {
  const authorId = row.authorId ?? "";
  const name = names.get(authorId) ?? authorId;
  if (row.metadata.fromBot) return `${name} (bot)`;
  if (channelOfBotPrincipal(authorId)) return `${name} (${SCHEDULED_TASK})`;
  return name;
}

export function toModelMessage(
  row: StoredChatMessage,
  names: Map<string, string>,
  facts: boolean,
): ChatMessage {
  const { tool_calls, tool_call_id, thinking, images, imageAttachments } = row.metadata;
  let content = row.content;
  if (row.authorId) {
    const name = authorName(row, names);
    content = `${name}: ${row.content}`;
    const data = row.metadata.event?.data;
    if (data !== undefined)
      content += `\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;
    const { documentId, timeZone } = row.metadata;
    if (facts && (documentId || timeZone)) {
      const notes = [
        documentId ? `${name} has document ${documentId} open` : "",
        timeZone ? `${name}'s time zone is ${timeZone}` : "",
      ].filter(Boolean);
      content += `\n\n(${notes.join("; ")}.)`;
    }
  }
  return {
    role: row.role,
    content,
    ...(tool_calls ? { tool_calls } : {}),
    ...(tool_call_id ? { tool_call_id } : {}),
    ...(thinking ? { thinking } : {}),
    ...(images ? { images } : {}),
    ...(imageAttachments ? { imageAttachments } : {}),
  };
}

function rowLine(row: StoredChatMessage, names: Map<string, string>): string {
  if (row.authorId) return `${authorName(row, names)}: ${row.content}`;
  if (row.role === "tool") {
    return `[${row.metadata.toolName ?? "tool"} result]: ${row.content.slice(0, 500)}`;
  }
  return row.role === "user" ? row.content : `Assistant: ${row.content}`;
}

const subagentInstructions = (botName: string) =>
  `You are a subagent of "${botName}", a bot in Vektor, working in a background thread. ` +
  `Messages from "${botName} (bot)" are your task and come from the chat that started you, not from another bot. ` +
  "When you end your turn, your last message goes back to that chat by itself; never send it with `send_bot_message`. " +
  "Work until the task is done, then end with a short, complete result: what you did or found, with links to it. " +
  "Before anything irreversible or externally visible that your task does not ask for, or when you need a decision, " +
  "end with the question instead. Someone may also write to you in this thread; answer them here.";

/** What an agent on a runner is told: all of the thread when its session is new, else what it has not seen. */
export function runnerPrompt(
  session: StoredChatSession,
  botName: string,
  rows: { history: StoredChatMessage[]; batch: StoredChatMessage[] },
  names: Map<string, string>,
): { first: string; next: string } {
  const lines = (list: StoredChatMessage[]) =>
    list.map((row) => rowLine(row, names)).join("\n\n");
  const first = [
    subagentInstructions(botName),
    "You work on a real computer with a graphical desktop. The people in the chat see a live view of its screen while you work, and can use its mouse and keyboard there. Use the desktop normally: start browsers and other GUI apps headed on the existing display (do not use headless mode or start an Xvfb display for work they should see). Anything people need to see, scan or interact with — logins, QR codes, CAPTCHAs, pages, dialogs — belongs in a visible window, kept open while it is needed. Headless is only for work nobody needs to watch.",
    "To show a screenshot or any other file, upload it with `upload_artifact` and put the returned url in your message.",
    ...(session.memory.trim() ? [`## Memory\n${session.memory.trim()}`] : []),
    `## This thread; answer what is new at its end\n${lines(rows.history)}`,
  ].join("\n\n");
  return { first, next: lines(rows.batch) };
}

async function formatExtensionUiComponents(spaceId: string): Promise<string> {
  try {
    const installed = await listExtensions(spaceId);
    const items: string[] = [];
    for (const ext of installed) {
      for (const comp of ext.manifest.agent?.uiComponents ?? []) {
        const propsSpec = comp.props
          ? " " +
            Object.entries(comp.props)
              .map(([k, v]) => `${k}={${v}}`)
              .join(" ")
          : "";
        const desc = comp.description ? ` — ${comp.description}` : "";
        items.push(`\`<${comp.tag}${propsSpec} />\`${desc}`);
      }
    }
    if (items.length === 0) return "";
    return `Installed extension UI components also available in \`\`\`ui blocks: ${items.join(", ")}.\n`;
  } catch {
    return "";
  }
}

export async function sessionSections(
  identity: Identity,
  spaceId: string,
  session: StoredChatSession,
  context: RoundContext,
  names: Map<string, string>,
): Promise<string> {
  const sections: string[] = [];
  if (context.bot) {
    const extUiPrompt = await formatExtensionUiComponents(spaceId);
    sections.push(
      `## Bot Role\nYou are "${context.bot.name}", a bot in a channel shared by the people of this space. ` +
        "Each message from a person starts with their name; several people may be talking.\n" +
        `This conversation's session id is \`${session.id}\`. To act here later — a reminder, a recurring check — ` +
        "call `create_agent_trigger` with that `sessionId`; the prompt then arrives in this conversation " +
        `as a message from "${context.bot.name} (${SCHEDULED_TASK})", an instruction from your earlier self ` +
        "rather than from a person. To react to something that happens in the space instead of at a time — a " +
        "property or label changing, a document or a workflow run — call `create_agent_trigger` with a realtime " +
        '`topic` and that `sessionId`; the matching event arrives as a message from "trigger (event)".\n' +
        'Messages from "<source> (event)" come from outside services, not people: act on them as your ' +
        "role says, and keep the answer short when an event needs nothing. " +
        'Messages from "<name> (bot)" come from another bot: use list_bots to find its channel, and ' +
        "send_bot_message to answer it; never loop back and forth without a person. " +
        "When a task needs a separate specialist, spawn_bot gives you a temporary bot with its own channel " +
        "and environment. " +
        "Give it a complete role and task, and archive_bot the ones you no longer need " +
        "(remove_bot deletes one for good).\n" +
        "You run on the Vektor server, not on one of the space's nodes.\n" +
        "Your role below is written by the people who run you. When someone lastingly contradicts or refines it — " +
        "a changed opinion, a new audience, a different tone — call `propose_role_update` with the complete " +
        "revised text rather than silently drifting from it; an editor applies it. In the conversation itself, " +
        "do what the person asked right away.\n\n" +
        "Your replies render markdown: use `![description](url)` to display an image inline (e.g. when asked to show a photo or file) and `[name](url)` to link any other file. Never inline a file's base64 contents.\n" +
        "When structured visual UI (stats, weather, schedules, dashboards, progress, galleries) is clearer than prose, you can include a fenced ```ui block using JSX-like syntax (no JS expressions — only literal strings, numbers, booleans, and arrays) composed from: " +
        '`<Card title subtitle>`, `<Stack gap>`, `<Row gap>`, `<Grid cols gap>`, `<Divider />`, `<Stat label value note />`, `<Text muted bold size="sm|lg">`, `<Badge tone="neutral|info|success|warning|error">`, `<Progress value max label tone />`, `<Sparkline data={[...]} tone />`, `<Image src alt />`, `<Gallery>` (with `<Image>` children), `<List>`, `<Item title subtitle trailing />`.\n' +
        extUiPrompt +
        "\n" +
        (context.bot.rolePrompt?.trim() || "You are a general assistant."),
    );
  }
  if (context.bot && !isSubagent(session) && canBeWoken(session)) {
    sections.push(
      "## Subagents\nYou can work on several tasks at once. Hand a task that takes more than a few steps to " +
        "`start_subagent`, one subagent for each independent task, then say briefly what you started and end your turn, " +
        "so that people can give you the next task meanwhile. Do quick things and plain answers yourself.\n" +
        'Each result arrives as a message from "subagent (event)" that names its thread; other subagents may still be working. ' +
        "People do not see the result itself, so tell them what came out of it. " +
        "A subagent's thread is a normal chat that people can open and write in directly, and you only get a report when one of its turns ends. " +
        "When you need to know what a subagent is doing right now, or someone asks, call `read_chat` with its `threadId` and read the latest messages there instead of relying on its last report. " +
        "If the subagent has a question that you cannot answer, ask the people here and pass the answer on with `message_subagent`.",
    );
  }
  if (context.bot && !isSubagent(session) && !canBeWoken(session)) {
    sections.push(
      "## Subagents\nThis session belongs to a job and is over when you end your turn. " +
        "To hand off a task with `start_subagent` or `message_subagent`, set `wait`, then use the result in your answer.",
    );
  }
  if (isSubagent(session)) {
    sections.push(`## Your task\n${subagentInstructions(context.channel.title)}`);
  }
  if (context.runners.length && !isSubagent(session)) {
    const runners = context.runners.map(
      (target) => `- "${target.name}": ${targetFacts(target).join(" · ")}`,
    );
    sections.push(
      `## Runners\n\`start_subagent\` with \`onRunner\` runs a subagent on one of these nodes and other runners, picked for you:\n${runners.join("\n")}`,
    );
  }
  const memory: string[] = [];
  if (session.memory.trim()) memory.push(session.memory.trim());
  if (session.parentSessionId) {
    if (context.channel.memory.trim()) {
      memory.push(`### Channel memory\n${context.channel.memory.trim()}`);
    }
    if (context.root) {
      const rootNames = await authorNames(identity, spaceId, [context.root]);
      memory.push(
        `### This thread replies to\n${rowLine(context.root, new Map([...names, ...rootNames]))}`,
      );
    }
  }
  if (memory.length) sections.push(`## Bot Memory\n${memory.join("\n\n")}`);
  return sections.join("\n\n");
}

const IMAGE_SIGNATURES: Array<{ mediaType: string; test: (bytes: Buffer) => boolean }> = [
  {
    mediaType: "image/png",
    test: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  },
  {
    mediaType: "image/jpeg",
    test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  { mediaType: "image/gif", test: (b) => b.subarray(0, 3).toString("latin1") === "GIF" },
  {
    mediaType: "image/webp",
    test: (b) =>
      b.subarray(0, 4).toString("latin1") === "RIFF" &&
      b.subarray(8, 12).toString("latin1") === "WEBP",
  },
];

export async function hydrateMessageImages(
  spaceId: string,
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  return await Promise.all(
    messages.map(async (message) => {
      if (message.images?.length || !message.imageAttachments?.length) return message;
      const images = await Promise.all(
        message.imageAttachments.map(async (attachment): Promise<ChatImage | null> => {
          const file = await blobs.read(spaceId, attachment.key);
          if (!file || file.byteLength > MAX_CHAT_IMAGE_BYTES) return null;
          // The attachment must actually be the image its metadata claims — a
          // mismatched key would feed arbitrary bytes to the model as an image.
          const matches = IMAGE_SIGNATURES.some(
            (signature) =>
              signature.mediaType === attachment.mediaType && signature.test(file),
          );
          if (!matches) return null;
          return { mediaType: attachment.mediaType, data: file.toString("base64") };
        }),
      );
      return {
        ...message,
        images: images.filter((image): image is ChatImage => image !== null),
      };
    }),
  );
}

function documentChangesByToolCall(
  events: AgentEvent[],
): Map<string, ChatDocumentChange[]> {
  const byCall = new Map<string, Map<string, ChatDocumentChange>>();
  let currentCallId: string | null = null;
  for (const event of events) {
    if (event.type === "tool_call") {
      currentCallId = event.toolCallId;
    } else if (event.type === "tool_result") {
      if (currentCallId === event.toolCallId) currentCallId = null;
    } else if (event.type === "document_change" && currentCallId) {
      let docs = byCall.get(currentCallId);
      if (!docs) {
        docs = new Map();
        byCall.set(currentCallId, docs);
      }
      const { change } = event;
      const earlier = docs.get(change.id);
      const properties =
        earlier?.properties || change.properties
          ? { ...earlier?.properties, ...change.properties }
          : undefined;
      docs.set(change.id, {
        id: change.id,
        ...((change.title ?? earlier?.title)
          ? { title: change.title ?? earlier?.title }
          : {}),
        ...((change.slug ?? earlier?.slug) ? { slug: change.slug ?? earlier?.slug } : {}),
        ...(properties ? { properties } : {}),
      });
    }
  }
  return new Map([...byCall.entries()].map(([id, docs]) => [id, [...docs.values()]]));
}

export function rowsFromMessages(
  messages: ChatMessage[],
  events: AgentEvent[],
): NewChatMessage[] {
  const failed = new Set(
    events.flatMap((event) =>
      event.type === "tool_result" && event.isError ? [event.toolCallId] : [],
    ),
  );
  const documentsByCall = documentChangesByToolCall(events);
  const toolNames = new Map(
    messages.flatMap((message) =>
      (message.tool_calls ?? []).map((call) => [call.id, call.function.name] as const),
    ),
  );
  return messages.flatMap((message): NewChatMessage[] => {
    const {
      role,
      content,
      tool_calls,
      tool_call_id,
      thinking,
      images,
      imageAttachments,
    } = message;
    if (role === "system") return [];
    const documents = tool_call_id ? documentsByCall.get(tool_call_id) : undefined;
    return [
      {
        role,
        content: content ?? "",
        visible: role !== "user",
        metadata: {
          ...(tool_calls ? { tool_calls } : {}),
          ...(tool_call_id
            ? {
                tool_call_id,
                toolName: toolNames.get(tool_call_id),
                ...(failed.has(tool_call_id) ? { isError: true } : {}),
                ...(documents?.length ? { documents } : {}),
              }
            : {}),
          ...(thinking ? { thinking } : {}),
          ...(images ? { images } : {}),
          ...(imageAttachments ? { imageAttachments } : {}),
        },
      },
    ];
  });
}

export function isAnsweredRow(row: StoredChatMessage): boolean {
  return row.role === "user" && !!row.authorId && !row.metadata.quiet;
}

/** The one person a shared turn answers; null when several wrote, or nobody did. */
export function speakerOf(batch: StoredChatMessage[]): string | null {
  const authors = new Set(
    batch.filter(isAnsweredRow).map(({ authorId, metadata }) => {
      if (metadata.onBehalfOf) return metadata.onBehalfOf;
      const id = authorId as string;
      const isPerson =
        !metadata.fromBot &&
        !sourceOfEventAuthor(id) &&
        !channelOfBotPrincipal(id) &&
        !appOfPrincipal(id);
      return isPerson ? id : null;
    }),
  );
  const [speaker = null] = authors;
  return authors.size === 1 ? speaker : null;
}

/** Tells the agent whose accounts a turn in a shared channel may use. */
export function accountsSection(
  speaker: string | null,
  connected: string[],
  connectable: string[],
): string {
  if (connected.length === 0 && connectable.length === 0) return "";
  if (!speaker) {
    return (
      "## Connected accounts\nNobody's connected accounts can be used this turn, as it does not answer exactly one person. " +
      "If a task needs one, ask whoever wants it to write again."
    );
  }
  return (
    `## Connected accounts\nThis turn can use ${speaker}'s own connected accounts: ${connected.join(", ") || "none yet"}. ` +
    `Use them only for what ${speaker} asks for now, never for what somebody else asked earlier. ` +
    "Everyone in this channel reads your answer, so show only what the task needs."
  );
}

/** Voice turns only carry the last few exchanges: long history slows the model's first token. */
export function recentVoiceHistory(rows: StoredChatMessage[]): StoredChatMessage[] {
  const userSeqs = rows
    .filter((row) => row.role === "user" && row.visible && row.authorId)
    .map((row) => row.seq);
  if (userSeqs.length <= VOICE_HISTORY_USER_MESSAGES) return rows;
  const cut = userSeqs[userSeqs.length - VOICE_HISTORY_USER_MESSAGES] as number;
  return rows.filter((row) => row.seq >= cut);
}

export async function compactMemory(
  services: Pick<Services, "fetch" | "fetchWorkersAI" | "identity">,
  spaceId: string,
  sessionId: string,
): Promise<void> {
  const session = await invoke(spaceId, "chat.get", { sessionId });
  if (!session) return;
  let rows = await invoke(spaceId, "chat.listAfter", {
    sessionId,
    afterSeq: session.memoryThroughSeq,
  });
  const size = (list: StoredChatMessage[]) =>
    list.reduce(
      (total, row) => total + row.content.length + (row.metadata.tool_calls ? 200 : 0),
      0,
    );
  let memory = session.memory;
  const channel = session.parentSessionId
    ? await invoke(spaceId, "chat.get", { sessionId: session.parentSessionId })
    : session;
  if (!channel) return;

  while (size(rows) > MEMORY_BUDGET_CHARS) {
    const unanswered = rows.findIndex(
      (row) => isAnsweredRow(row) && row.seq > session.repliedThroughSeq,
    );
    const limit = unanswered === -1 ? rows.length : unanswered;
    let total = 0;
    let end = -1;
    for (const [index, row] of rows.entries()) {
      total += row.content.length;
      if (total < MEMORY_BUDGET_CHARS / 2) continue;
      const next = rows.findIndex(
        (candidate, at) => at > index && isAnsweredRow(candidate),
      );
      if (next !== -1 && next <= limit) end = next - 1;
      break;
    }
    if (end < 0) return;
    const chunk = rows.slice(0, end + 1);
    const names = await authorNames(services.identity, spaceId, chunk);
    const transcript = chunk
      .filter((row) => row.visible)
      .map((row) => rowLine(row, names))
      .join("\n\n");
    let provider: Awaited<ReturnType<typeof resolveUserAIProvider>>;
    try {
      provider = await resolveUserAIProvider(services.fetch, spaceId, channel.createdBy);
    } catch {
      return;
    }
    const { message } = await callModel({
      fetch: providerFetch(services, provider),
      provider,
      sessionId,
      messages: [
        {
          role: "user",
          content:
            "You keep the memory of a chat assistant: the facts, decisions, open tasks and preferences " +
            "from its conversation that it needs later. Merge the earlier part of the conversation below " +
            "into the memory. Keep who said what where it matters. Max 600 words. " +
            "Return only the updated memory as markdown.\n\n" +
            `## Current memory\n${memory || "(empty)"}\n\n## Conversation\n${transcript}`,
        },
      ],
      tools: [],
      reserveTokens: (inputTokens) =>
        reserveQuota(spaceId, quotaKeys.aiWeeklyTokens, inputTokens),
    });
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) throw new Error("The model returned an empty memory");
    memory = content;
    await invoke(spaceId, "chat.updateState", {
      sessionId,
      memory,
      memoryThroughSeq: (chunk.at(-1) as StoredChatMessage).seq,
    });
    rows = rows.slice(end + 1);
  }
}
