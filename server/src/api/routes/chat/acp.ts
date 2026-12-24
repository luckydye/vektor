import type { ChatImageAttachment } from "@vektorapp/agent";
import { acpStreamResponse, toAcpUpdate, toolKind } from "@vektorapp/agent/acp";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import type { AgentEvent } from "#agent/agent.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import {
  badRequestResponse,
  errorResponse,
  notFoundResponse,
  parseJsonBody,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { requireSpaceHeader } from "#api/tokenSpace.ts";
import {
  authenticateChatCaller,
  chatRoleNeeded,
  requireChatSession,
} from "#chat/access.ts";
import {
  type ChatRound,
  cancelChatRound,
  chatRound,
  postChatMessage,
} from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import { isSafeUploadPath } from "#core/native/addon.ts";
import type { ChatAccess, ChatAttachment, ChatVisibility } from "#core/types.ts";
import { blobs } from "#files/blobs.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { agentRunners } from "#runners/runners.ts";
import type { Services } from "#services/services.ts";
import {
  ASSISTANT_VOICE_PREFERENCE,
  assistantVoiceSpec,
} from "#speech/assistantVoices.ts";
import { speechVoice } from "#speech/piper.ts";
import { createVoiceSpeaker, voiceTurnContext } from "#speech/voiceTurn.ts";
import { isTimeZone } from "#utils/dateFormat.ts";
import { mentionsToText } from "#utils/markdown.ts";

type AcpJsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

const VISION_IMAGE_MEDIA_TYPES = new Set<ChatImageAttachment["mediaType"]>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

function parseImageAttachments(value: unknown): ChatImageAttachment[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;

  const attachments: ChatImageAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { key, mediaType } = item as Record<string, unknown>;
    if (
      typeof key !== "string" ||
      !isSafeUploadPath(key) ||
      typeof mediaType !== "string" ||
      !VISION_IMAGE_MEDIA_TYPES.has(mediaType as ChatImageAttachment["mediaType"])
    ) {
      return null;
    }
    attachments.push({
      key,
      mediaType: mediaType as ChatImageAttachment["mediaType"],
    });
  }
  return attachments;
}

function parseChatAttachments(value: unknown, spaceId: string): ChatAttachment[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;

  const attachments: ChatAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { key, name, type, size } = item as Record<string, unknown>;
    if (
      typeof key !== "string" ||
      !isSafeUploadPath(key) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 512 ||
      typeof type !== "string" ||
      type.length > 128 ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      return null;
    }
    const isImage = VISION_IMAGE_MEDIA_TYPES.has(
      type as ChatImageAttachment["mediaType"],
    );
    attachments.push({
      key,
      url: blobs.url(spaceId, key),
      name,
      type,
      size,
      isImage,
    });
  }
  return attachments;
}

/** A voice turn: the reply is also streamed as speech in `language` by `voice`. */
type VoiceRequest = { language: string; voice: string };

/** Follows `round`, from its first event on when it is already running. */
function streamRound(
  request: { id: string | number | null; sessionId: string },
  roundPromise: Promise<ChatRound>,
  voice?: VoiceRequest,
): Response {
  return acpStreamResponse(request, async ({ update, notify, signal }) => {
    const speaker = voice
      ? createVoiceSpeaker(voice.language, voice.voice, (wav) =>
          update({
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "audio",
              mimeType: "audio/wav",
              data: Buffer.from(wav).toString("base64"),
            },
          }),
        )
      : null;
    signal.addEventListener("abort", () => speaker?.cancel());

    const onEvent = (event: AgentEvent) => {
      if (event.type === "screen") return notify("vektor/screen", event);
      if (event.type === "approval_request" || event.type === "approval_decision") {
        return notify("vektor/approval", event);
      }
      if (event.type === "text") speaker?.text(event.text);
      if (event.type === "tool_call") speaker?.tool(toolKind(event.toolName));
      if (
        event.type === "tool_result" &&
        event.toolName === "end_voice_session" &&
        !event.isError
      ) {
        notify("vektor/end_session", {});
      }
      update(toAcpUpdate(event));
    };

    try {
      const round = await roundPromise;
      for (const event of round.events) onEvent(event);
      if (!round.done) {
        round.listeners.add(onEvent);
        try {
          await round.promise;
        } finally {
          round.listeners.delete(onEvent);
        }
      }
      if (round.error) throw new Error(round.error);
      await speaker?.finish();
      return round.stopped ? "cancelled" : "end_turn";
    } finally {
      speaker?.cancel();
    }
  });
}

