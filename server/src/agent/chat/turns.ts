import {
  AgentTurnError,
  type ChatImage,
  type ChatMessage,
  callModel,
} from "@vektorapp/agent";
import { appOfPrincipal } from "#acl/apps.ts";
import { resolveGranteeName } from "#acl/directory.ts";
import { canAccess } from "#acl/guards.ts";
import { createJobToken } from "#acl/jobToken.ts";
import {
  botPrincipal,
  channelOfBotPrincipal,
  eventAuthor,
  Permission,
  ResourceType,
  sourceOfEventAuthor,
} from "#acl/permissions.ts";
import { runAgentInWorker } from "#agent/agent.ts";
import { scheduleProfileUpdate } from "#agent/chat/profileUpdater.ts";
import type { AgentEvent } from "#agent/events.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import { reserveAITokens } from "#ai/usage.ts";
import {
  CANVAS_COMMENT_SESSION_TITLE,
  CANVAS_COMMENT_SYSTEM_INSTRUCTIONS,
} from "#canvas/comments.ts";
import { getLocalOrigin } from "#config";
import { coreTx, invoke } from "#core/client.ts";
import type {
  ChatSessionSummary,
  NewChatMessage,
  StoredChatMessage,
  StoredChatSession,
} from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { listExtensions } from "#extensions/store.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { closeChat } from "#runners/agents.ts";
import { runChatOnRunner } from "#runners/chat.ts";
import type { RunnerTarget } from "#runners/contract.ts";
import { agentRunners, runnerTarget } from "#runners/runners.ts";
import { targetFacts } from "#runners/targets.ts";

export type ChatRound = {
  target: number;
  events: AgentEvent[];
  listeners: Set<(event: AgentEvent) => void>;
  promise: Promise<void>;
  done: boolean;
  error: string | null;
  stopped: boolean;
  abort: () => void;
};

type QueuedChatPost = {
  id: string;
  text: string;
};

type ChatLoop = {
  round: ChatRound | null;
  done: boolean;
  wanted: number;
  waiters: Array<{
    seq: number;
    resolve: (round: ChatRound) => void;
    reject: (error: Error) => void;
  }>;
  pending: QueuedChatPost[];
  /** Serialises appending queued user rows so their order is deterministic. */
  appendTail: Promise<void>;
  jobToken: string | null;
  stopping: boolean;
  ended: Promise<void>;
  /** Screen context posted with a user row, picked up by the round answering it. */
  screens: Map<number, ScreenContext>;
  voiceTurns: Set<number>;
  voiceContexts: Map<number, string>;
};

const loops = new Map<string, ChatLoop>();

const LOOP_RETENTION_MS = 5 * 60_000;

const MEMORY_BUDGET_CHARS = 120_000;

const PREAMBLE_ROWS = 12;

const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;

const loopKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`;

export function chatRound(spaceId: string, sessionId: string): ChatRound | null {
  return loops.get(loopKey(spaceId, sessionId))?.round ?? null;
}

function isChatRunning(spaceId: string, sessionId: string): boolean {
  const loop = loops.get(loopKey(spaceId, sessionId));
  // A loop outlives its last round while it compacts memory and unwinds. Only
  // an unfinished round is a running chat: otherwise the "ended" sync event
  // makes clients refetch while the loop is still alive, and they cache
  // running=true with no later event to clear it.
  return !!loop && !loop.done && !!loop.round && !loop.round.done;
}

function chatQueue(spaceId: string, sessionId: string): string[] {
  const loop = loops.get(loopKey(spaceId, sessionId));
  return loop && !loop.done ? loop.pending.map((post) => post.text) : [];
}

export function cancelChatRound(spaceId: string, sessionId: string): void {
  const round = chatRound(spaceId, sessionId);
  if (round && !round.done) {
    round.stopped = true;
    round.abort();
  }
}

async function stopChat(spaceId: string, sessionId: string): Promise<void> {
  const loop = loops.get(loopKey(spaceId, sessionId));
  if (!loop || loop.done) return;
  loop.stopping = true;
  cancelChatRound(spaceId, sessionId);
  await loop.ended;
  // Let appends that were already waiting for the round settle; the revert
  // below then removes anything they wrote.
  await loop.appendTail.catch(() => undefined);
}

export async function revertChat(
  store: SpaceStore,
  session: StoredChatSession,
  seq: number,
): Promise<{ ok: true } | { ok: false; reason: "in-memory" }> {
  await stopChat(store.spaceId, session.id);
  const current = await invoke(store, "chat.get", { sessionId: session.id });
  if (!current) throw new Error(`Chat session ${session.id} was deleted`);
  if (seq <= current.memoryThroughSeq) return { ok: false, reason: "in-memory" };
  await invoke(store, "chat.revert", { sessionId: session.id, seq });
  if (session.node) closeChat({ spaceId: store.spaceId, chatId: session.id });
  announce(session, "reverted");
  return { ok: true };
}

function emitRoundEvent(round: ChatRound, event: AgentEvent) {
  round.events.push(event);
  for (const listener of round.listeners) listener(event);
}

type ChatPost = {
  authorId: string;
  text: string;
  attachments: NonNullable<NewChatMessage["metadata"]>["attachments"];
  imageAttachments: NonNullable<NewChatMessage["metadata"]>["imageAttachments"];
  additionalContext?: string;
  documentId?: string;
  timeZone?: string;
  idAliases?: Record<string, string>;
  fromBot?: string;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
};

export function postChatMessage(
  platform: Platform,
  session: StoredChatSession,
  post: ChatPost,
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
  if (!loop) return appendPost(platform, session, post, jobToken);

  // Queued posts all wait for the same round promise. Appending them directly
  // let their async writes race, so the transcript could end up in a different
  // order than the queue. Chain the writes through the loop instead.
  const gate = waiting ? (running as ChatRound).promise : Promise.resolve();
  let appended!: () => void;
  const appendedRows = new Promise<void>((resolve) => {
    appended = resolve;
  });
  const next = Promise.all([loop.appendTail, gate]).then(async () => {
    let seq: number;
    try {
      seq = await appendPostRows(platform, session, post, waiting ?? undefined);
    } finally {
      appended();
    }
    return waitForRound(
      platform,
      session,
      seq,
      jobToken,
      post.screen,
      post.voiceTurn,
      post.voiceContext,
    );
  });
  loop.appendTail = appendedRows;
  return next;
}

async function appendPost(
  platform: Platform,
  session: StoredChatSession,
  post: ChatPost,
  jobToken: string,
): Promise<ChatRound> {
  const seq = await appendPostRows(platform, session, post);
  return waitForRound(
    platform,
    session,
    seq,
    jobToken,
    post.screen,
    post.voiceTurn,
    post.voiceContext,
  );
}

async function appendPostRows(
  platform: Platform,
  session: StoredChatSession,
  post: ChatPost,
  waiting?: { loop: ChatLoop; id: string },
): Promise<number> {
  const store = { platform, spaceId: session.spaceId };
  let seq: number;
  try {
    if (waiting?.loop.stopping) {
      throw new Error("The chat was rewound before this message was posted");
    }
    if (
      await invoke(store, "chat.isArchived", {
        archived: session.archived,
        parentSessionId: session.parentSessionId,
      })
    ) {
      throw new Error("This bot is archived; restore it before posting");
    }
    const seqs = await invoke(store, "chat.append", {
      sessionId: session.id,
      messages: [
        ...(post.additionalContext
          ? [
              {
                role: "user" as const,
                content: `Additional context for the following message:\n${post.additionalContext}`,
                visible: false,
              },
            ]
          : []),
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
            ...(post.idAliases ? { idAliases: post.idAliases } : {}),
            ...(post.fromBot ? { fromBot: post.fromBot } : {}),
          },
        },
      ],
    });
    seq = seqs[seqs.length - 1];
  } finally {
    // A queued entry must leave the list even if archiving or the append
    // fails, otherwise the channel shows it as queued for the loop's lifetime.
    if (waiting) {
      const index = waiting.loop.pending.findIndex((entry) => entry.id === waiting.id);
      if (index >= 0) {
        waiting.loop.pending.splice(index, 1);
        announce(session, "queued");
      }
    }
  }
  return seq;
}

type ChatEvent = {
  source: string;
  text: string;
  data?: unknown;
  quiet: boolean;
  sentBy: string;
};

async function appendChatEvents(
  platform: Platform,
  session: StoredChatSession,
  events: ChatEvent[],
  jobToken: string | null,
): Promise<number> {
  const store = { platform, spaceId: session.spaceId };
  if (
    await invoke(store, "chat.isArchived", {
      archived: session.archived,
      parentSessionId: session.parentSessionId,
    })
  ) {
    throw new Error("This bot is archived; restore it before posting events");
  }
  const seqs = await invoke(store, "chat.append", {
    sessionId: session.id,
    messages: events.map((event) => ({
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
  });
  const last = seqs.at(-1);
  if (last === undefined) throw new Error("An event appended no row");
  const waking = events.findLastIndex((event) => !event.quiet);
  if (waking === -1) {
    announce(session, "posted");
  } else {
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

export async function postChatEvent(
  platform: Platform,
  session: StoredChatSession,
  event: ChatEvent,
  jobToken: string | null,
): Promise<number> {
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(platform, session, [event], jobToken);
}

export async function postChatEvents(
  platform: Platform,
  session: StoredChatSession,
  events: ChatEvent[],
  jobToken: string | null,
): Promise<number> {
  if (events.length === 0) throw new Error("A chat event batch cannot be empty");
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(platform, session, events, jobToken);
}

export function waitForChatIdle(spaceId: string, sessionId: string): Promise<void> {
  const running = loops.get(loopKey(spaceId, sessionId))?.round;
  return running && !running.done ? running.promise : Promise.resolve();
}

function waitForRound(
  platform: Platform,
  session: StoredChatSession,
  seq: number,
  jobToken: string | null,
  screen?: ScreenContext,
  voiceTurn?: boolean,
  voiceContext?: string,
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
      appendTail: Promise.resolve(),
      jobToken: null,
      stopping: false,
      ended: Promise.resolve(),
      screens: new Map(),
      voiceTurns: new Set(),
      voiceContexts: new Map(),
    };
    loops.set(key, loop);
    loop.ended = runLoop(platform, session.spaceId, session.id, loop);
  }
  if (screen) loop.screens.set(seq, screen);
  if (voiceTurn) loop.voiceTurns.add(seq);
  if (voiceContext) loop.voiceContexts.set(seq, voiceContext);
  loop.wanted = Math.max(loop.wanted, seq);
  if (session.visibility === "private") loop.jobToken = jobToken;
  const current = loop.round;
  if (current && current.target >= seq) return Promise.resolve(current);
  return new Promise((resolve, reject) => {
    const waiter = { seq, resolve, reject };
    loop.waiters.push(waiter);
    // A post can register its waiter just as the loop finishes its last
    // iteration (for example right after a cancelled round settles). That loop
    // will never pick the waiter up, so re-enter once it has fully exited.
    void loop.ended.then(() => {
      const index = loop.waiters.indexOf(waiter);
      if (index === -1) return;
      loop.waiters.splice(index, 1);
      waitForRound(
        platform,
        session,
        seq,
        jobToken,
        screen,
        voiceTurn,
        voiceContext,
      ).then(resolve, reject);
    });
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
  let rechecked = 0;
  try {
    for (;;) {
      const store = { platform, spaceId };
      const session = await invoke(store, "chat.get", { sessionId });
      if (!session) throw new Error(`Chat session ${sessionId} was deleted`);
      const target = await invoke(store, "chat.lastUserSeq", { sessionId });
      if (target <= session.repliedThroughSeq) {
        if (loop.wanted > session.repliedThroughSeq && loop.wanted !== rechecked) {
          rechecked = loop.wanted;
          continue;
        }
        for (const waiter of loop.waiters) {
          if (loop.round) waiter.resolve(loop.round);
          else waiter.reject(new Error("The message was already answered"));
        }
        loop.waiters = [];
        break;
      }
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
        stopped: false,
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

type RoundContext = {
  channel: StoredChatSession;
  ownerId: string;
  principal: string;
  jobToken: string;
  bot: { name: string; rolePrompt: string | null } | null;
  root: StoredChatMessage | null;
  machine: RunnerTarget | null;
};

async function machineOf(
  platform: Platform,
  spaceId: string,
  userId: string,
  name: string,
): Promise<RunnerTarget> {
  const runner = (await agentRunners(platform, { spaceId, userId })).find(
    (candidate) => candidate.name === name,
  );
  if (!runner) throw new Error(`No node or runner "${name}" is available.`);
  return runnerTarget(runner);
}

async function roundContext(
  platform: Platform,
  store: SpaceStore,
  session: StoredChatSession,
  loop: ChatLoop,
): Promise<RoundContext> {
  let context: Omit<RoundContext, "machine">;
  if (session.visibility === "private") {
    if (!loop.jobToken) throw new Error("A private round needs its poster's job token");
    context = {
      channel: session,
      ownerId: session.createdBy,
      principal: session.createdBy,
      jobToken: loop.jobToken,
      bot: null,
      root: null,
    };
  } else {
    const channel = session.parentSessionId
      ? await invoke(store, "chat.get", { sessionId: session.parentSessionId })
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
        : await invoke(store, "chat.message", {
            sessionId: channel.id,
            seq: session.threadRootSeq,
          });
    context = {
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
  return {
    ...context,
    machine: session.node
      ? await machineOf(platform, store.spaceId, context.ownerId, session.node)
      : null,
  };
}

async function authorNames(
  store: SpaceStore,
  rows: StoredChatMessage[],
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.authorId ? [row.authorId] : [])))];
  const names = await Promise.all(
    ids.map(async (id) => {
      const source = sourceOfEventAuthor(id);
      if (source) return [id, `${source} (event)`] as const;
      const app = appOfPrincipal(id);
      if (app) return [id, app.label] as const;
      const channelId = channelOfBotPrincipal(id);
      if (channelId) {
        const channel = await invoke(store, "chat.get", { sessionId: channelId });
        return [id, channel?.title ?? id] as const;
      }
      return [id, (await resolveGranteeName(store.platform, id)) ?? id] as const;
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

async function formatExtensionUiComponents(store: SpaceStore): Promise<string> {
  try {
    const installed = await listExtensions(store);
    const items: string[] = [];
    for (const ext of installed) {
      for (const comp of ext.manifest.uiComponents ?? []) {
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

async function sessionSections(
  store: SpaceStore,
  session: StoredChatSession,
  context: RoundContext,
  names: Map<string, string>,
): Promise<string> {
  const sections: string[] = [];
  if (context.bot) {
    const extUiPrompt = await formatExtensionUiComponents(store);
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
        "and environment. It runs where you run unless you give it another `node` from `list_nodes`, " +
        "which lists each machine's agents and other capabilities. " +
        "Give it a complete role and task, and archive_bot the ones you no longer need " +
        "(remove_bot deletes one for good).\n" +
        (session.node
          ? ""
          : "You run on the Vektor server, not on one of the space's machines; `list_nodes` shows the " +
            "machines your owner can lend you.\n") +
        "Your role below is written by the people who run you. When someone lastingly contradicts or refines it — " +
        "a changed opinion, a new audience, a different tone — call `propose_role_update` with the complete " +
        "revised text rather than silently drifting from it; an editor applies it. In the conversation itself, " +
        "do what the person asked right away.\n\n" +
        "Your replies render markdown: use `![description](url)` to display an image inline (e.g. when asked to show a photo or file) and `[name](url)` to link any other file. Never inline a file's base64 contents.\n" +
        "When structured visual UI (stats, weather, schedules, dashboards, progress, galleries) is clearer than prose, you can include a fenced ```ui block using JSX-like syntax (no JS expressions — only literal strings, numbers, booleans, and arrays) composed from: " +
        '`<Card title subtitle>`, `<Stack gap>`, `<Row gap>`, `<Grid cols gap>`, `<Divider />`, `<Stat label value note />`, `<Text muted bold size="sm|lg">`, `<Badge tone="neutral|info|success|warning|error">`, `<Progress value max label tone />`, `<Sparkline data={[...]} tone />`, `<Image src alt />`, `<Gallery>` (with `<Image>` children), `<List>`, `<Item title subtitle trailing />`.\n' +
        extUiPrompt +
        "\n" +
        (session.node && !context.channel.managedBy && session.nodeAgent !== "vektor"
          ? "To send a screenshot or any file from this machine, upload it with `upload_artifact` first and put its returned url in your reply.\n\n"
          : "") +
        (context.bot.rolePrompt?.trim() || "You are a general assistant."),
    );
  }
  if (context.machine) {
    const machine = context.machine;
    sections.push(
      `## Machine\nYou run as "${session.nodeAgent ?? "an agent"}" on the ${machine.kind} "${machine.name}": ` +
        `${targetFacts(machine).join(" · ")}.` +
        (context.bot
          ? " `list_nodes` compares the machines your owner has. This bot stays here; spawn_bot runs a " +
            "new bot here too unless you pass another node."
          : ""),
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

export const RESUME_NOTE =
  "(From Vektor: a server restart interrupted your answer to the messages above. The work you had " +
  "done before it is above; continue from where it stopped rather than starting over. Sub-agents you " +
  "had started were stopped, and shell files from the last minute may be gone; redo what you still need.)";

export async function resumeChatTurns(
  platform: Platform,
  spaceId: string,
  sessionIds: string[],
): Promise<void> {
  const store = { platform, spaceId };
  for (const sessionId of sessionIds) {
    const session = await invoke(store, "chat.get", { sessionId });
    if (!session) continue;
    const jobToken = createJobToken(spaceId, session.createdBy, {
      app: "agent",
    });
    waitForRound(
      platform,
      session,
      await invoke(store, "chat.lastUserSeq", { sessionId }),
      jobToken,
    ).catch((error) => {
      appLogger.error("Resuming a chat round failed", { spaceId, sessionId, error });
    });
  }
}

const partialText = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");

async function saveShellSnapshot(
  store: SpaceStore,
  sessionId: string,
  snapshot: Uint8Array,
): Promise<void> {
  await invoke(store, "chat.saveShellSnapshot", {
    sessionId,
    snapshot: Buffer.from(snapshot).toString("base64"),
  });
}

async function runRound(
  platform: Platform,
  store: SpaceStore,
  session: StoredChatSession,
  round: ChatRound,
  signal: AbortSignal,
  loop: ChatLoop,
): Promise<void> {
  const { spaceId } = store;
  const rows = await invoke(store, "chat.listAfter", {
    sessionId: session.id,
    afterSeq: session.memoryThroughSeq,
  });
  const batch = rows.filter(
    (row) => row.seq > session.repliedThroughSeq && row.seq <= round.target,
  );
  const latest = batch.filter(isAnsweredRow).at(-1) as StoredChatMessage;
  const names = await authorNames(store, rows);
  const restored = rows.filter(
    (row) => row.seq > round.target && (row.metadata.interrupted || row.metadata.restart),
  );
  const restartNote = restored.findLast((row) => row.metadata.restart);
  const voiceTurn = loop.voiceTurns.delete(round.target);
  const voiceContext = loop.voiceContexts.get(round.target);
  loop.voiceContexts.delete(round.target);
  const allHistory = rows.filter(
    (row) => row.seq <= round.target || restored.includes(row),
  );
  const history = voiceTurn ? recentVoiceHistory(allHistory) : allHistory;
  const screen = loop.screens.get(round.target);
  loop.screens.delete(round.target);

  const steps: NewChatMessage[] = [];
  let written = { messages: 0, events: 0 };
  let saving: Promise<void> = Promise.resolve();
  const saveStep = (
    rowsOfStep: NewChatMessage[],
    covers: { messages: number },
    snapshot: Uint8Array | null,
  ) => {
    steps.push(...rowsOfStep);
    written = { messages: covers.messages, events: round.events.length };
    saving = saving.then(async () => {
      await invoke(store, "chat.append", {
        sessionId: session.id,
        messages: rowsOfStep.map((row) => ({ ...row, pending: true })),
      });
      if (snapshot) await saveShellSnapshot(store, session.id, snapshot);
    });
    saving.catch(() => {});
  };

  let closing: NewChatMessage[];
  let finalShellSnapshot: Uint8Array | null = null;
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
        environmentId: context.channel.managedBy ? undefined : context.channel.id,
        chatId: session.id,
        runner: session.node,
        agent: session.nodeAgent,
        jobToken: context.jobToken,
        text: [
          ...batch
            .filter((row) => row.role === "user")
            .map((row) => toModelMessage(row, names, true).content),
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
            saveStep(
              rowsFromEvents(round.events.slice(written.events)),
              { messages: 0 },
              null,
            );
          }
        },
      });
      closing = rowsFromEvents(round.events.slice(written.events));
      if (closing.length === 0 && steps.length === 0)
        closing = [{ role: "assistant", content: result.content }];
    } else {
      const isPrivate = session.visibility === "private";
      const canvasComment = isPrivate && session.title === CANVAS_COMMENT_SESSION_TITLE;
      const [userProfile, integrations, provider, sections] = await Promise.all([
        isPrivate
          ? invoke(store, "preferences.profile", {
              userId: context.ownerId,
            })
          : null,
        isPrivate ? invoke(store, "oauth.list", { userId: context.ownerId }) : [],
        resolveUserAIProvider(platform, spaceId, context.ownerId),
        sessionSections(store, session, context, names),
      ]);
      const sectionText = canvasComment
        ? [sections, CANVAS_COMMENT_SYSTEM_INSTRUCTIONS].filter(Boolean).join("\n\n")
        : sections;
      const messages = await hydrateMessageImages(
        platform,
        spaceId,
        history.map((row) =>
          toModelMessage(row, names, row.seq > session.repliedThroughSeq),
        ),
      );
      const shellSnapshot = await invoke(store, "chat.shellSnapshot", {
        sessionId: session.id,
      });
      const result = await runAgentInWorker(platform, {
        chatId: session.id,
        messages,
        userProfile: userProfile ?? undefined,
        sessionSections: sectionText || undefined,
        timeZone: latest.metadata.timeZone,
        connectedProviders: integrations.map((integration) => integration.provider),
        provider,
        userId: isPrivate ? context.ownerId : null,
        apiUrl: getLocalOrigin(),
        spaceId,
        documentId: latest.metadata.documentId,
        skipDocumentContext: canvasComment,
        jobToken: context.jobToken,
        shellSnapshot,
        idAliases: latest.metadata.idAliases,
        screen,
        voiceTurn,
        voiceContext,
        signal,
        onEvent: (event) => emitRoundEvent(round, event),
        onStep: (step) =>
          saveStep(
            rowsFromMessages(step.messages.slice(written.messages), round.events),
            { messages: step.messages.length },
            step.shellSnapshot,
          ),
      });
      closing = rowsFromMessages(result.messages.slice(written.messages), round.events);
      finalShellSnapshot = result.shellSnapshot;
    }
  } catch (error) {
    if (signal.aborted) {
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
  if (finalShellSnapshot) await saveShellSnapshot(store, session.id, finalShellSnapshot);
  await coreTx(store, { userId: session.createdBy }, async (tx) => {
    await tx("chat.settlePending", { sessionId: session.id });
    await tx("chat.append", { sessionId: session.id, messages: closing });
    await tx("chat.updateState", {
      sessionId: session.id,
      repliedThroughSeq: round.target,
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

/** Voice turns only carry the last few exchanges: long history slows the model's first token. */
function isAnsweredRow(row: StoredChatMessage): boolean {
  return row.role === "user" && !!row.authorId && !row.metadata.quiet;
}

function recentVoiceHistory(rows: StoredChatMessage[]): StoredChatMessage[] {
  const userSeqs = rows
    .filter((row) => row.role === "user" && row.visible && row.authorId)
    .map((row) => row.seq);
  if (userSeqs.length <= VOICE_HISTORY_USER_MESSAGES) return rows;
  const cut = userSeqs[userSeqs.length - VOICE_HISTORY_USER_MESSAGES] as number;
  return rows.filter((row) => row.seq >= cut);
}

const VOICE_HISTORY_USER_MESSAGES = 10;

async function compactMemory(
  platform: Platform,
  store: SpaceStore,
  sessionId: string,
): Promise<void> {
  const session = await invoke(store, "chat.get", { sessionId });
  if (!session) return;
  let rows = await invoke(store, "chat.listAfter", {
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
    ? await invoke(store, "chat.get", { sessionId: session.parentSessionId })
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
    const names = await authorNames(store, chunk);
    const transcript = chunk
      .filter((row) => row.visible)
      .map((row) => rowLine(row, names))
      .join("\n\n");
    const provider = await resolveUserAIProvider(
      platform,
      store.spaceId,
      channel.createdBy,
    );
    const { message } = await callModel({
      fetch: providerFetch(platform.fetch, provider),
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
      reserveTokens: (inputTokens) => reserveAITokens(store, inputTokens),
    });
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) throw new Error("The model returned an empty memory");
    memory = content;
    await invoke(store, "chat.updateState", {
      sessionId,
      memory,
      memoryThroughSeq: (chunk.at(-1) as StoredChatMessage).seq,
    });
    rows = rows.slice(end + 1);
  }
}

export function withRunning<T extends ChatSessionSummary>(
  session: T,
): T & { running: boolean; queued: string[] } {
  return {
    ...session,
    running: isChatRunning(session.spaceId, session.id),
    queued: chatQueue(session.spaceId, session.id),
  };
}
