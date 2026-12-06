/**
 * The one turn loop every chat session runs through, private or a bot's.
 *
 * Posting appends a user row and makes sure the session's loop is running. A
 * round answers every user row up to the newest it saw when it started (its
 * `target`); rows posted while it runs wait for the next round of the same
 * loop. A loop is owned by the server, not by any connection: a disconnect does
 * not stop it, and `session/load` re-attaches to the round in progress.
 */

import { appOfPrincipal } from "#acl/apps.ts";
import { resolveGranteeName } from "#acl/directory.ts";
import { canAccess } from "#acl/guards.ts";
import {
  botPrincipal,
  channelOfBotPrincipal,
  eventAuthor,
  Permission,
  ResourceType,
  sourceOfEventAuthor,
} from "#acl/permissions.ts";
import type { ChatImage, ChatMessage } from "#api/provider/types.ts";
import { getLocalOrigin } from "#config";
import { coreTx, invoke } from "#core/client.ts";
import { openSpaceStore, type SpaceStore } from "#db/client/store.ts";
import { reserveAITokens } from "#db/space/aiUsage.ts";
import {
  appendChatMessages,
  type ChatSessionSummary,
  getChatMessage,
  getChatSession,
  isAnsweredRow,
  isChatSessionArchived,
  lastUserSeq,
  listChatMessagesAfter,
  type NewChatMessage,
  type StoredChatMessage,
  type StoredChatSession,
  updateChatSessionState,
} from "#db/space/chatSessions.ts";
import { listOAuthIntegrationsForUser } from "#db/space/oauthIntegrations.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import { createJobToken } from "#jobs/jobToken.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { closeChat } from "#runners/agents.ts";
import { runChatOnRunner } from "#runners/chat.ts";
import { type AgentEvent, runAgentInWorker } from "./agent.ts";
import { callModel } from "./model.ts";
import { scheduleProfileUpdate } from "./profileUpdater.ts";
import { AgentTurnError } from "./turnError.ts";

/**
 * One round of a session's loop. Finished rounds stay readable until the
 * loop is dropped, so a load just after a round ends still gets its result.
 */
export type ChatRound = {
  /** The newest user row this round answers. */
  target: number;
  /** All events emitted so far; replayed to late-joining clients. */
  events: AgentEvent[];
  /** Callbacks for clients subscribed to live events. */
  listeners: Set<(event: AgentEvent) => void>;
  /** Resolves once the round's rows are written. */
  promise: Promise<void>;
  done: boolean;
  error: string | null;
  abort: () => void;
};

/** A post held until the running round's reply is written. */
type QueuedChatPost = {
  id: string;
  text: string;
};

type ChatLoop = {
  round: ChatRound | null;
  done: boolean;
  /** The newest user row a poster is waiting on. */
  wanted: number;
  waiters: Array<{
    seq: number;
    resolve: (round: ChatRound) => void;
    reject: (error: Error) => void;
  }>;
  /** Posts waiting for the running round to be answered first. */
  pending: QueuedChatPost[];
  /** A private session's rounds run with the token its latest post came with. */
  jobToken: string | null;
  /** Set by `stopChat`: no further round starts. */
  stopping: boolean;
  /** Resolves once the loop has ended, its memory compaction included. */
  ended: Promise<void>;
};

/** Keyed by `spaceId:sessionId`. */
const loops = new Map<string, ChatLoop>();

/** How long a finished loop stays readable for clients catching up. */
const LOOP_RETENTION_MS = 5 * 60_000;

/** How much of the log past the memory the model reads before the oldest part is summarized. */
const MEMORY_BUDGET_CHARS = 120_000;

/** How many rows a fresh node session is told about. */
const PREAMBLE_ROWS = 12;

const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;

const loopKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`;

export function chatRound(spaceId: string, sessionId: string): ChatRound | null {
  return loops.get(loopKey(spaceId, sessionId))?.round ?? null;
}

export function isChatRunning(spaceId: string, sessionId: string): boolean {
  const loop = loops.get(loopKey(spaceId, sessionId));
  return !!loop && !loop.done;
}

/** The posts waiting behind the running round, in the order they arrived. */
function chatQueue(spaceId: string, sessionId: string): string[] {
  const loop = loops.get(loopKey(spaceId, sessionId));
  return loop && !loop.done ? loop.pending.map((post) => post.text) : [];
}

/** Stops the round in progress; its whole batch counts as answered. */
export function cancelChatRound(spaceId: string, sessionId: string): void {
  const round = chatRound(spaceId, sessionId);
  if (round && !round.done) round.abort();
}

/**
 * Stops the session's loop for good and resolves once it has ended: the round
 * in progress is cancelled and writes what it finished, and no other round
 * starts. A post that arrives afterwards starts a new loop.
 */
async function stopChat(spaceId: string, sessionId: string): Promise<void> {
  const loop = loops.get(loopKey(spaceId, sessionId));
  if (!loop || loop.done) return;
  loop.stopping = true;
  cancelChatRound(spaceId, sessionId);
  await loop.ended;
}

/**
 * Rewinds a session to just before its row `seq`, stopping any round first so
 * nothing is written behind the rewind. Refused for a row already folded into
 * the bot's memory, which cannot be unlearned.
 */
export async function revertChat(
  store: SpaceStore,
  session: StoredChatSession,
  seq: number,
): Promise<{ ok: true } | { ok: false; reason: "in-memory" }> {
  await stopChat(store.spaceId, session.id);
  // Read after stopping: the loop compacts memory as it ends.
  const current = await getChatSession(store, session.id);
  if (!current) throw new Error(`Chat session ${session.id} was deleted`);
  if (seq <= current.memoryThroughSeq) return { ok: false, reason: "in-memory" };
  await invoke(store, "chat.revert", { sessionId: session.id, seq });
  // A node agent's own session remembers the rewound turns; the next round opens a fresh one.
  if (session.node) closeChat({ spaceId: store.spaceId, chatId: session.id });
  announce(session, "reverted");
  return { ok: true };
}

function emitRoundEvent(round: ChatRound, event: AgentEvent) {
  round.events.push(event);
  for (const listener of round.listeners) listener(event);
}

/** A user row's own facts the model reads beside its text. */
export type ChatPost = {
  authorId: string;
  text: string;
  attachments: NonNullable<NewChatMessage["metadata"]>["attachments"];
  imageAttachments: NonNullable<NewChatMessage["metadata"]>["imageAttachments"];
  additionalContext?: string;
  documentId?: string;
  timeZone?: string;
  /** The posting bot's channel, when one bot messages another. */
  fromBot?: string;
};

/**
 * Appends a user row (and its additional context, as a row only the model
 * reads). Resolves once the round that answers it has started.
 *
 * A post that arrives while a round runs is held until that round's reply is
 * written, so the log reads in the order things were answered: the reply to
 * what came before, then the post, then its own reply. The caller does not
 * wait for that: a streaming response starts at once and simply begins later.
 */
export function postChatMessage(
  platform: Platform,
  session: StoredChatSession,
  post: ChatPost,
  /** The poster's job token; a private session's rounds run with it. */
  jobToken: string,
): Promise<ChatRound> {
  const loop = loops.get(loopKey(session.spaceId, session.id));
  const running = loop?.round;
  const waiting =
    loop && running && !running.done ? { loop, id: crypto.randomUUID() } : null;
  if (waiting) {
    waiting.loop.pending.push({ id: waiting.id, text: post.text });
    announce(session, "queued");
  }
  const after = running && !running.done ? running.promise : Promise.resolve();
  return after.then(() =>
    appendPost(platform, session, post, jobToken, waiting ?? undefined),
  );
}

async function appendPost(
  platform: Platform,
  session: StoredChatSession,
  post: ChatPost,
  jobToken: string,
  /** The queue entry to drop once the post is written. */
  waiting?: { loop: ChatLoop; id: string },
): Promise<ChatRound> {
  const store = await openSpaceStore(platform, session.spaceId);
  if (await isChatSessionArchived(store, session)) {
    throw new Error("This bot is archived; restore it before posting");
  }
  const [seq] = await appendChatMessages(store, session.id, [
    {
      role: "user",
      authorId: post.authorId,
      content: post.text,
      metadata: {
        ...(post.attachments?.length ? { attachments: post.attachments } : {}),
        ...(post.imageAttachments?.length
          ? { imageAttachments: post.imageAttachments }
          : {}),
        ...(post.documentId ? { documentId: post.documentId } : {}),
        ...(post.timeZone ? { timeZone: post.timeZone } : {}),
        ...(post.fromBot ? { fromBot: post.fromBot } : {}),
      },
    },
    ...(post.additionalContext
      ? [
          {
            role: "user" as const,
            content: `Additional context for the preceding message:\n${post.additionalContext}`,
            visible: false,
          },
        ]
      : []),
  ]).finally(() => {
    // The row is written (or the write failed); the queue no longer holds it.
    if (waiting) {
      const index = waiting.loop.pending.findIndex((entry) => entry.id === waiting.id);
      if (index >= 0) {
        waiting.loop.pending.splice(index, 1);
        announce(session, "queued");
      }
    }
  });
  return waitForRound(platform, session, seq, jobToken);
}

/** An event from an outside service, posted to a session. */
export type ChatEvent = {
  /** Names the service, e.g. `github`; see `EVENT_SOURCE_PATTERN`. */
  source: string;
  text: string;
  /** A JSON payload the model reads beside the text. */
  data?: unknown;
  /** Waits for the next round instead of starting one. */
  quiet: boolean;
  /** The principal that posted it, kept for the record. */
  sentBy: string;
};

/**
 * Appends event rows as one block, then has a single round answer the waking
 * ones. Batching them is what keeps a burst of events from taking a turn each.
 */
async function appendChatEvents(
  platform: Platform,
  session: StoredChatSession,
  events: ChatEvent[],
  /** The poster's job token; a private session's rounds run with it. */
  jobToken: string | null,
): Promise<number> {
  const store = await openSpaceStore(platform, session.spaceId);
  if (await isChatSessionArchived(store, session)) {
    throw new Error("This bot is archived; restore it before posting events");
  }
  const seqs = await appendChatMessages(
    store,
    session.id,
    events.map((event) => ({
      role: "user",
      authorId: eventAuthor(event.source),
      content: event.text,
      metadata: {
        event: {
          source: event.source,
          sentBy: event.sentBy,
          ...(event.data === undefined ? {} : { data: event.data }),
        },
        ...(event.quiet ? { quiet: true } : {}),
      },
    })),
  );
  const last = seqs.at(-1);
  if (last === undefined) throw new Error("An event appended no row");
  const waking = events.findLastIndex((event) => !event.quiet);
  if (waking === -1) {
    announce(session, "posted");
  } else {
    // The round's target is read after the whole batch landed, so it answers all of it.
    const seq = seqs[waking];
    if (seq === undefined) throw new Error("A waking event appended no row");
    waitForRound(platform, session, seq, jobToken).catch((error) => {
      appLogger.error("Chat event found no round", {
        spaceId: session.spaceId,
        sessionId: session.id,
        error,
      });
    });
  }
  return last;
}

/**
 * Appends an event row. A waking event starts a round like a post does, and is
 * batched with whatever else arrived; a quiet one is only read by the next.
 * Neither waits for the round: the service posting it is not listening.
 */
export async function postChatEvent(
  platform: Platform,
  session: StoredChatSession,
  event: ChatEvent,
  /** The poster's job token; a private session's rounds run with it. */
  jobToken: string | null,
): Promise<number> {
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(platform, session, [event], jobToken);
}

/**
 * Appends a batch of events as one block. The caller waits for a running round
 * first (see {@link waitForChatIdle}), so the batch is answered by one round
 * after it rather than interrupting the current one.
 */
export async function postChatEvents(
  platform: Platform,
  session: StoredChatSession,
  events: ChatEvent[],
  /** The poster's job token; a private session's rounds run with it. */
  jobToken: string | null,
): Promise<number> {
  if (events.length === 0) throw new Error("A chat event batch cannot be empty");
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(platform, session, events, jobToken);
}

/** Resolves once no round runs for the session, so work can be queued behind it. */
export function waitForChatIdle(spaceId: string, sessionId: string): Promise<void> {
  const running = loops.get(loopKey(spaceId, sessionId))?.round;
  return running && !running.done ? running.promise : Promise.resolve();
}

/**
 * Registers interest in the round that answers `seq`, starting the session's
 * loop when none runs. Nothing awaits between the check and the registration,
 * so a loop finishing concurrently either sees this waiter or is replaced.
 */
function waitForRound(
  platform: Platform,
  session: StoredChatSession,
  seq: number,
  jobToken: string | null,
): Promise<ChatRound> {
  const key = loopKey(session.spaceId, session.id);
  let loop = loops.get(key);
  if (!loop || loop.done) {
    loop = {
      round: null,
      done: false,
      wanted: 0,
      waiters: [],
      pending: [],
      jobToken: null,
      stopping: false,
      ended: Promise.resolve(),
    };
    loops.set(key, loop);
    loop.ended = runLoop(platform, session.spaceId, session.id, loop);
  }
  loop.wanted = Math.max(loop.wanted, seq);
  if (session.visibility === "private") loop.jobToken = jobToken;
  // Already answered (or being answered) by this loop's latest round.
  const current = loop.round;
  if (current && current.target >= seq) return Promise.resolve(current);
  return new Promise((resolve, reject) => {
    loop.waiters.push({ seq, resolve, reject });
  });
}

function announce(
  session: StoredChatSession,
  state: "started" | "ended" | "posted" | "queued" | "reverted",
) {
  if (session.visibility !== "space") return;
  sendSyncEvent(session.spaceId, {
    topic: realtimeTopics.chat,
    data: { sessionId: session.id, parentSessionId: session.parentSessionId, state },
  });
}

async function runLoop(
  platform: Platform,
  spaceId: string,
  sessionId: string,
  loop: ChatLoop,
): Promise<void> {
  const key = loopKey(spaceId, sessionId);
  /** The wanted row a pass already looked for again; a rewound one is never found. */
  let rechecked = 0;
  try {
    for (;;) {
      const store = await openSpaceStore(platform, spaceId);
      const session = await getChatSession(store, sessionId);
      if (!session) throw new Error(`Chat session ${sessionId} was deleted`);
      const target = await lastUserSeq(store, sessionId);
      if (target <= session.repliedThroughSeq) {
        // A post that registered after the read above is answered by another pass.
        if (loop.wanted > session.repliedThroughSeq && loop.wanted !== rechecked) {
          rechecked = loop.wanted;
          continue;
        }
        // Anyone still waiting posted a row an earlier round already answered.
        for (const waiter of loop.waiters) {
          if (loop.round) waiter.resolve(loop.round);
          else waiter.reject(new Error("The message was already answered"));
        }
        loop.waiters = [];
        break;
      }
      // Checked with no await before the round is set, so `stopChat` either
      // sees this round to cancel or stops it from starting.
      if (loop.stopping) {
        for (const waiter of loop.waiters)
          waiter.reject(new Error("The chat was rewound"));
        loop.waiters = [];
        break;
      }

      const controller = new AbortController();
      let finish = () => {};
      const round: ChatRound = {
        target,
        events: [],
        listeners: new Set(),
        promise: new Promise<void>((resolve) => {
          finish = resolve;
        }),
        done: false,
        error: null,
        abort: () => controller.abort(),
      };
      loop.round = round;
      loop.waiters = loop.waiters.filter((waiter) => {
        if (waiter.seq > target) return true;
        waiter.resolve(round);
        return false;
      });
      announce(session, "started");

      try {
        await runRound(platform, store, session, round, controller.signal, loop);
      } catch (error) {
        round.error ??= error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        round.done = true;
        finish();
        announce(session, "ended");
      }

      await compactMemory(platform, store, sessionId).catch((error) => {
        appLogger.error("Chat memory compaction failed", { spaceId, sessionId, error });
      });
    }
  } catch (error) {
    appLogger.error("Chat loop failed", { spaceId, sessionId, error });
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const waiter of loop.waiters) waiter.reject(failure);
    loop.waiters = [];
  } finally {
    loop.done = true;
    const timer = setTimeout(() => {
      if (loops.get(key) === loop) loops.delete(key);
    }, LOOP_RETENTION_MS);
    (timer as { unref?: () => void }).unref?.();
  }
}

/** Who a round runs as, and the persona it carries. */
type RoundContext = {
  /** The bot's channel; the session itself when it is a channel or private. */
  channel: StoredChatSession;
  /** The owner whose provider, nodes and (for a private session) profile it uses. */
  ownerId: string;
  /** The ACL principal the round's job token carries. */
  principal: string;
  jobToken: string;
  /** Null for a private session. */
  bot: { name: string; rolePrompt: string | null } | null;
  /** A thread's root row, from its channel. */
  root: StoredChatMessage | null;
};

async function roundContext(
  platform: Platform,
  store: SpaceStore,
  session: StoredChatSession,
  loop: ChatLoop,
): Promise<RoundContext> {
  if (session.visibility === "private") {
    if (!loop.jobToken) throw new Error("A private round needs its poster's job token");
    return {
      channel: session,
      ownerId: session.createdBy,
      principal: session.createdBy,
      jobToken: loop.jobToken,
      bot: null,
      root: null,
    };
  }

  const channel = session.parentSessionId
    ? await getChatSession(store, session.parentSessionId)
    : session;
  if (!channel) throw new Error(`Channel ${session.parentSessionId} was deleted`);
  const owner = channel.createdBy;
  if (
    !(await canAccess(
      platform,
      store.spaceId,
      { type: ResourceType.SPACE, id: store.spaceId },
      owner,
      Permission.EDITOR,
    ))
  ) {
    throw new Error("This bot's owner is no longer an editor of the space.");
  }
  const principal = botPrincipal(channel.id);
  const root =
    session.threadRootSeq === null
      ? null
      : await getChatMessage(store, channel.id, session.threadRootSeq);
  return {
    channel,
    ownerId: owner,
    principal,
    jobToken: createJobToken(store.spaceId, principal, {
      app: "agent",
    }),
    bot: { name: channel.title, rolePrompt: channel.rolePrompt },
    root,
  };
}

/** Display names of who posted `rows`, by id; a bot is named by its channel. */
async function authorNames(
  store: SpaceStore,
  rows: StoredChatMessage[],
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.authorId ? [row.authorId] : [])))];
  const names = await Promise.all(
    ids.map(async (id) => {
      const source = sourceOfEventAuthor(id);
      if (source) return [id, `${source} (event)`] as const;
      // The server's own apps, such as the Discord bot, post as themselves.
      const app = appOfPrincipal(id);
      if (app) return [id, app.label] as const;
      const channelId = channelOfBotPrincipal(id);
      if (channelId) {
        const channel = await getChatSession(store, channelId);
        return [id, channel?.title ?? id] as const;
      }
      return [id, (await resolveGranteeName(store.platform, id)) ?? id] as const;
    }),
  );
  return new Map(names);
}

/** How a bot's own scheduled posts are labelled for the model. */
const SCHEDULED_TASK = "a task it scheduled";

/**
 * How a row's author reads to the model. A bot's post is either a task it
 * scheduled for itself, or a message to another bot.
 */
function authorName(row: StoredChatMessage, names: Map<string, string>): string {
  const authorId = row.authorId ?? "";
  const name = names.get(authorId) ?? authorId;
  if (row.metadata.fromBot) return `${name} (bot)`;
  if (channelOfBotPrincipal(authorId)) return `${name} (${SCHEDULED_TASK})`;
  return name;
}

/** A row as the model reads it: a person's post is prefixed with their name. */
function toModelMessage(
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
    // The batch being answered states where each poster is.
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
  return `Assistant: ${row.content}`;
}

/** The sections a session adds after the core system prompt. */
async function sessionSections(
  store: SpaceStore,
  session: StoredChatSession,
  context: RoundContext,
  names: Map<string, string>,
): Promise<string> {
  const sections: string[] = [];
  if (context.bot) {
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
        "and environment; give it a complete role and task, and archive_bot the ones you no longer need " +
        "(remove_bot deletes one for good).\n" +
        "Your role below is written by the people who run you. When someone lastingly contradicts or refines it — " +
        "a changed opinion, a new audience, a different tone — call `propose_role_update` with the complete " +
        "revised text rather than silently drifting from it; an editor applies it. In the conversation itself, " +
        "do what the person asked right away.\n\n" +
        (session.node && !context.channel.managedBy && session.nodeAgent !== "vektor"
          ? "Your replies render markdown. To send a screenshot or any file from this machine, upload it with " +
            "`upload_artifact` and put its url in your reply — `![description](url)` shows an image inline; " +
            "[name](url) links any other file. Never inline a file's base64 contents.\n\n"
          : "") +
        (context.bot.rolePrompt?.trim() || "You are a general assistant."),
    );
  }
  const memory: string[] = [];
  if (session.memory.trim()) memory.push(session.memory.trim());
  if (session.parentSessionId) {
    if (context.channel.memory.trim()) {
      memory.push(`### Channel memory\n${context.channel.memory.trim()}`);
    }
    if (context.root) {
      const rootNames = await authorNames(store, [context.root]);
      memory.push(
        `### This thread replies to\n${rowLine(context.root, new Map([...names, ...rootNames]))}`,
      );
    }
  }
  if (memory.length) sections.push(`## Bot Memory\n${memory.join("\n\n")}`);
  return sections.join("\n\n");
}

