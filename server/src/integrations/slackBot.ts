import { type Attribution, appPrincipal } from "#acl/apps.ts";
import { runAgentInWorker } from "#agent/agent.ts";
import type { AgentSpace } from "#agent/tools.ts";
import type { ChatMessage } from "#api/provider/types.ts";
import { getLocalOrigin } from "#config";
import { listActiveSpaceIds } from "#db/auth/spaceIndex.ts";

import { getExtension } from "#db/space/extensions.ts";
import { getOAuthIntegrationByExternalAccount } from "#db/space/oauthIntegrations.ts";
import { getSpaceSecretMetadata, getSpaceSecretValue } from "#db/space/spaceSecrets.ts";
import { getSpace } from "#db/space/spaces.ts";
import {
  attachmentInputs,
  type ChatAttachment,
} from "#integrations/chatAttachments.ts";
import { resolveLinkedAIProvider } from "#integrations/aiProvider.ts";
import { createJobToken } from "#jobs/jobToken.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";

export const SLACK_EXTENSION_ID = "slack";
const SLACK_BOT_PRINCIPAL = appPrincipal(SLACK_EXTENSION_ID);
export const SLACK_BOT_TOKEN_SECRET = "SLACK_BOT_TOKEN";
export const SLACK_APP_TOKEN_SECRET = "SLACK_APP_TOKEN";
const RECONCILE_INTERVAL_MS = 30_000;
const SLACK_API = "https://slack.com/api";
const MAX_MESSAGE_LENGTH = 3900;
const HISTORY_LIMIT = 30;
const MAX_FOOTER_LENGTH = 400;
const FATAL_ERRORS = new Set([
  "account_inactive",
  "invalid_auth",
  "missing_scope",
  "not_allowed_token_type",
  "not_authed",
  "token_revoked",
]);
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

interface SlackFile {
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
}

interface SlackMessage {
  type?: string;
  subtype?: string;
  channel: string;
  channel_type?: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  user?: string;
  username?: string;
  bot_id?: string;
  files?: SlackFile[];
}

interface SlackEnvelope {
  type: string;
  envelope_id?: string;
  payload?: {
    event?: SlackMessage;
    event_id?: string;
    team_id?: string;
  };
}

class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    status: number,
  ) {
    super(`Slack ${method} failed (${status}): ${code}`);
    this.name = "SlackApiError";
  }
}

async function slackRequest(
  token: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${SLACK_API}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(method === "POST"
        ? {
            "Content-Type":
              body === undefined
                ? "application/x-www-form-urlencoded"
                : "application/json; charset=utf-8",
          }
        : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || json.ok !== true) {
    const code = typeof json.error === "string" ? json.error : `http_${res.status}`;
    throw new SlackApiError(path, code, res.status);
  }
  return json;
}