const SCREEN_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
const MAX_SCREEN_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SCREEN_TEXT_CHARS = 16_000;

/** `params.screen`: what the phone assistant overlay saw behind it, for the `read_screen` tool. */
function parseScreenContext(value: unknown): ScreenContext | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequestResponse("params.screen must be an object");
  }
  const raw = value as { text?: unknown; image?: unknown };
  const text =
    typeof raw.text === "string" ? raw.text.slice(0, MAX_SCREEN_TEXT_CHARS) : undefined;
  let image: ScreenContext["image"];
  if (raw.image !== undefined && raw.image !== null) {
    const rawImage = raw.image as { mediaType?: unknown; data?: unknown };
    if (
      typeof rawImage.mediaType !== "string" ||
      !SCREEN_IMAGE_TYPES.includes(
        rawImage.mediaType as (typeof SCREEN_IMAGE_TYPES)[number],
      ) ||
      typeof rawImage.data !== "string" ||
      rawImage.data.length === 0
    ) {
      throw badRequestResponse(
        "params.screen.image must be { mediaType, data } with an image type",
      );
    }
    if (Buffer.byteLength(rawImage.data, "base64") > MAX_SCREEN_IMAGE_BYTES) {
      throw badRequestResponse("params.screen.image is too large");
    }
    image = {
      mediaType: rawImage.mediaType as NonNullable<ScreenContext["image"]>["mediaType"],
      data: rawImage.data,
    };
  }
  if (!text && !image) return undefined;
  return { ...(text ? { text } : {}), ...(image ? { image } : {}) };
}

/** `params.voice`: `{ language }`, the BCP 47 tag the user spoke in; null for a typed turn. */
function parseVoiceRequest(value: unknown): VoiceRequest | undefined {
  if (value === undefined) return undefined;
  const language = (value as { language?: unknown } | null)?.language;
  if (typeof language !== "string" || !language.trim()) {
    throw badRequestResponse("params.voice.language must be a language tag");
  }
  const voice = speechVoice(language);
  if (!voice) {
    throw badRequestResponse(
      `This host has no voice for "${language}" (VEKTOR_SPEECH_URL, VEKTOR_SPEECH_VOICES)`,
    );
  }
  return { language, voice };
}

function requireStringParam(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (!value || typeof value !== "string") {
    throw badRequestResponse(`params.${name} is required`);
  }
  return value;
}

function optionalStringParam(
  params: Record<string, unknown>,
  name: string,
): string | null {
  const value = params[name] ?? null;
  if (value !== null && typeof value !== "string") {
    throw badRequestResponse(`params.${name} must be a string`);
  }
  return value;
}

function oneOf<T extends string>(
  params: Record<string, unknown>,
  name: string,
  values: readonly T[],
  initial: T,
): T {
  const value = params[name] ?? initial;
  if (!values.includes(value as T)) {
    throw badRequestResponse(`params.${name} must be one of ${values.join(", ")}`);
  }
  return value as T;
}

async function requireNodeAgent(
  services: Pick<Services, "authDb" | "fetch" | "identity">,
  spaceId: string,
  userId: string,
  node: string,
  agent: string | null,
): Promise<string> {
  const runner = (await agentRunners(services, { spaceId, userId })).find(
    (candidate) => candidate.name === node,
  );
  if (!runner)
    throw badRequestResponse(`No node or runner "${node}" can run agents for you`);
  if (!agent) throw badRequestResponse("params.nodeAgent is required with params.node");
  if (!runner.description.agents.includes(agent)) {
    throw badRequestResponse(`"${node}" has no "${agent}" agent`);
  }
  return agent;
}

