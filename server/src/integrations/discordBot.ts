import type { AIProvider, ChatMessage } from "@vektorapp/agent";
import type { Attribution } from "#acl/apps.ts";
import { canAccess } from "#acl/guards.ts";
import { createJobToken } from "#acl/jobToken.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { runAgentTurn } from "#agent/agent.ts";
import type { AgentSpace } from "#agent/toolkit/config.ts";
import { getLocalOrigin } from "#config";
import { invoke } from "#core/client.ts";
import { listActiveSpaceIds } from "#db/spaceIndex.ts";
import { getExtension } from "#extensions/store.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import {
  attachmentInputs,
  type DiscordAttachment,
} from "#integrations/discordAttachments.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import { getSpace } from "#spaces/spaces.ts";
import type { SafeFetch } from "#utils/ssrf.ts";

export const DISCORD_EXTENSION_ID = "discord";
export const DISCORD_BOT_TOKEN_SECRET = "DISCORD_BOT_TOKEN";
const RECONCILE_INTERVAL_MS = 30_000;
const DISCORD_API = "https://discord.com/api/v10";
const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const INTENTS = (1 << 9) | (1 << 12);
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const MAX_MESSAGE_LENGTH = 2000;
const HISTORY_LIMIT = 30;
const MAX_CACHED_CHANNELS = 200;
const KEY_ARGUMENTS = [
  "query",
  "documentId",
  "id",
  "slug",
  "title",
  "path",
  "name",
  "command",
];
const MAX_FOOTER_LENGTH = 400;

interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  content: string;
  author: { id: string; username: string; global_name?: string | null; bot?: boolean };
  mentions: Array<{ id: string }>;
  attachments?: DiscordAttachment[];
}

interface GatewayPayload {
  op: number;
  d: unknown;
  s: number | null;
  t: string | null;
}

function splitDiscordMessage(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE_LENGTH) {
    const lineBreak = rest.lastIndexOf("\n", MAX_MESSAGE_LENGTH);
    const cut = lineBreak > 0 ? lineBreak : MAX_MESSAGE_LENGTH;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  parts.push(rest);
  return parts;
}