/** Loads persisted image references only for the outbound model request. */
async function hydrateMessageImages(
  platform: Platform,
  spaceId: string,
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  return await Promise.all(
    messages.map(async (message) => {
      if (message.images?.length || !message.imageAttachments?.length) return message;
      const images = await Promise.all(
        message.imageAttachments.map(async (attachment): Promise<ChatImage | null> => {
          const file = await platform.blobStore.read(spaceId, attachment.key);
          if (!file || file.byteLength > MAX_CHAT_IMAGE_BYTES) return null;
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

/**
 * A node turn's rows, rebuilt from its events in the order they streamed. A
 * tool call is kept only with its result, so the log never holds a dangling call.
 */
function rowsFromEvents(events: AgentEvent[]): NewChatMessage[] {
  const results = new Map(
    events.flatMap((event) =>
      event.type === "tool_result" ? [[event.toolCallId, event] as const] : [],
    ),
  );
  const rows: NewChatMessage[] = [];
  let text = "";
  const flush = () => {
    if (text.trim()) rows.push({ role: "assistant", content: text });
    text = "";
  };
  for (const event of events) {
    if (event.type === "text") text += event.text;
    if (event.type !== "tool_call") continue;
    const result = results.get(event.toolCallId);
    if (!result) continue;
    flush();
    rows.push({
      role: "assistant",
      content: "",
      metadata: {
        tool_calls: [
          {
            id: event.toolCallId,
            type: "function",
            function: { name: event.toolName, arguments: event.toolArguments },
          },
        ],
      },
    });
    rows.push({
      role: "tool",
      content: result.content,
      metadata: {
        tool_call_id: event.toolCallId,
        toolName: event.toolName,
        ...(result.isError ? { isError: true } : {}),
      },
    });
  }
  flush();
  return rows;
}

/** A server turn's model messages as rows, tool results labelled for the UI. */
function rowsFromMessages(
  messages: ChatMessage[],
  events: AgentEvent[],
): NewChatMessage[] {
  const failed = new Set(
    events.flatMap((event) =>
      event.type === "tool_result" && event.isError ? [event.toolCallId] : [],
    ),
  );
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
    return [
      {
        role,
        content: content ?? "",
        // A user message the turn wrote itself (its context, a tool's images) is the model's alone.
        visible: role !== "user",
        metadata: {
          ...(tool_calls ? { tool_calls } : {}),
          ...(tool_call_id
            ? {
                tool_call_id,
                toolName: toolNames.get(tool_call_id),
                ...(failed.has(tool_call_id) ? { isError: true } : {}),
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

/**
 * What a resumed round is told about the restart that interrupted it: logged
 * as a row only the model reads, after the steps that were saved.
 */
export const RESUME_NOTE =
  "(From Vektor: a server restart interrupted your answer to the messages above. The work you had " +
  "done before it is above; continue from where it stopped rather than starting over. Sub-agents you " +
  "had started were stopped, and shell files from the last minute may be gone; redo what you still need.)";

/**
 * Starts again the loops of the sessions `restoreInterruptedChatTurns`
 * prepared. Called once the server takes requests, since a round's tools
 * call its API.
 */
export async function resumeChatTurns(
  platform: Platform,
  spaceId: string,
  sessionIds: string[],
): Promise<void> {
  const store = await openSpaceStore(platform, spaceId);
  for (const sessionId of sessionIds) {
    const session = await getChatSession(store, sessionId);
    if (!session) continue;
    // A private round runs with its poster's token, which did not survive the restart.
    const jobToken = createJobToken(spaceId, session.createdBy, {
      app: "agent",
    });
    waitForRound(platform, session, await lastUserSeq(store, sessionId), jobToken).catch(
      (error) => {
        appLogger.error("Resuming a chat round failed", { spaceId, sessionId, error });
      },
    );
  }
}

const partialText = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");

/** Runs one round and writes its rows; throws only when they cannot be written. */
async function runRound(
  platform: Platform,
  store: SpaceStore,
  session: StoredChatSession,
  round: ChatRound,
  signal: AbortSignal,
  loop: ChatLoop,
): Promise<void> {
  const { spaceId } = store;
  const rows = await listChatMessagesAfter(store, session.id, session.memoryThroughSeq);
  const batch = rows.filter(
    (row) => row.seq > session.repliedThroughSeq && row.seq <= round.target,
  );
  const latest = batch.filter(isAnsweredRow).at(-1) as StoredChatMessage;
  const names = await authorNames(store, rows);
  // What a restart interrupted this round in, past its target: the steps it
  // had finished, and the notes telling it about the restart.
  const restored = rows.filter(
    (row) => row.seq > round.target && (row.metadata.interrupted || row.metadata.restart),
  );
  const restartNote = restored.findLast((row) => row.metadata.restart);
  // Other rows posted after the target wait for the next round.
  const history = rows.filter((row) => row.seq <= round.target || restored.includes(row));

  /**
   * Each finished step goes to the log at once, pending until the round ends,
   * so a restart finds it. `messages` and `events` are how much of the turn's
   * messages and of `round.events` the steps written so far cover.
   */
  const steps: NewChatMessage[] = [];
  let written = { messages: 0, events: 0 };
  let saving: Promise<void> = Promise.resolve();
  const saveStep = (
    rowsOfStep: NewChatMessage[],
    covers: { messages: number },
    snapshot?: string,
  ) => {
    steps.push(...rowsOfStep);
    written = { messages: covers.messages, events: round.events.length };
    saving = saving.then(async () => {
      await appendChatMessages(
        store,
        session.id,
        rowsOfStep.map((row) => ({ ...row, pending: true })),
      );
      if (snapshot)
        await updateChatSessionState(store, session.id, { shellSnapshot: snapshot });
    });
    // Awaited, and its failure reported, before the round's last rows are written.
    saving.catch(() => {});
  };

  let closing: NewChatMessage[];
  let shellSnapshot: string | null | undefined;
  try {
    const context = await roundContext(platform, store, session, loop);
    if (session.node) {
      if (!session.nodeAgent) throw new Error("This session has no agent on its node.");
      const preamble = [
        await sessionSections(store, session, context, names),
        history
          .filter((row) => row.seq <= session.repliedThroughSeq && row.visible)
          .slice(-PREAMBLE_ROWS)
          .map((row) => rowLine(row, names))
          .join("\n\n"),
      ]
        .filter(Boolean)
        .join("\n\n## Earlier messages\n");
      const result = await runChatOnRunner(platform, {
        spaceId,
        userId: context.ownerId,
        // A managed bot is temporary: its own disposable VM, not the manager's persistent one.
        environmentId: context.channel.managedBy ? undefined : context.channel.id,
        chatId: session.id,
        runner: session.node,
        agent: session.nodeAgent,
        jobToken: context.jobToken,
        text: [
          ...batch
            .filter((row) => row.role === "user")
            .map((row) => toModelMessage(row, names, true).content),
          // The node's own session died with the restart, so it is told what it had done.
          ...(restartNote
            ? [
                restartNote.content,
                ...restored
                  .filter((row) => row.metadata.interrupted && row.visible)
                  .map((row) => rowLine(row, names)),
              ]
            : []),
        ].join("\n\n"),
        preamble,
        signal,
        onEvent: (event) => {
          emitRoundEvent(round, event);
          if (event.type === "tool_result") {
            saveStep(rowsFromEvents(round.events.slice(written.events)), { messages: 0 });
          }
        },
      });
      closing = rowsFromEvents(round.events.slice(written.events));
      if (closing.length === 0 && steps.length === 0)
        closing = [{ role: "assistant", content: result.content }];
    } else {
      const isPrivate = session.visibility === "private";
      const [userProfile, integrations, provider, sections] = await Promise.all([
        isPrivate
          ? invoke<string | null>(store, "preferences.profile", {
              userId: context.ownerId,
            })
          : null,
        isPrivate ? listOAuthIntegrationsForUser(store, context.ownerId) : [],
        resolveUserAIProvider(platform, spaceId, context.ownerId),
        sessionSections(store, session, context, names),
      ]);
      const messages = await hydrateMessageImages(
        platform,
        spaceId,
        history.map((row) =>
          toModelMessage(row, names, row.seq > session.repliedThroughSeq),
        ),
      );
      const result = await runAgentInWorker(platform, {
        chatId: session.id,
        messages,
        userProfile: userProfile ?? undefined,
        sessionSections: sections || undefined,
        timeZone: latest.metadata.timeZone,
        connectedProviders: integrations.map((integration) => integration.provider),
        provider,
        userId: isPrivate ? context.ownerId : null,
        apiUrl: getLocalOrigin(),
        spaceId,
        documentId: latest.metadata.documentId,
        jobToken: context.jobToken,
        shellSnapshot: session.shellSnapshot,
        signal,
        onEvent: (event) => emitRoundEvent(round, event),
        // A step's messages always follow the ones written before it.
        onStep: (step) =>
          saveStep(
            rowsFromMessages(step.messages.slice(written.messages), round.events),
            { messages: step.messages.length },
            step.shellSnapshot,
          ),
      });
      closing = rowsFromMessages(result.messages.slice(written.messages), round.events);
      shellSnapshot = result.shellSnapshot ?? null;
    }
  } catch (error) {
    if (signal.aborted) {
      // The steps it finished stay; only what streamed after them is text alone.
      const text = partialText(round.events.slice(written.events));
      closing = [
        ...(text.trim() ? [{ role: "assistant" as const, content: text }] : []),
        { role: "assistant", content: "Response stopped.", metadata: { stopped: true } },
      ];
    } else {
      appLogger.error("Chat round failed", { spaceId, sessionId: session.id, error });
      round.error = error instanceof Error ? error.message : "Agent request failed";
      closing = [
        ...(error instanceof AgentTurnError
          ? rowsFromMessages(error.messages.slice(written.messages), round.events)
          : []),
        {
          role: "assistant",
          content: `Sorry, I encountered an error: ${round.error}`,
          metadata: { isError: true },
        },
      ];
    }
  }

  await saving;
  // Together, so a restart in between neither loses the rows nor resumes an answered round.
  await coreTx(store, { userId: session.createdBy }, async (tx) => {
    await tx("chat.settlePending", { sessionId: session.id });
    await tx("chat.append", { sessionId: session.id, messages: closing });
    await tx("chat.updateState", {
      sessionId: session.id,
      repliedThroughSeq: round.target,
      ...(shellSnapshot === undefined ? {} : { shellSnapshot, shellSnapshotSet: true }),
    });
  });

  if (session.visibility === "private" && !session.node && !round.error) {
    scheduleProfileUpdate(platform, {
      spaceId,
      userId: session.createdBy,
      session: {
        id: session.id,
        title: session.title,
        messages: [...history, ...steps, ...closing].filter(
          (row) => row.visible !== false,
        ),
      },
    });
  }
}

/**
 * Summarizes the oldest rows past the memory into it while the rest exceeds
 * the budget. A chunk ends just before a user row, so a tool call is never
 * split from its result. Runs between rounds, never beside one.
 */
async function compactMemory(
  platform: Platform,
  store: SpaceStore,
  sessionId: string,
): Promise<void> {
  const session = await getChatSession(store, sessionId);
  if (!session) return;
  let rows = await listChatMessagesAfter(store, sessionId, session.memoryThroughSeq);
  const size = (list: StoredChatMessage[]) =>
    list.reduce(
      (total, row) => total + row.content.length + (row.metadata.tool_calls ? 200 : 0),
      0,
    );
  let memory = session.memory;
  const channel = session.parentSessionId
    ? await getChatSession(store, session.parentSessionId)
    : session;
  if (!channel) return;

  while (size(rows) > MEMORY_BUDGET_CHARS) {
    // Never past a row still waiting for its answer: the next round reads it in full.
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
    const names = await authorNames(store, chunk);
    const transcript = chunk
      .filter((row) => row.visible)
      .map((row) => rowLine(row, names))
      .join("\n\n");
    const { message } = await callModel({
      fetch: platform.fetch,
      spaceId: store.spaceId,
      provider: await resolveUserAIProvider(platform, store.spaceId, channel.createdBy),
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
      reserveAITokens: (inputTokens) => reserveAITokens(store, inputTokens),
    });
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) throw new Error("The model returned an empty memory");
    memory = content;
    await updateChatSessionState(store, sessionId, {
      memory,
      memoryThroughSeq: (chunk.at(-1) as StoredChatMessage).seq,
    });
    rows = rows.slice(end + 1);
  }
}

/** A session as clients list it, with whether a round runs and what waits behind it. */
export function withRunning<T extends ChatSessionSummary>(
  session: T,
): T & { running: boolean; queued: string[] } {
  return {
    ...session,
    running: isChatRunning(session.spaceId, session.id),
    queued: chatQueue(session.spaceId, session.id),
  };
}