async function newSession(
  services: Pick<Services, "authDb" | "fetch" | "identity">,
  credentials: Parameters<typeof authenticateChatCaller>[1],
  spaceId: string,
  params: Record<string, unknown>,
): Promise<string> {
  const { userId, source } = await authenticateChatCaller(services, credentials, spaceId);
  const visibility = oneOf<ChatVisibility>(
    params,
    "visibility",
    ["space", "private"],
    "private",
  );
  const parentSessionId = optionalStringParam(params, "parentSessionId");

  if (parentSessionId) {
    if (visibility !== "space") {
      throw badRequestResponse('A thread needs params.visibility "space"');
    }
    const rootSeq = params.threadRootSeq;
    if (typeof rootSeq !== "number" || !Number.isSafeInteger(rootSeq)) {
      throw badRequestResponse("params.threadRootSeq is required for a thread");
    }
    const parent = await invoke(spaceId, "chat.get", { sessionId: parentSessionId });
    if (!parent || parent.visibility !== "space" || parent.parentSessionId) {
      throw badRequestResponse("A thread's parent must be a bot's channel");
    }
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.SPACE, id: spaceId },
      userId,
      chatRoleNeeded(parent, "post"),
    );
    const root = await invoke(spaceId, "chat.message", {
      sessionId: parent.id,
      seq: rootSeq,
    });
    if (!root?.visible) {
      throw badRequestResponse("params.threadRootSeq must be a message in the channel");
    }
    const existing = (
      await invoke(spaceId, "chat.threads", { parentSessionId: parent.id })
    ).find((thread) => thread.threadRootSeq === rootSeq);
    if (existing) return existing.id;
    const thread = await invoke(
      spaceId,
      "chat.create",
      {
        session: {
          title: mentionsToText(root.content).trim().slice(0, 60) || "Thread",
          source,
          visibility: "space",
          access: parent.access,
          rolePrompt: null,
          avatar: null,
          node: parent.node,
          nodeAgent: parent.nodeAgent,
          managedBy: null,
          parentSessionId: parent.id,
          threadRootSeq: rootSeq,
        },
      },
      { userId },
    );
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.chat,
      data: { sessionId: thread.id, parentSessionId: parent.id, state: "created" },
    });
    return thread.id;
  }

  const title = requireStringParam(params, "title").trim();
  if (!title) throw badRequestResponse("params.title is required");
  const node = optionalStringParam(params, "node");
  const nodeAgent = node
    ? await requireNodeAgent(
        services,
        spaceId,
        userId,
        node,
        optionalStringParam(params, "nodeAgent"),
      )
    : null;

  if (visibility === "private") {
    for (const name of ["rolePrompt", "avatar", "access"]) {
      if (params[name] !== undefined) {
        throw badRequestResponse(`params.${name} is only for a bot's channel`);
      }
    }
    const session = await invoke(
      spaceId,
      "chat.create",
      {
        session: {
          title,
          source,
          visibility,
          access: "editor",
          rolePrompt: null,
          avatar: null,
          node,
          nodeAgent,
          managedBy: null,
          parentSessionId: null,
          threadRootSeq: null,
        },
      },
      { userId },
    );
    return session.id;
  }

  await verifyAccess(
    services,
    spaceId,
    { type: ResourceType.SPACE, id: spaceId },
    userId,
    Permission.EDITOR,
  );
  const access: ChatAccess = node
    ? "editor"
    : oneOf<ChatAccess>(params, "access", ["viewer", "editor"], "editor");
  const channel = await invoke(
    spaceId,
    "chat.create",
    {
      session: {
        title,
        source,
        visibility,
        access,
        rolePrompt: optionalStringParam(params, "rolePrompt")?.trim() || null,
        avatar: optionalStringParam(params, "avatar")?.trim() || null,
        node,
        nodeAgent,
        managedBy: null,
        parentSessionId: null,
        threadRootSeq: null,
      },
    },
    { userId },
  );
  sendSyncEvent(spaceId, {
    topic: realtimeTopics.chat,
    data: { sessionId: channel.id, parentSessionId: null, state: "created" },
  });
  return channel.id;
}