async function discordRequest(
  botToken: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`${DISCORD_API}${path}`, {
    method,
    headers: { Authorization: `Bot ${botToken}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Discord ${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.status === 204 ? null : await res.json();
}

export async function sendDiscordDirectMessage(
  botToken: string,
  recipientId: string,
  text: string,
): Promise<void> {
  const channel = (await discordRequest(botToken, "POST", "/users/@me/channels", {
    recipient_id: recipientId,
  })) as { id: string };
  for (const content of splitDiscordMessage(text)) {
    await discordRequest(botToken, "POST", `/channels/${channel.id}/messages`, {
      content,
      allowed_mentions: { parse: [] },
    });
  }
}

function isBefore(a: string, b: string): boolean {
  return BigInt(a) < BigInt(b);
}

function mergeMessages(
  older: DiscordMessage[],
  fresher: DiscordMessage[],
): DiscordMessage[] {
  const byId = new Map([...older, ...fresher].map((message) => [message.id, message]));
  return [...byId.values()]
    .sort((a, b) => (isBefore(a.id, b.id) ? -1 : 1))
    .slice(-2 * HISTORY_LIMIT);
}

function toolFooter(messages: ChatMessage[], spaces: AgentSpace[]): string | null {
  const calls = messages.flatMap((message) =>
    (message.tool_calls ?? []).map((call) => {
      const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      const key = KEY_ARGUMENTS.map((name) => args[name]).find(
        (value) => typeof value === "string" && value,
      ) as string | undefined;
      const space = spaces.find((candidate) => candidate.id === args.space);
      const subject = key ? ` ${key.length > 40 ? `${key.slice(0, 40)}…` : key}` : "";
      return `${call.function.name}${subject.replaceAll("\n", " ")}${space ? ` (${space.name})` : ""}`;
    }),
  );
  const unique = calls.filter((call, index) => calls[index - 1] !== call);
  if (unique.length === 0) return null;
  const footer = unique.join(" · ");
  return `-# ${footer.length > MAX_FOOTER_LENGTH ? `${footer.slice(0, MAX_FOOTER_LENGTH)}…` : footer}`;
}

async function linkedAIProvider(
  safeFetch: SafeFetch,
  spaces: Array<{ id: string; linkedUserId: string | null }>,
): Promise<AIProvider | null> {
  for (const space of spaces) {
    if (!space.linkedUserId) continue;
    const provider = await resolveUserAIProvider(safeFetch, space.id, space.linkedUserId);
    if (provider.provider === "integration") return provider;
  }
  return null;
}

function discordContext(spaces: AgentSpace[]): string {
  const where =
    "These messages come from a Discord channel, each prefixed with its author. Your reply is posted there, so use Discord markdown. A last line starting with -# in your earlier replies lists the tools you called that turn; call them again if you need their results. " +
    "The space's bots are yours to work with: list_bots shows their channels, send_bot_message messages one, and spawn_bot starts your own; archive_bot retires one and restore_bot brings it back, while remove_bot deletes it.";
  if (spaces.length === 1)
    return `${where} You work in the Vektor space "${spaces[0].name}".`;
  const list = spaces.map((space) => `- ${space.name} (${space.id})`).join("\n");
  return `${where} You work in these Vektor spaces; pass a tool's \`space\` to pick one, the first is the default:\n${list}`;
}

function connectDiscordBot(
  services: Services,
  botToken: string,
  spaces: () => string[],
): () => void {
  let stopped = false;
  let socket: WebSocket | null = null;
  let botId = "";
  let session: { id: string; resumeUrl: string } | null = null;
  let seq: number | null = null;

  async function discord(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    return await discordRequest(botToken, method, path, body);
  }

  async function reply(message: DiscordMessage, text: string): Promise<void> {
    for (const [index, content] of splitDiscordMessage(text).entries()) {
      await discord("POST", `/channels/${message.channel_id}/messages`, {
        content,
        allowed_mentions: { parse: [] },
        ...(index === 0 ? { message_reference: { message_id: message.id } } : {}),
      });
    }
  }

  function authorLine(message: DiscordMessage): string | null {
    const text = message.content
      .replaceAll(`<@${botId}>`, "")
      .replaceAll(`<@!${botId}>`, "")
      .trim();
    if (!text && (message.attachments ?? []).length === 0) return null;
    return `@${message.author.username}:${text ? ` ${text}` : ""}`;
  }

  async function userMessage(
    space: AgentSpace,
    message: DiscordMessage,
    line: string,
  ): Promise<ChatMessage> {
    const { images, files } = await attachmentInputs(space, message, services.fetch);
    const lines = [
      ...images.map(
        (image) =>
          `- ${image.name} (${image.mediaType}): included directly as an image input`,
      ),
      ...files.map(
        (file) => `- ${file.name} (${file.contentType}, ${file.size} bytes): ${file.url}`,
      ),
    ];
    if (lines.length === 0) return { role: "user", content: line };
    return {
      role: "user",
      content: `${line}\nAttached files, uploaded to "${space.name}":\n${lines.join("\n")}`,
      ...(images.length
        ? {
            images: images.map(({ mediaType, data }) => ({ mediaType, data })),
          }
        : {}),
    };
  }

  const channels = new Map<
    string,
    { messages: DiscordMessage[]; loaded: Promise<void> }
  >();

  function cachedChannel(channelId: string) {
    const cached = channels.get(channelId);
    if (cached) {
      channels.delete(channelId);
      channels.set(channelId, cached);
      return cached;
    }
    const entry = { messages: [] as DiscordMessage[], loaded: Promise.resolve() };
    entry.loaded = discord(
      "GET",
      `/channels/${channelId}/messages?limit=${HISTORY_LIMIT}`,
    )
      .then((fetched) => {
        entry.messages = mergeMessages(fetched as DiscordMessage[], entry.messages);
      })
      .catch((error) => {
        if (channels.get(channelId) === entry) channels.delete(channelId);
        throw error;
      });
    channels.set(channelId, entry);
    const oldest = channels.keys().next().value;
    if (channels.size > MAX_CACHED_CHANNELS && oldest) channels.delete(oldest);
    return entry;
  }

  function onMessageEvent(type: string, data: DiscordMessage): void {
    const entry = channels.get(data.channel_id);
    if (!entry) return;
    if (type === "MESSAGE_DELETE") {
      entry.messages = entry.messages.filter((message) => message.id !== data.id);
    } else if (type === "MESSAGE_UPDATE") {
      entry.messages = entry.messages.map((message) =>
        message.id === data.id ? { ...message, ...data } : message,
      );
    } else {
      entry.messages = mergeMessages(entry.messages, [data]);
    }
  }

  async function channelHistory(
    space: AgentSpace,
    message: DiscordMessage,
  ): Promise<ChatMessage[]> {
    const entry = cachedChannel(message.channel_id);
    await entry.loaded;
    const earlier = entry.messages
      .filter((cached) => isBefore(cached.id, message.id))
      .slice(-HISTORY_LIMIT);
    const history = await Promise.all(
      earlier.map((entry): ChatMessage | null | Promise<ChatMessage> => {
        if (entry.author.id === botId)
          return { role: "assistant", content: entry.content };
        const line = authorLine(entry);
        return line ? userMessage(space, entry, line) : null;
      }),
    );
    return history.filter((entry): entry is ChatMessage => entry !== null);
  }

  async function agentSpaces(
    message: DiscordMessage,
  ): Promise<Array<AgentSpace & { linkedUserId: string }>> {
    const resolved = await Promise.all(
      spaces().map(async (spaceId) => {
        const space = await getSpace(services, spaceId);
        if (!space) return null;
        const linked = await invoke(spaceId, "oauth.getByExternalAccount", {
          provider: DISCORD_EXTENSION_ID,
          externalAccountId: message.author.id,
        });
        if (!linked?.userId) return null;
        const allowed = await canAccess(
          services,
          spaceId,
          { type: ResourceType.SPACE, id: spaceId },
          linked.userId,
          Permission.VIEWER,
        );
        if (!allowed) return null;
        const attribution: Attribution = {
          app: DISCORD_EXTENSION_ID,
          onBehalfOf: {
            userId: linked.userId,
            name: message.author.global_name ?? message.author.username,
          },
        };
        return {
          id: spaceId,
          name: space.name,
          jobToken: createJobToken(spaceId, linked.userId, attribution),
          linkedUserId: linked.userId,
        };
      }),
    );
    return resolved.filter(
      (entry): entry is AgentSpace & { linkedUserId: string } => entry !== null,
    );
  }

  async function answer(message: DiscordMessage, line: string): Promise<void> {
    const typing = setInterval(
      () =>
        void discord("POST", `/channels/${message.channel_id}/typing`).catch(() => {}),
      8000,
    );
    void discord("POST", `/channels/${message.channel_id}/typing`).catch(() => {});
    try {
      const spaceList = await agentSpaces(message);
      const [primary] = spaceList;
      if (!primary) {
        await reply(
          message,
          "I only answer people who linked their Discord account in Vektor: Settings → Integrations → Discord.",
        );
        return;
      }
      const [history, current] = await Promise.all([
        channelHistory(primary, message),
        userMessage(primary, message, line),
      ]);
      const provider = await linkedAIProvider(services.fetch, spaceList);
      const result = await runAgentTurn(services, {
        chatId: `discord-${message.channel_id}`,
        messages: [
          ...history,
          current,
          { role: "user", content: discordContext(spaceList) },
        ],
        apiUrl: getLocalOrigin(),
        spaceId: primary.id,
        connectedProviders: [],
        connectOffers: [],
        canApprove: false,
        userId: primary.linkedUserId,
        jobToken: primary.jobToken,
        ...(provider ? { provider } : {}),
        ...(spaceList.length > 1 ? { spaces: spaceList } : {}),
      });
      const footer = toolFooter(result.messages, spaceList);
      const text = result.content.trim() || "Done, without a text reply.";
      await reply(message, footer ? `${text}\n${footer}` : text);
    } catch (error) {
      appLogger.error("Discord bot turn failed", { error });
      await reply(
        message,
        `That failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearInterval(typing);
    }
  }

  const queues = new Map<string, Promise<void>>();
  function enqueue(message: DiscordMessage, line: string): void {
    const key = message.channel_id;
    const next = (queues.get(key) ?? Promise.resolve())
      .then(() => answer(message, line))
      .catch((error) => appLogger.error("Discord bot reply failed", { error }));
    queues.set(key, next);
    void next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  }

  function onDispatch(type: string | null, data: unknown): void {
    if (type === "READY") {
      const ready = data as {
        session_id: string;
        resume_gateway_url: string;
        user: { id: string; username: string };
      };
      session = { id: ready.session_id, resumeUrl: ready.resume_gateway_url };
      botId = ready.user.id;
      channels.clear();
      appLogger.info("Discord bot connected", {
        bot: ready.user.username,
        spaces: spaces(),
      });
      return;
    }
    if (type === "MESSAGE_UPDATE" || type === "MESSAGE_DELETE") {
      onMessageEvent(type, data as DiscordMessage);
      return;
    }
    if (type !== "MESSAGE_CREATE") return;

    const message = data as DiscordMessage;
    onMessageEvent(type, message);
    if (message.author.bot) return;
    const isDirect = message.guild_id === undefined;
    if (!isDirect && !message.mentions.some((user) => user.id === botId)) return;

    const line = authorLine(message);
    if (line) enqueue(message, line);
  }

  function connect(): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(
        session ? `${session.resumeUrl}/?v=10&encoding=json` : GATEWAY_URL,
      );
      socket = ws;
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let acknowledged = true;
      const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));

      ws.onmessage = (event) => {
        const payload = JSON.parse(String(event.data)) as GatewayPayload;
        if (payload.s !== null) seq = payload.s;

        if (payload.op === 0) {
          onDispatch(payload.t, payload.d);
        } else if (payload.op === 10) {
          const interval = (payload.d as { heartbeat_interval: number })
            .heartbeat_interval;
          const beat = () => {
            if (!acknowledged) return ws.close(4000, "Heartbeat not acknowledged");
            acknowledged = false;
            send(1, seq);
            heartbeat = setTimeout(beat, interval);
          };
          heartbeat = setTimeout(beat, interval * Math.random());
          if (session) {
            send(6, { token: botToken, session_id: session.id, seq });
          } else {
            send(2, {
              token: botToken,
              intents: INTENTS,
              properties: { os: process.platform, browser: "vektor", device: "vektor" },
            });
          }
        } else if (payload.op === 11) {
          acknowledged = true;
        } else if (payload.op === 1) {
          send(1, seq);
        } else if (payload.op === 7) {
          ws.close(4000, "Reconnect requested");
        } else if (payload.op === 9) {
          if (!payload.d) {
            session = null;
            seq = null;
          }
          ws.close(4000, "Invalid session");
        }
      };
      ws.onclose = (event) => {
        clearTimeout(heartbeat);
        resolve(event.code);
      };
    });
  }

  void (async () => {
    while (!stopped) {
      const code = await connect();
      if (stopped) return;
      if (FATAL_CLOSE_CODES.has(code)) {
        appLogger.error("Discord rejected the bot; fix the token or intents", {
          spaces: spaces(),
          code,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 + Math.random() * 4000));
    }
  })().catch((error) => appLogger.error("Discord bot stopped", { error }));

  return () => {
    stopped = true;
    socket?.close(1000, "Stopped");
  };
}

interface SpaceBotToken {
  secretUpdatedAt: number;
  botToken: string;
}

const spaceTokens = new Map<string, SpaceBotToken>();
const connections = new Map<string, () => void>();
let reconcileTimer: ReturnType<typeof setInterval> | null = null;
let reconciling = false;

function spacesUsing(botToken: string): string[] {
  return [...spaceTokens]
    .filter(([, entry]) => entry.botToken === botToken)
    .map(([spaceId]) => spaceId)
    .sort();
}

async function reconcileDiscordBots(services: Services): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    const wanted = new Map<string, number>();
    for (const spaceId of await listActiveSpaceIds(services.authDb)) {
      try {
        if (!(await getExtension(spaceId, DISCORD_EXTENSION_ID))) continue;
        const secret = await invoke(spaceId, "secrets.get", {
          name: DISCORD_BOT_TOKEN_SECRET,
        });
        if (secret) wanted.set(spaceId, secret.updatedAt.getTime());
      } catch (error) {
        appLogger.error("Discord bot reconcile failed for space", { spaceId, error });
      }
    }

    for (const [spaceId, entry] of spaceTokens) {
      if (wanted.get(spaceId) !== entry.secretUpdatedAt) spaceTokens.delete(spaceId);
    }
    for (const [spaceId, secretUpdatedAt] of wanted) {
      if (spaceTokens.has(spaceId)) continue;
      const botToken = await invoke(spaceId, "secrets.value", {
        name: DISCORD_BOT_TOKEN_SECRET,
      });
      if (botToken) spaceTokens.set(spaceId, { secretUpdatedAt, botToken });
    }

    const tokens = new Set([...spaceTokens.values()].map((entry) => entry.botToken));
    for (const [botToken, stop] of connections) {
      if (tokens.has(botToken)) continue;
      stop();
      connections.delete(botToken);
    }
    if (!reconcileTimer) return;
    for (const botToken of tokens) {
      if (connections.has(botToken)) continue;
      connections.set(
        botToken,
        connectDiscordBot(services, botToken, () => spacesUsing(botToken)),
      );
    }
  } finally {
    reconciling = false;
  }
}

export function startDiscordBots(services: Services): void {
  if (reconcileTimer) return;
  const reconcile = () =>
    void reconcileDiscordBots(services).catch((error) =>
      appLogger.error("Discord bot reconcile failed", { error }),
    );
  reconcileTimer = setInterval(reconcile, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
  reconcile();
}

export function stopDiscordBots(): void {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
  for (const stop of connections.values()) stop();
  connections.clear();
  spaceTokens.clear();
}