function splitSlackMessage(text: string): string[] {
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

export async function sendSlackDirectMessage(
  botToken: string,
  recipientId: string,
  text: string,
): Promise<void> {
  const opened = await slackRequest(botToken, "POST", "conversations.open", {
    users: recipientId,
  });
  const channel = opened.channel as { id?: string } | undefined;
  if (!channel?.id) throw new Error("Slack conversations.open returned no channel");
  for (const content of splitSlackMessage(text)) {
    await slackRequest(botToken, "POST", "chat.postMessage", {
      channel: channel.id,
      text: content,
      unfurl_links: false,
    });
  }
}

function isBefore(a: string, b: string): boolean {
  return Number(a) < Number(b);
}

function sentAt(timestamp: string): number {
  return Number(timestamp) * 1000;
}

function toChatAttachments(files: SlackFile[] | undefined): ChatAttachment[] {
  return (files ?? []).flatMap((file) => {
    const url = file.url_private_download ?? file.url_private;
    if (!url || !file.name) return [];
    return [
      {
        url,
        name: file.name,
        size: file.size ?? 0,
        ...(file.mimetype ? { contentType: file.mimetype } : {}),
      },
    ];
  });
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
  return `Tools: ${footer.length > MAX_FOOTER_LENGTH ? `${footer.slice(0, MAX_FOOTER_LENGTH)}…` : footer}`;
}

function slackContext(spaces: AgentSpace[]): string {
  const where =
    "These messages come from a Slack conversation, each prefixed with its author. Your reply is posted there, so use Slack mrkdwn (*bold*, _italic_, <url|text>), not Discord or standard Markdown. A last line starting with Tools: in your earlier replies lists the tools you called that turn; call them again if you need their results. " +
    "The space's bots are yours to work with: list_bots shows their channels, send_bot_message messages one, and spawn_bot starts your own; archive_bot retires one and restore_bot brings it back, while remove_bot deletes it.";
  if (spaces.length === 1)
    return `${where} You work in the Vektor space "${spaces[0].name}".`;
  const list = spaces.map((space) => `- ${space.name} (${space.id})`).join("\n");
  return `${where} You work in these Vektor spaces; pass a tool's \`space\` to pick one, the first is the default:\n${list}`;
}

function connectSlackBot(
  platform: Platform,
  botToken: string,
  appToken: string,
  spaces: () => string[],
): () => void {
  let stopped = false;
  let socket: WebSocket | null = null;
  let botId = "";
  let botAppId = "";
  let teamId = "";
  const seen = new Set<string>();
  const seenOrder: string[] = [];

  async function slack(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    return await slackRequest(botToken, method, path, body);
  }

  async function authenticate(): Promise<boolean> {
    try {
      const identity = await slack("POST", "auth.test");
      botId = typeof identity.user_id === "string" ? identity.user_id : "";
      botAppId = typeof identity.bot_id === "string" ? identity.bot_id : "";
      teamId = typeof identity.team_id === "string" ? identity.team_id : "";
      return true;
    } catch (error) {
      if (error instanceof SlackApiError && FATAL_ERRORS.has(error.code)) {
        appLogger.error("Slack rejected the bot; fix the token or scopes", {
          spaces: spaces(),
          code: error.code,
        });
        return false;
      }
      throw error;
    }
  }

  function isDirect(message: SlackMessage): boolean {
    return message.channel_type === "im" || message.channel.startsWith("D");
  }

  async function reply(message: SlackMessage, text: string): Promise<void> {
    const threadTs =
      message.thread_ts ?? (isDirect(message) ? undefined : message.ts);
    for (const content of splitSlackMessage(text)) {
      await slack("POST", "chat.postMessage", {
        channel: message.channel,
        text: content,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    }
  }

  function authorLine(message: SlackMessage): string | null {
    const text = botId
      ? (message.text ?? "")
          .replace(new RegExp(`<@${botId}(\\|[^>]*)?>`, "g"), "")
          .trim()
      : (message.text ?? "").trim();
    if (!text && (message.files ?? []).length === 0) return null;
    const author =
      message.user ?? message.username ?? message.bot_id ?? "unknown";
    return `@${author}:${text ? ` ${text}` : ""}`;
  }

  async function userMessage(
    space: AgentSpace,
    message: SlackMessage,
    line: string,
  ): Promise<ChatMessage> {
    const { images, files } = await attachmentInputs(
      space,
      toChatAttachments(message.files),
      sentAt(message.ts),
      platform.fetch,
      { Authorization: `Bearer ${botToken}` },
    );
    const lines = [
      ...images.map(
        (image) =>
          `- ${image.name} (${image.mediaType}): included directly as an image input`,
      ),
      ...files.map(
        (file) =>
          `- ${file.name} (${file.contentType}, ${file.size} bytes): ${file.url}`,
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

  async function channelHistory(
    space: AgentSpace,
    message: SlackMessage,
  ): Promise<ChatMessage[]> {
    const query = new URLSearchParams({
      channel: message.channel,
      limit: String(message.thread_ts ? 100 : HISTORY_LIMIT),
    });
    if (message.thread_ts) query.set("ts", message.thread_ts);
    const result = await slack(
      "GET",
      message.thread_ts
        ? `conversations.replies?${query.toString()}`
        : `conversations.history?${query.toString()}`,
    );
    const all = (result.messages ?? []) as SlackMessage[];
    const earlier = all
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .filter(
        (entry) => entry.ts !== message.ts && isBefore(entry.ts, message.ts),
      )
      .slice(-HISTORY_LIMIT);
    const history = await Promise.all(
      earlier.map((entry): ChatMessage | null | Promise<ChatMessage> => {
        if (
          entry.subtype &&
          entry.subtype !== "bot_message" &&
          entry.subtype !== "file_share" &&
          entry.subtype !== "thread_broadcast"
        ) {
          return null;
        }
        if (entry.user === botId || (botAppId && entry.bot_id === botAppId)) {
          return { role: "assistant", content: entry.text ?? "" };
        }
        const line = authorLine(entry);
        return line ? userMessage(space, entry, line) : null;
      }),
    );
    return history.filter((entry): entry is ChatMessage => entry !== null);
  }

  async function agentSpaces(
    message: SlackMessage,
  ): Promise<Array<AgentSpace & { linkedUserId: string | null }>> {
    const entries = await Promise.all(
      spaces().map(async (spaceId) => {
        const space = await getSpace(platform, spaceId);
        if (!space) throw new Error(`Space ${spaceId} not found`);
        const linked = message.user
          ? await getOAuthIntegrationByExternalAccount(
              { platform, spaceId },
              SLACK_EXTENSION_ID,
              message.user,
            )
          : null;
        return { space, linked };
      }),
    );
    const name =
      entries.find((entry) => entry.linked)?.linked?.externalUsername ??
      message.user ??
      "Slack user";
    return entries.map(({ space, linked }) => {
      const attribution: Attribution = {
        app: SLACK_EXTENSION_ID,
        onBehalfOf: {
          ...(linked ? { userId: linked.userId } : {}),
          name,
        },
      };
      return {
        id: space.id,
        name: space.name,
        jobToken: createJobToken(space.id, SLACK_BOT_PRINCIPAL, attribution),
        linkedUserId: linked?.userId ?? null,
      };
    });
  }

  async function answer(message: SlackMessage, line: string): Promise<void> {
    try {
      const spaceList = await agentSpaces(message);
      const [primary] = spaceList;
      if (!primary) throw new Error("No space uses this bot any more");
      if (spaceList.every((space) => !space.linkedUserId)) {
        await reply(
          message,
          "I only answer people who linked their Slack account in Vektor: Settings → Integrations → Slack.",
        );
        return;
      }
      const [history, current] = await Promise.all([
        channelHistory(primary, message),
        userMessage(primary, message, line),
      ]);
      const provider = await resolveLinkedAIProvider(platform, spaceList);
      const thread = message.thread_ts ?? (isDirect(message) ? "dm" : message.ts);
      const result = await runAgentInWorker(platform, {
        chatId: `slack-${message.channel}-${thread}`,
        messages: [
          ...history,
          current,
          { role: "user", content: slackContext(spaceList) },
        ],
        apiUrl: getLocalOrigin(),
        spaceId: primary.id,
        connectedProviders: [],
        userId: SLACK_BOT_PRINCIPAL,
        jobToken: primary.jobToken,
        ...(provider ? { provider } : {}),
        ...(spaceList.length > 1 ? { spaces: spaceList } : {}),
      });
      const footer = toolFooter(result.messages, spaceList);
      const text = result.content.trim() || "Done, without a text reply.";
      await reply(message, footer ? `${text}\n\n${footer}` : text);
    } catch (error) {
      appLogger.error("Slack bot turn failed", { error });
      await reply(
        message,
        `That failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const queues = new Map<string, Promise<void>>();
  function enqueue(message: SlackMessage, line: string): void {
    const thread = message.thread_ts ?? (isDirect(message) ? "" : message.ts);
    const key = `${message.channel}:${thread}`;
    const next = (queues.get(key) ?? Promise.resolve())
      .then(() => answer(message, line))
      .catch((error) => appLogger.error("Slack bot reply failed", { error }));
    queues.set(key, next);
    void next.finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  }

  function markSeen(eventId: string): boolean {
    if (seen.has(eventId)) return true;
    seen.add(eventId);
    seenOrder.push(eventId);
    if (seenOrder.length > 1000) {
      const oldest = seenOrder.shift();
      if (oldest) seen.delete(oldest);
    }
    return false;
  }

  function onEvent(eventId: string, message: SlackMessage): void {
    if (markSeen(eventId)) return;
    if (message.type === "app_mention") {
      if (message.bot_id) return;
    } else if (message.type === "message") {
      if (message.bot_id || !isDirect(message)) return;
      if (message.subtype && message.subtype !== "file_share") return;
      if (message.user === botId) return;
    } else {
      return;
    }
    const line = authorLine(message);
    if (line) enqueue(message, line);
  }

  function onDispatch(envelope: SlackEnvelope): void {
    const { payload } = envelope;
    if (!payload?.event || !payload.event_id) return;
    if (payload.team_id && teamId && payload.team_id !== teamId) return;
    onEvent(payload.event_id, payload.event);
  }

  async function openSocketUrl(): Promise<string> {
    const opened = await slackRequest(appToken, "POST", "apps.connections.open");
    const url = typeof opened.url === "string" ? opened.url : "";
    if (!url) throw new Error("Slack apps.connections.open returned no URL");
    return url;
  }

  function connect(url: string): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url);
      socket = ws;

      ws.onmessage = (event) => {
        const envelope = JSON.parse(String(event.data)) as SlackEnvelope;
        if (envelope.envelope_id) {
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        }
        if (envelope.type === "hello") {
          appLogger.info("Slack bot connected", {
            bot: botId,
            spaces: spaces(),
          });
          return;
        }
        if (envelope.type === "disconnect") {
          ws.close(4000, "Slack disconnected");
          return;
        }
        if (envelope.type === "events_api") onDispatch(envelope);
      };
      ws.onerror = () => {
        try {
          ws.close(4000, "Socket error");
        } catch {
          // The socket is already closed.
        }
      };
      ws.onclose = (event) => {
        resolve(event.code);
      };
    });
  }

  void (async () => {
    while (!stopped) {
      try {
        if (!botId && !(await authenticate())) return;
        if (stopped) return;
        const url = await openSocketUrl();
        if (stopped) return;
        await connect(url);
      } catch (error) {
        if (error instanceof SlackApiError && FATAL_ERRORS.has(error.code)) {
          appLogger.error("Slack rejected the app token; enable Socket Mode", {
            spaces: spaces(),
            code: error.code,
          });
          return;
        }
        appLogger.error("Slack bot connection failed", {
          error,
          spaces: spaces(),
        });
      }
      if (stopped) return;
      await new Promise((resolve) => setTimeout(resolve, 1000 + Math.random() * 4000));
    }
  })().catch((error) => appLogger.error("Slack bot stopped", { error }));

  return () => {
    stopped = true;
    socket?.close(1000, "Stopped");
  };
}

interface SpaceSlackTokens {
  botToken: string;
  appToken: string;
  botUpdatedAt: number;
  appUpdatedAt: number;
}

const spaceTokens = new Map<string, SpaceSlackTokens>();
const connections = new Map<string, { botToken: string; stop: () => void }>();
let reconcileTimer: ReturnType<typeof setInterval> | null = null;
let reconciling = false;

function spacesUsing(appToken: string, botToken: string): string[] {
  return [...spaceTokens]
    .filter(
      ([, entry]) =>
        entry.appToken === appToken && entry.botToken === botToken,
    )
    .map(([spaceId]) => spaceId)
    .sort();
}

async function reconcileSlackBots(platform: Platform): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    const wanted = new Map<
      string,
      { botUpdatedAt: number; appUpdatedAt: number }
    >();
    for (const spaceId of await listActiveSpaceIds(platform)) {
      try {
        const store = { platform, spaceId };
        if (!(await getExtension(store, SLACK_EXTENSION_ID))) continue;
        const bot = await getSpaceSecretMetadata(store, SLACK_BOT_TOKEN_SECRET);
        const app = await getSpaceSecretMetadata(store, SLACK_APP_TOKEN_SECRET);
        if (bot && app) {
          wanted.set(spaceId, {
            botUpdatedAt: bot.updatedAt.getTime(),
            appUpdatedAt: app.updatedAt.getTime(),
          });
        }
      } catch (error) {
        appLogger.error("Slack bot reconcile failed for space", { spaceId, error });
      }
    }

    for (const [spaceId, entry] of spaceTokens) {
      const next = wanted.get(spaceId);
      if (
        !next ||
        next.botUpdatedAt !== entry.botUpdatedAt ||
        next.appUpdatedAt !== entry.appUpdatedAt
      ) {
        spaceTokens.delete(spaceId);
      }
    }
    for (const [spaceId, next] of wanted) {
      if (spaceTokens.has(spaceId)) continue;
      const store = { platform, spaceId };
      const botToken = await getSpaceSecretValue(store, SLACK_BOT_TOKEN_SECRET);
      const appToken = await getSpaceSecretValue(store, SLACK_APP_TOKEN_SECRET);
      if (botToken && appToken) {
        spaceTokens.set(spaceId, {
          botToken,
          appToken,
          botUpdatedAt: next.botUpdatedAt,
          appUpdatedAt: next.appUpdatedAt,
        });
      }
    }

    const byApp = new Map<
      string,
      { botToken: string; conflict: boolean; spaceIds: string[] }
    >();
    const appsByBot = new Map<string, Set<string>>();
    for (const [spaceId, entry] of spaceTokens) {
      const apps = appsByBot.get(entry.botToken) ?? new Set<string>();
      apps.add(entry.appToken);
      appsByBot.set(entry.botToken, apps);

      const group = byApp.get(entry.appToken);
      if (!group) {
        byApp.set(entry.appToken, {
          botToken: entry.botToken,
          conflict: false,
          spaceIds: [spaceId],
        });
        continue;
      }
      if (group.botToken !== entry.botToken) group.conflict = true;
      group.spaceIds.push(spaceId);
    }
    for (const [appToken, group] of byApp) {
      const apps = appsByBot.get(group.botToken)?.size ?? 0;
      if (!group.conflict && apps === 1) continue;
      appLogger.error(
        "Spaces mix Slack app tokens and bot tokens; use one Slack app and bot per workspace",
        { spaces: group.spaceIds.sort() },
      );
      byApp.delete(appToken);
    }

    for (const [appToken, connection] of connections) {
      if (byApp.get(appToken)?.botToken === connection.botToken) continue;
      connection.stop();
      connections.delete(appToken);
    }
    if (!reconcileTimer) return;
    for (const [appToken, group] of byApp) {
      if (connections.has(appToken)) continue;
      connections.set(appToken, {
        botToken: group.botToken,
        stop: connectSlackBot(
          platform,
          group.botToken,
          appToken,
          () => spacesUsing(appToken, group.botToken),
        ),
      });
    }
  } finally {
    reconciling = false;
  }
}

export function startSlackBots(platform: Platform): void {
  if (reconcileTimer) return;
  const reconcile = () =>
    void reconcileSlackBots(platform).catch((error) =>
      appLogger.error("Slack bot reconcile failed", { error }),
    );
  reconcileTimer = setInterval(reconcile, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
  reconcile();
}

export function stopSlackBots(): void {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
  for (const connection of connections.values()) connection.stop();
  connections.clear();
  spaceTokens.clear();
}