/**
 * Agent sessions over the Agent Client Protocol
 *
 * The space is named by the `X-Space-Id` header.
 *
 * @tag AI
 * @jobToken
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireSpaceHeader(context);
      const body = await parseJsonBody<AcpJsonRpcRequest>(context.req.raw);

      if (body.jsonrpc !== "2.0" || !body.method) {
        return badRequestResponse("Invalid JSON-RPC 2.0 request");
      }

      const { services, credentials } = context.var;
      const requestId = body.id ?? null;
      const params = (body.params ?? {}) as Record<string, unknown>;

      if (body.method === "session/new") {
        const sessionId = await newSession(services, credentials, spaceId, params);
        return Response.json({ jsonrpc: "2.0", id: requestId, result: { sessionId } });
      }

      const sessionId = requireStringParam(params, "sessionId");

      if (body.method === "session/prompt") {
        const documentId = params.documentId;
        const prompt = params.prompt;
        const imageAttachments = parseImageAttachments(params.imageAttachments);
        const additionalContext = params.additionalContext;
        const timeZone = params.timeZone;
        const parsedVoice = parseVoiceRequest(params.voice);
        const screen = parseScreenContext(params.screen);

        if (documentId !== undefined && typeof documentId !== "string") {
          return badRequestResponse("params.documentId must be a string");
        }
        if (additionalContext !== undefined && typeof additionalContext !== "string") {
          return badRequestResponse("params.additionalContext must be a string");
        }
        if (timeZone !== undefined && !isTimeZone(timeZone)) {
          return badRequestResponse("params.timeZone must be an IANA time zone");
        }
        if (imageAttachments === null) {
          return badRequestResponse(
            "params.imageAttachments must contain valid image uploads",
          );
        }
        const attachments = parseChatAttachments(params.attachments, spaceId);
        if (attachments === null) {
          return badRequestResponse(
            "params.attachments must contain valid uploaded files",
          );
        }
        if (
          !Array.isArray(prompt) ||
          prompt.length === 0 ||
          typeof (prompt[0] as { text?: unknown }).text !== "string"
        ) {
          return badRequestResponse(
            "params.prompt must be a non-empty array with a text entry",
          );
        }
        const { session, userId, jobToken } = await requireChatSession(
          services,
          credentials,
          spaceId,
          sessionId,
          "post",
        );
        let voiceRequest = parsedVoice;
        if (parsedVoice) {
          const preferences = await invoke(spaceId, "preferences.user", {
            userId,
          });
          const preferred = assistantVoiceSpec(
            parsedVoice.language,
            preferences[ASSISTANT_VOICE_PREFERENCE] ?? "libritts",
          );
          if (preferred)
            voiceRequest = { language: parsedVoice.language, voice: preferred };
        }
        if (session.node && imageAttachments.length) {
          return badRequestResponse("Chats on a node take no image attachments");
        }
        if (
          await invoke(spaceId, "chat.isArchived", {
            archived: session.archived,
            parentSessionId: session.parentSessionId,
          })
        ) {
          return badRequestResponse("This bot is archived; restore it before posting");
        }

        const round = postChatMessage(
          services,
          session,
          {
            authorId: userId,
            text: (prompt[0] as { text: string }).text,
            attachments,
            imageAttachments,
            additionalContext: (additionalContext as string | undefined) || undefined,
            documentId: documentId as string | undefined,
            timeZone: timeZone as string | undefined,
            screen,
            voiceTurn: voiceRequest !== undefined,
            voiceContext: voiceRequest
              ? voiceTurnContext(voiceRequest.language)
              : undefined,
          },
          jobToken,
        );
        return streamRound({ id: requestId, sessionId }, round, voiceRequest);
      }

      if (body.method === "session/load") {
        await requireChatSession(services, credentials, spaceId, sessionId, "read");
        const round = chatRound(spaceId, sessionId);
        if (!round) throw notFoundResponse("Running turn");
        return streamRound({ id: requestId, sessionId }, Promise.resolve(round));
      }

      if (body.method === "session/cancel") {
        await requireChatSession(services, credentials, spaceId, sessionId, "post");
        cancelChatRound(spaceId, sessionId);
        return Response.json({
          jsonrpc: "2.0",
          id: requestId,
          result: { cancelled: true },
        });
      }

      return badRequestResponse(`Unknown method: ${body.method}`);
    },
    {
      fallbackMessage: "Agent request failed",
      onError: (error) =>
        errorResponse(
          error instanceof Error ? error.message : "Agent request failed",
          500,
        ),
    },
  );
